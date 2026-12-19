/**
 * Claydash-adapted SDF engine (TS + WebWorker).
 *
 * Adapted from Claydash (https://github.com/antoineMoPa/claydash, MIT license,
 * pinned commit 1f8b748f73d1fd7cfaa8f0a401e3b56703801206).
 */
import type { SdfEngineAdapter } from '../geometryAdapter';
import type {
  BoxParams,
  CapsuleParams,
  ConeParams,
  CylinderParams,
  GeometryResult,
  MeshBufferData,
  NodeTransform,
  PrimitiveKind,
  PrimitiveParams,
  SdfBlendOp,
  SdfOperand,
  SphereParams,
  TorusParams,
} from '../types';

const PREVIEW_RESOLUTION = 28;
const FINAL_RESOLUTION = 56;
const MAX_GRID_POINTS = 2_000_000;
const MAX_FACES = 600_000;

/** Freudenthal 6-tetrahedra decomposition of a unit cube. */
const TETRAHEDRA: readonly [number, number, number, number][] = [
  [0, 1, 3, 7],
  [0, 3, 2, 7],
  [0, 2, 6, 7],
  [0, 6, 4, 7],
  [0, 4, 5, 7],
  [0, 5, 1, 7],
];

type Vec3 = [number, number, number];

function makeAbortError(message = 'SDF operation cancelled'): DOMException {
  return new DOMException(message, 'AbortError');
}

export function booleanDistance(
  a: number,
  b: number,
  op: SdfBlendOp,
  softness: number
): number {
  const isSubtract = op === 'subtract' || op === 'smooth_subtract';
  const isUnion = op === 'union' || op === 'smooth_union';
  const isSmooth = op === 'smooth_union' || op === 'smooth_subtract';

  const bv = isSubtract ? -b : b;
  const hard = isUnion ? Math.min(a, bv) : Math.max(a, bv);
  if (!isSmooth || softness <= 0) {
    return hard;
  }
  const h = Math.max(softness - Math.abs(a - bv), 0) / softness;
  const blend = softness * h * h * 0.25;
  return isUnion ? hard - blend : hard + blend;
}

function buildTrsMatrix(t: NodeTransform): Float64Array {
  const [rx, ry, rz] = t.rotation;
  const sx = Math.sin(rx);
  const cx = Math.cos(rx);
  const sy = Math.sin(ry);
  const cy = Math.cos(ry);
  const sz = Math.sin(rz);
  const cz = Math.cos(rz);

  const r00 = cy * cz;
  const r01 = -cy * sz;
  const r02 = sy;
  const r10 = cx * sz + sx * sy * cz;
  const r11 = cx * cz - sx * sy * sz;
  const r12 = -sx * cy;
  const r20 = sx * sz - cx * sy * cz;
  const r21 = sx * cz + cx * sy * sz;
  const r22 = cx * cy;

  const scx = Math.abs(t.scale[0]) < 1e-5 ? 1e-5 * Math.sign(t.scale[0] || 1) : t.scale[0];
  const scy = Math.abs(t.scale[1]) < 1e-5 ? 1e-5 * Math.sign(t.scale[1] || 1) : t.scale[1];
  const scz = Math.abs(t.scale[2]) < 1e-5 ? 1e-5 * Math.sign(t.scale[2] || 1) : t.scale[2];

  const m = new Float64Array(16);
  m[0] = r00 * scx;
  m[1] = r10 * scx;
  m[2] = r20 * scx;
  m[4] = r01 * scy;
  m[5] = r11 * scy;
  m[6] = r21 * scy;
  m[8] = r02 * scz;
  m[9] = r12 * scz;
  m[10] = r22 * scz;
  m[12] = t.position[0];
  m[13] = t.position[1];
  m[14] = t.position[2];
  m[15] = 1;
  return m;
}

function mulMat4(a: Float64Array, b: Float64Array): Float64Array {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3];
    }
  }
  return out;
}

