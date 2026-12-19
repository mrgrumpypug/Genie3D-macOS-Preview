"""Bounded native paint loading with unchanged checkpoint bytes and FP16 casts.

Upstream constructs a full FP32 dual-stream UNet and another 7.3 GB state dict
before casting. Meta construction and bounded file reads remove those copies.
No vendor file, layer math, checkpoint value or model resolution is changed.
"""
from pathlib import Path
import json
import math

from .checkpoint_streaming import TensorSource


def torch_checkpoint_index(path):
    import torch
    from torch._subclasses.fake_tensor import FakeTensorMode
    path = Path(path)
    with FakeTensorMode():
        state = torch.load(path, map_location='cpu', weights_only=True, mmap=True)
    names = {torch.float32: 'F32', torch.float16: 'F16', torch.bfloat16: 'BF16',
             torch.int64: 'I64', torch.int32: 'I32', torch.uint8: 'U8', torch.bool: 'BOOL'}
    result = {}
    for name, tensor in state.items():
        offset = getattr(tensor.untyped_storage(), '_checkpoint_offset', None)
        if offset is None or not tensor.is_contiguous() or tensor.dtype not in names:
            raise ValueError('Native checkpoint needs contiguous tensors and runtime storage-offset support')
        offset += tensor.storage_offset()*tensor.element_size()
        size = tensor.numel()*tensor.element_size()
        if offset < 0 or offset+size > path.stat().st_size:
            raise ValueError('Native checkpoint storage lies outside the file')
        result[name] = TensorSource(path, offset, size, tuple(tensor.shape), names[tensor.dtype])
    return result


def load_native_multiview(config, *, log=lambda _m: None, weight_device='cpu'):
    import torch
    from accelerate import init_empty_weights
    from accelerate.utils import set_module_tensor_to_device
    from diffusers import UNet2DConditionModel, LCMScheduler, DDIMScheduler, AutoencoderKL
    from transformers import CLIPTextModel, CLIPTokenizer, CLIPImageProcessor
    from hy3dgen.texgen.hunyuanpaint.unet.modules import UNet2p5DConditionModel
    from hy3dgen.texgen.hunyuanpaint import pipeline as native_pipeline
    from hy3dgen.texgen.utils.multiview_utils import Multiview_Diffusion_Net
    root = Path(config.multiview_ckpt_path)
    specification = json.loads((root / 'unet/config.json').read_text())
    with init_empty_weights():
        unet = UNet2p5DConditionModel(UNet2DConditionModel(**specification))
    index = torch_checkpoint_index(root / 'unet/diffusion_pytorch_model.bin')
    expected = unet.state_dict()
    if expected.keys() != index.keys() or any(tuple(value.shape) != index[name].shape for name, value in expected.items()):
        raise ValueError('Complete native paint checkpoint keys/shapes do not match')
    if weight_device == 'meta':
        from .checkpoint_streaming import bind_sources
        unet.to(dtype=torch.float16)
        bind_sources(unet, index)
        log('[Materials] Native checkpoint indexed for bounded block residency; original FP16 casts.')
    else:
        for step, (name, source) in enumerate(index.items(), 1):
            value = source.load(weight_device, torch.float16)
            set_module_tensor_to_device(unet, name, weight_device, value=value, dtype=torch.float16)
            del value
            if step % 200 == 0:
                log(f'[Materials] Native checkpoint streaming: {step}/{len(index)} tensors; original FP16 casts.')
    unet.requires_grad_(False).eval()
    # The release's model_index uses a legacy bare `modules` namespace. Construct
    # its documented components explicitly so modern Diffusers never imports a
    # guessed module or falls back to the upstream duplicate-state UNet loader.
    vae = AutoencoderKL.from_pretrained(root/'vae', torch_dtype=torch.float16,
        local_files_only=True, low_cpu_mem_usage=True)
    text_encoder = CLIPTextModel.from_pretrained(root/'text_encoder', torch_dtype=torch.float16,
        local_files_only=True, low_cpu_mem_usage=True)
    tokenizer = CLIPTokenizer.from_pretrained(root/'tokenizer', local_files_only=True)
    feature_extractor = CLIPImageProcessor.from_pretrained(root/'feature_extractor', local_files_only=True)
    scheduler = DDIMScheduler.from_pretrained(root/'scheduler', local_files_only=True)
    pipeline = native_pipeline.HunyuanPaintPipeline(vae=vae, text_encoder=text_encoder,
        tokenizer=tokenizer, unet=unet, scheduler=scheduler, feature_extractor=feature_extractor,
        safety_checker=None)
    pipeline.scheduler = LCMScheduler.from_config(pipeline.scheduler.config, timestep_spacing='trailing')
    pipeline.set_turbo(True)
    pipeline.set_progress_bar_config(disable=True)
    adapter = Multiview_Diffusion_Net.__new__(Multiview_Diffusion_Net)
    adapter.device, adapter.view_size, adapter.pipeline = 'cuda', 512, pipeline
    return adapter
