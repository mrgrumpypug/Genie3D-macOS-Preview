"""Experimental RoMa/COLMAP/MoGe evidence provider.

Each heavy stage is a separate process. This provider is benchmark-only until
its dedicated Windows environment, weights, and fidelity gates are verified.
No LichtFeld implementation is copied or linked.
"""
from pathlib import Path
import json
import numpy as np


class KeypointTable:
    """Merge nearby pairwise detections into stable multi-image track endpoints.

    Original subpixel positions are retained; proximity never chains beyond the
    fixed representative. Exact rounded equality loses almost all multi-pair tracks.
    """
    def __init__(self, radius=1.5):
        self.radius = radius
        self.points = []
        self.cells = {}

    def add(self, xy):
        cell = tuple(np.floor(np.asarray(xy)/self.radius).astype(int))
        candidates = [index for dx in (-1, 0, 1) for dy in (-1, 0, 1)
                      for index in self.cells.get((cell[0]+dx, cell[1]+dy), [])]
        if candidates:
            distances = np.linalg.norm(np.asarray([self.points[index] for index in candidates])-xy, axis=1)
            closest = int(np.argmin(distances))
            if distances[closest] <= self.radius:
                return candidates[closest]
        index = len(self.points)
        self.points.append(np.asarray(xy, float))
        self.cells.setdefault(cell, []).append(index)
        return index


def robust_depth_scale(predicted, registered, minimum=16):
    good = np.isfinite(predicted) & np.isfinite(registered) & (predicted > 0) & (registered > 0)
    ratios = registered[good]/predicted[good]
    if len(ratios) < minimum:
        raise ValueError("Insufficient triangulated points to align monocular depth scale")
    scale = float(np.median(ratios))
    residual = np.abs(ratios/scale-1)
    inliers = residual <= min(.2, max(.05, 3*float(np.median(residual))))
    if inliers.sum() < minimum or inliers.mean() < .5:
        raise ValueError("Monocular depth and triangulated geometry disagree")
    return float(np.median(ratios[inliers]))


def match_pairs(image_paths, mask_paths, work_dir, *, log=lambda m: None,
                progress=lambda v: None, check_cancel=lambda: None):
    import torch
    import cv2
    from PIL import Image
    from romatch import roma_outdoor
    work = Path(work_dir)
    work.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(0)
    cv2.setRNGSeed(0)
    weights = Path(__file__).resolve().parents[1]/"output/experiments/fusion-weights"
    if not (weights/"provenance.json").is_file():
        raise RuntimeError("Provision and verify experiment weights before matching")
    model = roma_outdoor(device="cuda",
        weights=torch.load(weights/"roma_outdoor.pth", map_location="cpu", weights_only=True),
        dinov2_weights=torch.load(weights/"dinov2_vitl14.pth", map_location="cpu", weights_only=True),
        coarse_res=448, upsample_preds=False, use_custom_corr=False)
    # RoMa's stable low-resolution branch; dense upsampling is unnecessary for SfM.
    model.upsample_preds = False
    tables = [KeypointTable() for _ in image_paths]
    matches_out = []
    images, masks = [], []
    for path, mask_path in zip(image_paths, mask_paths):
        with Image.open(path) as im:
            images.append(im.size)
        with Image.open(mask_path) as im:
            masks.append(np.asarray(im.convert("RGBA").getchannel("A")) > 127)
    total = len(images)*(len(images)-1)//2
    done = 0
    for a in range(len(images)):
        for b in range(a+1, len(images)):
            check_cancel()
            log(f"Dense matching pair {a+1}, {b+1}")
            warp, certainty = model.match(image_paths[a], image_paths[b], device="cuda")
            sampled, certainty = model.sample(warp, certainty, num=3000)
            wa, ha = images[a]
            wb, hb = images[b]
            pa, pb = model.to_pixel_coordinates(sampled, ha, wa, hb, wb)
            pa, pb, certainty = pa.cpu().numpy(), pb.cpu().numpy(), certainty.cpu().numpy()
            valid = certainty > .5
            for p, m in ((pa, masks[a]), (pb, masks[b])):
                xy = np.rint(p).astype(int)
                inside = (xy[:, 0] >= 0) & (xy[:, 0] < m.shape[1]) & (xy[:, 1] >= 0) & (xy[:, 1] < m.shape[0])
                take = np.flatnonzero(inside)
                inside[take] &= m[xy[take, 1], xy[take, 0]]
                valid &= inside
            pa, pb = pa[valid], pb[valid]
            if len(pa) >= 16:
                _, inlier = cv2.findFundamentalMat(pa, pb, cv2.USAC_MAGSAC, 1., .999, 10000)
                if inlier is not None:
                    good = inlier.ravel().astype(bool)
                    links, used_a, used_b = [], set(), set()
                    for x, y in zip(pa[good], pb[good]):
                        ia, ib = tables[a].add(x), tables[b].add(y)
                        if ia not in used_a and ib not in used_b:
                            links.append([ia, ib]); used_a.add(ia); used_b.add(ib)
                    if len(links) >= 16:
                        filename = f"matches-{a}-{b}.npy"
                        np.save(work/filename, np.asarray(links, np.uint32))
                        matches_out.append(dict(a=a, b=b, path=filename))
            done += 1
            progress(done/max(total, 1))
    for i, table in enumerate(tables):
        np.save(work/f"keypoints-{i}.npy", np.asarray(table.points, np.float32).reshape(-1, 2))
    (work/"pairs.json").write_text(json.dumps(matches_out))
    return {"verified_pairs": len(matches_out), "keypoint_merge_radius_pixels": 1.5}