function invertAffine(m: Float64Array): Float64Array {
  const a00 = m[0], a01 = m[4], a02 = m[8];
  const a10 = m[1], a11 = m[5], a12 = m[9];
  const a20 = m[2], a21 = m[6], a22 = m[10];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;

  const det = a00 * c00 + a01 * c01 + a02 * c02;
  const invDet = Math.abs(det) > 1e-12 ? 1 / det : 1;

  const b00 = c00 * invDet, b01 = c10 * invDet, b02 = c20 * invDet;
  const b10 = c01 * invDet, b11 = c11 * invDet, b12 = c21 * invDet;
  const b20 = c02 * invDet, b21 = c12 * invDet, b22 = c22 * invDet;

  const tx = m[12], ty = m[13], tz = m[14];
  const out = new Float64Array(16);
  out[0] = b00; out[1] = b10; out[2] = b20;
  out[4] = b01; out[5] = b11; out[6] = b21;
  out[8] = b02; out[9] = b12; out[10] = b22;
  out[12] = -(b00 * tx + b01 * ty + b02 * tz);
  out[13] = -(b10 * tx + b11 * ty + b12 * tz);
  out[14] = -(b20 * tx + b21 * ty + b22 * tz);
  out[15] = 1;
  return out;
}

function minAxisScale(m: Float64Array): number {
  const sx = Math.hypot(m[0], m[1], m[2]);
  const sy = Math.hypot(m[4], m[5], m[6]);
  const sz = Math.hypot(m[8], m[9], m[10]);
  return Math.max(Math.min(sx, sy, sz), 1e-5);
}

function primitiveHalfExtents(primitive: PrimitiveKind, params: PrimitiveParams): Vec3 {
  switch (primitive) {
    case 'sphere': {
      const r = (params as SphereParams).radius ?? 0.45;
      return [r, r, r];
    }
    case 'box': {
      const p = params as BoxParams;
      return [(p.width ?? 0.75) * 0.5, (p.height ?? 0.75) * 0.5, (p.depth ?? 0.75) * 0.5];
    }
    case 'cylinder': {
      const p = params as CylinderParams;
      const r = Math.max(p.radiusTop ?? 0.35, p.radiusBottom ?? 0.35);
      return [r, (p.height ?? 0.85) * 0.5, r];
    }
    case 'capsule': {
      const p = params as CapsuleParams;
      const r = p.radius ?? 0.28;
      const l = p.length ?? 0.55;
      return [r, l * 0.5 + r, r];
    }
    case 'cone': {
      const p = params as ConeParams;
      const r = p.radius ?? 0.4;
      return [r, (p.height ?? 0.85) * 0.5, r];
    }
    case 'torus': {
      const p = params as TorusParams;
      const maj = p.majorRadius ?? 0.42;
      const min = p.minorRadius ?? 0.14;
      return [maj + min, maj + min, min];
    }
  }
}

