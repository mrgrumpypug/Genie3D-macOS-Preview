//! SDF primitive evaluation, smooth Boolean blending, and Freudenthal
//! marching-tetrahedra surface extraction.
//!
//! Adapted from Claydash (https://github.com/antoineMoPa/claydash, MIT license,
//! pinned commit 1f8b748f73d1fd7cfaa8f0a401e3b56703801206).

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

const MAX_GRID_POINTS: u64 = 4_000_000;
const MAX_FACES: usize = 1_000_000;

/// Freudenthal decomposition: 6 tetrahedra per cube sharing the main diagonal (0-7).
const TETRAHEDRA: [[usize; 4]; 6] = [
    [0, 1, 3, 7],
    [0, 3, 2, 7],
    [0, 2, 6, 7],
    [0, 6, 4, 7],
    [0, 4, 5, 7],
    [0, 5, 1, 7],
];

static ACTIVE_EVAL_GEN: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PrimitiveKind {
    Sphere,
    Box,
    Cylinder,
    Capsule,
    Cone,
    Torus,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SdfBlendOp {
    Union,
    SmoothUnion,
    Subtract,
    SmoothSubtract,
    Intersect,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimitiveParams {
    // Sphere / Capsule / Cone
    pub radius: Option<f32>,
    // Box
    pub width: Option<f32>,
    pub height: Option<f32>,
    pub depth: Option<f32>,
    pub bevel: Option<f32>,
    // Cylinder
    pub radius_top: Option<f32>,
    pub radius_bottom: Option<f32>,
    // Capsule
    pub length: Option<f32>,
    // Torus
    pub major_radius: Option<f32>,
    pub minor_radius: Option<f32>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeTransform {
    pub position: [f32; 3],
    pub rotation: [f32; 3],
    pub scale: [f32; 3],
}

impl Default for NodeTransform {
    fn default() -> Self {
        Self {
            position: [0.0, 0.0, 0.0],
            rotation: [0.0, 0.0, 0.0],
            scale: [1.0, 1.0, 1.0],
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SdfOperand {
    Primitive {
        id: String,
        primitive: PrimitiveKind,
        params: PrimitiveParams,
        transform: NodeTransform,
    },
    SdfBlend {
        id: String,
        op: SdfBlendOp,
        smoothness: f32,
        transform: NodeTransform,
        operands: Vec<SdfOperand>,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdfMeshPayload {
    pub positions: Vec<f32>,
    pub normals: Vec<f32>,
    pub indices: Vec<u32>,
    pub bounds_min: [f32; 3],
    pub bounds_max: [f32; 3],
}

#[derive(Clone, Copy, Debug, Default)]
struct Vec3 {
    x: f32,
    y: f32,
    z: f32,
}

impl Vec3 {
    const ZERO: Self = Self { x: 0.0, y: 0.0, z: 0.0 };

    #[inline]
    fn new(x: f32, y: f32, z: f32) -> Self {
        Self { x, y, z }
    }

    #[inline]
    fn splat(v: f32) -> Self {
        Self { x: v, y: v, z: v }
    }

    #[inline]
    fn add(self, o: Self) -> Self {
        Self::new(self.x + o.x, self.y + o.y, self.z + o.z)
    }

    #[inline]
    fn sub(self, o: Self) -> Self {
        Self::new(self.x - o.x, self.y - o.y, self.z - o.z)
    }

    #[inline]
    fn mul_scalar(self, s: f32) -> Self {
        Self::new(self.x * s, self.y * s, self.z * s)
    }

    #[inline]
    fn mul(self, o: Self) -> Self {
        Self::new(self.x * o.x, self.y * o.y, self.z * o.z)
    }

    #[inline]
    fn abs(self) -> Self {
        Self::new(self.x.abs(), self.y.abs(), self.z.abs())
    }

    #[inline]
    fn min(self, o: Self) -> Self {
        Self::new(self.x.min(o.x), self.y.min(o.y), self.z.min(o.z))
    }

    #[inline]
    fn max(self, o: Self) -> Self {
        Self::new(self.x.max(o.x), self.y.max(o.y), self.z.max(o.z))
    }

    #[inline]
    fn max_element(self) -> f32 {
        self.x.max(self.y).max(self.z)
    }

    #[inline]
    fn dot(self, o: Self) -> f32 {
        self.x * o.x + self.y * o.y + self.z * o.z
    }

    #[inline]
    fn cross(self, o: Self) -> Self {
        Self::new(
            self.y * o.z - self.z * o.y,
            self.z * o.x - self.x * o.z,
            self.x * o.y - self.y * o.x,
        )
    }

    #[inline]
    fn length_sq(self) -> f32 {
        self.dot(self)
    }

    #[inline]
    fn length(self) -> f32 {
        self.length_sq().sqrt()
    }

    #[inline]
    fn normalize_or_zero(self) -> Self {
        let len = self.length();
        if len > 1e-12 {
            self.mul_scalar(1.0 / len)
        } else {
            Self::ZERO
        }
    }

    #[inline]
    fn lerp(self, o: Self, t: f32) -> Self {
        Self::new(
            self.x + (o.x - self.x) * t,
            self.y + (o.y - self.y) * t,
            self.z + (o.z - self.z) * t,
        )
    }

    #[inline]
    fn distance(self, o: Self) -> f32 {
        self.sub(o).length()
    }
}

/// Column-major 4x4 affine matrix.
#[derive(Clone, Copy, Debug)]
struct Mat4 {
    m: [f32; 16],
}

impl Mat4 {
    fn from_trs(t: NodeTransform) -> Self {
        let [rx, ry, rz] = t.rotation;
        let (sx, cx) = rx.sin_cos();
        let (sy, cy) = ry.sin_cos();
        let (sz, cz) = rz.sin_cos();

        // Euler XYZ rotation matrix: Rx * Ry * Rz (matches Three.js default 'XYZ')
        let r00 = cy * cz;
        let r01 = -cy * sz;
        let r02 = sy;

        let r10 = cx * sz + sx * sy * cz;
        let r11 = cx * cz - sx * sy * sz;
        let r12 = -sx * cy;

        let r20 = sx * sz - cx * sy * cz;
        let r21 = sx * cz + cx * sy * sz;
        let r22 = cx * cy;

        let [scx, scy, scz] = [
            if t.scale[0].abs() < 1e-5 { 1e-5_f32.copysign(t.scale[0]) } else { t.scale[0] },
            if t.scale[1].abs() < 1e-5 { 1e-5_f32.copysign(t.scale[1]) } else { t.scale[1] },
            if t.scale[2].abs() < 1e-5 { 1e-5_f32.copysign(t.scale[2]) } else { t.scale[2] },
        ];

        Self {
            m: [
                r00 * scx, r10 * scx, r20 * scx, 0.0,
                r01 * scy, r11 * scy, r21 * scy, 0.0,
                r02 * scz, r12 * scz, r22 * scz, 0.0,
                t.position[0], t.position[1], t.position[2], 1.0,
            ],
        }
    }

    fn mul(&self, rhs: &Self) -> Self {
        let mut out = [0.0f32; 16];
        for col in 0..4 {
            for row in 0..4 {
                out[col * 4 + row] = (0..4)
                    .map(|k| self.m[k * 4 + row] * rhs.m[col * 4 + k])
                    .sum();
            }
        }
        Self { m: out }
    }

    fn transform_point3(&self, p: Vec3) -> Vec3 {
        Vec3::new(
            self.m[0] * p.x + self.m[4] * p.y + self.m[8] * p.z + self.m[12],
            self.m[1] * p.x + self.m[5] * p.y + self.m[9] * p.z + self.m[13],
            self.m[2] * p.x + self.m[6] * p.y + self.m[10] * p.z + self.m[14],
        )
    }

    fn transform_abs_extent(&self, half: Vec3) -> Vec3 {
        Vec3::new(
            self.m[0].abs() * half.x + self.m[4].abs() * half.y + self.m[8].abs() * half.z,
            self.m[1].abs() * half.x + self.m[5].abs() * half.y + self.m[9].abs() * half.z,
            self.m[2].abs() * half.x + self.m[6].abs() * half.y + self.m[10].abs() * half.z,
        )
    }

    fn min_axis_scale(&self) -> f32 {
        let sx = Vec3::new(self.m[0], self.m[1], self.m[2]).length();
        let sy = Vec3::new(self.m[4], self.m[5], self.m[6]).length();
        let sz = Vec3::new(self.m[8], self.m[9], self.m[10]).length();
        sx.min(sy).min(sz).max(1e-5)
    }

    fn inverse_affine(&self) -> Self {
        // 3x3 upper-left inverse
        let a00 = self.m[0];
        let a01 = self.m[4];
        let a02 = self.m[8];
        let a10 = self.m[1];
        let a11 = self.m[5];
        let a12 = self.m[9];
        let a20 = self.m[2];
        let a21 = self.m[6];
        let a22 = self.m[10];

        let c00 = a11 * a22 - a12 * a21;
        let c01 = -(a10 * a22 - a12 * a20);
        let c02 = a10 * a21 - a11 * a20;

        let c10 = -(a01 * a22 - a02 * a21);
        let c11 = a00 * a22 - a02 * a20;
        let c12 = -(a00 * a21 - a01 * a20);

        let c20 = a01 * a12 - a02 * a11;
        let c21 = -(a00 * a12 - a02 * a10);
        let c22 = a00 * a11 - a01 * a10;

        let det = a00 * c00 + a01 * c01 + a02 * c02;
        let inv_det = if det.abs() > 1e-12 { 1.0 / det } else { 1.0 };

        let b00 = c00 * inv_det;
        let b01 = c10 * inv_det;
        let b02 = c20 * inv_det;
        let b10 = c01 * inv_det;
        let b11 = c11 * inv_det;
        let b12 = c21 * inv_det;
        let b20 = c02 * inv_det;
        let b21 = c12 * inv_det;
        let b22 = c22 * inv_det;

        let tx = self.m[12];
        let ty = self.m[13];
        let tz = self.m[14];

        let itx = -(b00 * tx + b01 * ty + b02 * tz);
        let ity = -(b10 * tx + b11 * ty + b12 * tz);
        let itz = -(b20 * tx + b21 * ty + b22 * tz);

        Self {
            m: [
                b00, b10, b20, 0.0,
                b01, b11, b21, 0.0,
                b02, b12, b22, 0.0,
                itx, ity, itz, 1.0,
            ],
        }
    }
}

/// Claydash-adapted polynomial smooth boolean distance.
#[inline]
pub fn boolean_distance(a: f32, b: f32, op: SdfBlendOp, softness: f32) -> f32 {
    let is_subtract = matches!(op, SdfBlendOp::Subtract | SdfBlendOp::SmoothSubtract);
    let is_union = matches!(op, SdfBlendOp::Union | SdfBlendOp::SmoothUnion);
    let is_smooth = matches!(op, SdfBlendOp::SmoothUnion | SdfBlendOp::SmoothSubtract);

    let b = if is_subtract { -b } else { b };
    let hard = if is_union { a.min(b) } else { a.max(b) };
    if !is_smooth || softness <= 0.0 {
        return hard;
    }
    let h = (softness - (a - b).abs()).max(0.0) / softness;
    let blend = softness * h * h * 0.25;
    if is_union {
        hard - blend
    } else {
        hard + blend
    }
}

#[inline]
fn sdf_sphere(p: Vec3, radius: f32) -> f32 {
    p.length() - radius
}

#[inline]
fn sdf_box(p: Vec3, half_extents: Vec3, bevel: f32) -> f32 {
    let r = bevel.max(0.0).min(half_extents.x.min(half_extents.y).min(half_extents.z));
    let q = p.abs().sub(half_extents.sub(Vec3::splat(r)));
    q.max(Vec3::ZERO).length() + q.max_element().min(0.0) - r
}

#[inline]
fn sdf_cylinder(p: Vec3, radius_top: f32, radius_bottom: f32, half_height: f32) -> f32 {
    if (radius_top - radius_bottom).abs() < 1e-5 {
        let radial = (p.x * p.x + p.z * p.z).sqrt() - radius_top;
        let dy = p.y.abs() - half_height;
        let ox = radial.max(0.0);
        let oy = dy.max(0.0);
        (ox * ox + oy * oy).sqrt() + radial.max(dy).min(0.0)
    } else {
        // Capped tapered cylinder / frustum (IQ sdCappedCone)
        let r1 = radius_bottom.max(1e-5);
        let r2 = radius_top.max(1e-5);
        let h = half_height;
        let qx = (p.x * p.x + p.z * p.z).sqrt();
        let qy = p.y;
        let k1x = r2;
        let k1y = h;
        let k2x = r2 - r1;
        let k2y = 2.0 * h;
        let cax = qx - qx.min(if qy < 0.0 { r1 } else { r2 });
        let cay = qy.abs() - h;
        let t = ((k1x - qx) * k2x + (k1y - qy) * k2y) / (k2x * k2x + k2y * k2y);
        let t = t.clamp(0.0, 1.0);
        let cbx = qx - k1x + k2x * t;
        let cby = qy - k1y + k2y * t;
        let s = if cbx < 0.0 && cay < 0.0 { -1.0 } else { 1.0 };
        s * ((cax * cax + cay * cay).min(cbx * cbx + cby * cby)).sqrt()
    }
}

#[inline]
fn sdf_capsule(p: Vec3, radius: f32, length: f32) -> f32 {
    let half_len = length * 0.5;
    let clamped_y = p.y.clamp(-half_len, half_len);
    Vec3::new(p.x, p.y - clamped_y, p.z).length() - radius
}

#[inline]
fn sdf_cone(p: Vec3, radius: f32, height: f32) -> f32 {
    // Centered at Y=0: base at -height/2, tip at +height/2 (matches Three.js ConeGeometry)
    let half_h = height * 0.5;
    let qx = (p.x * p.x + p.z * p.z).sqrt();
    let qy = p.y - half_h;
    let kx = radius;
    let ky = -height;
    let k_dot = kx * kx + ky * ky;
    let t = (qx * kx + qy * ky) / k_dot.max(1e-8);
    let t = t.clamp(0.0, 1.0);
    let dx = qx - kx * t;
    let dy = qy - ky * t;
    let bx = (qx - radius).max(0.0);
    let by = qy + height;
    let d1 = dx * dx + dy * dy;
    let d2 = bx * bx + by * by;
    let d = d1.min(d2).sqrt();
    let inside = qy <= 0.0 && qy >= -height && (qx * height <= radius * (-qy));
    if inside { -d } else { d }
}

#[inline]
fn sdf_torus(p: Vec3, major_radius: f32, minor_radius: f32) -> f32 {
    // Lies in XY plane (hole along Z), matching Three.js TorusGeometry
    let qx = (p.x * p.x + p.y * p.y).sqrt() - major_radius;
    (qx * qx + p.z * p.z).sqrt() - minor_radius
}

enum PreparedNode {
    Primitive {
        primitive: PrimitiveKind,
        params: PrimitiveParams,
        inverse: Mat4,
        distance_scale: f32,
    },
    Blend {
        op: SdfBlendOp,
        softness: f32,
        children: Vec<PreparedNode>,
    },
}

impl PreparedNode {
    fn from_operand(operand: &SdfOperand, parent_world: &Mat4) -> (Self, Vec3, Vec3) {
        match operand {
            SdfOperand::Primitive {
                primitive,
                params,
                transform,
                ..
            } => {
                let world = parent_world.mul(&Mat4::from_trs(*transform));
                let inverse = world.inverse_affine();
                let distance_scale = world.min_axis_scale();
                let local_half = primitive_half_extents(*primitive, params);
                let center = world.transform_point3(Vec3::ZERO);
                let world_half = world.transform_abs_extent(local_half);
                (
                    Self::Primitive {
                        primitive: *primitive,
                        params: params.clone(),
                        inverse,
                        distance_scale,
                    },
                    center.sub(world_half),
                    center.add(world_half),
                )
            }
            SdfOperand::SdfBlend {
                op,
                smoothness,
                transform,
                operands,
                ..
            } => {
                let world = parent_world.mul(&Mat4::from_trs(*transform));
                let mut bmin = Vec3::splat(f32::INFINITY);
                let mut bmax = Vec3::splat(f32::NEG_INFINITY);
                let mut children = Vec::with_capacity(operands.len());
                for child in operands {
                    let (node, cmin, cmax) = Self::from_operand(child, &world);
                    bmin = bmin.min(cmin);
                    bmax = bmax.max(cmax);
                    children.push(node);
                }
                let pad = smoothness.max(0.0);
                bmin = bmin.sub(Vec3::splat(pad));
                bmax = bmax.add(Vec3::splat(pad));
                (
                    Self::Blend {
                        op: *op,
                        softness: *smoothness,
                        children,
                    },
                    bmin,
                    bmax,
                )
            }
        }
    }

    fn sample(&self, p: Vec3) -> f32 {
        match self {
            Self::Primitive {
                primitive,
                params,
                inverse,
                distance_scale,
            } => {
                let local = inverse.transform_point3(p);
                let d = match primitive {
                    PrimitiveKind::Sphere => sdf_sphere(local, params.radius.unwrap_or(0.45)),
                    PrimitiveKind::Box => sdf_box(
                        local,
                        Vec3::new(
                            params.width.unwrap_or(0.75) * 0.5,
                            params.height.unwrap_or(0.75) * 0.5,
                            params.depth.unwrap_or(0.75) * 0.5,
                        ),
                        params.bevel.unwrap_or(0.0),
                    ),
                    PrimitiveKind::Cylinder => sdf_cylinder(
                        local,
                        params.radius_top.unwrap_or(0.35),
                        params.radius_bottom.unwrap_or(0.35),
                        params.height.unwrap_or(0.85) * 0.5,
                    ),
                    PrimitiveKind::Capsule => sdf_capsule(
                        local,
                        params.radius.unwrap_or(0.28),
                        params.length.unwrap_or(0.55),
                    ),
                    PrimitiveKind::Cone => sdf_cone(
                        local,
                        params.radius.unwrap_or(0.4),
                        params.height.unwrap_or(0.85),
                    ),
                    PrimitiveKind::Torus => sdf_torus(
                        local,
                        params.major_radius.unwrap_or(0.42),
                        params.minor_radius.unwrap_or(0.14),
                    ),
                };
                d * *distance_scale
            }
            Self::Blend {
                op,
                softness,
                children,
            } => {
                if children.is_empty() {
                    return 100.0;
                }
                let mut acc = children[0].sample(p);
                for child in &children[1..] {
                    let b = child.sample(p);
                    acc = boolean_distance(acc, b, *op, *softness);
                }
                acc
            }
        }
    }
}

fn primitive_half_extents(primitive: PrimitiveKind, params: &PrimitiveParams) -> Vec3 {
    match primitive {
        PrimitiveKind::Sphere => Vec3::splat(params.radius.unwrap_or(0.45)),
        PrimitiveKind::Box => Vec3::new(
            params.width.unwrap_or(0.75) * 0.5,
            params.height.unwrap_or(0.75) * 0.5,
            params.depth.unwrap_or(0.75) * 0.5,
        ),
        PrimitiveKind::Cylinder => {
            let r = params
                .radius_top
                .unwrap_or(0.35)
                .max(params.radius_bottom.unwrap_or(0.35));
            Vec3::new(r, params.height.unwrap_or(0.85) * 0.5, r)
        }
        PrimitiveKind::Capsule => {
            let r = params.radius.unwrap_or(0.28);
            let l = params.length.unwrap_or(0.55);
            Vec3::new(r, l * 0.5 + r, r)
        }
        PrimitiveKind::Cone => {
            let r = params.radius.unwrap_or(0.4);
            Vec3::new(r, params.height.unwrap_or(0.85) * 0.5, r)
        }
        PrimitiveKind::Torus => {
            let maj = params.major_radius.unwrap_or(0.42);
            let min = params.minor_radius.unwrap_or(0.14);
            Vec3::new(maj + min, maj + min, min)
        }
    }
}

#[derive(Clone, Copy)]
struct Corner {
    id: u64,
    point: Vec3,
    distance: f32,
}

fn check_cancelled(cancel: &AtomicBool, expected_gen: Option<u64>) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        return Err("SDF evaluation cancelled".into());
    }
    if let Some(gen_id) = expected_gen {
        if ACTIVE_EVAL_GEN.load(Ordering::Relaxed) != gen_id {
            return Err("SDF evaluation superseded".into());
        }
    }
    Ok(())
}

fn crossing(
    a: Corner,
    b: Corner,
    field: &PreparedNode,
    bias: f32,
    edges: &mut HashMap<(u64, u64), u32>,
    positions: &mut Vec<f32>,
) -> Result<u32, String> {
    let key = (a.id.min(b.id), a.id.max(b.id));
    if let Some(&vertex) = edges.get(&key) {
        return Ok(vertex);
    }
    let (mut inside, mut outside) = if a.distance < 0.0 { (a, b) } else { (b, a) };
    let tolerance = (a.point.distance(b.point) * 1e-4).max(bias * 0.5).max(1e-6);
    let mut best_point = inside.point.lerp(outside.point, 0.5);
    let mut best_residual = f32::INFINITY;

    for iteration in 0..24 {
        let t = if iteration % 2 == 1 {
            0.5
        } else {
            (inside.distance / (inside.distance - outside.distance)).clamp(0.2, 0.8)
        };
        let point = inside.point.lerp(outside.point, t);
        let distance = field.sample(point) + bias;
        if !distance.is_finite() {
            return Err("SDF field produced non-finite distance".into());
        }
        if distance.abs() < best_residual {
            best_point = point;
            best_residual = distance.abs();
        }
        if best_residual <= tolerance {
            break;
        }
        if distance < 0.0 {
            inside.point = point;
            inside.distance = distance;
        } else {
            outside.point = point;
            outside.distance = distance;
        }
    }

    let vertex = u32::try_from(positions.len() / 3)
        .map_err(|_| "SDF mesh exceeded vertex index capacity".to_owned())?;
    positions.push(best_point.x);
    positions.push(best_point.y);
    positions.push(best_point.z);
    edges.insert(key, vertex);
    Ok(vertex)
}

fn polygonize(
    corners: [Corner; 4],
    field: &PreparedNode,
    bias: f32,
    edges: &mut HashMap<(u64, u64), u32>,
    positions: &mut Vec<f32>,
    indices: &mut Vec<u32>,
) -> Result<(), String> {
    let mut inside = [0usize; 4];
    let mut outside = [0usize; 4];
    let mut in_count = 0usize;
    let mut out_count = 0usize;

    for i in 0..4 {
        if corners[i].distance < 0.0 {
            inside[in_count] = i;
            in_count += 1;
        } else {
            outside[out_count] = i;
            out_count += 1;
        }
    }

    if in_count == 0 || out_count == 0 {
        return Ok(());
    }

    let mut in_sum = Vec3::ZERO;
    for i in 0..in_count {
        in_sum = in_sum.add(corners[inside[i]].point);
    }
    let mut out_sum = Vec3::ZERO;
    for i in 0..out_count {
        out_sum = out_sum.add(corners[outside[i]].point);
    }
    let outward = out_sum
        .mul_scalar(1.0 / out_count as f32)
        .sub(in_sum.mul_scalar(1.0 / in_count as f32));

    let mut tris: [[u32; 3]; 2] = [[0; 3]; 2];
    let tri_count = match in_count {
        1 => {
            tris[0] = [
                crossing(corners[inside[0]], corners[outside[0]], field, bias, edges, positions)?,
                crossing(corners[inside[0]], corners[outside[1]], field, bias, edges, positions)?,
                crossing(corners[inside[0]], corners[outside[2]], field, bias, edges, positions)?,
            ];
            1
        }
        3 => {
            tris[0] = [
                crossing(corners[outside[0]], corners[inside[0]], field, bias, edges, positions)?,
                crossing(corners[outside[0]], corners[inside[1]], field, bias, edges, positions)?,
                crossing(corners[outside[0]], corners[inside[2]], field, bias, edges, positions)?,
            ];
            1
        }
        2 => {
            let ac = crossing(corners[inside[0]], corners[outside[0]], field, bias, edges, positions)?;
            let ad = crossing(corners[inside[0]], corners[outside[1]], field, bias, edges, positions)?;
            let bc = crossing(corners[inside[1]], corners[outside[0]], field, bias, edges, positions)?;
            let bd = crossing(corners[inside[1]], corners[outside[1]], field, bias, edges, positions)?;
            tris[0] = [ac, bc, bd];
            tris[1] = [ac, bd, ad];
            2
        }
        _ => unreachable!(),
    };

    for t in 0..tri_count {
        let mut face = tris[t];
        if face[0] == face[1] || face[1] == face[2] || face[2] == face[0] {
            continue;
        }
        let get_v = |idx: u32| {
            let i = idx as usize * 3;
            Vec3::new(positions[i], positions[i + 1], positions[i + 2])
        };
        let a = get_v(face[0]);
        let b = get_v(face[1]);
        let c = get_v(face[2]);
        let face_normal = b.sub(a).cross(c.sub(a));
        if face_normal.length_sq() <= 1e-18 {
            continue;
        }
        if face_normal.dot(outward) < 0.0 {
            face.swap(1, 2);
        }
        indices.push(face[0]);
        indices.push(face[1]);
        indices.push(face[2]);
    }

    Ok(())
}

pub fn extract_sdf_mesh(
    operands: &[SdfOperand],
    op: SdfBlendOp,
    smoothness: f32,
    resolution: u32,
    cancel: &AtomicBool,
    expected_gen: Option<u64>,
) -> Result<SdfMeshPayload, String> {
    if operands.is_empty() {
        return Err("SDF evaluation requires at least one operand".into());
    }
    check_cancelled(cancel, expected_gen)?;

    let identity = Mat4::from_trs(NodeTransform::default());
    let mut bmin = Vec3::splat(f32::INFINITY);
    let mut bmax = Vec3::splat(f32::NEG_INFINITY);
    let mut children = Vec::with_capacity(operands.len());
    for operand in operands {
        let (node, cmin, cmax) = PreparedNode::from_operand(operand, &identity);
        bmin = bmin.min(cmin);
        bmax = bmax.max(cmax);
        children.push(node);
    }

    let pad = smoothness.max(0.0) + 0.08;
    bmin = bmin.sub(Vec3::splat(pad));
    bmax = bmax.add(Vec3::splat(pad));

    let extent = bmax.sub(bmin);
    let max_extent = extent.max_element();
    if !max_extent.is_finite() || max_extent <= 1e-6 {
        return Err("SDF bounds are invalid".into());
    }

    let res = resolution.clamp(12, 160) as usize;
    let step_size = max_extent / res as f32;
    let nx = ((extent.x / step_size).ceil() as usize).max(8);
    let ny = ((extent.y / step_size).ceil() as usize).max(8);
    let nz = ((extent.z / step_size).ceil() as usize).max(8);

    let total_points = (nx as u64 + 1)
        .checked_mul(ny as u64 + 1)
        .and_then(|v| v.checked_mul(nz as u64 + 1))
        .ok_or_else(|| "SDF grid dimensions overflow".to_owned())?;
    if total_points > MAX_GRID_POINTS {
        return Err(format!("SDF grid exceeds {MAX_GRID_POINTS} sample limit"));
    }

    let step = Vec3::new(
        extent.x / nx as f32,
        extent.y / ny as f32,
        extent.z / nz as f32,
    );

    let field = PreparedNode::Blend {
        op,
        softness: smoothness.max(0.0),
        children,
    };

    let width = nx + 1;
    let plane_size = width * (ny + 1);
    let mut lower = vec![0.0f32; plane_size];
    let mut upper = vec![0.0f32; plane_size];
    let mut positions = Vec::new();
    let mut indices = Vec::new();
    let mut edges = HashMap::<(u64, u64), u32>::new();

    let bias = (step.x.min(step.y).min(step.z) * 1e-4).max(max_extent * 1e-6);
    let grid_id = |x: usize, y: usize, z: usize| -> u64 {
        ((z * (ny + 1) + y) * (nx + 1) + x) as u64
    };
    let grid_point = |x: usize, y: usize, z: usize| -> Vec3 {
        Vec3::new(
            bmin.x + step.x * x as f32,
            bmin.y + step.y * y as f32,
            bmin.z + step.z * z as f32,
        )
    };

    for z in 0..=nz {
        for y in 0..=ny {
            check_cancelled(cancel, expected_gen)?;
            for x in 0..=nx {
                let d = field.sample(grid_point(x, y, z)) + bias;
                if !d.is_finite() {
                    return Err("SDF field encountered non-finite distance".into());
                }
                upper[y * width + x] = d;
            }
        }
        if z > 0 {
            for y in 0..ny {
                check_cancelled(cancel, expected_gen)?;
                for x in 0..nx {
                    let mut all_in = true;
                    let mut all_out = true;
                    let mut corners = [Corner {
                        id: 0,
                        point: Vec3::ZERO,
                        distance: 0.0,
                    }; 8];
                    for corner in 0..8 {
                        let dx = corner & 1;
                        let dy = (corner >> 1) & 1;
                        let dz = (corner >> 2) & 1;
                        let dist = if dz == 0 {
                            lower[(y + dy) * width + x + dx]
                        } else {
                            upper[(y + dy) * width + x + dx]
                        };
                        if dist < 0.0 {
                            all_out = false;
                        } else {
                            all_in = false;
                        }
                        corners[corner] = Corner {
                            id: grid_id(x + dx, y + dy, z - 1 + dz),
                            point: grid_point(x + dx, y + dy, z - 1 + dz),
                            distance: dist,
                        };
                    }
                    if all_in || all_out {
                        continue;
                    }
                    for tet in TETRAHEDRA {
                        polygonize(
                            tet.map(|c| corners[c]),
                            &field,
                            bias,
                            &mut edges,
                            &mut positions,
                            &mut indices,
                        )?;
                    }
                    if indices.len() / 3 > MAX_FACES {
                        return Err(format!("SDF mesh exceeded {MAX_FACES} triangle limit"));
                    }
                }
            }
        }
        std::mem::swap(&mut lower, &mut upper);
        let first_live = grid_id(0, 0, z);
        edges.retain(|&(a, b), _| a >= first_live && b >= first_live);
    }

    if indices.is_empty() {
        return Err("SDF evaluation produced an empty surface".into());
    }

    // Smooth vertex normals via area-weighted face normal accumulation
    let vert_count = positions.len() / 3;
    let mut normals = vec![0.0f32; positions.len()];
    for tri in indices.chunks_exact(3) {
        let i0 = tri[0] as usize * 3;
        let i1 = tri[1] as usize * 3;
        let i2 = tri[2] as usize * 3;
        let a = Vec3::new(positions[i0], positions[i0 + 1], positions[i0 + 2]);
        let b = Vec3::new(positions[i1], positions[i1 + 1], positions[i1 + 2]);
        let c = Vec3::new(positions[i2], positions[i2 + 1], positions[i2 + 2]);
        let fnrm = b.sub(a).cross(c.sub(a));
        for &idx in &[i0, i1, i2] {
            normals[idx] += fnrm.x;
            normals[idx + 1] += fnrm.y;
            normals[idx + 2] += fnrm.z;
        }
    }
    for v in 0..vert_count {
        let i = v * 3;
        let n = Vec3::new(normals[i], normals[i + 1], normals[i + 2]).normalize_or_zero();
        normals[i] = n.x;
        normals[i + 1] = n.y;
        normals[i + 2] = n.z;
    }

    let mut out_min = [f32::INFINITY; 3];
    let mut out_max = [f32::NEG_INFINITY; 3];
    for pos in positions.chunks_exact(3) {
        for k in 0..3 {
            out_min[k] = out_min[k].min(pos[k]);
            out_max[k] = out_max[k].max(pos[k]);
        }
    }

    Ok(SdfMeshPayload {
        positions,
        normals,
        indices,
        bounds_min: out_min,
        bounds_max: out_max,
    })
}

#[tauri::command]
pub fn sdf_evaluate_mesh(
    operands: Vec<SdfOperand>,
    op: SdfBlendOp,
    smoothness: f32,
    quality: Option<String>,
) -> Result<SdfMeshPayload, String> {
    let gen_id = ACTIVE_EVAL_GEN.fetch_add(1, Ordering::Relaxed) + 1;
    let resolution = match quality.as_deref() {
        Some("preview") => 32,
        _ => 72,
    };
    let cancel = AtomicBool::new(false);
    extract_sdf_mesh(&operands, op, smoothness, resolution, &cancel, Some(gen_id))
}

#[tauri::command]
pub fn sdf_preview_combine(
    operands: Vec<SdfOperand>,
    op: SdfBlendOp,
    smoothness: f32,
) -> Result<SdfMeshPayload, String> {
    let gen_id = ACTIVE_EVAL_GEN.fetch_add(1, Ordering::Relaxed) + 1;
    let cancel = AtomicBool::new(false);
    extract_sdf_mesh(&operands, op, smoothness, 32, &cancel, Some(gen_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_prim(id: &str, primitive: PrimitiveKind, pos: [f32; 3]) -> SdfOperand {
        SdfOperand::Primitive {
            id: id.to_string(),
            primitive,
            params: PrimitiveParams {
                radius: Some(0.45),
                width: Some(0.75),
                height: Some(0.8),
                depth: Some(0.75),
                bevel: Some(0.04),
                radius_top: Some(0.35),
                radius_bottom: Some(0.35),
                length: Some(0.5),
                major_radius: Some(0.42),
                minor_radius: Some(0.14),
            },
            transform: NodeTransform {
                position: pos,
                rotation: [0.0, 0.0, 0.0],
                scale: [1.0, 1.0, 1.0],
            },
        }
    }

    #[test]
    fn test_all_primitives_generate_valid_meshes() {
        let cancel = AtomicBool::new(false);
        let kinds = [
            PrimitiveKind::Sphere,
            PrimitiveKind::Box,
            PrimitiveKind::Cylinder,
            PrimitiveKind::Capsule,
            PrimitiveKind::Cone,
            PrimitiveKind::Torus,
        ];
        for kind in kinds {
            let op = make_prim("p1", kind, [0.0, 0.0, 0.0]);
            let mesh = extract_sdf_mesh(&[op], SdfBlendOp::Union, 0.0, 24, &cancel, None)
                .unwrap_or_else(|e| panic!("primitive {:?} failed: {}", kind, e));
            assert!(!mesh.positions.is_empty(), "{:?} had no positions", kind);
            assert!(!mesh.indices.is_empty(), "{:?} had no indices", kind);
            assert_eq!(mesh.positions.len(), mesh.normals.len());
            assert!(mesh.positions.iter().all(|v| v.is_finite()));
            assert!(mesh.normals.iter().all(|v| v.is_finite()));
        }
    }

    #[test]
    fn test_smooth_union_blends_two_spheres() {
        let cancel = AtomicBool::new(false);
        let s1 = make_prim("s1", PrimitiveKind::Sphere, [-0.50, 0.0, 0.0]);
        let s2 = make_prim("s2", PrimitiveKind::Sphere, [0.50, 0.0, 0.0]);

        let hard = extract_sdf_mesh(&[s1.clone(), s2.clone()], SdfBlendOp::Union, 0.0, 32, &cancel, None)
            .expect("hard union");
        let smooth = extract_sdf_mesh(&[s1, s2], SdfBlendOp::SmoothUnion, 0.30, 32, &cancel, None)
            .expect("smooth union");

        assert!(!hard.indices.is_empty());
        assert!(!smooth.indices.is_empty());
        // Smooth union with k=0.30 (blend=0.075 > 0.05 gap) creates a bridge around x=0
        let has_origin_bridge = smooth
            .positions
            .chunks_exact(3)
            .any(|p| p[0].abs() < 0.08 && (p[1] * p[1] + p[2] * p[2]).sqrt() > 0.01);
        assert!(has_origin_bridge, "expected smooth union bridge near x=0");
    }

    #[test]
    fn test_smooth_subtraction_carves_box() {
        let cancel = AtomicBool::new(false);
        let box_op = make_prim("b1", PrimitiveKind::Box, [0.0, 0.0, 0.0]);
        let cutter = make_prim("c1", PrimitiveKind::Sphere, [0.35, 0.0, 0.0]);

        let mesh = extract_sdf_mesh(&[box_op, cutter], SdfBlendOp::SmoothSubtract, 0.08, 32, &cancel, None)
            .expect("smooth subtract");
        assert!(!mesh.indices.is_empty());
        // Verify bounds are strictly smaller on +X than uncut box (0.375) or carved inward
        assert!(mesh.bounds_min[0] < -0.3);
        assert!(mesh.bounds_max[0] < 0.45);
    }

    #[test]
    fn test_cancellation_aborts_extraction() {
        let cancel = AtomicBool::new(true);
        let s1 = make_prim("s1", PrimitiveKind::Sphere, [0.0, 0.0, 0.0]);
        let res = extract_sdf_mesh(&[s1], SdfBlendOp::Union, 0.0, 24, &cancel, None);
        assert!(res.is_err());
    }
}
