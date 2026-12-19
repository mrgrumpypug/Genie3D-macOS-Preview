"""Owned learned-model stages; no model tensor survives a worker process exit."""
from __future__ import annotations

import json
from pathlib import Path
import sys
import time


def estimate(*, root, images, output, plan, log, check_cancel, weight_index=None, **_):
    from .supermat_runtime import verify_artifacts
    root, output = Path(root), Path(output)
    verify_artifacts(root)
    sys.path.insert(0, str(root / 'source'))
    import torch
    import numpy as np
    from PIL import Image
    from accelerate import init_empty_weights
    from diffusers import AutoencoderKL, DDIMScheduler
    from transformers import CLIPTextModel, CLIPTokenizer
    from src.models.supermat_unet_2d_condition import SuperMatUNet2DConditionModel
    from src.pipelines.pipeline_supermat_stable_diffusion import SuperMatStableDiffusionPipeline
    from src.utils import load_rgba_image_as_rgb_tensor, to_uint8_rgb
    torch.set_num_threads(2)
    torch.set_num_interop_threads(1)
    torch.manual_seed(42)
    torch.backends.cudnn.benchmark = False
    torch.cuda.reset_peak_memory_stats()
    log('[Materials] Loading verified SuperMat weights using mmap/meta construction.')
    config = json.loads((root / 'base/unet/config.json').read_text())
    with init_empty_weights():
        unet = SuperMatUNet2DConditionModel.from_config(config)
        unet.replicate(replicate_num=2, shared_blocks_lora=False)
    if weight_index:
        from accelerate.utils import set_module_tensor_to_device
        from .checkpoint_streaming import TensorSource
        index = json.loads(Path(weight_index).read_text(encoding='utf-8'))
        expected = unet.state_dict()
        if expected.keys() != index.keys() or any(tuple(value.shape) != tuple(index[name]['shape'])
                                                 for name, value in expected.items()):
            raise ValueError('Complete estimator checkpoint keys/shapes do not match')
        checkpoint = root/'weights/supermat.pth'
        for name, entry in index.items():
            if entry['offset'] < 0 or entry['offset']+entry['size'] > checkpoint.stat().st_size:
                raise ValueError('Estimator tensor lies outside the verified checkpoint')
            source = TensorSource(checkpoint, entry['offset'], entry['size'], tuple(entry['shape']), entry['dtype_name'])
            value = source.load('cuda', torch.float32)
            set_module_tensor_to_device(unet, name, 'cuda', value=value, dtype=torch.float32)
            del value
        log('[Materials] Original FP32 estimator weights loaded directly with bounded CPU reads.')
    else:
        # A staged device retains CPU owners; mmap avoids a second anonymous copy.
        state = torch.load(root / 'weights/supermat.pth', map_location='cpu', mmap=True, weights_only=True)
        unet.load_state_dict(state, strict=True, assign=True)
        del state
    unet.requires_grad_(False).eval()
    vae = AutoencoderKL.from_pretrained(root / 'base', subfolder='vae', variant='fp16',
        torch_dtype=torch.float32, local_files_only=True)
    text = CLIPTextModel.from_pretrained(root / 'base', subfolder='text_encoder', variant='fp16',
        torch_dtype=torch.float32, local_files_only=True)
    tokenizer = CLIPTokenizer.from_pretrained(root / 'base/tokenizer', local_files_only=True)
    scheduler = DDIMScheduler.from_pretrained(root / 'base/scheduler', local_files_only=True)
    scheduler = DDIMScheduler.from_config(scheduler.config, timestep_spacing='trailing')
    pipe = SuperMatStableDiffusionPipeline(vae=vae, text_encoder=text, tokenizer=tokenizer,
        unet=unet, scheduler=scheduler, safety_checker=None, feature_extractor=None,
        requires_safety_checker=False)
    if plan.get('estimator_mode', plan['mode']) == 'resident':
        pipe.to('cuda')
    else:
        pipe.enable_model_cpu_offload()
    output.mkdir(parents=True, exist_ok=True)
    results = []
    for index, image in enumerate(images):
        check_cancel()
        started = time.monotonic()
        log(f'[Materials] Estimating reference/view {index+1}/{len(images)} at native 512 resolution.')
        tensor = load_rgba_image_as_rgb_tensor(Path(image), 512, torch.device('cuda'))
        with torch.inference_mode():
            maps = pipe(prompt='', num_inference_steps=1, source_image=tensor, output_type='pt')
        albedo, orm = to_uint8_rgb(maps[0]), to_uint8_rgb(maps[1])
        if albedo.shape != (512, 512, 3) or orm.shape != albedo.shape:
            raise ValueError('Invalid SuperMat map dimensions')
        destination = output / str(index)
        destination.mkdir(exist_ok=True)
        Image.fromarray(albedo).save(destination / 'albedo.png')
        Image.fromarray(orm).save(destination / 'orm.png')
        results.append({'image': str(image), 'directory': str(destination),
                        'seconds': time.monotonic()-started,
                        'metallic_median': float(np.median(orm[..., 2])/255)})
        del tensor, maps
    return {'backend': 'supermat', 'source_revision':
            '4fe25bc6cb8cb7a3ed81ce74512f760dd33f80f4', 'plan': plan, 'views': results,
            'peak_cuda_allocated': torch.cuda.max_memory_allocated(),
            'peak_cuda_reserved': torch.cuda.max_memory_reserved()}