function samplePrimitiveLocal(
  primitive: PrimitiveKind,
  params: PrimitiveParams,
  x: number,
  y: number,
  z: number
): number {
  switch (primitive) {
    case 'sphere': {
      const r = (params as SphereParams).radius ?? 0.45;
      return Math.hypot(x, y, z) - r;
    }
    case 'box': {
      const p = params as BoxParams;
      const hx = (p.width ?? 0.75) * 0.5;
      const hy = (p.height ?? 0.75) * 0.5;
      const hz = (p.depth ?? 0.75) * 0.5;
      const bevel = Math.min(Math.max(p.bevel ?? 0, 0), hx, hy, hz);
      const qx = Math.abs(x) - (hx - bevel);
      const qy = Math.abs(y) - (hy - bevel);
      const qz = Math.abs(z) - (hz - bevel);
      const ox = Math.max(qx, 0);
      const oy = Math.max(qy, 0);
      const oz = Math.max(qz, 0);
      return Math.hypot(ox, oy, oz) + Math.min(Math.max(qx, qy, qz), 0) - bevel;
    }
    case 'cylinder': {
      const p = params as CylinderParams;
      const rt = p.radiusTop ?? 0.35;
      const rb = p.radiusBottom ?? 0.35;
      const hh = (p.height ?? 0.85) * 0.5;
      const radial = Math.hypot(x, z);
      if (Math.abs(rt - rb) < 1e-5) {
        const dr = radial - rt;
        const dy = Math.abs(y) - hh;
        return Math.hypot(Math.max(dr, 0), Math.max(dy, 0)) + Math.min(Math.max(dr, dy), 0);
      }
      const r1 = Math.max(rb, 1e-5);
      const r2 = Math.max(rt, 1e-5);
      const k1x = r2;
      const k1y = hh;
      const k2x = r2 - r1;
      const k2y = 2 * hh;
      const cax = radial - Math.min(radial, y < 0 ? r1 : r2);
      const cay = Math.abs(y) - hh;
      const t = Math.min(
        Math.max(((k1x - radial) * k2x + (k1y - y) * k2y) / (k2x * k2x + k2y * k2y), 0),
        1
      );
      const cbx = radial - k1x + k2x * t;
      const cby = y - k1y + k2y * t;
      const s = cbx < 0 && cay < 0 ? -1 : 1;
      return s * Math.sqrt(Math.min(cax * cax + cay * cay, cbx * cbx + cby * cby));
    }
    case 'capsule': {
      const p = params as CapsuleParams;
      const r = p.radius ?? 0.28;
      const halfLen = (p.length ?? 0.55) * 0.5;
      const cy = Math.min(Math.max(y, -halfLen), halfLen);
      return Math.hypot(x, y - cy, z) - r;
    }
    case 'cone': {
      const p = params as ConeParams;
      const r = p.radius ?? 0.4;
      const h = p.height ?? 0.85;
      const halfH = h * 0.5;
      const qx = Math.hypot(x, z);
      const qy = y - halfH;
      const kx = r;
      const ky = -h;
      const kDot = Math.max(kx * kx + ky * ky, 1e-8);
      const t = Math.min(Math.max((qx * kx + qy * ky) / kDot, 0), 1);
      const dx = qx - kx * t;
      const dy = qy - ky * t;
      const bx = Math.max(qx - r, 0);
      const by = qy + h;
      const d = Math.sqrt(Math.min(dx * dx + dy * dy, bx * bx + by * by));
      const inside = qy <= 0 && qy >= -h && qx * h <= r * -qy;
      return inside ? -d : d;
    }
    case 'torus': {
      const p = params as TorusParams;
      const maj = p.majorRadius ?? 0.42;
      const min = p.minorRadius ?? 0.14;
      const qx = Math.hypot(x, y) - maj;
      return Math.hypot(qx, z) - min;
    }
  }
}

type PreparedField =
  | {
      kind: 'primitive';
      primitive: PrimitiveKind;
      params: PrimitiveParams;
      inv: Float64Array;
      distanceScale: number;
    }
  | {
      kind: 'blend';
      op: SdfBlendOp;
      softness: number;
      children: PreparedField[];
    };

