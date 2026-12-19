"""Bounded Hunyuan block residency using the unchanged safetensors checkpoint."""
from collections.abc import Mapping
import json
import struct
import mmap


class CheckpointViews:
    """Owned buffer views without PyTorch UntypedStorage slicing on Windows.

    Each tensor retains the Python mapping through torch.frombuffer. Do not close
    it on context exit: assigned parameters still own those bytes. The OS releases
    the view after the last tensor is offloaded/discarded. Copy-on-write protects
    the immutable checkpoint from accidental parameter writes.
    """
    def __init__(self, checkpoint):
        with open(checkpoint, 'rb') as reader:
            size = struct.unpack('<Q', reader.read(8))[0]
            self.index = json.loads(reader.read(size))
            self.data_offset = 8 + size
            self.mapping = mmap.mmap(reader.fileno(), 0, access=mmap.ACCESS_COPY)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        # Tensor owners keep the mapping alive, including after this reader dies.
        self.mapping = None

    def keys(self):
        return [key for key in self.index if key != '__metadata__']

    def get_tensor(self, key):
        import math
        import torch
        info = self.index[key]
        dtype = {'F16': torch.float16, 'F32': torch.float32, 'BF16': torch.bfloat16,
                 'F64': torch.float64, 'I64': torch.int64, 'I32': torch.int32,
                 'I16': torch.int16, 'I8': torch.int8, 'U8': torch.uint8, 'BOOL': torch.bool}[info['dtype']]
        low, high = info['data_offsets']
        count = math.prod(info['shape'])
        if low < 0 or high < low or self.data_offset + high > len(self.mapping):
            raise ValueError('Truncated Hunyuan checkpoint tensor')
        if count * torch.empty((), dtype=dtype).element_size() != high - low:
            raise ValueError('Hunyuan checkpoint tensor shape does not match its bytes')
        if not count:
            return torch.empty(info['shape'], dtype=dtype)
        return torch.frombuffer(self.mapping, dtype=dtype, count=count,
                                offset=self.data_offset + low).reshape(info['shape'])


class CheckpointBlock(Mapping):
    """Read requested tensor bytes, avoiding full-file Windows commit per block."""
    def __init__(self, checkpoint, prefix, names, index=None):
        self.checkpoint = str(checkpoint)
        self.prefix = prefix
        self.names = tuple(names)
        self.reader = None
        if index is None:
            with open(self.checkpoint, 'rb') as reader:
                size = struct.unpack('<Q', reader.read(8))[0]
                index = (8 + size, json.loads(reader.read(size)))
        self.data_offset, self.index = index

    def __iter__(self):
        return iter(self.names)

    def __len__(self):
        return len(self.names)

    def __getitem__(self, name):
        if name not in self.names:
            raise KeyError(name)
        import torch
        info = self.index[self.prefix + name]
        dtype = {'F16': torch.float16, 'F32': torch.float32, 'BF16': torch.bfloat16,
                 'F64': torch.float64, 'I64': torch.int64, 'I32': torch.int32,
                 'I16': torch.int16, 'I8': torch.int8, 'U8': torch.uint8, 'BOOL': torch.bool}[info['dtype']]
        low, high = info['data_offsets']
        def read(reader):
            reader.seek(self.data_offset + low)
            buffer = bytearray(high - low)
            view = memoryview(buffer)
            received = 0
            while received < len(buffer):
                count = reader.readinto(view[received:])
                if not count:
                    raise ValueError('Truncated Hunyuan checkpoint tensor')
                received += count
            if not buffer:
                return torch.empty(info['shape'], dtype=dtype)
            return torch.frombuffer(buffer, dtype=dtype).reshape(info['shape'])
        if self.reader is not None:
            return read(self.reader)
        with open(self.checkpoint, 'rb') as reader:
            return read(reader)