def solve_cameras(image_paths, work_dir, *, log=lambda m: None, progress=lambda v: None, check_cancel=lambda: None):
    import pycolmap
    from PIL import Image
    work = Path(work_dir)
    database = work/"cameras.db"
    if database.exists():
        raise ValueError("Camera solve requires a fresh work directory")
    ids = []
    with pycolmap.Database.open(database) as db:
        for i, path in enumerate(image_paths):
            check_cancel()
            with Image.open(path) as image:
                w, h = image.size
            camera = pycolmap.Camera(model="SIMPLE_PINHOLE", width=w, height=h, params=[1.2*max(w, h), w/2, h/2])
            camera_id = db.write_camera(camera)
            image_id = db.write_image(pycolmap.Image(name=Path(path).name, camera_id=camera_id))
            ids.append(image_id)
            db.write_keypoints(image_id, np.load(work/f"keypoints-{i}.npy", allow_pickle=False))
        pairs = json.loads((work/"pairs.json").read_text())
        for pair in pairs:
            db.write_matches(ids[pair["a"]], ids[pair["b"]], np.load(work/pair["path"], allow_pickle=False))
    pairfile = work/"pairs.txt"
    pairfile.write_text("\n".join(f"{Path(image_paths[p['a']]).name} {Path(image_paths[p['b']]).name}" for p in pairs))
    pycolmap.verify_matches(database, pairfile)
    reconstructions = pycolmap.incremental_mapping(database, Path(image_paths[0]).parent, work/"sparse")
    if not reconstructions:
        raise ValueError("No connected camera reconstruction from the verified correspondences")
    reconstruction = max(reconstructions.values(), key=lambda r: r.num_reg_images())
    (work/"registered").mkdir(exist_ok=False)
    reconstruction.write(work/"registered")
    progress(1)
    return {"registered": reconstruction.num_reg_images(), "requested": len(image_paths)}


def estimate_depth(image_paths, mask_paths, work_dir, output_path, checkpoint, *,
                   log=lambda m: None, progress=lambda v: None, check_cancel=lambda: None):
    import pycolmap
    from PIL import Image
    from genie3d_api.fusion_evidence import EvidenceBundle, file_identity, compute_support
    reconstruction = pycolmap.Reconstruction(Path(work_dir)/"registered")
    by_name = {image.name: image for image in reconstruction.images.values()}
    missing = [Path(path).name for path in image_paths if Path(path).name not in by_name]
    if missing:
        raise ValueError(f"{len(missing)} photos remain unregistered; MoGe inference was not started")
    import torch
    from moge.model.v3 import MoGeModel
    model = MoGeModel.from_pretrained(checkpoint).to("cuda").eval()
    depths, cameras, intrinsics, masks, transforms, identities = [], [], [], [], [], []
    for i, (path, mask_path) in enumerate(zip(image_paths, mask_paths)):
        check_cancel()
        if Path(path).name not in by_name:
            raise ValueError("Disconnected photos remain unregistered; alternative evidence is incomplete")
        image = by_name[Path(path).name]
        camera = reconstruction.cameras[image.camera_id]
        k = camera.calibration_matrix()
        pose = image.cam_from_world().matrix()
        with Image.open(path) as im:
            w, h = im.size
            scale = 504/max(w, h)
            sw, sh = max(2, round(w*scale)), max(2, round(h*scale))
            rgb = np.asarray(im.convert("RGB").resize((sw, sh)))
        offset = ((504-sw)//2, (504-sh)//2)
        fov = np.degrees(2*np.arctan(w/(2*k[0, 0])))
        prediction = model.infer(torch.tensor(rgb.copy(), device="cuda").permute(2, 0, 1).float()/255,
                                 num_tokens=1200, fov_x=float(fov), refine_steps=0, use_fp16=True)
        depth = prediction["depth"].float().cpu().numpy()
        estimated, measured = [], []
        for point in image.points2D:
            if not point.has_point3D():
                continue
            xyz = reconstruction.points3D[point.point3D_id].xyz
            x, y = np.rint(point.xy*np.array([sw/w, sh/h])).astype(int)
            if 0 <= x < sw and 0 <= y < sh:
                estimated.append(depth[y, x])
                measured.append((pose[:3, :3]@xyz+pose[:3, 3])[2])
        depth *= robust_depth_scale(np.asarray(estimated), np.asarray(measured))
        padded_depth = np.zeros((504, 504), np.float32)
        padded_depth[offset[1]:offset[1]+sh, offset[0]:offset[0]+sw] = depth
        with Image.open(mask_path) as mask:
            foreground = Image.new('L', (504, 504))
            foreground.paste(mask.convert("RGBA").getchannel("A").resize((sw, sh), Image.Resampling.NEAREST), offset)
        transform = np.array([[sw/w, 0, offset[0]], [0, sh/h, offset[1]], [0, 0, 1.]])
        depths.append(padded_depth); cameras.append(pose); intrinsics.append(transform@k); masks.append(np.asarray(foreground) > 127)
        transforms.append(transform)
        identities.append(file_identity(path))
        progress((i+1)/len(image_paths))
    depth = np.stack(depths)
    bundle = EvidenceBundle(depth, np.stack(intrinsics), np.stack(cameras), np.ones_like(depth),
                            np.stack(masks), identities, np.stack(transforms))
    compute_support(bundle).save(output_path)
    return {"provider": "roma-colmap-moge3", "camera_count": len(depth), "moge_refine_steps": 0,
            "experimental": True, "confidence_kind": "unavailable-uniform; use cross-view support"}
