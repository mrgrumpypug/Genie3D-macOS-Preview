"""Reference-driven PBR reconstruction, portable regions and material-only revisions."""
from __future__ import annotations

import base64
import hashlib
import io
import json
from pathlib import Path
import sys
import time

import numpy as np
from PIL import Image
import trimesh

from .observations import MaterialCamera, fit_reference_camera, look_at_camera, render_preview
from .reconstruction_bake import SurfaceObservation, bake, render_proposal
from .topology_rebuilder import (
    SEMANTIC_MATERIAL_CATALOG,
    classify_region_material,
    extract_clean_reference_color,
    parse_semantic_material_class,
    propagate_reference_regions_across_topology,
    rebuild_mesh_topology_by_materials,
    resolve_semantic_material_class,
    synthesize_region_clean_appearance,
)

VERSION = 1
METADATA_KEY = 'genie_material_reconstruction'


def png_data(array):
    stream = io.BytesIO()
    Image.fromarray(array).save(stream, format='PNG')
    return base64.b64encode(stream.getvalue()).decode('ascii')


def decode_png(value):
    raw = base64.b64decode(value, validate=True)
    if len(raw) > 48*1024**2:
        raise ValueError('Material mask exceeds the portable asset limit')
    with Image.open(io.BytesIO(raw)) as image:
        if image.width*image.height > 4096**2:
            raise ValueError('Material mask dimensions exceed the supported limit')
        return np.asarray(image).copy()


def load_surface(value):
    if isinstance(value, trimesh.Scene):
        if not value.geometry:
            raise ValueError('Empty material source scene')
        # Scene.dump()/to_mesh() copy without the normal cache. UV seams then
        # become shading seams on every inspect/revision/reopen. Preserve normals
        # explicitly while baking each instance transform into the same surface.
        parts = []
        incoming = {target: (parent, data.get('metadata', {}))
                    for (parent, target), data in value.graph.transforms.edge_data.items()}
        for node in value.graph.nodes_geometry:
            transform, name = value.graph[node]
            if not isinstance(value.geometry[name], trimesh.Trimesh):
                continue
            part = value.geometry[name].copy(include_cache=True)
            # Three.js serializes mesh userData to node extras; trimesh imports
            # those into the transform graph rather than geometry.metadata.
            chain, cursor = [], node
            while cursor in incoming:
                cursor, extras = incoming[cursor]
                chain.append(extras)
            for extras in reversed(chain):
                part.metadata.update(extras)
            normals = np.asarray(part.vertex_normals).copy()
            part.apply_transform(transform)
            part.vertex_normals = trimesh.util.unitize(normals @ np.linalg.inv(transform[:3, :3]))
            parts.append(part)
        if not parts:
            raise ValueError('Empty material source surface')
        mesh = parts[0] if len(parts) == 1 else trimesh.util.concatenate(parts)
        if len(value.geometry) == 1:
            mesh.metadata.update(next(iter(value.geometry.values())).metadata)
        return mesh
    # Recomputing normals after UV seam duplication creates visible chart-edge
    # shading. Preserve the supplied smooth/hard normals through material edits.
    return value.copy(include_cache=True)


def prepare_reference(path, directory, *, log=lambda _m: None, check_cancel=lambda: None):
    """Keep a supplied mask, or extract an opaque photograph without changing its frame."""
    path = Path(path).resolve()
    rgba = np.asarray(Image.open(path).convert('RGBA'))
    if np.mean(rgba[..., 3] > 127) <= .98:
        return path, rgba, {'foreground': 'supplied_alpha'}
    from genie3d_api.isolated_worker import run_isolated
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    destination = directory / 'foreground.png'
    report = run_isolated('genie3d_api.materials.reconstruction_worker:prepare_reference',
        kwargs={'image_path': str(path), 'output_path': str(destination.resolve())},
        work_dir=directory / 'foreground-worker', timeout_s=180, log=log, check_cancel=check_cancel)
    prepared = np.asarray(Image.open(destination).convert('RGBA'))
    if prepared.shape != rgba.shape or not np.any(prepared[..., 3] > 127):
        raise ValueError('Reference foreground extraction failed')
    return destination.resolve(), prepared, report


def surface_hash(mesh):
    h = hashlib.sha256()
    # Face-corner positions ignore UV seam duplication while preserving triangles.
    for offset in range(0, len(mesh.faces), 65536):
        h.update(np.asarray(mesh.vertices[mesh.faces[offset:offset+65536]], dtype='<f4').tobytes())
    return h.hexdigest()


def recover_checkpoint_normals(mesh, checkpoint):
    """Recover smooth normals from a proven identical pre-material surface.

    Legacy slot splitting can reorder faces and duplicate vertices. Never apply
    an old checkpoint to a sculpted/different surface or ambiguous hard normals.
    """
    from scipy.spatial import cKDTree
    original = load_surface(trimesh.load(checkpoint, process=False))
    if len(original.faces) != len(mesh.faces) or len(np.unique(original.vertices, axis=0)) != len(original.vertices):
        return False
    distance, mapping = cKDTree(original.vertices).query(mesh.vertices)
    if np.max(distance) > max(float(np.max(original.extents)), 1)*1e-7:
        return False
    left = np.sort(np.asarray(original.faces), axis=1)
    right = np.sort(mapping[np.asarray(mesh.faces)], axis=1)
    left = left[np.lexsort((left[:, 2], left[:, 1], left[:, 0]))]
    right = right[np.lexsort((right[:, 2], right[:, 1], right[:, 0]))]
    if not np.array_equal(left, right):
        return False
    mesh.vertex_normals = np.asarray(original.vertex_normals)[mapping]
    return True