function prepareOperand(
  operand: SdfOperand,
  parentWorld: Float64Array
): { node: PreparedField; bmin: Vec3; bmax: Vec3 } {
  const localMat = buildTrsMatrix(operand.transform);
  const world = mulMat4(parentWorld, localMat);

  if (operand.kind === 'primitive') {
    const inv = invertAffine(world);
    const distanceScale = minAxisScale(world);
    const half = primitiveHalfExtents(operand.primitive, operand.params);
    const cx = world[12];
    const cy = world[13];
    const cz = world[14];
    const wx = Math.abs(world[0]) * half[0] + Math.abs(world[4]) * half[1] + Math.abs(world[8]) * half[2];
    const wy = Math.abs(world[1]) * half[0] + Math.abs(world[5]) * half[1] + Math.abs(world[9]) * half[2];
    const wz = Math.abs(world[2]) * half[0] + Math.abs(world[6]) * half[1] + Math.abs(world[10]) * half[2];
    return {
      node: {
        kind: 'primitive',
        primitive: operand.primitive,
        params: operand.params,
        inv,
        distanceScale,
      },
      bmin: [cx - wx, cy - wy, cz - wz],
      bmax: [cx + wx, cy + wy, cz + wz],
    };
  }

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const children: PreparedField[] = [];
  for (const child of operand.operands) {
    const res = prepareOperand(child, world);
    minX = Math.min(minX, res.bmin[0]);
    minY = Math.min(minY, res.bmin[1]);
    minZ = Math.min(minZ, res.bmin[2]);
    maxX = Math.max(maxX, res.bmax[0]);
    maxY = Math.max(maxY, res.bmax[1]);
    maxZ = Math.max(maxZ, res.bmax[2]);
    children.push(res.node);
  }
  const pad = Math.max(operand.smoothness, 0);
  return {
    node: {
      kind: 'blend',
      op: operand.op,
      softness: operand.smoothness,
      children,
    },
    bmin: [minX - pad, minY - pad, minZ - pad],
    bmax: [maxX + pad, maxY + pad, maxZ + pad],
  };
}

function sampleField(field: PreparedField, x: number, y: number, z: number): number {
  if (field.kind === 'primitive') {
    const m = field.inv;
    const lx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const ly = m[1] * x + m[5] * y + m[9] * z + m[13];
    const lz = m[2] * x + m[6] * y + m[10] * z + m[14];
    return samplePrimitiveLocal(field.primitive, field.params, lx, ly, lz) * field.distanceScale;
  }
  const children = field.children;
  if (children.length === 0) return 100;
  let acc = sampleField(children[0], x, y, z);
  for (let i = 1; i < children.length; i++) {
    acc = booleanDistance(acc, sampleField(children[i], x, y, z), field.op, field.softness);
  }
  return acc;
}

interface GridCorner {
  id: number;
  x: number;
  y: number;
  z: number;
  dist: number;
}

export interface SdfEvalOutput {
  mesh: MeshBufferData;
  boundsMin: Vec3;
  boundsMax: Vec3;
}

