"""Frozen inference from unchanged safetensors, without whole-file mappings.

Only the current block owns CUDA weights. A bounded CPU read buffer transfers
the original bytes; unloaded parameters are meta placeholders. This follows the
existing Hunyuan block lifecycle while supporting sharded material checkpoints.
"""
from contextlib import contextmanager
from dataclasses import dataclass
import json
import math
from pathlib import Path
import struct


@dataclass(frozen=True)
class TensorSource:
    path: Path
    offset: int
    size: int
    shape: tuple
    dtype_name: str

    def load(self, device, dtype, chunk_bytes=16 * 1024**2):
        import torch
        source_dtype = {'BF16': torch.bfloat16, 'F16': torch.float16, 'F32': torch.float32,
            'F64': torch.float64, 'I64': torch.int64, 'I32': torch.int32, 'I16': torch.int16,
            'I8': torch.int8, 'U8': torch.uint8, 'BOOL': torch.bool}[self.dtype_name]
        item_size = torch.empty((), dtype=source_dtype).element_size()
        if self.size != math.prod(self.shape)*item_size:
            raise ValueError('Checkpoint tensor shape/byte count differs')
        destination = torch.empty(self.shape, device=device, dtype=dtype)
        if not self.size:
            return destination
        capacity = max(item_size, (chunk_bytes//item_size)*item_size)
        buffer = bytearray(min(self.size, capacity))
        flat = destination.reshape(-1)
        with self.path.open('rb') as stream:
            stream.seek(self.offset)
            consumed = 0
            while consumed < self.size:
                count = min(len(buffer), self.size-consumed)
                view = memoryview(buffer)[:count]
                received = 0
                while received < count:
                    read = stream.readinto(view[received:])
                    if not read:
                        raise ValueError('Truncated checkpoint tensor')
                    received += read
                value = torch.frombuffer(buffer, dtype=source_dtype, count=count//item_size)
                # Synchronous completion allows immediate reuse of the CPU buffer.
                flat[consumed//item_size:(consumed+count)//item_size].copy_(value, non_blocking=False)
                consumed += count
        return destination


def checkpoint_index(files):
    result = {}
    for filename in files:
        path = Path(filename)
        with path.open('rb') as stream:
            raw = stream.read(8)
            if len(raw) != 8:
                raise ValueError('Truncated safetensors header')
            length = struct.unpack('<Q', raw)[0]
            if length > 16*1024**2:
                raise ValueError('Unexpected checkpoint header size')
            header = json.loads(stream.read(length))
        for name, info in header.items():
            if name == '__metadata__':
                continue
            low, high = info['data_offsets']
            if name in result or low < 0 or high < low or 8+length+high > path.stat().st_size:
                raise ValueError('Invalid/duplicate checkpoint tensor offsets')
            result[name] = TensorSource(path, 8+length+low, high-low, tuple(info['shape']), info['dtype'])
    return result


def bind_checkpoint(model, files, *, converter=None):
    """Validate every state key/shape and attach file descriptors, never tensors."""
    index = checkpoint_index(files)
    if converter is not None:
        index = converter(index)
    bind_sources(model, index)


def bind_sources(model, index):
    """Bind an already indexed original checkpoint, including PyTorch zip storage."""
    expected = model.state_dict()
    if expected.keys() != index.keys():
        raise ValueError('Checkpoint keys do not match the complete model')
    for name, tensor in expected.items():
        if tuple(tensor.shape) != index[name].shape:
            raise ValueError(f'Checkpoint shape differs: {name}')
    for prefix, module in model.named_modules():
        entries = {}
        for kind, collection in (('parameter', module._parameters), ('buffer', module._buffers)):
            for name, tensor in collection.items():
                key = f'{prefix}.{name}' if prefix else name
                if tensor is not None and key in index:
                    entries[kind, name] = index[key]
        module._genie_checkpoint_sources = entries


@contextmanager
def streamed_offload(model, blocks, device, enabled=True):
    if not enabled:
        raise ValueError('Checkpoint streaming requires explicit serial offload')
    import torch
    if model.training or any(parameter.requires_grad for parameter in model.parameters()):
        raise ValueError('Checkpoint streaming requires frozen eval inference')
    blocks = tuple(blocks)
    selected = {id(block) for block in blocks}
    if (len(selected) != len(blocks) or not selected <= {id(module) for module in model.modules()}
            or any(id(child) in selected for block in blocks for child in tuple(block.modules())[1:])):
        raise ValueError('Offload blocks must be distinct/nonoverlapping')
    original = {}
    for module in model.modules():
        original[id(module)] = (dict(module._parameters), dict(module._buffers))
        for tensor in (*module._parameters.values(), *module._buffers.values()):
            if tensor is not None and tensor.device.type not in ('meta', 'cpu'):
                raise ValueError('Streaming must start unloaded')

    def load_member(module):
        sources = getattr(module, '_genie_checkpoint_sources', {})
        for kind, collection in (('parameter', module._parameters), ('buffer', module._buffers)):
            for name, tensor in tuple(collection.items()):
                if tensor is None:
                    continue
                source = sources.get((kind, name))
                if source:
                    value = source.load(device, tensor.dtype)
                elif tensor.is_meta:
                    raise ValueError(f'Meta tensor lacks a checkpoint: {name}')
                else:
                    value = tensor.to(device=device)
                collection[name] = torch.nn.Parameter(value, requires_grad=False) if kind == 'parameter' else value

    def load(module):
        for member in module.modules():
            load_member(member)

    def restore(module):
        for member in module.modules():
            parameters, buffers = original[id(member)]
            member._parameters.update(parameters)
            member._buffers.update(buffers)

    def resident(module):
        if id(module) in selected:
            return
        load_member(module)
        for child in module.children():
            resident(child)

    def onload(module, _args):
        if torch.is_grad_enabled():
            raise RuntimeError('Streaming requires inference_mode or no_grad')
        print(f'[Checkpoint stream] Loading {type(module).__name__}', flush=True)
        load(module)

    handles = []
    try:
        for block in blocks:
            handles.append(block.register_forward_pre_hook(onload))
            handles.append(block.register_forward_hook(lambda member, _args, _out: restore(member), always_call=True))
        resident(model)
        yield
    finally:
        for handle in handles:
            handle.remove()
        restore(model)
        original.clear()