def stream_transformer_blocks(model, checkpoint, device):
    """Load one block onto the device, release its CPU buffer, discard GPU copy.

    No GPU-to-CPU weight copy on offload. The checkpoint is the sole weight
    source; parameters become meta placeholders between forward calls.
    """
    from accelerate.hooks import AlignDevicesHook, add_hook_to_module

    class StreamingHook(AlignDevicesHook):
        def pre_forward(self, module, *args, **kwargs):
            weights = self.weights_map
            with open(weights.checkpoint, 'rb') as reader:
                weights.reader = reader
                try:
                    return super().pre_forward(module, *args, **kwargs)
                finally:
                    weights.reader = None

    with open(checkpoint, 'rb') as reader:
        size = struct.unpack('<Q', reader.read(8))[0]
        checkpoint_index = (8 + size, json.loads(reader.read(size)))
    for index, block in enumerate(model.blocks):
        names = tuple(block.state_dict())
        weights = CheckpointBlock(checkpoint, f'model.blocks.{index}.', names, checkpoint_index)
        add_hook_to_module(block, StreamingHook(execution_device=device, offload=True,
            weights_map=weights, place_submodules=True))


def load_hunyuan21(weights_root, device='cuda', log=lambda _: None):
    """Load local FP16 2.1 weights without random DiT storage or CPU swap copies."""
    from pathlib import Path
    import torch
    import yaml
    from accelerate import cpu_offload_with_hook, init_empty_weights
    from hy3dgen.shapegen.pipelines import Hunyuan3DDiTFlowMatchingPipeline, instantiate_from_config

    folder = Path(weights_root)/'tencent/Hunyuan3D-2.1/hunyuan3d-dit-v2-1'
    checkpoint = folder/'model.fp16.safetensors'
    if not checkpoint.is_file():
        checkpoint = folder/'model.safetensors'
    if not checkpoint.is_file():
        raise FileNotFoundError('Local Hunyuan 2.1 safetensors checkpoint is unavailable')
    config = yaml.safe_load((folder/'config.yaml').read_text(encoding='utf-8'))
    components = {}
    previous_dtype = torch.get_default_dtype()
    log('Loading Hunyuan 2.1 with checkpoint-streamed transformer blocks…')
    try:
        torch.set_default_dtype(torch.float16)
        with CheckpointViews(checkpoint) as reader:
            keys = reader.keys()
            for name in ('conditioner', 'vae', 'model'):
                if name == 'model':
                    with init_empty_weights():
                        component = instantiate_from_config(config[name])
                else:
                    component = instantiate_from_config(config[name])
                prefix = name + '.'
                state = {key[len(prefix):]: reader.get_tensor(key) for key in keys if key.startswith(prefix)}
                if not state:
                    raise ValueError(f'Hunyuan checkpoint has no {name} weights')
                component.load_state_dict(state, strict=name != 'vae', assign=True)
                del state
                if any(p.is_meta for p in component.parameters()):
                    raise ValueError(f'Hunyuan {name} has unloaded parameters')
                components[name] = component
    finally:
        torch.set_default_dtype(previous_dtype)
    components['image_processor'] = instantiate_from_config(config['image_processor'])
    components['scheduler'] = instantiate_from_config(config['scheduler'])

    class StreamingPipeline(Hunyuan3DDiTFlowMatchingPipeline):
        def enable_model_cpu_offload(self, gpu_id=None, device='cuda'):
            self.device = torch.device(device)
            _, conditioner_hook = cpu_offload_with_hook(self.conditioner, self.device)
            self.model.register_forward_pre_hook(lambda *_: conditioner_hook.offload())
            stream_transformer_blocks(self.model, checkpoint, self.device)
            for name, part in self.model.named_children():
                if name != 'blocks':
                    part.to(self.device)
            for name, buffer in self.model.named_buffers(recurse=False):
                setattr(self.model, name, buffer.to(self.device))
            # Both forward and latents2mesh need VAE weights; keep them resident
            # across that pair, then the generation owner's teardown releases them.
            _, vae_hook = cpu_offload_with_hook(self.vae, self.device)
            self._all_hooks = [conditioner_hook, vae_hook]

        def maybe_free_model_hooks(self):
            for hook in getattr(self, '_all_hooks', []):
                hook.offload()

    pipeline = StreamingPipeline(**components, device='cpu', dtype=torch.float16,
        from_pretrained_kwargs=dict(model_path='tencent/Hunyuan3D-2.1', subfolder=folder.name,
                                    use_safetensors=True, variant='fp16', dtype=torch.float16, device=device))
    if torch.device(device).type == 'cuda':
        pipeline.enable_model_cpu_offload(device=device)
    return pipeline
