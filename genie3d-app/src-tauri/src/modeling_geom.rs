//! Native solid geometry, exact Booleans, mesh validation, and mesh repair.
//!
//! Powered by `claykit` (https://github.com/OuterSpacee/claykit, Apache-2.0,
//! pinned commit `812181e15f0f7393066071da495f4aa36bc78d3d`).
//! Does NOT expose any MCP server.

use claykit::boolean::{boolean, BoolOp};
use claykit::math::{cross, len, sub, V3};
use claykit::mesh::Mesh;
use claykit::ops::repair as claykit_repair;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SerializedMeshBuffer {
    pub positions: Vec<f32>,
    pub normals: Vec<f32>,
    pub indices: Vec<u32>,
    #[serde(default)]
    pub uvs: Option<Vec<f32>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeMeshPayload {
    pub positions: Vec<f32>,
    pub normals: Vec<f32>,
    pub indices: Vec<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uvs: Option<Vec<f32>>,
    pub bounds_min: [f32; 3],
    pub bounds_max: [f32; 3],
    pub uvs_invalidated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uv_invalidation_reason: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshValidationReport {
    pub watertight: bool,
    pub manifold: bool,
    pub non_manifold_edges: usize,
    pub boundary_edges: usize,
    pub degenerate_faces: usize,
    pub duplicate_faces: usize,
    pub vertex_count: usize,
    pub triangle_count: usize,
    pub bounds_min: [f32; 3],
    pub bounds_max: [f32; 3],
    pub issues: Vec<String>,
}

fn to_claykit_mesh(buf: &SerializedMeshBuffer) -> Result<Mesh, String> {
    if buf.positions.len() % 3 != 0 {
        return Err("positions length must be a multiple of 3".to_string());
    }
    if buf.indices.len() % 3 != 0 {
        return Err("indices length must be a multiple of 3".to_string());
    }
    let vert_count = buf.positions.len() / 3;
    if vert_count == 0 || buf.indices.is_empty() {
        return Err("mesh must have at least one vertex and one triangle".to_string());
    }

    let mut pos = Vec::with_capacity(vert_count);
    for chunk in buf.positions.chunks_exact(3) {
        let p = [chunk[0] as f64, chunk[1] as f64, chunk[2] as f64];
        if !p.iter().all(|c| c.is_finite()) {
            return Err("mesh contains non-finite vertex coordinates".to_string());
        }
        pos.push(p);
    }

    let mut tri = Vec::with_capacity(buf.indices.len() / 3);
    for chunk in buf.indices.chunks_exact(3) {
        let (a, b, c) = (chunk[0], chunk[1], chunk[2]);
        if a as usize >= vert_count || b as usize >= vert_count || c as usize >= vert_count {
            return Err(format!(
                "triangle index out of bounds: [{}, {}, {}] for {} vertices",
                a, b, c, vert_count
            ));
        }
        tri.push([a, b, c]);
    }

    Ok(Mesh { pos, tri })
}

fn compute_bounds(pos: &[V3]) -> ([f32; 3], [f32; 3]) {
    if pos.is_empty() {
        return ([0.0, 0.0, 0.0], [0.0, 0.0, 0.0]);
    }
    let mut min_p = [f64::INFINITY; 3];
    let mut max_p = [f64::NEG_INFINITY; 3];
    for p in pos {
        for k in 0..3 {
            if p[k] < min_p[k] {
                min_p[k] = p[k];
            }
            if p[k] > max_p[k] {
                max_p[k] = p[k];
            }
        }
    }
    (
        [min_p[0] as f32, min_p[1] as f32, min_p[2] as f32],
        [max_p[0] as f32, max_p[1] as f32, max_p[2] as f32],
    )
}

fn compute_vertex_normals(pos: &[V3], tri: &[[u32; 3]]) -> Vec<f32> {
    let mut accum = vec![[0.0f64; 3]; pos.len()];
    for t in tri {
        let a = pos[t[0] as usize];
        let b = pos[t[1] as usize];
        let c = pos[t[2] as usize];
        // Area-weighted face normal
        let n = cross(sub(b, a), sub(c, a));
        if n.iter().all(|v| v.is_finite()) {
            for &vi in t {
                let acc = &mut accum[vi as usize];
                acc[0] += n[0];
                acc[1] += n[1];
                acc[2] += n[2];
            }
        }
    }
    let mut normals = Vec::with_capacity(pos.len() * 3);
    for acc in accum {
        let l = (acc[0] * acc[0] + acc[1] * acc[1] + acc[2] * acc[2]).sqrt();
        if l > 1e-20 && l.is_finite() {
            normals.push((acc[0] / l) as f32);
            normals.push((acc[1] / l) as f32);
            normals.push((acc[2] / l) as f32);
        } else {
            normals.push(0.0);
            normals.push(1.0);
            normals.push(0.0);
        }
    }
    normals
}

fn from_claykit_mesh(
    mesh: &Mesh,
    uvs: Option<Vec<f32>>,
    uvs_invalidated: bool,
    uv_invalidation_reason: Option<String>,
) -> NativeMeshPayload {
    let mut positions = Vec::with_capacity(mesh.pos.len() * 3);
    for p in &mesh.pos {
        positions.push(p[0] as f32);
        positions.push(p[1] as f32);
        positions.push(p[2] as f32);
    }
    let mut indices = Vec::with_capacity(mesh.tri.len() * 3);
    for t in &mesh.tri {
        indices.push(t[0]);
        indices.push(t[1]);
        indices.push(t[2]);
    }
    let normals = compute_vertex_normals(&mesh.pos, &mesh.tri);
    let (bounds_min, bounds_max) = compute_bounds(&mesh.pos);

    NativeMeshPayload {
        positions,
        normals,
        indices,
        uvs: if uvs_invalidated { None } else { uvs },
        bounds_min,
        bounds_max,
        uvs_invalidated,
        uv_invalidation_reason,
    }
}

/// Weld vertices within `tol` spatial grid distance, then compact unused vertices.
fn weld_with_tolerance(mesh: &mut Mesh, tol: f64) -> usize {
    let before = mesh.pos.len();
    if tol <= 0.0 || before == 0 {
        mesh.weld_exact();
        mesh.compact();
        return before.saturating_sub(mesh.pos.len());
    }
    let inv = 1.0 / tol;
    let mut map: HashMap<(i64, i64, i64), u32> = HashMap::with_capacity(before);
    let mut remap = Vec::with_capacity(before);
    let mut pos = Vec::with_capacity(before);
    for p in &mesh.pos {
        let key = (
            (p[0] * inv).round() as i64,
            (p[1] * inv).round() as i64,
            (p[2] * inv).round() as i64,
        );
        let id = *map.entry(key).or_insert_with(|| {
            let idx = pos.len() as u32;
            pos.push(*p);
            idx
        });
        remap.push(id);
    }
    for t in &mut mesh.tri {
        t[0] = remap[t[0] as usize];
        t[1] = remap[t[1] as usize];
        t[2] = remap[t[2] as usize];
    }
    mesh.pos = pos;
    mesh.tri
        .retain(|t| t[0] != t[1] && t[1] != t[2] && t[0] != t[2]);
    mesh.compact();
    before.saturating_sub(mesh.pos.len())
}

fn count_duplicate_faces(mesh: &Mesh) -> usize {
    let mut seen: HashSet<[u32; 3]> = HashSet::with_capacity(mesh.tri.len());
    let mut dupes = 0usize;
    for t in &mesh.tri {
        let mut k = *t;
        k.sort_unstable();
        if !seen.insert(k) {
            dupes += 1;
        }
    }
    dupes
}

fn remove_degenerate_and_duplicate_faces(mesh: &mut Mesh) -> usize {
    let before = mesh.tri.len();
    let mut seen: HashSet<[u32; 3]> = HashSet::with_capacity(before);
    let pos = &mesh.pos;
    mesh.tri.retain(|t| {
        if t[0] == t[1] || t[1] == t[2] || t[0] == t[2] {
            return false;
        }
        let area2 = len(cross(
            sub(pos[t[1] as usize], pos[t[0] as usize]),
            sub(pos[t[2] as usize], pos[t[0] as usize]),
        ));
        if area2 <= 1e-24 || !area2.is_finite() {
            return false;
        }
        let mut k = *t;
        k.sort_unstable();
        seen.insert(k)
    });
    before.saturating_sub(mesh.tri.len())
}

fn unify_outward_normals(mesh: &mut Mesh) -> (usize, usize) {
    let mut et: HashMap<(u32, u32), Vec<u32>> = HashMap::with_capacity(mesh.tri.len() * 2);
    for (i, t) in mesh.tri.iter().enumerate() {
        for k in 0..3 {
            let a = t[k];
            let b = t[(k + 1) % 3];
            let key = if a < b { (a, b) } else { (b, a) };
            et.entry(key).or_default().push(i as u32);
        }
    }

    let mut done = vec![false; mesh.tri.len()];
    let mut flipped = 0usize;
    for s in 0..mesh.tri.len() {
        if done[s] {
            continue;
        }
        done[s] = true;
        let mut stack = vec![s];
        while let Some(t) = stack.pop() {
            let tr = mesh.tri[t];
            for k in 0..3 {
                let (a, b) = (tr[k], tr[(k + 1) % 3]);
                let key = if a < b { (a, b) } else { (b, a) };
                let Some(list) = et.get(&key) else {
                    continue;
                };
                if list.len() != 2 {
                    continue;
                }
                let o = if list[0] as usize == t {
                    list[1]
                } else {
                    list[0]
                } as usize;
                if done[o] {
                    continue;
                }
                let ot = mesh.tri[o];
                let same_dir = (0..3).any(|j| ot[j] == a && ot[(j + 1) % 3] == b);
                if same_dir {
                    mesh.tri[o] = [ot[0], ot[2], ot[1]];
                    flipped += 1;
                }
                done[o] = true;
                stack.push(o);
            }
        }
    }

    let comps = mesh.split_components();
    let mut inverted_shells = 0usize;
    if comps.len() > 1 || mesh.volume() < 0.0 {
        let mut out = Mesh::new();
        for c in comps {
            if c.volume() < 0.0 {
                out.append(&c.flipped());
                inverted_shells += 1;
            } else {
                out.append(&c);
            }
        }
        *mesh = out;
    }

    (flipped, inverted_shells)
}

fn prepare_solid_for_boolean(mesh: &mut Mesh) {
    mesh.weld_exact();
    mesh.compact();
    let rep = mesh.report();
    if !rep.is_solid() {
        let (repaired, _) = claykit_repair(mesh);
        *mesh = repaired;
    }
}

fn build_box_mesh(min: [f64; 3], max: [f64; 3]) -> Mesh {
    let pos = vec![
        [min[0], min[1], min[2]], // 0
        [max[0], min[1], min[2]], // 1
        [max[0], max[1], min[2]], // 2
        [min[0], max[1], min[2]], // 3
        [min[0], min[1], max[2]], // 4
        [max[0], min[1], max[2]], // 5
        [max[0], max[1], max[2]], // 6
        [min[0], max[1], max[2]], // 7
    ];
    // Outward-facing CCW triangles
    let tri = vec![
        [0, 2, 1],
        [0, 3, 2], // -Z
        [4, 5, 6],
        [4, 6, 7], // +Z
        [0, 1, 5],
        [0, 5, 4], // -Y
        [3, 7, 6],
        [3, 6, 2], // +Y
        [0, 4, 7],
        [0, 7, 3], // -X
        [1, 2, 6],
        [1, 6, 5], // +X
    ];
    Mesh { pos, tri }
}

fn build_halfspace_cutter(mesh: &Mesh, axis: &str, offset: f64, flip: bool) -> Result<Mesh, String> {
    let bb = mesh.bbox();
    let diag = bb.diag().max(1.0);
    let pad = diag * 2.0 + 10.0;
    let mut min = [bb.min[0] - pad, bb.min[1] - pad, bb.min[2] - pad];
    let mut max = [bb.max[0] + pad, bb.max[1] + pad, bb.max[2] + pad];

    let idx = match axis {
        "x" | "X" => 0,
        "y" | "Y" => 1,
        "z" | "Z" => 2,
        other => return Err(format!("invalid cut axis '{}'; expected x, y, or z", other)),
    };

    // By default (flip = false), subtract the +axis side (> offset) so we keep <= offset.
    // When flip = true, subtract the -axis side (< offset) so we keep >= offset.
    if !flip {
        min[idx] = offset;
        if max[idx] <= min[idx] {
            max[idx] = min[idx] + pad;
        }
    } else {
        max[idx] = offset;
        if min[idx] >= max[idx] {
            min[idx] = max[idx] - pad;
        }
    }

    Ok(build_box_mesh(min, max))
}

pub fn validate_mesh_core(buf: &SerializedMeshBuffer) -> Result<MeshValidationReport, String> {
    let raw = to_claykit_mesh(buf)?;
    let (bounds_min, bounds_max) = compute_bounds(&raw.pos);

    let mut welded = raw.clone();
    welded.weld_exact();
    welded.compact();

    let rep = welded.report();
    let duplicate_faces = count_duplicate_faces(&welded);

    let watertight = rep.boundary_edges == 0 && rep.nan == 0 && welded.tri.len() > 0;
    let manifold = rep.nonmanifold_edges == 0 && rep.nonmanifold_vertices == 0;

    let mut issues = Vec::new();
    if rep.boundary_edges > 0 {
        issues.push(format!("{} open boundary edge(s)", rep.boundary_edges));
    }
    if rep.nonmanifold_edges > 0 {
        issues.push(format!("{} non-manifold edge(s)", rep.nonmanifold_edges));
    }
    if rep.nonmanifold_vertices > 0 {
        issues.push(format!("{} non-manifold vertex/vertices", rep.nonmanifold_vertices));
    }
    if rep.misoriented_edges > 0 {
        issues.push(format!("{} inconsistently oriented edge(s)", rep.misoriented_edges));
    }
    if rep.degenerate > 0 {
        issues.push(format!("{} degenerate zero-area face(s)", rep.degenerate));
    }
    if duplicate_faces > 0 {
        issues.push(format!("{} duplicate face(s)", duplicate_faces));
    }
    if rep.nan > 0 {
        issues.push(format!("{} non-finite coordinate(s)", rep.nan));
    }

    Ok(MeshValidationReport {
        watertight,
        manifold,
        non_manifold_edges: rep.nonmanifold_edges,
        boundary_edges: rep.boundary_edges,
        degenerate_faces: rep.degenerate,
        duplicate_faces,
        vertex_count: raw.pos.len(),
        triangle_count: raw.tri.len(),
        bounds_min,
        bounds_max,
        issues,
    })
}

pub fn boolean_op_core(
    op: &str,
    mesh_a: &SerializedMeshBuffer,
    mesh_b: &SerializedMeshBuffer,
) -> Result<NativeMeshPayload, String> {
    let bool_op = match op {
        "union" => BoolOp::Union,
        "subtract" => BoolOp::Difference,
        "intersect" => BoolOp::Intersection,
        other => return Err(format!("unsupported boolean op '{}'", other)),
    };

    let mut a = to_claykit_mesh(mesh_a)?;
    let mut b = to_claykit_mesh(mesh_b)?;
    prepare_solid_for_boolean(&mut a);
    prepare_solid_for_boolean(&mut b);

    let res = boolean(&a, &b, bool_op).map_err(|e| format!("boolean {} failed: {}", op, e))?;
    Ok(from_claykit_mesh(
        &res,
        None,
        true,
        Some("Solid Boolean operation alters mesh topology and invalidates original UVs.".to_string()),
    ))
}

pub fn plane_cut_core(
    mesh_buf: &SerializedMeshBuffer,
    axis: &str,
    offset: f64,
    flip: bool,
) -> Result<NativeMeshPayload, String> {
    if !offset.is_finite() {
        return Err("plane cut offset must be finite".to_string());
    }
    let mut mesh = to_claykit_mesh(mesh_buf)?;
    prepare_solid_for_boolean(&mut mesh);

    let cutter = build_halfspace_cutter(&mesh, axis, offset, flip)?;
    let res = boolean(&mesh, &cutter, BoolOp::Difference)
        .map_err(|e| format!("plane cut failed: {}", e))?;

    Ok(from_claykit_mesh(
        &res,
        None,
        true,
        Some("Plane cut modifies mesh topology and invalidates UVs along the cut.".to_string()),
    ))
}

pub fn repair_mesh_core(
    mesh_buf: &SerializedMeshBuffer,
    op: &str,
) -> Result<NativeMeshPayload, String> {
    let mut mesh = to_claykit_mesh(mesh_buf)?;

    match op {
        "weld_normals" => {
            let diag = mesh.bbox().diag();
            let tol = (diag * 1e-6).max(1e-6);
            let welded = weld_with_tolerance(&mut mesh, tol);
            let removed = remove_degenerate_and_duplicate_faces(&mut mesh);
            let (flipped, inverted) = unify_outward_normals(&mut mesh);
            let topology_changed = welded > 0 || removed > 0 || flipped > 0 || inverted > 0;
            Ok(from_claykit_mesh(
                &mesh,
                if topology_changed { None } else { mesh_buf.uvs.clone() },
                topology_changed && mesh_buf.uvs.is_some(),
                if topology_changed && mesh_buf.uvs.is_some() {
                    Some("Vertex welding and face cleanup re-indexed vertices, invalidating original UVs.".to_string())
                } else {
                    None
                },
            ))
        }
        "make_watertight" => {
            let diag = mesh.bbox().diag();
            let tol = (diag * 1e-6).max(1e-6);
            let _ = weld_with_tolerance(&mut mesh, tol);
            let (repaired, notes) = claykit_repair(&mesh);
            let topology_changed = !notes.is_empty() || repaired.pos.len() != mesh_buf.positions.len() / 3;
            Ok(from_claykit_mesh(
                &repaired,
                if topology_changed { None } else { mesh_buf.uvs.clone() },
                topology_changed && mesh_buf.uvs.is_some(),
                if topology_changed && mesh_buf.uvs.is_some() {
                    Some("Watertight repair closed holes and re-indexed vertices, invalidating original UVs.".to_string())
                } else {
                    None
                },
            ))
        }
        "auto_level" => {
            let bb = mesh.bbox();
            let min_y = bb.min[1];
            if min_y.is_finite() && min_y != 0.0 {
                for p in &mut mesh.pos {
                    p[1] -= min_y;
                }
            }
            Ok(from_claykit_mesh(&mesh, mesh_buf.uvs.clone(), false, None))
        }
        other => Err(format!("unsupported repair op '{}'", other)),
    }
}

#[tauri::command]
pub fn geom_boolean_op(
    op: String,
    mesh_a: SerializedMeshBuffer,
    mesh_b: SerializedMeshBuffer,
) -> Result<NativeMeshPayload, String> {
    boolean_op_core(&op, &mesh_a, &mesh_b)
}

#[tauri::command]
pub fn geom_plane_cut(
    mesh: SerializedMeshBuffer,
    axis: String,
    offset: f64,
    flip: bool,
) -> Result<NativeMeshPayload, String> {
    plane_cut_core(&mesh, &axis, offset, flip)
}

#[tauri::command]
pub fn geom_validate_mesh(mesh: SerializedMeshBuffer) -> Result<MeshValidationReport, String> {
    validate_mesh_core(&mesh)
}

#[tauri::command]
pub fn geom_repair_mesh(
    mesh: SerializedMeshBuffer,
    op: String,
) -> Result<NativeMeshPayload, String> {
    repair_mesh_core(&mesh, &op)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn box_buffer(min: [f32; 3], max: [f32; 3]) -> SerializedMeshBuffer {
        let m = build_box_mesh(
            [min[0] as f64, min[1] as f64, min[2] as f64],
            [max[0] as f64, max[1] as f64, max[2] as f64],
        );
        let payload = from_claykit_mesh(&m, None, false, None);
        SerializedMeshBuffer {
            positions: payload.positions,
            normals: payload.normals,
            indices: payload.indices,
            uvs: None,
        }
    }

    #[test]
    fn test_boolean_union_subtract_intersect() {
        let a = box_buffer([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]);
        let b = box_buffer([0.0, -0.5, -0.5], [1.0, 0.5, 0.5]);

        let u = boolean_op_core("union", &a, &b).expect("union failed");
        let u_rep = validate_mesh_core(&SerializedMeshBuffer {
            positions: u.positions.clone(),
            normals: u.normals.clone(),
            indices: u.indices.clone(),
            uvs: None,
        })
        .unwrap();
        assert!(u_rep.watertight && u_rep.manifold);
        assert!(u.uvs_invalidated);

        let s = boolean_op_core("subtract", &a, &b).expect("subtract failed");
        let s_rep = validate_mesh_core(&SerializedMeshBuffer {
            positions: s.positions.clone(),
            normals: s.normals.clone(),
            indices: s.indices.clone(),
            uvs: None,
        })
        .unwrap();
        assert!(s_rep.watertight && s_rep.manifold);
        assert!((s.bounds_max[0] - 0.0).abs() < 1e-4);

        let i = boolean_op_core("intersect", &a, &b).expect("intersect failed");
        let i_rep = validate_mesh_core(&SerializedMeshBuffer {
            positions: i.positions.clone(),
            normals: i.normals.clone(),
            indices: i.indices.clone(),
            uvs: None,
        })
        .unwrap();
        assert!(i_rep.watertight && i_rep.manifold);
        assert!((i.bounds_min[0] - 0.0).abs() < 1e-4);
        assert!((i.bounds_max[0] - 0.5).abs() < 1e-4);
    }

    #[test]
    fn test_plane_cut_both_sides() {
        let a = box_buffer([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]);

        let keep_bottom = plane_cut_core(&a, "y", 0.0, false).expect("plane cut bottom failed");
        assert!(keep_bottom.bounds_max[1] <= 1e-4);
        assert!((keep_bottom.bounds_min[1] + 0.5).abs() < 1e-4);

        let keep_top = plane_cut_core(&a, "y", 0.0, true).expect("plane cut top failed");
        assert!(keep_top.bounds_min[1] >= -1e-4);
        assert!((keep_top.bounds_max[1] - 0.5).abs() < 1e-4);
    }

    #[test]
    fn test_validate_and_repair_mesh() {
        let mut a = box_buffer([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]);
        // Remove last triangle to create an open boundary hole
        a.indices.truncate(a.indices.len() - 3);

        let bad_rep = validate_mesh_core(&a).expect("validate failed");
        assert!(!bad_rep.watertight);
        assert!(bad_rep.boundary_edges > 0);

        let repaired = repair_mesh_core(&a, "make_watertight").expect("repair failed");
        let good_rep = validate_mesh_core(&SerializedMeshBuffer {
            positions: repaired.positions,
            normals: repaired.normals,
            indices: repaired.indices,
            uvs: None,
        })
        .unwrap();
        assert!(good_rep.watertight);
        assert_eq!(good_rep.boundary_edges, 0);
    }

    #[test]
    fn test_repair_auto_level_preserves_uvs() {
        let mut a = box_buffer([-0.5, 1.0, -0.5], [0.5, 2.0, 0.5]);
        let vert_count = a.positions.len() / 3;
        a.uvs = Some(vec![0.5; vert_count * 2]);

        let leveled = repair_mesh_core(&a, "auto_level").expect("auto_level failed");
        assert!((leveled.bounds_min[1] - 0.0).abs() < 1e-5);
        assert!((leveled.bounds_max[1] - 1.0).abs() < 1e-5);
        assert!(!leveled.uvs_invalidated);
        assert!(leveled.uvs.is_some());
    }
}
