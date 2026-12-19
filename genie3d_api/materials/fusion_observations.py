"""Reuse saved Fusion cameras with explicit canonical/crop transforms."""
import json
from pathlib import Path
import numpy as np
from PIL import Image

from .observations import MaterialCamera


def fusion_source_state(mesh, output_root, source_job):
    """Reuse cameras only for the exact saved triangle surface, never a sculpted copy."""
    import re
    import trimesh
    from .reconstruction import load_surface, surface_hash
    if not re.fullmatch(r'[a-fA-F0-9-]{8,36}', source_job):
        raise ValueError('Invalid Fusion source identity')
    root = Path(output_root).resolve()
    state_path = root / f'{source_job}.reconstruction' / 'state.json'
    if not state_path.is_file():
        raise ValueError('Saved Fusion cameras are unavailable; choose a reference image')
    state = json.loads(state_path.read_text(encoding='utf-8'))
    if state.get('status') != 'complete':
        raise ValueError('Fusion geometry is not complete')
    checkpoint = root / f'{source_job}-materials' / 'before-materials.glb'
    if not checkpoint.is_file():
        checkpoint = root / f'{source_job}.reconstruction' / 'result.glb'
    original = load_surface(trimesh.load(checkpoint, process=False))
    if surface_hash(mesh) != surface_hash(original):
        raise ValueError('Surface changed since Fusion; choose a reference image and check alignment')
    return state_path


def prepare_fusion_observations(state_path, destination):
    import cv2
    state_path, destination = Path(state_path).resolve(), Path(destination)
    state = json.loads(state_path.read_text(encoding='utf-8'))
    transform = np.asarray(state['canonical_transform'], float)
    if transform.shape != (4, 4) or not np.isfinite(transform).all():
        raise ValueError('Saved canonical mesh transform is missing or invalid')
    inverse = np.linalg.inv(transform)
    destination.mkdir(parents=True, exist_ok=True)
    result = []
    with np.load(state_path.parent / 'evidence.npz', allow_pickle=False) as data:
        extrinsics, intrinsics, masks = data['extrinsics'], data['intrinsics'], data['masks']
        pixel = data['pixel_transforms'] if 'pixel_transforms' in data else None
        if pixel is None or len(state['sources']) != len(extrinsics):
            raise ValueError('Saved source-to-camera pixel correspondence is incomplete')
        depth = data['depth']
        for index, source in enumerate(state['sources']):
            image_path = (state_path.parent / source['image']).resolve()
            if not image_path.is_relative_to(state_path.parent):
                raise ValueError('Invalid saved photographic source path')
            with Image.open(image_path) as image:
                rgba = np.asarray(image.convert('RGBA'))
            height, width = masks[index].shape
            rgba = cv2.warpPerspective(rgba, pixel[index], (width, height), flags=cv2.INTER_LINEAR)
            rgba[..., 3] = np.where(masks[index], rgba[..., 3], 0)
            e = np.eye(4)
            e[:3] = extrinsics[index][:3]
            camera = MaterialCamera(intrinsics[index], e @ inverse, width, height,
                str(source['id']), 'fusion_calibrated').validate()
            path = destination / f'observed-{index}.png'
            Image.fromarray(rgba).save(path)
            depth_path = destination / f'observed-{index}-depth.npy'
            np.save(depth_path, depth[index], allow_pickle=False)
            result.append({'image': str(path.resolve()), 'camera': camera.to_dict(), 'depth': str(depth_path.resolve())})
    return result
