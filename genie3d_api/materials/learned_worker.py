"""Real upstream MaterialSeg3D SAMvit inference in its separate pinned runtime.

The model lives only in this owned child. Parent hardware admission must already
be held and shape/paint owners released before dispatch; process exit releases
all model tensors. No downloads or guessed checkpoint architecture here.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import time


def sha256(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        while chunk := stream.read(8 * 1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def infer_reference(*, weights_root, category, input_path, output_path,
                    log, check_cancel, progress=lambda _v: None, **_):
    import cv2
    import numpy as np
    import torch
    from mmengine import Config
    from mmseg.apis import init_model, inference_model

    started = time.monotonic()
    root = Path(weights_root).resolve()
    if category not in ('car', 'furniture', 'building', 'instrument', 'plant'):
        raise ValueError('Unsupported upstream material category')
    artifacts = json.loads((root / 'artifacts.json').read_text())
    source_receipt = json.loads((root / 'source/receipt.json').read_text())
    checkpoint = root / 'work_dir' / category / 'ckpt.pth'
    config_path = checkpoint.with_name(f'3D_texture_{category}.py')
    for path in (checkpoint, config_path):
        record = next(item for item in artifacts['files'] if item['file'].replace('\\', '/') == path.relative_to(root).as_posix())
        if sha256(path) != record['sha256']:
            raise ValueError('MaterialSeg3D artifact hash mismatch')
    source = root / 'source/SAM.py'
    expected_source = next(item['sha256'] for item in source_receipt if item['file'] == 'SAM.py')
    if sha256(source) != expected_source:
        raise ValueError('MaterialSeg3D backbone hash mismatch')
    check_cancel()
    if not torch.cuda.is_available():
        raise RuntimeError('The qualified material runtime needs a CUDA GPU')
    torch.set_num_threads(2)
    torch.set_num_interop_threads(1)
    torch.manual_seed(42)
    np.random.seed(42)
    torch.backends.cudnn.benchmark = False
    torch.backends.cudnn.deterministic = True
    torch.use_deterministic_algorithms(True)
    torch.cuda.reset_peak_memory_stats()
    name = 'mmseg.models.backbones.genie_material_sam'
    spec = importlib.util.spec_from_file_location(name, source)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    cfg = Config.fromfile(config_path)
    cfg.model.pretrained = None
    cfg.model.backbone.pretrained = None
    cfg.test_pipeline = [stage for stage in cfg.test_pipeline if stage['type'] != 'LoadAnnotations']
    log(f'[MaterialSeg3D] Loading verified {category} SAMvit checkpoint (trained inference).')
    progress(0.1)
    model = init_model(cfg, checkpoint=None, device='cpu')
    # This is the authors' hashed release, never an arbitrary uploaded pickle.
    checkpoint_data = torch.load(checkpoint, map_location='cpu', weights_only=False)
    model.load_state_dict(checkpoint_data['state_dict'], strict=True)
    metadata = checkpoint_data['meta']['dataset_meta']
    classes = list(metadata['classes'])
    from .learned_runtime import RAW_CLASSES
    if tuple(classes) != RAW_CLASSES:
        raise ValueError('Unexpected trained material class schema')
    model.dataset_meta = metadata
    del checkpoint_data
    model.to('cuda').eval()
    def block_done(_module, _args, _out):
        check_cancel()
    hooks = [block.register_forward_hook(block_done) for block in model.backbone.blocks]
    progress(0.3)
    log('[MaterialSeg3D] Predicting 20 trained material classes at native 1024 input resolution.')
    image = cv2.imread(str(input_path), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError('Reference image could not be decoded')
    with torch.inference_mode():
        result = inference_model(model, image)
    for hook in hooks:
        hook.remove()
    check_cancel()
    labels = result.pred_sem_seg.data.squeeze(0).cpu().numpy().astype(np.uint8)
    confidence = result.seg_logits.data.softmax(dim=0).amax(dim=0).cpu().numpy().astype(np.float16)
    np.savez_compressed(output_path, labels=labels, confidence=confidence)
    report = {'execution_mode': 'materialseg3d_trained_mmsseg', 'category': category,
              'classes': classes, 'checkpoint_sha256': sha256(checkpoint),
              'source_revision': artifacts['source_revision'], 'seed': 42,
              'torch': torch.__version__, 'native_resolution': 1024,
              'cuda_peak_allocated': torch.cuda.max_memory_allocated(),
              'elapsed_seconds': round(time.monotonic() - started, 3)}
    progress(1)
    log(f"[MaterialSeg3D] Learned prediction complete in {report['elapsed_seconds']:.1f}s.")
    return report