export function evaluateSdfSync(
  operands: SdfOperand[],
  op: SdfBlendOp,
  smoothness: number,
  resolution: number,
  isCancelled?: () => boolean
): SdfEvalOutput {
  if (operands.length === 0) {
    throw new Error('SDF evaluation requires at least one operand');
  }
  if (isCancelled?.()) {
    throw makeAbortError();
  }

  const identity = new Float64Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const children: PreparedField[] = [];
  for (const operand of operands) {
    const res = prepareOperand(operand, identity);
    minX = Math.min(minX, res.bmin[0]);
    minY = Math.min(minY, res.bmin[1]);
    minZ = Math.min(minZ, res.bmin[2]);
    maxX = Math.max(maxX, res.bmax[0]);
    maxY = Math.max(maxY, res.bmax[1]);
    maxZ = Math.max(maxZ, res.bmax[2]);
    children.push(res.node);
  }

  const pad = Math.max(smoothness, 0) + 0.08;
  minX -= pad; minY -= pad; minZ -= pad;
  maxX += pad; maxY += pad; maxZ += pad;

  const ex = maxX - minX;
  const ey = maxY - minY;
  const ez = maxZ - minZ;
  const maxExtent = Math.max(ex, ey, ez);
  if (!Number.isFinite(maxExtent) || maxExtent <= 1e-6) {
    throw new Error('SDF bounds are invalid');
  }

  const res = Math.max(12, Math.min(128, Math.round(resolution)));
  const stepSize = maxExtent / res;
  const nx = Math.max(8, Math.ceil(ex / stepSize));
  const ny = Math.max(8, Math.ceil(ey / stepSize));
  const nz = Math.max(8, Math.ceil(ez / stepSize));

  if ((nx + 1) * (ny + 1) * (nz + 1) > MAX_GRID_POINTS) {
    throw new Error(`SDF grid exceeds ${MAX_GRID_POINTS} sample limit`);
  }

  const sx = ex / nx;
  const sy = ey / ny;
  const sz = ez / nz;
  const field: PreparedField = {
    kind: 'blend',
    op,
    softness: Math.max(smoothness, 0),
    children,
  };

  const width = nx + 1;
  const planeSize = width * (ny + 1);
  let lower = new Float32Array(planeSize);
  let upper = new Float32Array(planeSize);

  const positions: number[] = [];
  const indices: number[] = [];
  const edges = new Map<string, number>();

  const bias = Math.max(Math.min(sx, sy, sz) * 1e-4, maxExtent * 1e-6);

  const crossing = (a: GridCorner, b: GridCorner): number => {
    const key = a.id < b.id ? `${a.id}:${b.id}` : `${b.id}:${a.id}`;
    const existing = edges.get(key);
    if (existing !== undefined) {
      return existing;
    }

    let inC = a.dist < 0 ? a : b;
    let outC = a.dist < 0 ? b : a;
    const edgeLen = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
    const tol = Math.max(edgeLen * 1e-4, bias * 0.5, 1e-6);

    let bestX = (inC.x + outC.x) * 0.5;
    let bestY = (inC.y + outC.y) * 0.5;
    let bestZ = (inC.z + outC.z) * 0.5;
    let bestResidual = Infinity;

    for (let iter = 0; iter < 20; iter++) {
      const t =
        iter % 2 === 1
          ? 0.5
          : Math.min(Math.max(inC.dist / (inC.dist - outC.dist), 0.2), 0.8);
      const px = inC.x + (outC.x - inC.x) * t;
      const py = inC.y + (outC.y - inC.y) * t;
      const pz = inC.z + (outC.z - inC.z) * t;
      const d = sampleField(field, px, py, pz) + bias;
      if (Math.abs(d) < bestResidual) {
        bestX = px;
        bestY = py;
        bestZ = pz;
        bestResidual = Math.abs(d);
      }
      if (bestResidual <= tol) {
        break;
      }
      if (d < 0) {
        inC = { id: inC.id, x: px, y: py, z: pz, dist: d };
      } else {
        outC = { id: outC.id, x: px, y: py, z: pz, dist: d };
      }
    }

    const vIdx = positions.length / 3;
    positions.push(bestX, bestY, bestZ);
    edges.set(key, vIdx);
    return vIdx;
  };

  const corners: GridCorner[] = Array.from({ length: 8 }, () => ({
    id: 0,
    x: 0,
    y: 0,
    z: 0,
    dist: 0,
  }));
  const insideIdx = [0, 0, 0, 0];
  const outsideIdx = [0, 0, 0, 0];

  for (let z = 0; z <= nz; z++) {
    const pz = minZ + sz * z;
    for (let y = 0; y <= ny; y++) {
      if (isCancelled?.()) {
        throw makeAbortError();
      }
      const py = minY + sy * y;
      const rowOff = y * width;
      for (let x = 0; x <= nx; x++) {
        upper[rowOff + x] = sampleField(field, minX + sx * x, py, pz) + bias;
      }
    }

    if (z > 0) {
      for (let y = 0; y < ny; y++) {
        if (isCancelled?.()) {
          throw makeAbortError();
        }
        for (let x = 0; x < nx; x++) {
          let allIn = true;
          let allOut = true;
          for (let c = 0; c < 8; c++) {
            const dx = c & 1;
            const dy = (c >> 1) & 1;
            const dz = (c >> 2) & 1;
            const gz = z - 1 + dz;
            const dist = dz === 0 ? lower[(y + dy) * width + x + dx] : upper[(y + dy) * width + x + dx];
            if (dist < 0) allOut = false;
            else allIn = false;
            const corner = corners[c];
            corner.id = (gz * (ny + 1) + (y + dy)) * width + (x + dx);
            corner.x = minX + sx * (x + dx);
            corner.y = minY + sy * (y + dy);
            corner.z = minZ + sz * gz;
            corner.dist = dist;
          }
          if (allIn || allOut) continue;

          for (let t = 0; t < 6; t++) {
            const tet = TETRAHEDRA[t];
            let inCount = 0;
            let outCount = 0;
            for (let k = 0; k < 4; k++) {
              const ci = tet[k];
              if (corners[ci].dist < 0) insideIdx[inCount++] = ci;
              else outsideIdx[outCount++] = ci;
            }
            if (inCount === 0 || outCount === 0) continue;

            let inX = 0, inY = 0, inZ = 0;
            for (let k = 0; k < inCount; k++) {
              const c = corners[insideIdx[k]];
              inX += c.x; inY += c.y; inZ += c.z;
            }
            let outX = 0, outY = 0, outZ = 0;
            for (let k = 0; k < outCount; k++) {
              const c = corners[outsideIdx[k]];
              outX += c.x; outY += c.y; outZ += c.z;
            }
            const owX = outX / outCount - inX / inCount;
            const owY = outY / outCount - inY / inCount;
            const owZ = outZ / outCount - inZ / inCount;

            const tris: [number, number, number][] = [];
            if (inCount === 1) {
              tris.push([
                crossing(corners[insideIdx[0]], corners[outsideIdx[0]]),
                crossing(corners[insideIdx[0]], corners[outsideIdx[1]]),
                crossing(corners[insideIdx[0]], corners[outsideIdx[2]]),
              ]);
            } else if (inCount === 3) {
              tris.push([
                crossing(corners[outsideIdx[0]], corners[insideIdx[0]]),
                crossing(corners[outsideIdx[0]], corners[insideIdx[1]]),
                crossing(corners[outsideIdx[0]], corners[insideIdx[2]]),
              ]);
            } else {
              const ac = crossing(corners[insideIdx[0]], corners[outsideIdx[0]]);
              const ad = crossing(corners[insideIdx[0]], corners[outsideIdx[1]]);
              const bc = crossing(corners[insideIdx[1]], corners[outsideIdx[0]]);
              const bd = crossing(corners[insideIdx[1]], corners[outsideIdx[1]]);
              tris.push([ac, bc, bd], [ac, bd, ad]);
            }

            for (const face of tris) {
              let [i0, i1, i2] = face;
              if (i0 === i1 || i1 === i2 || i2 === i0) continue;
              const ax = positions[i0 * 3], ay = positions[i0 * 3 + 1], az = positions[i0 * 3 + 2];
              const bx = positions[i1 * 3], by = positions[i1 * 3 + 1], bz = positions[i1 * 3 + 2];
              const cx = positions[i2 * 3], cy = positions[i2 * 3 + 1], cz = positions[i2 * 3 + 2];
              const ux = bx - ax, uy = by - ay, uz = bz - az;
              const vx = cx - ax, vy = cy - ay, vz = cz - az;
              const fnx = uy * vz - uz * vy;
              const fny = uz * vx - ux * vz;
              const fnz = ux * vy - uy * vx;
              if (fnx * fnx + fny * fny + fnz * fnz <= 1e-18) continue;
              if (fnx * owX + fny * owY + fnz * owZ < 0) {
                const tmp = i1;
                i1 = i2;
                i2 = tmp;
              }
              indices.push(i0, i1, i2);
            }
          }

          if (indices.length / 3 > MAX_FACES) {
            throw new Error(`SDF mesh exceeded ${MAX_FACES} triangle limit`);
          }
        }
      }
    }

    const tmp = lower;
    lower = upper;
    upper = tmp;

    // Prune edge cache entries below the current z-plane to bound memory
    if (z > 1) {
      const minLiveId = (z - 1) * planeSize;
      for (const key of edges.keys()) {
        const colon = key.indexOf(':');
        const firstId = Number(key.slice(0, colon));
        if (firstId < minLiveId) {
          edges.delete(key);
        }
      }
    }
  }

  if (indices.length === 0) {
    throw new Error('SDF evaluation produced an empty surface');
  }

  const posArr = new Float32Array(positions);
  const idxArr = new Uint32Array(indices);
  const nrmArr = new Float32Array(posArr.length);

  for (let i = 0; i < idxArr.length; i += 3) {
    const i0 = idxArr[i] * 3;
    const i1 = idxArr[i + 1] * 3;
    const i2 = idxArr[i + 2] * 3;
    const ax = posArr[i0], ay = posArr[i0 + 1], az = posArr[i0 + 2];
    const ux = posArr[i1] - ax, uy = posArr[i1 + 1] - ay, uz = posArr[i1 + 2] - az;
    const vx = posArr[i2] - ax, vy = posArr[i2 + 1] - ay, vz = posArr[i2 + 2] - az;
    const fnx = uy * vz - uz * vy;
    const fny = uz * vx - ux * vz;
    const fnz = ux * vy - uy * vx;
    nrmArr[i0] += fnx; nrmArr[i0 + 1] += fny; nrmArr[i0 + 2] += fnz;
    nrmArr[i1] += fnx; nrmArr[i1 + 1] += fny; nrmArr[i1 + 2] += fnz;
    nrmArr[i2] += fnx; nrmArr[i2 + 1] += fny; nrmArr[i2 + 2] += fnz;
  }

  for (let i = 0; i < nrmArr.length; i += 3) {
    const len = Math.hypot(nrmArr[i], nrmArr[i + 1], nrmArr[i + 2]);
    if (len > 1e-12) {
      nrmArr[i] /= len;
      nrmArr[i + 1] /= len;
      nrmArr[i + 2] /= len;
    }
  }

  let bMinX = Infinity, bMinY = Infinity, bMinZ = Infinity;
  let bMaxX = -Infinity, bMaxY = -Infinity, bMaxZ = -Infinity;
  for (let i = 0; i < posArr.length; i += 3) {
    const x = posArr[i], y = posArr[i + 1], z = posArr[i + 2];
    if (x < bMinX) bMinX = x; if (x > bMaxX) bMaxX = x;
    if (y < bMinY) bMinY = y; if (y > bMaxY) bMaxY = y;
    if (z < bMinZ) bMinZ = z; if (z > bMaxZ) bMaxZ = z;
  }

  return {
    mesh: {
      positions: posArr,
      normals: nrmArr,
      indices: idxArr,
    },
    boundsMin: [bMinX, bMinY, bMinZ],
    boundsMax: [bMaxX, bMaxY, bMaxZ],
  };
}

