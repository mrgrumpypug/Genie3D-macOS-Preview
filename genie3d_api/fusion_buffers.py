"""Lossless disk buffers for reconstruction geometry.

These are working buffers, not a trusted completed-stage resume manifest.
The sequence owns paths only; callers own and release each loaded mesh.
"""
from collections.abc import Sequence
from pathlib import Path
import os
import numpy as np
import trimesh


def save_geometry(path, mesh):
    path = Path(path)
    if path.exists():
        raise FileExistsError(f'Geometry buffer already exists: {path.name}')
    pending = path.with_suffix(path.suffix + '.tmp')
    arrays = dict(vertices=np.asarray(mesh.vertices), faces=np.asarray(mesh.faces))
    if mesh.visual.kind in ('vertex', 'face'):
        arrays[mesh.visual.kind + '_colors'] = np.asarray(
            getattr(mesh.visual, mesh.visual.kind + '_colors'))
    elif mesh.visual.kind == 'texture':
        # GLB preserves material/UV data; exact geometry remains in the NPZ.
        visual_path = path.with_suffix('.visual.glb')
        visual_pending = visual_path.with_suffix('.tmp')
        visual_pending.write_bytes(mesh.export(file_type='glb'))
        os.replace(visual_pending, visual_path)
        arrays['textured'] = np.asarray(True)
        if mesh.visual.uv is not None:
            arrays['uv'] = np.asarray(mesh.visual.uv)
    with pending.open('wb') as stream:
        np.savez(stream, **arrays)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(pending, path)
    return path


def load_geometry(path):
    with np.load(path, allow_pickle=False) as data:
        mesh = trimesh.Trimesh(vertices=data['vertices'], faces=data['faces'],
            process=False, **{k: data[k] for k in ('vertex_colors', 'face_colors') if k in data})
        if 'textured' in data:
            visual_mesh = trimesh.load(Path(path).with_suffix('.visual.glb'), force='mesh', process=False)
            if len(visual_mesh.vertices) != len(mesh.vertices) or not np.array_equal(visual_mesh.faces, mesh.faces):
                raise ValueError('Visual buffer topology differs from geometry')
            mesh.visual = visual_mesh.visual.copy()
            if 'uv' in data:
                mesh.visual.uv = data['uv']
        return mesh


class DiskMeshes(Sequence):
    def __init__(self, paths):
        self.paths = tuple(Path(path) for path in paths)

    def __len__(self):
        return len(self.paths)

    def __getitem__(self, index):
        if isinstance(index, slice):
            return DiskMeshes(self.paths[index])
        return load_geometry(self.paths[index])