def paint_proposal(*, mesh_path, reference_path, output_path, texture_size, log, check_cancel, uv_path=None,
                   prepared_views=None, **_):
    """Fresh geometry-conditioned appearance for unseen areas; never trusted evidence."""
    import numpy as np
    import os
    if os.environ.get('GENIE_MATERIAL_DIAGNOSTIC_STACKS') == '1':
        import faulthandler
        faulthandler.dump_traceback_later(60, repeat=True)
    import trimesh
    import torch
    import psutil
    torch.cuda.reset_peak_memory_stats()
    from PIL import Image
    from genie3d_api import gen_runner
    from genie3d_api.materials.supermat_runtime import resource_plan
    from genie3d_api.hardware_arbiter import memory_snapshot
    plan = resource_plan(memory_snapshot(), atlas_size=texture_size)
    plan['precision'] = 'float16'
    mesh = trimesh.load(mesh_path, force='mesh', process=False)
    original = np.asarray(mesh.vertices)[mesh.faces].copy()
    original_normals = np.asarray(mesh.vertex_normals).copy()
    from .uv_worker import parameterize
    log('[Materials] Unwrapping clean surface before any paint model is loaded.')
    if uv_path and Path(uv_path).is_file():
        with np.load(uv_path, allow_pickle=False) as data:
            mapping, faces, uv = (data[key].copy() for key in ('mapping', 'faces', 'uv'))
        if (faces.shape != mesh.faces.shape or uv.shape != (len(mapping), 2)
                or not np.isfinite(uv).all() or uv.min() < 0 or uv.max() > 1
                or mapping.min() < 0 or mapping.max() >= len(mesh.vertices)
                or faces.min() < 0 or faces.max() >= len(mapping)
                or not np.array_equal(mapping[faces], mesh.faces)):
            raise ValueError('Checkpoint UVs do not preserve this exact source surface')
        log('[Materials] Reusing exact validated UV checkpoint.')
    else:
        mapping, faces, uv = parameterize(mesh.vertices, mesh.faces, log=log, check_cancel=check_cancel,
                                         timeout_s=300, chart_face_budget=2048, resolution=texture_size)
        if uv_path:
            np.savez(uv_path, mapping=mapping, faces=faces, uv=uv)
    mesh = trimesh.Trimesh(vertices=mesh.vertices[mapping], faces=faces, process=False,
        visual=trimesh.visual.TextureVisuals(uv=uv), vertex_normals=original_normals[mapping])
    # SuperMat already removed illumination in the reference. Loading Hunyuan's
    # additional delight model would duplicate several GB and reprocess albedo.
    # Build only the rendering shell and multiview generator in this owned worker.
    from hy3dgen.texgen.pipelines import Hunyuan3DPaintPipeline, Hunyuan3DTexGenConfig
    from hy3dgen.texgen.differentiable_renderer.mesh_render import MeshRender
    gen_runner._install_custom_rasterizer_compatibility()
    from genie3d_api.fusion_capabilities import texture_model_root
    weights = texture_model_root()
    config = Hunyuan3DTexGenConfig(str(Path(weights)/'hunyuan3d-delight-v2-0'),
        str(Path(weights)/'hunyuan3d-paint-v2-0-turbo'), 'hunyuan3d-paint-v2-0-turbo')
    config.render_size, config.texture_size, config.device = 512, texture_size, 'cpu'
    pipeline = Hunyuan3DPaintPipeline.__new__(Hunyuan3DPaintPipeline)
    pipeline.config = config
    pipeline.render = MeshRender(default_resolution=512, texture_size=texture_size)
    pipeline.render.load_mesh(mesh)
    elevs, azims, weights = config.candidate_camera_elevs, config.candidate_camera_azims, config.candidate_view_weights
    if prepared_views is None:
        log('[Materials] Loading only the geometry-conditioned multiview model.')
        from .native_paint_loader import load_native_multiview
        paint_mode = plan.get('paint_mode', plan['mode'])
        model = load_native_multiview(config, log=log,
            weight_device='meta' if paint_mode == 'streamed' else 'cuda' if paint_mode == 'resident' else 'cpu')
        if paint_mode == 'streamed':
            model.pipeline.vae.to('cuda')
            model.pipeline.text_encoder.to('cuda')
        elif paint_mode == 'staged':
            model.pipeline.enable_model_cpu_offload()
        else:
            model.pipeline.to('cuda')
        image = pipeline.recenter_image(Image.open(reference_path).convert('RGBA'))
        normal = pipeline.render_normal_multiview(elevs, azims, use_abs_coor=True)
        position = pipeline.render_position_multiview(elevs, azims)
        camera_info = [(((azim//30)+9)%12)//{-20: 1, 0: 1, 20: 1, -90: 3, 90: 3}[el]
                       + {-20: 0, 0: 12, 20: 24, -90: 36, 90: 40}[el]
                       for azim, el in zip(azims, elevs)]
        log('[Materials] Generating six conditioned surface views.')
        if paint_mode == 'streamed':
            from .checkpoint_streaming import streamed_offload
            unet = model.pipeline.unet
            blocks = [block for branch in (unet.unet, unet.unet_dual)
                      for block in (*branch.down_blocks, branch.mid_block, *branch.up_blocks)]
            with streamed_offload(unet, blocks, 'cuda'):
                views = model([image], normal+position, camera_info)
        else:
            views = model([image], normal+position, camera_info)
        del model
    else:
        views = [Image.open(Path(prepared_views)/f'{index}.png').convert('RGB') for index in range(6)]
        log('[Materials] Replaying explicit saved native views for bake verification.')
    view_root = Path(output_path).parent / 'native-views'
    view_root.mkdir(exist_ok=True)
    for index, view in enumerate(views):
        view.save(view_root / f'{index}.png')
    # Drop all model owners before atlas-sized baking/renderer work.
    import gc
    import torch
    gc.collect()
    torch.cuda.empty_cache()
    log('[Materials] Learned model released; baking the generated proposal.')
    texture, mask = pipeline.bake_from_multiview(views, elevs, azims, weights, method='fast')
    from .proposal_inpaint import inpaint
    texture = inpaint(pipeline.render, texture, (mask.squeeze(-1).cpu().numpy()*255).astype(np.uint8))
    # Native renderer expects normalized floats, whereas inpaint returns bytes.
    # Multiplying uint8 by 255 would wrap and invert the generated appearance.
    pipeline.render.set_texture(texture.astype(np.float32)/255.)
    check_cancel()
    result = pipeline.render.save_mesh()
    if (result.faces.shape != original.shape[:2] or
            not np.allclose(np.asarray(result.vertices)[result.faces], original, rtol=0, atol=1e-7)):
        raise ValueError('Appearance proposal altered the surface; refusing to use it')
    result.export(output_path, file_type='glb')
    memory = psutil.Process().memory_info()
    return {'proposal': str(output_path), 'kind': 'generated_unseen_appearance', 'plan': plan,
            'replayed_views': prepared_views is not None,
            'peak_worker_rss_bytes': getattr(memory, 'peak_wset', memory.rss),
            'peak_cuda_allocated': torch.cuda.max_memory_allocated(),
            'peak_cuda_reserved': torch.cuda.max_memory_reserved()}


def region_mask(*, image_path, output_path, points=None, labels=None, log, check_cancel, **_):
    """Installed SAM2 tiny inference, isolated from other model owners."""
    import torch
    import numpy as np
    from PIL import Image
    from transformers import Sam2Model, Sam2Processor, pipeline
    from huggingface_hub import snapshot_download
    from genie3d_api.runtime_paths import cache
    model_path = snapshot_download('facebook/sam2.1-hiera-tiny', cache_dir=cache('sam2'), local_files_only=True)
    model = Sam2Model.from_pretrained(model_path, local_files_only=True).to('cuda').eval()
    processor = Sam2Processor.from_pretrained(model_path, local_files_only=True)
    image = Image.open(image_path).convert('RGB')
    log('[Materials] SAM2 appearance regions; no physical material labels assumed.')
    with torch.inference_mode():
        if points:
            inputs = processor(image, input_points=[[points]], input_labels=[[labels]], return_tensors='pt').to('cuda')
            outputs = model(**inputs, multimask_output=True)
            masks = processor.post_process_masks(outputs.pred_masks.cpu(), inputs['original_sizes'])[0]
            quality = outputs.iou_scores.cpu().numpy().ravel()
            masks = masks.reshape(-1, image.height, image.width).numpy()[[int(np.argmax(quality))]]
        else:
            generator = pipeline('mask-generation', model=model,
                image_processor=processor.image_processor, device=0)
            result = generator(image, points_per_side=16, points_per_batch=16,
                pred_iou_thresh=.88, stability_score_thresh=.95)
            masks = np.asarray(result['masks'], dtype=bool)
    check_cancel()
    np.savez_compressed(output_path, masks=np.asarray(masks, dtype=np.uint8))
    return {'backend': 'sam2.1-hiera-tiny', 'mask_count': len(masks)}


def prepare_reference(*, image_path, output_path, log, check_cancel, **_):
    from genie3d_api.segmentation import remove_background
    from PIL import Image
    import io
    check_cancel()
    log('[Materials] Extracting the reference foreground with the installed BiRefNet engine.')
    source = Path(image_path).read_bytes()
    output, _ = remove_background(source)
    with Image.open(io.BytesIO(source)) as before, Image.open(io.BytesIO(output)) as after:
        if before.size != after.size:
            raise ValueError('Foreground preparation changed the source pixel frame')
    Path(output_path).write_bytes(output)
    return {'backend': 'birefnet_general', 'pixel_frame_preserved': True}
