import type { SubdivisionBasis, SubdivisionBuffers, SubdivisionDocument, SubdivisionLayout } from './types';

/** Apply the native OpenSubdiv basis. No independent subdivision formula here. */
export function evaluateSubdivision(document: SubdivisionDocument, basis: SubdivisionBasis, layout: SubdivisionLayout): SubdivisionBuffers {
  if (document.version !== 2 || document.representation !== 'catmull-clark' || document.evaluator.revision !== basis.evaluator_revision ||
    document.points.length !== basis.controls || !basis.grid || !document.points.every(p => p.length === 3 && p.every(Number.isFinite))) {
    throw new Error('Subdivision document/basis mismatch');
  }
  for (const key of ['faces', 'creases', 'evaluator', 'vertex_ids', 'face_ids'] as const) {
    if (JSON.stringify(document[key]) !== JSON.stringify(basis.topology[key])) throw new Error('Subdivision topology changed; rebuild basis');
  }
  const count = basis.offsets.length - 1;
  if (count < 1 || count > 300000 || basis.indices.length > 8000000 || basis.offsets[0] !== 0 ||
    basis.offsets[count] !== basis.indices.length || [basis.weights, basis.du, basis.dv].some(a => a.length !== basis.indices.length)) {
    throw new Error('Malformed subdivision basis');
  }
  const positions = new Float32Array(count * 3), normals = new Float32Array(count * 3), precisePositions = new Float64Array(count * 3);
  for (let row = 0; row < count; row++) {
    let x = 0, y = 0, z = 0, ux = 0, uy = 0, uz = 0, vx = 0, vy = 0, vz = 0;
    const start = basis.offsets[row], end = basis.offsets[row + 1];
    if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start || end > basis.indices.length) throw new Error('Invalid basis row');
    for (let k = start; k < end; k++) {
      const p = document.points[basis.indices[k]], w = basis.weights[k], u = basis.du[k], v = basis.dv[k];
      if (!p || !Number.isFinite(w) || !Number.isFinite(u) || !Number.isFinite(v)) throw new Error('Invalid basis coefficient');
      x += w * p[0]; y += w * p[1]; z += w * p[2];
      ux += u * p[0]; uy += u * p[1]; uz += u * p[2];
      vx += v * p[0]; vy += v * p[1]; vz += v * p[2];
    }
    precisePositions.set([x, y, z], row * 3); positions.set([x, y, z], row * 3);
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const length = Math.hypot(nx, ny, nz);
    if (length > 1e-20) normals.set([nx / length, ny / length, nz / length], row * 3);
  }
  const wire = new Float32Array(layout.wire.length * 3);
  for (let k = 0; k < layout.wire.length; k++) {
    const row = layout.wire[k];
    if (!Number.isInteger(row) || row < 0 || row >= count) throw new Error('Invalid evaluated edge mapping');
    wire.set(positions.subarray(row * 3, row * 3 + 3), k * 3);
  }
  const cageValues: number[] = [], seen = new Set<string>();
  for (const face of document.faces) for (let j = 0; j < face.length; j++) {
    const a = face[j], b = face[(j + 1) % face.length], key = a < b ? `${a},${b}` : `${b},${a}`;
    if (!seen.has(key)) { seen.add(key); cageValues.push(...document.points[a], ...document.points[b]); }
  }
  return { positions, normals, precisePositions, wire, cage: new Float32Array(cageValues) };
}