def appearance_regions(albedo, alpha, sam_masks=None, *, orm=None):
    """Independent appearance regions; color is never averaged by substance class."""
    import cv2
    foreground = alpha > 127
    if not foreground.any():
        raise ValueError('Empty reference foreground')
    lab = cv2.cvtColor(albedo, cv2.COLOR_RGB2LAB)
    samples = lab[foreground].astype(np.float32)
    # Bounded deterministic palette estimation; connected components retain small
    # spatial markings even when another region has exactly the same color.
    cv2.setRNGSeed(42)
    k = min(10, max(2, len(np.unique(samples[::max(1, len(samples)//4096)], axis=0))//32))
    _, _, centers = cv2.kmeans(samples[::max(1, len(samples)//20000)], k, None,
        (cv2.TERM_CRITERIA_EPS+cv2.TERM_CRITERIA_MAX_ITER, 30, .2), 1, cv2.KMEANS_PP_CENTERS)
    palette = np.zeros(foreground.shape, np.int32)
    assignment = np.empty(len(samples), np.int32)
    for offset in range(0, len(samples), 32768):
        chunk = samples[offset:offset+32768]
        assignment[offset:offset+len(chunk)] = np.argmin(((chunk[:, None]-centers[None])**2).sum(axis=2), axis=1)+1
    palette[foreground] = assignment
    if sam_masks is not None:
        partition = np.zeros_like(palette)
        masks = sorted((mask.astype(bool) & foreground for mask in sam_masks), key=lambda mask: -int(mask.sum()))
        for index, mask in enumerate(masks, 1):
            if mask.sum() >= 16:
                partition[mask] = index
        palette = palette + partition*(k+1)
    labels = np.zeros(foreground.shape, np.uint16)
    regions = []
    next_id = 1
    for value in np.unique(palette[foreground]):
        count, components, stats, _ = cv2.connectedComponentsWithStats(((palette == value)&foreground).astype(np.uint8))
        for component in range(1, count):
            if stats[component, cv2.CC_STAT_AREA] < 4:
                continue
            mask = components == component
            labels[mask] = next_id
            rgb = np.median(albedo[mask], axis=0).astype(int).tolist()
            classification = classify_region_material(
                albedo, mask, orm=orm, origin='reference', region_index=next_id
            )
            regions.append({
                'id': next_id,
                'name': f'Surface {next_id}',
                'base_color': rgb,
                'clean_color': classification['clean_color'],
                'material_class': classification['material_class'],
                'material_label': classification['material_label'],
                'opacity': classification['opacity'],
                'relief': classification['default_relief'],
                'roughness': classification['default_roughness'],
                'metallic': classification['default_metallic'],
                'origin': 'reference',
                'pixel_count': int(mask.sum()),
                'overrides': {},
            })
            next_id += 1
            if next_id >= 65535:
                raise ValueError('Too many appearance regions')
    return labels, regions


def _attach(mesh, albedo, orm, normal_map=None, regions=None, region_atlas=None):
    has_transparency = False
    alpha_channel = None
    if regions:
        for region in regions:
            overrides = region.get('overrides') or {}
            op = float(overrides.get('opacity', region.get('opacity', 1.0)))
            if op < 0.99:
                if region_atlas is None:
                    has_transparency = True
                    break
                selected = region_atlas == region['id']
                if np.any(selected):
                    if alpha_channel is None:
                        alpha_channel = np.full(albedo.shape[:2], 255, dtype=np.uint8)
                    alpha_channel[selected] = int(np.clip(round(op * 255.0), 0, 255))
                    has_transparency = True

    if has_transparency:
        if alpha_channel is None:
            min_op = min(
                float((r.get('overrides') or {}).get('opacity', r.get('opacity', 1.0)))
                for r in regions
            )
            alpha_channel = np.full(albedo.shape[:2], int(np.clip(round(min_op * 255.0), 0, 255)), dtype=np.uint8)
        base_image = Image.fromarray(np.dstack([albedo[..., :3], alpha_channel]))
    else:
        base_image = Image.fromarray(albedo[..., :3])

    pbr_kwargs = {
        'name': 'Reconstructed_Surface',
        'baseColorTexture': base_image,
        'baseColorFactor': [255, 255, 255, 255],
        'metallicRoughnessTexture': Image.fromarray(orm),
        'metallicFactor': 1.,
        'roughnessFactor': 1.,
    }
    if has_transparency:
        pbr_kwargs['alphaMode'] = 'BLEND'
    if normal_map is not None:
        pbr_kwargs['normalTexture'] = Image.fromarray(normal_map)

    mesh.visual = trimesh.visual.TextureVisuals(
        uv=np.asarray(mesh.visual.uv),
        material=trimesh.visual.material.PBRMaterial(**pbr_kwargs),
    )
    return mesh


def reconstruct(mesh_or_scene, reference_path, work_dir, *, camera=None, atlas_size=0,
                log=lambda _m: None, check_cancel=lambda: None, progress=lambda _v: None,
                prepared_proposal=None, calibrated_sources=None,
                clean_semantic_materials: bool = True, rebuild_topology: bool = True):
    from genie3d_api.isolated_worker import run_isolated
    from .supermat_runtime import estimate, inspect_installation, wait_for_resources
    started = time.monotonic()
    root = Path(work_dir).resolve()
    root.mkdir(parents=True, exist_ok=True)
    mesh = load_surface(mesh_or_scene)
    original_hash = surface_hash(mesh)
    original_normals = np.asarray(mesh.vertex_normals)[mesh.faces].copy()
    supplied_check = check_cancel
    def guarded_check():
        import psutil
        supplied_check()
    check_cancel = guarded_check
    camera_refinement = None
    if calibrated_sources:
        reference_path = calibrated_sources[0]['image']
        camera = calibrated_sources[0]['camera']
    reference_path = Path(reference_path).resolve()
    if calibrated_sources:
        rgba = np.asarray(Image.open(reference_path).convert('RGBA'))
        input_preparation = {'foreground': 'calibrated_masks'}
    else:
        reference_path, rgba, input_preparation = prepare_reference(reference_path, root,
            log=log, check_cancel=check_cancel)
    automatic_size = atlas_size == 0
    atlas_size, plan = wait_for_resources(face_count=len(mesh.faces), atlas_size=atlas_size,
        log=log, check_cancel=check_cancel)
    if automatic_size:
        log(f'[Materials] Automatic atlas: {atlas_size} px from surface density and live memory budgets.')
    progress(.03)
    if calibrated_sources:
        from .camera_refinement import refine_fusion_sources
        calibrated_sources, camera_refinement = refine_fusion_sources(mesh, calibrated_sources,
            log=log, check_cancel=check_cancel)
        (root / 'photographic-cameras.json').write_text(json.dumps({
            'refinement': camera_refinement,
            'cameras': [source['camera'] for source in calibrated_sources]}, indent=2))
        camera = calibrated_sources[0]['camera']
    if camera is None:
        log('[Materials] Fitting reference camera before any surface transfer.')
        camera, alignment = fit_reference_camera(mesh, rgba, log=log, check_cancel=check_cancel)
        if not alignment['accepted']:
            (root / 'camera-proposal.json').write_text(json.dumps(camera.to_dict(), indent=2))
            Image.fromarray(render_preview(mesh, camera)).save(root / 'alignment-proposal.png')
            raise ValueError(f"Reference camera needs correction (silhouette IoU {alignment['silhouette_iou']:.3f})")
    else:
        camera = MaterialCamera.from_dict(camera) if isinstance(camera, dict) else camera.validate()
        if (camera.width, camera.height) != (rgba.shape[1], rgba.shape[0]):
            raise ValueError('Supplied camera does not match the reference dimensions')
        alignment = {'provenance': camera.provenance, 'interior_alignment': 'supplied'}
    (root / 'camera.json').write_text(json.dumps(camera.to_dict(), indent=2))
    Image.fromarray(render_preview(mesh, camera)).save(root / 'alignment.png')
    progress(.12)
    check_cancel()
    # Estimate visible materials first. Its albedo is the illumination-free
    # condition for unseen-side generation, avoiding a second delight model.
    observed_paths = [Path(source['image']) for source in calibrated_sources] if calibrated_sources else [reference_path]
    reference_inference = estimate(observed_paths, root / 'reference-estimate', log=log, check_cancel=check_cancel)
    clean = Image.open(root / 'reference-estimate/0/albedo.png').resize((rgba.shape[1], rgba.shape[0]), Image.Resampling.LANCZOS).convert('RGBA')
    clean.putalpha(Image.fromarray(rgba[..., 3]))
    clean.save(root / 'condition-albedo.png')
    # Always regenerate hidden-side appearance from clean geometry, never from
    # the user's defective atlas. Native paint is a proposal, not an observation.
    bare = mesh.copy()
    bare.visual = trimesh.visual.ColorVisuals(mesh=bare)
    bare.export(root / 'geometry.glb')
    log('[Materials] Generating geometry-conditioned proposals for unseen surfaces.')
    if prepared_proposal is None:
        proposal_receipt = run_isolated('genie3d_api.materials.reconstruction_worker:paint_proposal',
            kwargs={'mesh_path': str(root / 'geometry.glb'), 'reference_path': str(root / 'condition-albedo.png'),
                    'output_path': str(root / 'proposal.glb'), 'texture_size': atlas_size,
                    'uv_path': str(root / 'uv-checkpoint.npz')},
            work_dir=root / 'paint-worker', python_executable=sys.executable,
            timeout_s=900, log=log, check_cancel=check_cancel, cuda_device=plan['device'])
    else:
        # Explicit diagnostic replay only; HTTP clients cannot supply paths.
        import shutil
        shutil.copyfile(prepared_proposal, root / 'proposal.glb')
        proposal_receipt = {'kind': 'explicit_saved_proposal_replay',
                            'sha256': hashlib.sha256((root / 'proposal.glb').read_bytes()).hexdigest()}
    proposed = trimesh.load(root / 'proposal.glb', force='mesh', process=False)
    if surface_hash(proposed) != original_hash:
        raise ValueError('Generated proposal did not preserve the original triangles')
    smooth_normals = np.tile([0., 0., 1.], (len(proposed.vertices), 1))
    smooth_normals[np.asarray(proposed.faces).ravel()] = original_normals.reshape(-1, 3)
    proposed.vertex_normals = smooth_normals
    # Use the proposal's seam mapping once; no second dense UV unwrap is needed.
    mesh = proposed.copy(include_cache=True)
    center, extent = mesh.bounds.mean(axis=0), float(max(mesh.extents))
    view_images, cameras, alphas = [reference_path], [camera], [rgba[..., 3]]
    for index, (az, el) in enumerate(((0, 0), (90, 0), (180, 0), (-90, 0), (0, 80), (0, -80))):
        check_cancel()
        az, el = np.deg2rad([az, el])
        c = center+extent*2.6*np.array([np.sin(az)*np.cos(el), np.sin(el), np.cos(az)*np.cos(el)])
        view_camera = look_at_camera(c, center, 512, 512, source_id=f'generated-{index}')
        view = render_proposal(proposed, view_camera)
        path = root / f'generated-{index}.png'
        Image.fromarray(view).save(path)
        view_images.append(path)
        cameras.append(view_camera)
        alphas.append(view[..., 3])
    progress(.42)
    inference = estimate(view_images[1:], root / 'estimates', log=log, check_cancel=check_cancel)
    inference['reference'] = reference_inference
    observations = []
    for index, (cam, alpha) in enumerate(zip(cameras, alphas)):
        size = (cam.width, cam.height)
        directory = root / 'reference-estimate/0' if index == 0 else root / 'estimates' / str(index-1)
        albedo = np.asarray(Image.open(directory / 'albedo.png').resize(size, Image.Resampling.LANCZOS))
        orm = np.asarray(Image.open(directory / 'orm.png').resize(size, Image.Resampling.BILINEAR))
        observations.append(SurfaceObservation(cam, albedo, orm, alpha, observed=index == 0))
    if calibrated_sources:
        observations[0].source_depth = np.load(calibrated_sources[0]['depth'], allow_pickle=False)
        for index, source in enumerate(calibrated_sources[1:], 1):
            cam = MaterialCamera.from_dict(source['camera'])
            image = np.asarray(Image.open(source['image']).convert('RGBA'))
            directory = root / 'reference-estimate' / str(index)
            size = (cam.width, cam.height)
            observations.append(SurfaceObservation(cam,
                np.asarray(Image.open(directory / 'albedo.png').resize(size, Image.Resampling.LANCZOS)),
                np.asarray(Image.open(directory / 'orm.png').resize(size, Image.Resampling.BILINEAR)),
                image[..., 3], observed=True, source_depth=np.load(source['depth'], allow_pickle=False)))
    progress(.65)
    sam_masks = None
    runtime = inspect_installation()
    try:
        sam_report = run_isolated('genie3d_api.materials.reconstruction_worker:region_mask',
            kwargs={'image_path': str(reference_path), 'output_path': str(root / 'sam-regions.npz')},
            work_dir=root / 'region-worker', python_executable=runtime['python_absolute'],
            timeout_s=180, log=log, check_cancel=check_cancel, cuda_device=plan['device'])
        with np.load(root / 'sam-regions.npz', allow_pickle=False) as data:
            sam_masks = data['masks'].copy()
    except Exception as error:
        check_cancel()
        log(f'[Materials] SAM2 region proposals unavailable: {error}; retaining appearance-boundary regions.')
        sam_report = {'backend': 'appearance_boundaries', 'sam_error': str(error)}
    reference_regions, regions = appearance_regions(
        observations[0].albedo, rgba[..., 3], sam_masks, orm=observations[0].orm
    )
    albedo, orm, coverage, occupied, bake_report = bake(mesh, np.asarray(mesh.visual.uv), observations,
        atlas_size, chunk_size=plan['sample_chunk'], log=log, check_cancel=check_cancel,
        generated_fallback=np.asarray(proposed.visual.material.baseColorTexture.convert('RGB').resize(
            (atlas_size, atlas_size), Image.Resampling.LANCZOS)))
    # Bake categorical reference region IDs with the exact same visibility tests.
    # IDs are not colors: encode labels separately via a nearest sample pass.
    region_atlas = project_region_ids(mesh, np.asarray(mesh.visual.uv), camera, reference_regions,
                                     coverage, atlas_size, check_cancel=check_cancel)
    inferred = coverage == 1
    additional_observed = (coverage == 2)&(region_atlas == 0)
    if additional_observed.any():
        region_id = max((region['id'] for region in regions), default=0)+1
        region_atlas[additional_observed] = region_id
        cls_add = classify_region_material(albedo, additional_observed, orm=orm, origin='reference', region_index=region_id)
        regions.append({
            'id': region_id,
            'name': 'Additional observed surfaces',
            'base_color': np.median(albedo[additional_observed], axis=0).astype(int).tolist(),
            'clean_color': cls_add['clean_color'],
            'material_class': cls_add['material_class'],
            'material_label': cls_add['material_label'],
            'opacity': cls_add['opacity'],
            'relief': cls_add['default_relief'],
            'roughness': cls_add['default_roughness'],
            'metallic': cls_add['default_metallic'],
            'origin': 'reference',
            'pixel_count': int(additional_observed.sum()),
            'overrides': {},
        })
    if inferred.any():
        region_id = max((region['id'] for region in regions), default=0)+1
        region_atlas[inferred] = region_id
        cls_inf = classify_region_material(albedo, inferred, orm=orm, origin='inferred', region_index=region_id)
        regions.append({
            'id': region_id,
            'name': 'Generated surfaces',
            'base_color': np.median(albedo[inferred], axis=0).astype(int).tolist(),
            'clean_color': cls_inf['clean_color'],
            'material_class': cls_inf['material_class'],
            'material_label': cls_inf['material_label'],
            'opacity': cls_inf['opacity'],
            'relief': cls_inf['default_relief'],
            'roughness': cls_inf['default_roughness'],
            'metallic': cls_inf['default_metallic'],
            'origin': 'inferred',
            'pixel_count': int(inferred.sum()),
            'overrides': {},
        })

    normal_map = None
    if clean_semantic_materials:
        log('[Materials] Classifying semantic materials…')
        region_atlas = propagate_reference_regions_across_topology(
            mesh, np.asarray(mesh.visual.uv), region_atlas, coverage, regions
        )
        normal_map = np.full((atlas_size, atlas_size, 3), [128, 128, 255], dtype=np.uint8)
        for region in regions:
            selected_region = region_atlas == region['id']
            region['pixel_count'] = int(selected_region.sum())
            if not selected_region.any():
                continue
            if region.get('material_class', 'unclassified') == 'unclassified':
                cls_info = classify_region_material(
                    albedo, selected_region, orm=orm,
                    origin=region.get('origin', 'reference'), region_index=region['id']
                )
                region['material_class'] = cls_info['material_class']
                region['material_label'] = cls_info['material_label']
                region['opacity'] = cls_info['opacity']
                region['relief'] = cls_info['default_relief']
                region.setdefault('clean_color', cls_info['clean_color'])
            cls_name = resolve_semantic_material_class(region.get('material_class'))
            spec = SEMANTIC_MATERIAL_CATALOG[cls_name]
            region['material_class'] = cls_name
            region['material_label'] = spec['label']
            region.setdefault('opacity', float(spec['opacity']))
            region.setdefault('relief', float(spec['default_relief']))
            target_rgb = region.get('clean_color') or extract_clean_reference_color(albedo[selected_region])
            target_rgb = [int(c) for c in target_rgb]
            synthesize_region_clean_appearance(
                albedo, orm, selected_region, cls_name, target_rgb,
                roughness=spec['roughness'], metallic=spec['metallic'], normal_map=normal_map,
            )
            region['clean_color'] = target_rgb
            region['base_color'] = target_rgb
            region['roughness'] = float(np.median(orm[selected_region, 1]) / 255)
            region['metallic'] = float(np.median(orm[selected_region, 2]) / 255)
    else:
        for region in regions:
            selected_region = region_atlas == region['id']
            if selected_region.any():
                region['roughness'] = float(np.median(orm[selected_region, 1])/255)
                region['metallic'] = float(np.median(orm[selected_region, 2])/255)

    pre_rebuild_hash = original_hash
    topology_rebuilt = False
    if rebuild_topology and 'genie_surface' not in mesh.metadata:
        log('[Materials] Rebuilding 3D material topology…')
        mesh = rebuild_mesh_topology_by_materials(mesh, np.asarray(mesh.visual.uv), region_atlas, regions)
        original_hash = surface_hash(mesh)
        topology_rebuilt = True

    progress(.9)
    images = {'reference': png_data(rgba), 'reference_regions': png_data(reference_regions),
              'region_atlas': png_data(region_atlas), 'coverage': png_data(coverage),
              'base_albedo': png_data(albedo), 'base_orm': png_data(orm)}
    if normal_map is not None:
        images['base_normal'] = png_data(normal_map)
    images['base_region_atlas'] = images['region_atlas']
    topology_state = {
        str(r['id']): {
            'class': resolve_semantic_material_class(r.get('material_class')),
            'relief': float(r.get('relief', SEMANTIC_MATERIAL_CATALOG[resolve_semantic_material_class(r.get('material_class'))]['default_relief'])),
        }
        for r in regions
    } if topology_rebuilt else {}
    metadata = {'version': VERSION, 'surface_sha256': original_hash, 'camera': camera.to_dict(),
                'alignment': alignment, 'regions': regions, 'images': images,
                'photographic_camera_refinement': camera_refinement,
                'coverage': bake_report, 'revision': 0, 'quality': 'proposal_needs_review',
                'backend': 'supermat', 'atlas_size': atlas_size,
                'topology_rebuilt': topology_rebuilt,
                'pre_rebuild_surface_sha256': pre_rebuild_hash,
                'topology_state': topology_state}
    mesh = _attach(mesh, albedo, orm, normal_map=normal_map, regions=regions, region_atlas=region_atlas)
    mesh.metadata[METADATA_KEY] = metadata
    for name, array in (('albedo', albedo), ('orm', orm), ('coverage', coverage), ('region-atlas', region_atlas)):
        Image.fromarray(array).save(root / f'{name}.png')
    if normal_map is not None:
        Image.fromarray(normal_map).save(root / 'normal.png')
    Image.fromarray(render_preview(mesh, camera, albedo, np.asarray(mesh.visual.uv))).save(root / 'reference-render.png')
    report = {'version': VERSION, 'backend': 'supermat', 'alignment': alignment,
              'photographic_camera_refinement': camera_refinement,
              'input_preparation': input_preparation,
              'coverage': bake_report, 'regions': len(regions), 'inference': inference,
              'proposal': proposal_receipt, 'segmentation': sam_report,
              'surface_preserved': surface_hash(mesh) == pre_rebuild_hash,
              'topology_rebuilt': topology_rebuilt,
              'pre_rebuild_surface_sha256': pre_rebuild_hash,
              'quality': 'proposal_needs_review', 'elapsed_seconds': time.monotonic()-started}
    (root / 'reconstruction.json').write_text(json.dumps(report, indent=2))
    progress(1.)
    return mesh, report


def project_region_ids(mesh, uv, camera, labels, coverage, resolution, *, check_cancel=lambda: None):
    from .observations import _raster, render_buffers
    depth, _, _ = render_buffers(mesh, camera)
    # Coverage==2 already passed the alpha/depth/signed-facing checks in bake().
    _, ids, bary = _raster(np.column_stack([uv[:, 0]*(resolution-1), (1-uv[:, 1])*(resolution-1)]),
        np.ones(len(uv)), np.asarray(mesh.faces), resolution, resolution)
    output = np.zeros((resolution, resolution), np.uint16)
    selected = np.flatnonzero((coverage == 2)&(ids >= 0))
    for offset in range(0, len(selected), 32768):
        check_cancel()
        subset = selected[offset:offset+32768]
        points = (mesh.vertices[mesh.faces[ids.ravel()[subset]]]*bary.reshape(-1, 3)[subset, :, None]).sum(axis=1)
        pixel, z = camera.project(points)
        x, y = np.rint(pixel).astype(int).T
        good = (x >= 0)&(y >= 0)&(x < camera.width)&(y < camera.height)
        chosen = np.flatnonzero(good)
        direction = camera.center-points[chosen]
        direction /= np.maximum(np.linalg.norm(direction, axis=1, keepdims=True), 1e-8)
        facing = np.einsum('ij,ij->i', mesh.face_normals[ids.ravel()[subset[chosen]]], direction) > .08
        tolerance = z[chosen]*.003+np.max(mesh.extents)/max(camera.width, camera.height)
        valid = facing & (np.abs(z[chosen]-depth[y[chosen], x[chosen]]) <= tolerance)
        chosen = chosen[valid]
        output.ravel()[subset[chosen]] = labels[y[chosen], x[chosen]]
    return output


def portable_metadata(mesh):
    metadata = mesh.metadata.get(METADATA_KEY)
    if not isinstance(metadata, dict) or metadata.get('version') != VERSION:
        raise ValueError('This asset has no editable material reconstruction')
    if metadata.get('surface_sha256') != surface_hash(mesh):
        raise ValueError('Surface changed since reconstruction; rebuild the region correspondence')
    return metadata


def paint_surface_regions(mesh, atlas, strokes):
    """Geodesic face-neighborhood strokes, evaluated at texels rather than whole faces."""
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import dijkstra
    from .observations import _raster
    if len(strokes) > 256:
        raise ValueError('Too many surface strokes in one revision')
    resolution = atlas.shape[0]
    uv = np.asarray(mesh.visual.uv)
    _, ids, bary = _raster(np.column_stack([uv[:, 0]*(resolution-1), (1-uv[:, 1])*(resolution-1)]),
        np.ones(len(uv)), np.asarray(mesh.faces), resolution, resolution)
    welded, inverse = np.unique(np.asarray(mesh.vertices), axis=0, return_inverse=True)
    # Adjacency must cross UV seams without altering the actual rendered mesh.
    topology = trimesh.Trimesh(vertices=welded,
                              faces=inverse[mesh.faces], process=False)
    adjacency = topology.face_adjacency
    centers = mesh.triangles_center
    lengths = np.linalg.norm(centers[adjacency[:, 0]]-centers[adjacency[:, 1]], axis=1)
    graph = coo_matrix((np.repeat(lengths, 2), (adjacency.ravel(), adjacency[:, ::-1].ravel())),
                       shape=(len(mesh.faces), len(mesh.faces))).tocsr()
    result = atlas.copy()
    for stroke in strokes:
        face, radius, region = int(stroke['face']), float(stroke['radius']), int(stroke['region'])
        position = np.asarray(stroke['position'], float)
        if (face < 0 or face >= len(mesh.faces) or not np.isfinite(radius) or radius <= 0
                or radius > np.max(mesh.extents)*.25 or position.shape != (3,) or not np.isfinite(position).all()):
            raise ValueError('Invalid surface brush stroke')
        # Validate hit position against its original triangle, guarding stale correspondence.
        nearest = trimesh.triangles.closest_point(np.asarray(mesh.triangles)[[face]], position[None])[0]
        if np.linalg.norm(position-nearest) > np.max(mesh.extents)*1e-4:
            raise ValueError('Surface stroke does not match the current mesh')
        distance = dijkstra(graph, directed=False, indices=face, limit=radius*2)
        possible = (ids >= 0) & np.isfinite(distance[np.maximum(ids, 0)])
        selected = np.flatnonzero(possible)
        for offset in range(0, len(selected), 32768):
            subset = selected[offset:offset+32768]
            points = (mesh.vertices[mesh.faces[ids.ravel()[subset]]]*bary.reshape(-1, 3)[subset, :, None]).sum(axis=1)
            inside = np.linalg.norm(points-position, axis=1) <= radius
            result.ravel()[subset[inside]] = region
    return result


def revise(mesh_or_scene, changes, *, reference_regions=None, surface_strokes=None,
           rebuild_topology: bool = False, validate_only: bool = False):
    """Reapply overrides from immutable base maps. Revisions never compound tints."""
    import copy
    mesh = load_surface(mesh_or_scene)
    metadata = copy.deepcopy(portable_metadata(mesh))
    images = metadata['images']
    by_id = {region['id']: region for region in metadata['regions']}
    for change in changes:
        region = by_id.get(change['id'])
        if region is None:
            raise ValueError('Unknown material region')
        overrides = change.get('overrides', {})
        if not isinstance(overrides, dict):
            raise ValueError('Invalid material override')
        cleaned_overrides = dict(overrides)
        for key, value in overrides.items():
            if key not in ('base_color', 'roughness', 'metallic', 'material_class', 'opacity', 'relief', 'clean_mode'):
                raise ValueError('Unknown material override')
            if key == 'material_class':
                cleaned_overrides[key] = parse_semantic_material_class(value)
            elif key == 'clean_mode':
                if not isinstance(value, bool):
                    raise ValueError('Invalid material override')
            elif key == 'base_color':
                if isinstance(value, bool):
                    raise ValueError('Invalid material override')
                array = np.asarray(value, float)
                if not np.isfinite(array).all() or array.shape != (3,) or array.min() < 0 or array.max() > 255:
                    raise ValueError('Invalid material override')
            else:
                if isinstance(value, bool):
                    raise ValueError('Invalid material override')
                array = np.asarray(value, float)
                if not np.isfinite(array).all() or array.ndim != 0 or array < 0 or array > 1:
                    raise ValueError('Invalid material override')
        region['overrides'] = cleaned_overrides
        if 'name' in change:
            region['name'] = str(change['name'])[:120]

    if reference_regions is not None:
        labels = np.asarray(reference_regions)
        reference = decode_png(images['reference'])
        if labels.shape != reference.shape[:2] or not set(np.unique(labels)).issubset({0, *by_id}):
            raise ValueError('Invalid revised reference regions')
    if surface_strokes:
        if len(surface_strokes) > 256:
            raise ValueError('Too many surface strokes in one revision')
        if any(int(stroke.get('region', -1)) not in {0, *by_id} for stroke in surface_strokes):
            raise ValueError('Unknown surface stroke region')

    if validate_only:
        return mesh, metadata

    albedo, orm = decode_png(images['base_albedo']), decode_png(images['base_orm'])
    normal_map = decode_png(images['base_normal']) if 'base_normal' in images else None
    atlas = decode_png(images['region_atlas'])
    images.setdefault('base_region_atlas', images['region_atlas'])
    base_atlas = decode_png(images['base_region_atlas'])

    if reference_regions is not None:
        coverage = decode_png(images['coverage'])
        projected = project_region_ids(mesh, np.asarray(mesh.visual.uv), MaterialCamera.from_dict(metadata['camera']),
            labels, coverage, metadata['atlas_size'])
        atlas[coverage == 2] = projected[coverage == 2]
        images['reference_regions'], images['region_atlas'] = png_data(labels.astype(np.uint16)), png_data(atlas)
    if surface_strokes:
        atlas = paint_surface_regions(mesh, atlas, surface_strokes)
        images['region_atlas'] = png_data(atlas)

    for region in by_id.values():
        selected = atlas == region['id']
        override = region.get('overrides') or {}
        use_semantic_synthesis = bool(override.get('clean_mode')) or any(
            key in override for key in ('material_class', 'opacity', 'relief')
        )
        if not override and 'base_material_class' in region:
            orig_cls = resolve_semantic_material_class(region['base_material_class'])
            orig_spec = SEMANTIC_MATERIAL_CATALOG[orig_cls]
            region['material_class'] = region['base_material_class']
            region['material_label'] = orig_spec['label']
            region['opacity'] = region.get('base_opacity', float(orig_spec['opacity']))
            region['relief'] = region.get('base_relief', float(orig_spec['default_relief']))
        if use_semantic_synthesis:
            if 'base_material_class' not in region and 'material_class' in region:
                region['base_material_class'] = region['material_class']
                region['base_opacity'] = region.get('opacity', 1.0)
                region['base_relief'] = region.get('relief', 0.0)
            if 'material_class' in override:
                mat_cls = parse_semantic_material_class(override['material_class'])
                spec = SEMANTIC_MATERIAL_CATALOG[mat_cls]
                region['material_class'] = mat_cls
                region['material_label'] = spec['label']
                eff_roughness = float(override.get('roughness', spec['roughness']))
                eff_metallic = float(override.get('metallic', spec['metallic']))
                eff_opacity = float(override.get('opacity', spec['opacity']))
                eff_relief = float(override.get('relief', spec['default_relief']))
                region['opacity'] = eff_opacity
                region['relief'] = eff_relief
            else:
                mat_cls = resolve_semantic_material_class(region.get('material_class'))
                spec = SEMANTIC_MATERIAL_CATALOG[mat_cls]
                eff_roughness = float(override.get('roughness', region.get('roughness', spec['roughness'])))
                eff_metallic = float(override.get('metallic', region.get('metallic', spec['metallic'])))
                if 'opacity' in override:
                    region['opacity'] = float(override['opacity'])
                if 'relief' in override:
                    region['relief'] = float(override['relief'])
            target_color = override.get('base_color') or region.get('clean_color') or region.get('base_color')
            if normal_map is None:
                normal_map = np.full((albedo.shape[0], albedo.shape[1], 3), [128, 128, 255], dtype=np.uint8)
            if selected.any():
                synthesize_region_clean_appearance(
                    albedo, orm, selected, mat_cls, target_color,
                    roughness=eff_roughness, metallic=eff_metallic, normal_map=normal_map,
                )
        else:
            if 'base_color' in override:
                # Preserve within-region detail in linear albedo. An offset also
                # permits recoloring black pixels, which a multiplicative tint cannot.
                base = (np.asarray(region['base_color'])/255.)**2.2
                target = (np.asarray(override['base_color'])/255.)**2.2
                values = (albedo[selected]/255.)**2.2
                albedo[selected] = (np.clip(values+target-base, 0, 1)**(1/2.2)*255).astype(np.uint8)
            for key, channel in (('roughness', 1), ('metallic', 2)):
                if key in override:
                    orm[selected, channel] = round(override[key]*255)
            reassigned = selected&(atlas != base_atlas)
            if reassigned.any():
                # Assigning a different material region is a deliberate paint action.
                # Keep its target appearance stable across later property revisions.
                albedo[reassigned] = override.get('base_color', region['base_color'])
                for key, channel in (('roughness', 1), ('metallic', 2)):
                    value = override.get(key, region.get(key))
                    if value is not None:
                        orm[reassigned, channel] = round(value*255)

    explicit_relief = any(float((c.get('overrides') or {}).get('relief', 0.0)) > 0.0 for c in changes)
    should_rebuild = bool(rebuild_topology or explicit_relief)
    if should_rebuild and 'genie_surface' not in mesh.metadata:
        prev_state = metadata.get('topology_state') or {}
        regions_changed_spatial = (reference_regions is not None) or bool(surface_strokes)
        relief_overrides = {}
        next_state = {}
        for r in metadata['regions']:
            rid = int(r['id'])
            ov = r.get('overrides') or {}
            cls_name = resolve_semantic_material_class(ov.get('material_class', r.get('material_class')))
            default_relief = SEMANTIC_MATERIAL_CATALOG[cls_name]['default_relief']
            eff_relief = float(ov.get('relief', r.get('relief', default_relief)))
            next_state[str(rid)] = {'class': cls_name, 'relief': eff_relief}
            if prev_state and not regions_changed_spatial and str(rid) in prev_state:
                old = prev_state[str(rid)]
                if old.get('class') == cls_name and abs(float(old.get('relief', 0.0)) - eff_relief) < 1e-6:
                    relief_overrides[rid] = 0.0
                else:
                    relief_overrides[rid] = eff_relief
            else:
                relief_overrides[rid] = eff_relief
        mesh = rebuild_mesh_topology_by_materials(
            mesh, np.asarray(mesh.visual.uv), atlas, metadata['regions'], relief_overrides=relief_overrides
        )
        metadata['surface_sha256'] = surface_hash(mesh)
        metadata['topology_rebuilt'] = True
        metadata['topology_state'] = next_state

    metadata['revision'] += 1
    metadata['quality'] = 'user_revised'
    mesh = _attach(mesh, albedo, orm, normal_map=normal_map, regions=metadata['regions'], region_atlas=atlas)
    mesh.metadata[METADATA_KEY] = metadata
    return mesh, metadata