// --- WebWorker orchestration with stale-job cancellation ---

interface PendingJob {
  resolve: (result: GeometryResult) => void;
  reject: (err: unknown) => void;
  startedAt: number;
  cleanup?: () => void;
}

let workerInstance: Worker | null = null;
let workerUnavailable = false;
let nextJobId = 1;
let latestSdfJobId = 0;
const pendingJobs = new Map<number, PendingJob>();

function getWorker(): Worker | null {
  if (workerUnavailable || typeof Worker === 'undefined') {
    return null;
  }
  if (workerInstance) {
    return workerInstance;
  }
  try {
    const worker = new Worker(new URL('./sdfWorker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data as
        | {
            type: 'result';
            jobId: number;
            positions: Float32Array;
            normals: Float32Array;
            indices: Uint32Array;
            boundsMin: Vec3;
            boundsMax: Vec3;
          }
        | { type: 'error'; jobId: number; message: string; aborted?: boolean };

      const job = pendingJobs.get(msg.jobId);
      if (!job) return;
      pendingJobs.delete(msg.jobId);
      job.cleanup?.();

      if (msg.type === 'error') {
        job.reject(msg.aborted ? makeAbortError(msg.message) : new Error(msg.message));
        return;
      }

      job.resolve({
        mesh: {
          positions: msg.positions,
          normals: msg.normals,
          indices: msg.indices,
        },
        boundsMin: msg.boundsMin,
        boundsMax: msg.boundsMax,
        uvsInvalidated: true,
        uvInvalidationReason: 'SDF surface extraction generates new topology without original UVs.',
        engine: 'worker-sdf',
        durationMs: performance.now() - job.startedAt,
      });
    };
    worker.onerror = () => {
      workerUnavailable = true;
      worker.terminate();
      workerInstance = null;
      for (const [id, job] of pendingJobs) {
        pendingJobs.delete(id);
        job.cleanup?.();
        job.reject(new Error('SDF worker failed'));
      }
    };
    workerInstance = worker;
    return worker;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

export function disposeSdfWorker(): void {
  if (workerInstance) {
    workerInstance.terminate();
    workerInstance = null;
  }
  for (const [id, job] of pendingJobs) {
    pendingJobs.delete(id);
    job.cleanup?.();
    job.reject(makeAbortError('SDF worker disposed'));
  }
}

async function runSdfJob(
  operands: SdfOperand[],
  op: SdfBlendOp,
  smoothness: number,
  resolution: number,
  signal?: AbortSignal
): Promise<GeometryResult> {
  if (signal?.aborted) {
    throw makeAbortError();
  }

  const jobId = nextJobId++;
  latestSdfJobId = jobId;
  const startedAt = performance.now();

  // Cancel any earlier pending worker jobs so stale previews never pile up
  for (const [oldId, oldJob] of pendingJobs) {
    if (oldId !== jobId) {
      pendingJobs.delete(oldId);
      oldJob.cleanup?.();
      oldJob.reject(makeAbortError('Superseded by newer SDF request'));
      workerInstance?.postMessage({ type: 'cancel', jobId: oldId });
    }
  }

  const worker = getWorker();
  if (worker) {
    return new Promise<GeometryResult>((resolve, reject) => {
      const onAbort = () => {
        const active = pendingJobs.get(jobId);
        if (active) {
          pendingJobs.delete(jobId);
          active.cleanup?.();
          worker.postMessage({ type: 'cancel', jobId });
          reject(makeAbortError());
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      pendingJobs.set(jobId, {
        resolve,
        reject,
        startedAt,
        cleanup: () => signal?.removeEventListener('abort', onAbort),
      });
      worker.postMessage({
        type: 'evaluate',
        jobId,
        operands,
        op,
        smoothness,
        resolution,
      });
    });
  }

  // Pure-TS synchronous fallback (Node tests / environments without Worker)
  const out = evaluateSdfSync(
    operands,
    op,
    smoothness,
    resolution,
    () => Boolean(signal?.aborted) || latestSdfJobId !== jobId
  );
  return {
    mesh: out.mesh,
    boundsMin: out.boundsMin,
    boundsMax: out.boundsMax,
    uvsInvalidated: true,
    uvInvalidationReason: 'SDF surface extraction generates new topology without original UVs.',
    engine: 'ts-fallback',
    durationMs: performance.now() - startedAt,
  };
}

export const sdfEngine: SdfEngineAdapter = {
  evaluateSdf(operands, op, smoothness, quality, signal) {
    const resolution = quality === 'preview' ? PREVIEW_RESOLUTION : FINAL_RESOLUTION;
    return runSdfJob(operands, op, smoothness, resolution, signal);
  },

  previewSdfCombine(operands, op, smoothness, signal) {
    return runSdfJob(operands, op, smoothness, PREVIEW_RESOLUTION, signal);
  },
};
