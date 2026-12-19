"""Experimental evidence-driven engine; stage artifacts survive for audit and reuse."""
from __future__ import annotations
from dataclasses import asdict
import json
import os
from pathlib import Path
import shutil
import time
import hashlib
import numpy as np
import trimesh
from PIL import Image, ImageOps
from genie3d_api.fusion_evidence import (EvidenceBundle, ShapePrior, ReconstructionResult, ENGINE_REVISION,
    compute_support, evaluate_mesh, refinement_accepted, file_identity, cache_identity, render_depth, surface_labels)
from genie3d_api.fusion_geometry import align_prior, upright_transform, validate_surface, prepare_printable
from genie3d_api.error_formatter import ReconstructionQualityError
from genie3d_api.fusion_regions import complementary_views, fuse_candidates, REGIONAL_REVISION
from genie3d_api.fusion_buffers import DiskMeshes, save_geometry

from genie3d_api.fusion_settings import bind_image_settings, candidate_settings

PRIMARY_STRATEGY = "registered-source-v1"


def _write_json(path, data):
    path = Path(path)
    temporary = path.with_suffix(path.suffix+".tmp")
    temporary.write_text(json.dumps(data, indent=2), encoding="utf-8")
    os.replace(temporary, path)


def _revision(path):
    """Content fingerprint, without exposing private filesystem locations."""
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(8*1024*1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def validate_saved_state(state):
    if state.get("schema_version") != 1 or not isinstance(state.get("sources"), list) or not 2 <= len(state["sources"]) <= 20:
        raise ValueError("Invalid reconstruction state")
    references = [s[key] for s in state["sources"] for key in ("image", "mask")]
    references.extend(p["path"] for p in state.get("priors", []))
    for name in references:
        if not isinstance(name, str) or not name or Path(name).name != name or "/" in name or "\\" in name or ":" in name or name in (".", ".."):
            raise ValueError("Reconstruction references must be local artifact filenames")
    return state


def _prior_only(output, work, masks, state, stage, monitor, started, reason, check_cancel):
    """Recoverable, explicitly unregistered completion when evidence is degenerate."""
    from genie3d_api.gen_runner import validate_textured_glb
    import psutil
    settings = state["settings"]
    warnings = ["No reliable calibrated evidence: "+reason,
                "Prior-only completion; geometry and color are inferred, not a measured reconstruction."]
    priors = []
    informative = []
    for index, mask in enumerate(masks):
        with Image.open(mask) as image:
            if image.convert("RGBA").getchannel("A").getbbox() is not None:
                informative.append(index)
    if not informative:
        raise ReconstructionQualityError("No foreground pixels in the reviewed masks; select an object before reconstruction.")
    for number in range(2):
        source_index = informative[min(number, len(informative)-1)]
        path = work/f"prior-{number}.glb"
        if not path.is_file():
            stage(f"Unregistered shape prior {number+1}/2", "genie3d_api.fusion_pipeline:generate_hunyuan_prior_isolated",
                  [masks[source_index], str(path)], candidate_settings(settings, state["sources"][source_index]["id"]) | {"seed": settings["seed"]+number})
        existing = next((prior for prior in state.get("priors", []) if prior["path"] == path.name), None)
        priors.append(existing or asdict(ShapePrior(path.name, state["sources"][source_index]["id"], settings["seed"]+number,
            json.dumps(state["revisions"]["hunyuan"], sort_keys=True), mask_id=state["sources"][source_index]["mask_id"])))
    state["priors"] = priors
    # With no reliable cameras there is no evidence-based candidate score.
    state["prior_selection"] = "first deterministic candidate; photographic scoring unavailable"
    mesh = trimesh.load(work/priors[0]["path"], force="mesh")
    validate_surface(mesh)
    mesh.apply_translation([0, -mesh.bounds[0, 1], 0])
    canonical = work/"geometry.glb"
    if not getattr(mesh.visual, "material", None):
        mesh.visual = trimesh.visual.TextureVisuals(
            material=trimesh.visual.material.PBRMaterial(
                baseColorFactor=[0.6, 0.64, 0.7, 1.0],
                roughnessFactor=0.65,
                metallicFactor=0.05,
            )
        )
    if settings.get('cadfit'):
        from genie3d_api.cadfit_finish import finish_mesh
        mesh, state['cadfit'] = finish_mesh(mesh, work/'cadfit-finish', check_cancel=check_cancel)
        if not state['cadfit']['accepted']:
            warnings.append('CADFit retained original: '+state['cadfit']['reason'])
    if settings.get('surface_finish'):
        from genie3d_api.surfaces.finish import finish_mesh
        mesh,state['surface_finish']=finish_mesh(mesh,work/'surface-finish',settings.get('surface_finish_options'),check_cancel=check_cancel)
    mesh.export(canonical)
    overlay = mesh.copy()
    overlay.visual.vertex_colors = np.tile([140, 140, 140, 255], (len(mesh.vertices), 1))
    overlay.export(work/"support.glb")
    np.savez_compressed(work/"provenance.npz", labels=np.zeros(len(mesh.vertices), np.uint8), vertices=mesh.vertices, faces=mesh.faces)
    printable = None
    try:
        print_mesh, state["printable_validation"] = prepare_printable(mesh)
        print_mesh.export(work/"printable.stl")
        printable = "printable.stl"
    except ReconstructionQualityError as error:
        warnings.append("Printable derivative unavailable: "+str(error))
    if settings["generate_texture"]:
        from genie3d_api.fusion_texture import bake_photos
        painted = work/"generated-color.glb"
        selected = next(i for i, source in enumerate(state["sources"]) if source["id"] == priors[0]["source_id"])
        stage("Inferred color", "genie3d_api.fusion_texture:paint_fallback_isolated", [str(canonical), masks[selected], str(painted)], {})
        from genie3d_api.surfaces.document import load_mesh
        mesh = load_mesh(painted.read_bytes())
        mesh, texture = bake_photos(mesh, None, [], check_cancel=check_cancel)
        Image.fromarray(texture.pop("support_mask")).save(work/"texture-support.png")
        state["texture"] = texture
    check_cancel()
    pending = output.with_name(output.stem+".pending.glb")
    mesh.export(pending)
    if settings["generate_texture"]:
        validate_textured_glb(pending)
    os.replace(pending, output)
    shutil.copy2(output, work/"result.glb")
    if settings.get('fusion_strategy', '').startswith('fusion-2.5'):
        from genie3d_api.fusion_25 import artifact_hash, geometry_hash
        state['regional_fusion'] = dict(revision=settings['fusion_strategy'], status='no_fusion',
            decision='preserved', accepted=False, assembly_applied=False, input_photograph_count=len(state['sources']),
            views=[], reason=reason, summary='Fusion 2.5 unavailable: '+reason+'. Unregistered source retained.',
            candidates=[dict(p, generator='Hunyuan3D-2.1', sha256=artifact_hash(work/p['path'])) for p in priors],
            cadfit=state.get('cadfit', {'executed': False}), final_artifact=str(output),
            final_sha256=artifact_hash(output), final_geometry_hash=geometry_hash(mesh))
        _write_json(work/'fusion25-report.json', state['regional_fusion'])
    quality = {"views": [], "coverage": 0., "objective": None, "photographic_evaluation": "unavailable"}
    result = ReconstructionResult(output.stem, "result.glb", mode="prior-only", quality=quality, warnings=warnings,
        pipeline=settings['fusion_strategy'] if settings.get('fusion25') else ENGINE_REVISION,
        texture_path="result.glb" if settings["generate_texture"] else None, printable_path=printable)
    state.update(status="complete", result=asdict(result), resources=monitor.finish(), elapsed_seconds=round(time.perf_counter()-started, 2))
    _write_json(work/"state.json", state)
    diagnostics = dict(pipeline=result.pipeline, reconstruction_mode="prior-only", experimental=True,
        surface_finish=state.get('surface_finish'),
        fusion_strategy=settings.get('fusion_strategy'), regional_fusion=state.get('regional_fusion'),
        reconstruction_id=output.stem, camera_count=0, mesh_vertices=len(mesh.vertices), mesh_faces=len(mesh.faces),
        mesh_watertight=bool(mesh.is_watertight), printable_validated=printable is not None, quality=quality,
        warnings=warnings, resources=state["resources"], elapsed_seconds=state["elapsed_seconds"], state_path=str(work/"state.json"))
    _write_json(output.with_suffix(".diagnostics.json"), diagnostics)
    return diagnostics


def run_engine(image_paths, output_path, *, mask_paths=None, octree_res=256, steps=40,
               guidance=6.0, seed=0, generate_texture=False, previous_state=None, preferred_source_id=None,
               experimental_assembly=False, cadfit=False, fusion25=False, image_settings=None,
               surface_finish=False, surface_finish_options=None,
               log=lambda m: None, progress=lambda v: None, check_cancel=lambda: None):
    from genie3d_api.isolated_worker import run_isolated
    from genie3d_api.gen_runner import WEIGHTS_PATH, validate_textured_glb
    from genie3d_api.da3_reconstruction import MODEL_DIR
    from genie3d_api.surfaces.finish import validate_request
    surface_options = validate_request(surface_finish, cadfit, surface_finish_options)
    if fusion25 and experimental_assembly:
        raise ValueError('Select Fusion 2.5 or legacy assembly, not both')
    started = time.perf_counter()
    output = Path(output_path)
    work = output.with_suffix(".reconstruction")
    # A reconstruction identity is immutable. Refinement always creates a new version.
    if output.exists() or work.exists():
        raise ValueError("Choose a new reconstruction identity; existing results are preserved.")
    work.mkdir(parents=True, exist_ok=False)
    masks = mask_paths or image_paths
    submitted_photo_count = len(image_paths)
    bound_profiles = bind_image_settings(image_paths, image_settings or [])
    pairs = [(file_identity(p), file_identity(m), p, m) for p, m in zip(image_paths, masks)]
    if len(masks) != len(image_paths):
        raise ValueError("Each source needs a reviewed mask")
    # Stable source order makes input reordering reproducible and duplicates cost no extra inference.
    pairs = sorted({(sid, mid): (sid, mid, p, m) for sid, mid, p, m in pairs}.values())
    if len({p[0] for p in pairs}) < 2:
        raise ReconstructionQualityError("Add at least two distinct photographs.")
    image_paths, masks, source_sizes = [], [], []
    for index, (_, _, photo, mask) in enumerate(pairs):
        dest, mdest = work/f"source-{index}.png", work/f"mask-{index}.png"
        with Image.open(photo) as im:
            normalized = ImageOps.exif_transpose(im).convert("RGB")
            source_sizes.append(list(normalized.size))
            normalized.save(dest)
        with Image.open(mask) as im:
            ImageOps.exif_transpose(im).convert("RGBA").save(mdest)
        image_paths.append(str(dest))
        masks.append(str(mdest))
    previous = None
    if previous_state:
        previous = validate_saved_state(json.loads(Path(previous_state).read_text(encoding="utf-8")))
    if preferred_source_id is None and previous:
        preferred_source_id = previous.get('settings', {}).get('preferred_source_id')
    if preferred_source_id is not None and preferred_source_id not in {p[0] for p in pairs}:
        raise ValueError('Preferred source identity is not among the supplied photographs')
    settings = dict(seed=int(seed), steps=steps, guidance=guidance, octree_res=octree_res, process_res=504,
                    sdf_resolution=min(192, max(64, octree_res)), generate_texture=generate_texture, cadfit=cadfit,
                    surface_finish=surface_finish, surface_finish_options=surface_options,
                    fusion_strategy=REGIONAL_REVISION if experimental_assembly else PRIMARY_STRATEGY,
                    regional_resolution=min(512, max(128, octree_res)),
                    candidate_limit=4, evaluation_resolution=256, preferred_source_id=preferred_source_id,
                    image_settings=bound_profiles)
    if fusion25:
        from genie3d_api.fusion_25 import REVISION
        settings['fusion_strategy'] = REVISION
        settings['fusion25'] = True
    shape_dir = Path(WEIGHTS_PATH)/"tencent"/"Hunyuan3D-2.1"/"hunyuan3d-dit-v2-1"
    shape_files = sorted(shape_dir.glob("*.safetensors"))
    revisions = {"da3": _revision(MODEL_DIR/"model.safetensors"),
                 "hunyuan": {p.name: _revision(p) for p in shape_files}, "engine": ENGINE_REVISION}
    revisions["engine_source"] = {p.name: _revision(p) for p in sorted(Path(__file__).parent.glob("fusion_*.py"))}
    revisions["configuration"] = {"hunyuan": _revision(shape_dir/"config.yaml") if (shape_dir/"config.yaml").is_file() else None,
        "da3": _revision(MODEL_DIR/"config.json") if (MODEL_DIR/"config.json").is_file() else None}
    if generate_texture:
        from genie3d_api.fusion_capabilities import texture_model_root
        from genie3d_api.gen_runner import _TEXTURE_MODEL_SUBFOLDER
        texture_root = texture_model_root()
        revisions["texture"] = {str(p.relative_to(texture_root)).replace("\\", "/"): _revision(p)
            for component in (_TEXTURE_MODEL_SUBFOLDER, "hunyuan3d-delight-v2-0")
            for p in sorted((texture_root/component).rglob("*")) if p.is_file() and p.suffix in (".safetensors", ".json", ".py")}
    if not shape_files:
        raise RuntimeError("Hunyuan 2.1 local shape weights are unavailable")
    key = cache_identity([sid+mid for sid, mid, _, _ in pairs], settings, revisions)
    evidence_key = cache_identity([sid+mid for sid, mid, _, _ in pairs],
                                  {"process_res": 504, "seed": seed}, {"da3": revisions["da3"]})
    state = dict(schema_version=1, reconstruction_id=output.stem, cache_key=key, settings=settings,
                 revisions=revisions, evidence_key=evidence_key, sources=[dict(id=p[0], mask_id=p[1], image=f"source-{i}.png", mask=f"mask-{i}.png", source_resolution=source_sizes[i])
                 for i, p in enumerate(pairs)], stages={}, status="running", experimental=True)
    state['submitted_photo_count'] = submitted_photo_count
    _write_json(work/"state.json", state)
    def stage(name, target, args, kwargs):
        from genie3d_api.fusion_resources import memory_snapshot
        check_cancel()
        log(name)
        t = time.perf_counter()
        record = dict(status='running', memory_before=memory_snapshot())
        state['stages'][name] = record
        # Persist before launch too: cancellation or an actual worker failure
        # must not lose a completed stage receipt.
        _write_json(work/"state.json", state)
        try:
            from genie3d_api.isolated_worker import run_hunyuan_candidate
            if target == 'genie3d_api.fusion_pipeline:generate_hunyuan_prior_isolated':
                result = run_hunyuan_candidate(args=args, kwargs=kwargs, log=log, check_cancel=check_cancel, work_dir=work)
            else:
                result = run_isolated(target, args=args, kwargs=kwargs, log=log, check_cancel=check_cancel, work_dir=work)
            record.update(status='complete', result=result)
            return result
        except BaseException as error:
            from genie3d_api.error_formatter import ReconstructionWorkerCrash
            if isinstance(error, ReconstructionWorkerCrash):
                retry_detail = ' after one fresh-worker retry' if target.endswith(':generate_hunyuan_prior_isolated') else ''
                error.args = (f'{name} failed{retry_detail}. '
                              f'{len(state.get("priors", []))} completed shape candidates remain saved. '
                              f'Final assembly has not run. {error}',)
            record.update(status='failed', error=str(error)[:500])
            raise
        finally:
            record.update(seconds=round(time.perf_counter()-t, 3), memory_after=memory_snapshot())
            _write_json(work/"state.json", state)
    cache = work/"evidence.npz"
    from genie3d_api.fusion_resources import ResourceMonitor
    monitor = ResourceMonitor().start()
    try:
        if previous and (previous.get("evidence_key") == evidence_key or previous.get("cache_key") == key) and (Path(previous_state).parent/"evidence.npz").is_file():
            shutil.copy2(Path(previous_state).parent/"evidence.npz", cache)
            state["evidence_reused"] = True
        else:
            try:
                stage("DA3 evidence", "genie3d_api.fusion_pipeline:extract_da3_evidence_isolated",
                      [image_paths, str(cache)], dict(mask_paths=masks, process_res=504, seed=seed))
            except ReconstructionQualityError as error:
                return _prior_only(output, work, masks, state, stage, monitor, started, str(error), check_cancel)
        try:
            evidence = compute_support(EvidenceBundle.load(cache))
            if not np.any(evidence.masks & np.isfinite(evidence.depth) & (evidence.depth > 0)):
                raise ValueError("No valid foreground depths")
        except ValueError as error:
            return _prior_only(output, work, masks, state, stage, monitor, started, str(error), check_cancel)
        evidence.save(cache)
        if experimental_assembly:
            from genie3d_api.fusion_photo_detail import photo_detail_evidence
            log('Registering original-photo detail correspondences')
            detail_patches, detail_quality, state['photo_detail'] = photo_detail_evidence(image_paths,evidence,work,check_cancel)
            del detail_patches, detail_quality
        else:
            state['photo_detail'] = dict(status='deferred', reason='Optional assembly evidence; primary source is preserved')
        progress(.25)
        ranking = complementary_views(evidence, settings["candidate_limit"])
        if fusion25:
            from genie3d_api.fusion_25 import estimate_views, select_views
            state['view_estimates'] = estimate_views(evidence)
            ranking = select_views(evidence, state['view_estimates'], settings['candidate_limit'])
        detail_views=set(state.get('photo_detail',{}).get('detail_view_indices',[]))
        overview_ranking=[i for i in complementary_views(evidence,len(evidence.depth)) if i not in detail_views]
        if len(overview_ranking)>=2 and not fusion25:
            ranking=overview_ranking[:settings['candidate_limit']]
        if preferred_source_id is not None:
            preferred_index = next(i for i, p in enumerate(pairs) if p[0] == preferred_source_id)
            ranking = [preferred_index]+[i for i in ranking if i != preferred_index]
            ranking = ranking[:settings['candidate_limit']]
        if len(ranking) == 1:
            ranking = ranking*2
        state["candidate_sources"] = ranking
        # Evidence and detail artifacts are already on disk. No photographic
        # arrays need to share RAM with any candidate's model inference.
        del evidence
        import gc
        gc.collect()
        candidates = []
        priors = []
        generated = []
        for number, index in enumerate(ranking):
            path = work/f"prior-{number}.glb"
            candidate_seed = (int(seed)+int(pairs[index][0][:8], 16)+number*(len(set(ranking)) == 1)) % (2**31)
            # Seed depends on source identity, not ordering or cache history.
            prior = ShapePrior(path.name, pairs[index][0], candidate_seed, json.dumps(revisions["hunyuan"], sort_keys=True), mask_id=pairs[index][1])
            previous_masks = {s["id"]: s.get("mask_id") for s in (previous or {}).get("sources", [])}
            reusable = next((p for p in (previous or {}).get("priors", [])
                             if p["source_id"] == prior.source_id and p["seed"] == prior.seed
                             and p["model_revision"] == prior.model_revision
                             and p.get("mask_id", previous_masks.get(p["source_id"])) == prior.mask_id), None)
            profile = candidate_settings(settings, prior.source_id)
            same_shape_settings = previous and candidate_settings(previous["settings"], prior.source_id) == profile
            if reusable and same_shape_settings and (Path(previous_state).parent/reusable["path"]).is_file():
                shutil.copy2(Path(previous_state).parent/reusable["path"], path)
            else:
                stage(f"Hunyuan 2.1 candidate {number+1}/{len(ranking)}", "genie3d_api.fusion_pipeline:generate_hunyuan_prior_isolated",
                      [masks[index], str(path)], dict(**profile, seed=candidate_seed))
            priors.append(asdict(prior))
            generated.append((number, index, path, prior))
            state["priors"] = priors
            _write_json(work/"state.json", state)
            # Tandem pipeline: candidate prior is safely on disk cache; purge RAM before next candidate
            import gc
            gc.collect()
            progress(.25+.20*(number+1)/len(ranking))
        # Finish model inference before loading candidate meshes and allocating
        # alignment caches. Keep only artifact paths across model boundaries.
        evidence = EvidenceBundle.load(cache)
        for number, index, path, prior in generated:
            check_cancel()
            try:
                aligned, transform, alignment = align_prior(trimesh.load(path, force="mesh", process=False), evidence)
            except ReconstructionQualityError as error:
                state.setdefault("alignment_failures", []).append(str(error))
                continue
            prior.transform = transform.tolist()
            score = evaluate_mesh(aligned, evidence, resolution=settings["evaluation_resolution"])
            aligned_name = f"aligned-candidate-{number}.glb"
            aligned.export(work/aligned_name)
            alignment.update(artifact=aligned_name, prior_path=path.name, source_index=index, quality=score)
            buffer = save_geometry(work/f"aligned-candidate-{number}.npz", aligned)
            candidates.append((score["objective"], buffer, score, index, alignment))
            priors[number] = asdict(prior)
            state["priors"] = priors
            state["aligned_candidates"] = [c[4] for c in candidates]
            _write_json(work/"state.json", state)
            # The disk buffer preserves full precision; no completed mesh stays
            # alive while the next candidate is aligned.
            del aligned
            import gc
            gc.collect()
            progress(.45+.10*(number+1)/len(ranking))
        state["priors"] = priors
        if not candidates:
            return _prior_only(output, work, masks, state, stage, monitor, started,
                               "No candidate could be registered to the supplied cameras", check_cancel)
        ordered = sorted(candidates, key=lambda item: item[0])
        if preferred_source_id is not None:
            ordered.sort(key=lambda item: pairs[item[3]][0] != preferred_source_id)
        _, _, before, primary, alignment = ordered[0]
        meshes = DiskMeshes(item[1] for item in ordered)
        prior = meshes[0]
        prior.export(work/"aligned-prior.glb")
        state["alignment"] = alignment
        progress(.55)
        warnings = []
        if preferred_source_id and pairs[primary][0] != preferred_source_id:
            warnings.append('Preferred candidate failed registration; using the best registered candidate.')
        if alignment["orientation_ambiguous"]:
            warnings.append("Multiple orientations fit similarly; orientation remains uncertain.")
        del prior
        quality = before
        # Whole-object scoring chooses only the completion anchor. All registered
        # candidates remain eligible for regional geometry ownership.
        state["regional_candidate_order"] = [item[4]["artifact"] for item in ordered]
        if fusion25:
            from genie3d_api.fusion_25 import blend_candidates, artifact_hash, geometry_hash
            result_mesh, regional = blend_candidates(meshes, [item[3] for item in ordered], evidence, work,
                check_cancel=check_cancel, log=log)
            regional['candidates'] = [dict(candidate=i, source_index=item[3],
                source_id=pairs[item[3]][0], generator='Hunyuan3D-2.1',
                seed=next(p['seed'] for p in priors if p['path'] == item[4]['prior_path']),
                artifact=item[4]['artifact'], sha256=artifact_hash(work/item[4]['artifact']),
                original_artifact=item[4]['prior_path'], original_sha256=artifact_hash(work/item[4]['prior_path']),
                geometry_hash=geometry_hash(meshes[i]), registration=item[4]) for i, item in enumerate(ordered)]
            regional['reference_source_id'] = pairs[primary][0]
            regional['submitted_photograph_count'] = submitted_photo_count
            state['regional_fusion'] = regional
            quality = regional['quality']
            if not regional['accepted']:
                warnings.append('Fusion 2.5 did not combine geometry: '+regional['reason'])
        elif not experimental_assembly:
            log('Preserving the automatically selected, photographically registered source surface')
            result_mesh = meshes[0]
            state['regional_fusion'] = dict(revision=PRIMARY_STRATEGY, decision='preserved',
                accepted=False, assembly_applied=False, topology_preserved=True,
                reference_source_id=pairs[primary][0], proposal_asset=None,
                summary='Registered source preserved. Optional geometric refinement and assembly were not applied.')
            selected_prior = next(p for p in priors if p['path'] == alignment['prior_path'])
            state['primary_source'] = dict(selected_prior,
                selection='preferred-source' if preferred_source_id == pairs[primary][0] else 'photographic-objective',
                original_sha256=_revision(work/selected_prior['path']),
                aligned_geometry='aligned-prior.glb', vertices=len(result_mesh.vertices), faces=len(result_mesh.faces))
        else:
            log(f"Selecting regions from {len(ordered)} Hunyuan 2.1 candidates and DA3")
            regional_started = time.perf_counter()
            try:
                fused, regional = fuse_candidates(meshes, [item[3] for item in ordered],
                    evidence, work, settings["regional_resolution"], check_cancel)
                fused.export(work/"regional-proposal.glb")
                structure = validate_surface(fused)
                baseline_structure = validate_surface(meshes[0])
                candidate_quality = evaluate_mesh(fused, evidence, resolution=settings["evaluation_resolution"])
                regional.update(quality=candidate_quality, baseline_quality=before,
                    per_view_gate_passed=refinement_accepted(before, candidate_quality),
                    seconds=round(time.perf_counter()-regional_started, 3), surface_validation=structure,
                    additional_components=max(0, structure["components"]-baseline_structure["components"]))
                from genie3d_api.fusion_decision import decide_assembly
                regional = decide_assembly(regional, pairs[primary][0], proposal_asset='regional-proposal.glb')
                state["regional_fusion"] = regional
                if regional['decision'] == 'accepted':
                    result_mesh, quality = fused, candidate_quality
                else:
                    del fused
                    result_mesh, quality = meshes[0], before
                    warnings.append(regional['summary'])
            except ReconstructionQualityError as error:
                from genie3d_api.fusion_decision import decide_assembly
                result_mesh = meshes[0]
                state["regional_fusion"] = decide_assembly(dict(status="fallback", reason=str(error),
                    rejection_reasons=[str(error)], revision=REGIONAL_REVISION), pairs[primary][0])
                warnings.append("Regional stitching unavailable; retained the aligned completion candidate: "+str(error))
        # No unconditional finishing deformation: preserve selected candidate detail.
        state["surface_refinement"] = {"status": "deferred", "reason": "preserve regional detail for user acceptance"}
        _write_json(work/"state.json", state)
        if cadfit:
            from genie3d_api.cadfit_finish import finish_mesh
            if fusion25:
                from genie3d_api.fusion_25 import geometry_hash
                cadfit_before = geometry_hash(result_mesh)
            result_mesh, state['cadfit'] = finish_mesh(result_mesh, work/'cadfit-finish',
                log=log, check_cancel=check_cancel, evidence=evidence)
            if fusion25:
                state['cadfit'].update(requested=True, before_geometry_hash=cadfit_before,
                    after_geometry_hash=geometry_hash(result_mesh),
                    geometry_changed=cadfit_before != geometry_hash(result_mesh))
            if state['cadfit']['accepted']:
                quality = state['cadfit']['photographic_after']
                state['surface_refinement'] = {'status': 'cadfit_accepted'}
                state['regional_fusion']['topology_preserved'] = False
                state['regional_fusion']['summary'] = ('CADFit refinement passed geometry and photo checks. '
                    'Regional assembly decision: '+state['regional_fusion']['decision'])
            else:
                warnings.append('CADFit retained original: '+state['cadfit']['reason'])
        provenance = surface_labels(result_mesh, evidence)
        # Store world-space geometry and diagnostics before canonical export for reproducibility.
        result_mesh.export(work/"world-mesh.glb")
        for i in range(len(evidence.depth)):
            d = render_depth(result_mesh, evidence.intrinsics[i], evidence.extrinsics[i], evidence.depth[i].shape)
            np.savez_compressed(work/f"view-{i}.npz", rendered_depth=d,
                observed_depth=evidence.depth[i], support=evidence.support[i], conflict=evidence.conflict[i])
        transform = upright_transform(evidence, result_mesh)
        result_mesh.apply_transform(transform)
        if (work/'assembly-regions.glb').is_file():
            regions=trimesh.load(work/'assembly-regions.glb',force='mesh',process=False)
            regions.apply_transform(transform)
            regions.export(work/'assembly-regions.glb')
        if fusion25 and (work/'fusion25-contributions.glb').is_file():
            regions = trimesh.load(work/'fusion25-contributions.glb', force='mesh', process=False)
            regions.apply_transform(transform)
            regions.export(work/'fusion25-contributions.glb')
            del regions
        final_evidence = EvidenceBundle.load(cache)
        final_evidence.support, final_evidence.conflict = evidence.support, evidence.conflict
        inverse = np.linalg.inv(transform)
        final_evidence.extrinsics = np.stack([(np.vstack([e[:3], [0, 0, 0, 1]])@inverse)[:3] for e in evidence.extrinsics])
        if surface_finish:
            from genie3d_api.surfaces.finish import finish_mesh
            surface_source_vertices=np.asarray(result_mesh.vertices)
            result_mesh,state['surface_finish']=finish_mesh(result_mesh,work/'surface-finish',surface_options,
                log=log,check_cancel=check_cancel,evidence=final_evidence)
            if state['surface_finish']['accepted']:
                from scipy.spatial import cKDTree
                _,nearest=cKDTree(surface_source_vertices).query(np.asarray(result_mesh.vertices),workers=1)
                provenance=provenance[nearest]
                state['surface_finish']['provenance_transfer']='nearest source vertex; photographic acceptance checked separately'
            del surface_source_vertices
            if not state['surface_finish']['accepted']:
                warnings.append('Surface finish retained original: '+state['surface_finish'].get('reason','proposal rejected'))
        canonical = work/"geometry.glb"
        if not getattr(result_mesh.visual, "material", None):
            result_mesh.visual = trimesh.visual.TextureVisuals(
                material=trimesh.visual.material.PBRMaterial(
                    baseColorFactor=[0.6, 0.64, 0.7, 1.0],
                    roughnessFactor=0.65,
                    metallicFactor=0.05,
                )
            )
        result_mesh.export(canonical)
        np.savez_compressed(work/"provenance.npz", labels=provenance,
                            vertices=np.asarray(result_mesh.vertices), faces=np.asarray(result_mesh.faces))
        overlay = result_mesh.copy()
        overlay.visual.vertex_colors = np.array([[140, 140, 140, 255], [30, 190, 120, 255], [240, 120, 40, 255]], np.uint8)[provenance]
        overlay.export(work/"support.glb")
        progress(.7)
        printable = work/"printable.stl"
        try:
            if state.get('regional_fusion', {}).get('seam_review_required'):
                raise ReconstructionQualityError('Regional seams need review before print export.')
            if not result_mesh.is_watertight:
                raise ReconstructionQualityError("Rendering surface contains open boundaries; printable export withheld.")
            if state.get("regional_fusion", {}).get("additional_components", 0):
                raise ReconstructionQualityError("Regional component changes need user review before print export.")
            print_mesh, state["printable_validation"] = prepare_printable(result_mesh)
            print_mesh.export(printable)
            del print_mesh
        except ReconstructionQualityError:
            printable = None
            warnings.append("Rendering asset retained; geometry did not pass printable-volume validation.")
        if fusion25:
            from genie3d_api.fusion_25 import surface_hash
            fusion_surface_before_texture = surface_hash(result_mesh)
        if generate_texture:
            from genie3d_api.fusion_texture import bake_photos
            import psutil
            painted = work/"generated-color.glb"
            available = psutil.virtual_memory().available
            state["generated_fill"] = {"available_bytes": available}
            if not fusion25:
                stage("Generated color for unsupported regions", "genie3d_api.fusion_texture:paint_fallback_isolated",
                      [str(canonical), masks[primary], str(painted)], {})
                from genie3d_api.surfaces.document import load_mesh
                paint_mesh = load_mesh(painted.read_bytes())
                state["generated_fill"]["status"] = "generated"
            else:
                paint_mesh = result_mesh
                if fusion25:
                    state['generated_fill']['status'] = 'photo_only_preserve_fused_geometry'
                    warnings.append('Fusion 2.5 photo textures preserve the fused geometry; unsupported color is neutral.')
            result_mesh, texture = bake_photos(paint_mesh, final_evidence, image_paths, check_cancel=check_cancel)
            Image.fromarray(texture.pop("support_mask")).save(work/"texture-support.png")
            state["texture"] = texture
        if fusion25 and surface_hash(result_mesh) != fusion_surface_before_texture:
            raise RuntimeError('Texturing changed the Fusion 2.5 triangle surface')
        check_cancel()
        temporary = output.with_name(output.stem+".pending.glb")
        result_mesh.export(temporary)
        if generate_texture:
            validate_textured_glb(temporary)
        os.replace(temporary, output)
        shutil.copy2(output, work/"result.glb")
        if fusion25:
            from genie3d_api.fusion_25 import artifact_hash, geometry_hash
            reopened = trimesh.load(output, force='mesh', process=False)
            expected = geometry_hash(result_mesh)
            actual = geometry_hash(reopened)
            if actual != expected:
                raise RuntimeError('Fusion 2.5 final GLB geometry differs from the generated surface')
            report = state['regional_fusion']
            report.update(cadfit=state.get('cadfit', {'accepted': False, 'executed': False, 'reason': 'Not requested'}),
                final_artifact=str(output), final_sha256=artifact_hash(output), final_geometry_hash=actual,
                final_surface_hash=surface_hash(reopened), texture_surface_preserved=True,
                export_roundtrip_verified=True, canonical_transform=transform.tolist())
            _write_json(work/'fusion25-report.json', report)
        result_mode = 'registered-source' if state['regional_fusion']['decision'] == 'preserved' else (
            'evidence-guided' if state['regional_fusion']['decision'] == 'accepted' else 'prior-only')
        result = ReconstructionResult(output.stem, "result.glb", mode=result_mode, quality=quality, warnings=warnings,
                pipeline=settings['fusion_strategy'] if fusion25 else ENGINE_REVISION,
                texture_path="result.glb" if generate_texture else None, printable_path="printable.stl" if printable else None)
        resources = monitor.finish()
        state.update(status="complete", result=asdict(result), elapsed_seconds=round(time.perf_counter()-started, 2),
                     canonical_transform=transform.tolist(), resources=resources)
        _write_json(work/"state.json", state)
        diagnostics = dict(pipeline=result.pipeline, experimental=True, reconstruction_id=output.stem, cadfit=state.get("cadfit"),
            surface_finish=state.get('surface_finish'),
            fusion_strategy=settings['fusion_strategy'], regional_fusion=state.get("regional_fusion"),
            reconstruction_mode=result.mode,
            camera_count=len(evidence.depth), mesh_vertices=len(result_mesh.vertices), mesh_faces=len(result_mesh.faces),
            mesh_watertight=bool(result_mesh.is_watertight), quality=quality, warnings=warnings,
            printable_validated=printable is not None,
            resources=state["resources"],
            elapsed_seconds=state["elapsed_seconds"], state_path=str(work/"state.json"))
        _write_json(output.with_suffix(".diagnostics.json"), diagnostics)
        progress(1.)
        return diagnostics
    except BaseException as error:
        state["status"] = "failed_or_cancelled"
        state["resources"] = monitor.finish()
        if fusion25:
            report = state.get('regional_fusion', {'revision': settings['fusion_strategy'],
                'input_photograph_count': len(state['sources']), 'views': state.get('view_estimates'), 'accepted': False})
            report.update(run_status='failed_or_cancelled', error_type=type(error).__name__, error=str(error),
                geometry_stage_accepted=report.get('accepted', False), accepted=False, decision='rejected')
            _write_json(work/'fusion25-report.json', report)
        _write_json(work/"state.json", state)
        raise
