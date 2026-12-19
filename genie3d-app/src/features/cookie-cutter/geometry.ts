import type { ManifoldToplevel, Manifold, CrossSection } from 'manifold-3d';
import { bounds, drawingOutline, scaleOutline, signedArea, validateSettings, validateDetails } from './model';
import { cutPath } from './cricut';
import { flattenCurve } from './curves';
import type { Point, CutterSettings, CutterDetails } from './model';
export interface CutterMesh {
  positions: Float32Array; indices: Uint32Array; volume: number; triangles: number; dimensions: [number, number, number];
  adjustments?: CutterAdjustments;
  detailCutPath?: string;
}
export interface CutterAdjustments {
  wallRegions: Point[][]; detailRegions: Point[][];
  trimmedStrokes: number[]; removedStrokes: number[]; joinedStrokes: number[];
  omittedStampSlivers: number;
}
function inside(p: Point, contour: Point[]) {
  let result = false;
  for (let i = 0, j = contour.length - 1; i < contour.length; j = i++) {
    const a = contour[i], b = contour[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) result = !result;
  }
  return result;
}
/** Locate facing exterior walls joined by their requested thickness. */
function facingWallRegions(contour: Point[], width: number): Point[][] {
  const regions: Point[][] = [];
  for (let i = 0; i < contour.length; i++) {
    const a = contour[i], b = contour[(i + 1) % contour.length], length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const ux = (b[0] - a[0]) / length, uy = (b[1] - a[1]) / length;
    for (let j = i + 2; j < contour.length; j++) {
      if (i === 0 && j === contour.length - 1) continue;
      const c = contour[j], d = contour[(j + 1) % contour.length], dx = d[0] - c[0], dy = d[1] - c[1], otherLength = Math.hypot(dx, dy);
      if ((ux * dx + uy * dy) / otherLength > -0.85) continue;
      const start = (c[0] - a[0]) * ux + (c[1] - a[1]) * uy, end = (d[0] - a[0]) * ux + (d[1] - a[1]) * uy;
      const low = Math.max(0, Math.min(start, end)), high = Math.min(length, Math.max(start, end));
      if (high - low < 2 * width) continue;
      const along = (low + high) / 2, p: Point = [a[0] + ux * along, a[1] + uy * along];
      const t = Math.max(0, Math.min(1, ((p[0] - c[0]) * dx + (p[1] - c[1]) * dy) / (otherLength * otherLength)));
      const q: Point = [c[0] + t * dx, c[1] + t * dy];
      if (Math.hypot(q[0] - p[0], q[1] - p[1]) < 2 * width - 0.01 && !inside([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], contour)) {
        const dx = q[0] - p[0], dy = q[1] - p[1];
        regions.push([[a[0] + ux * low, a[1] + uy * low], [a[0] + ux * high, a[1] + uy * high],
          [a[0] + ux * high + dx, a[1] + uy * high + dy], [a[0] + ux * low + dx, a[1] + uy * low + dy]]);
        if (regions.length >= 64) return regions;
      }
    }
  }
  return regions;
}
/** All coordinates are authored in mm, Z-up, rim on the bed. */
export function buildCutter(wasm: ManifoldToplevel, points: Point[], settings: CutterSettings, details?: CutterDetails, curvature = 0, cornerPoints: number[] = []): CutterMesh {
  validateSettings(settings); validateDetails(details);
  const sampledOutline = drawingOutline(points, curvature, cornerPoints, settings.size);
  const contour = scaleOutline(sampledOutline, settings.size);
  let detailCutPath: string | undefined;
  const detailed = details && details.mode !== 'outline' && details.paths.length > 0;
  const b = bounds(sampledOutline), scale = settings.size / Math.max(b.maxX - b.minX, b.maxY - b.minY);
  const transform = ([x, y]: Point): Point => [(x - (b.minX + b.maxX) / 2) * scale, ((b.minY + b.maxY) / 2 - y) * scale];
  const drawing = ([x, y]: Point): Point => [x / scale + (b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2 - y / scale];
  const adjustments: CutterAdjustments = { wallRegions: [], detailRegions: [], trimmedStrokes: [], removedStrokes: [], joinedStrokes: [], omittedStampSlivers: 0 };
  if (!detailed || details.mode !== 'stamp') adjustments.wallRegions = facingWallRegions(contour, settings.wall).map(region => region.map(drawing));
  const owned: { delete(): void }[] = [], own = <T extends { delete(): void }>(value: T): T => { owned.push(value); return value; };
  try {
    const cavity = own(new wasm.CrossSection([contour], 'NonZero'));
    if (cavity.numContour() !== 1) throw new Error('Use one continuous silhouette.');
    // Fuse exterior walls and fill offset-created pockets. The cutting cavity
    // remains exactly the authored silhouette; no additional inner cutters.
    const outerShape = (width: number): CrossSection => {
      const outer = own(cavity.offset(width, 'Round', 2, 48));
      const polygons = outer.toPolygons();
      const pockets = polygons.filter(polygon => signedArea(polygon as Point[]) < 0);
      const filled = pockets.length ? own(new wasm.CrossSection(polygons.filter(polygon => signedArea(polygon as Point[]) > 0), 'NonZero')) : outer;
      for (const pocket of pockets) if (adjustments.wallRegions.length < 64) adjustments.wallRegions.push((pocket as Point[]).map(drawing));
      return filled;
    };
    const ring = (width: number): CrossSection => own(outerShape(width).subtract(cavity));
    const solids: Manifold[] = [];
    let body: Manifold | undefined, raisedTip: Manifold | undefined;
    if (!detailed || details.mode !== 'stamp') {
      const bodyShape = own(ring(settings.wall).extrude(settings.height - (detailed ? 4 : 2)));
      body = detailed ? own(bodyShape.translate([0, 0, 2])) : bodyShape;
      const tip = own(ring(settings.edge).extrude(2));
      raisedTip = own(tip.translate([0, 0, settings.height - 2]));
      const grip = own(ring(settings.rim).extrude(2));
      solids.push(body, raisedTip, grip);
    }
    if (detailed) {
      const sections: CrossSection[] = [];
      let footprint = details.mode === 'stamp' ? own(cavity.offset(-0.6, 'Round', 2, 48)) : outerShape(settings.rim);
      if (details.mode === 'stamp') {
        const pieces = footprint.decompose(); pieces.forEach(own);
        pieces.sort((a, b) => b.area() - a.area());
        const slivers = pieces.slice(1), area = slivers.reduce((sum, piece) => sum + piece.area(), 0);
        if (slivers.length && slivers.every(piece => piece.area() < 1) && area < footprint.area() * 0.005) {
          footprint = pieces[0]; adjustments.omittedStampSlivers = slivers.length;
          for (const piece of slivers) for (const polygon of piece.toPolygons()) adjustments.detailRegions.push((polygon as Point[]).map(drawing));
        }
      }
      // Give contacting ridges a real overlap with the wall, rather than a
      // tangent face/edge that can split when STL coordinates are welded.
      const safeArea = details.mode === 'stamp' ? own(footprint.offset(-0.1, 'Round', 2, 48))
        : own(cavity.offset(Math.min(settings.wall, settings.edge) / 2, 'Round', 2, 48));
      const wallContact = details.mode === 'stamp' ? null : own(cavity.offset(-0.05, 'Round', 2, 48));
      let sampleCount = 0;
      for (const [index, path] of details.paths.entries()) {
        const strokeSections: CrossSection[] = [];
        const sampled = flattenCurve(path.points, path.closed, curvature, path.corners, Math.min(0.25, 0.03 / scale));
        sampleCount += sampled.length;
        if (sampleCount > 12000) throw new Error('These impression curves are too complex. Simplify or remove some strokes.');
        const physical = sampled.map(transform), radius = details.width / 2;
        const cap = own(wasm.CrossSection.circle(radius, 12));
        for (const p of physical) strokeSections.push(own(cap.translate(p)));
        const segments = path.closed ? physical.length : physical.length - 1;
        for (let i = 0; i < segments; i++) {
          const a = physical[i], b = physical[(i + 1) % physical.length], dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
          if (length < 0.001) continue;
          const nx = -dy / length * radius, ny = dx / length * radius;
          strokeSections.push(own(new wasm.CrossSection([[[a[0] + nx, a[1] + ny], [a[0] - nx, a[1] - ny], [b[0] - nx, b[1] - ny], [b[0] + nx, b[1] + ny]]], 'NonZero')));
        }
        const stroke = own(wasm.CrossSection.union(strokeSections));
        const fitted = own(stroke.intersect(safeArea));
        const removed = own(stroke.subtract(safeArea));
        if (fitted.isEmpty()) adjustments.removedStrokes.push(index);
        else {
          sections.push(fitted);
          if (removed.area() > 0.0001) adjustments.trimmedStrokes.push(index);
          if (wallContact && !own(fitted.subtract(wallContact)).isEmpty()) adjustments.joinedStrokes.push(index);
        }
        if (removed.area() > 0.0001) for (const polygon of removed.toPolygons()) {
          if (adjustments.detailRegions.length < 160) adjustments.detailRegions.push((polygon as Point[]).map(drawing));
        }
      }
      // Remove micron-scale cap/segment intersections before extrusion so STL
      // coordinate welding does not collapse nearly coincident mesh edges.
      const merged = own(wasm.CrossSection.union(sections));
      const clipped = own(merged.simplify(0.0001));
      // Reuse the fitted ridge faces. Wall overlap belongs only to the 3D join.
      const faces = details.mode === 'stamp' ? clipped : own(clipped.intersect(cavity));
      detailCutPath = cutPath(faces.toPolygons() as Point[][], bounds(contour));
      // One low backing joins isolated eyes/loops. It stays behind the dough;
      // only the taller wall cuts and the recessed ridges make impressions.
      const backing = own(footprint.extrude(2));
      const top = details.mode === 'stamp' ? 2 + details.relief : settings.height - details.setback;
      const ridges = clipped.isEmpty() ? null : own(own(clipped.extrude(top - 2)).translate([0, 0, 2]));
      if (details.mode === 'stamp') solids.splice(0, solids.length, backing, ...(ridges ? [ridges] : []));
      else solids.splice(0, solids.length, body!, raisedTip!, backing, ...(ridges ? [ridges] : []));
    }
    const union: Manifold = own(wasm.Manifold.union(solids));
    const solid = detailed || curvature || adjustments.wallRegions.length ? own(union.simplify(0.0001)) : union;
    if (solid.status() !== 'NoError' || solid.isEmpty() || !(solid.volume() > 0)) throw new Error('Could not create a closed cutter. Try a simpler outline.');
    const components = solid.decompose(); components.forEach(own);
    if (components.length !== 1) throw new Error('The cutter contains disconnected pieces. Simplify the outline.');
    const mesh = solid.getMesh(), positions = new Float32Array(mesh.numVert * 3);
    for (let i = 0; i < mesh.numVert; i++) for (let j = 0; j < 3; j++) positions[i * 3 + j] = mesh.vertProperties[i * mesh.numProp + j];
    const box = solid.boundingBox();
    return { positions, indices: new Uint32Array(mesh.triVerts), volume: solid.volume(), triangles: solid.numTri(),
      dimensions: [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]], adjustments, detailCutPath };
  } finally { for (const item of owned.reverse()) item.delete(); }
}
/** Binary STL uses numeric millimetres; no viewport normalisation or export scale. */
export function binaryStl(mesh: CutterMesh): ArrayBuffer {
  const buffer = new ArrayBuffer(84 + mesh.indices.length / 3 * 50), view = new DataView(buffer);
  new Uint8Array(buffer, 0, 80).set(new TextEncoder().encode('Genie cookie cutter | units: mm | Z-up'));
  view.setUint32(80, mesh.indices.length / 3, true); let offset = 84;
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const vertices = [0, 1, 2].map(j => Array.from(mesh.positions.slice(mesh.indices[i + j] * 3, mesh.indices[i + j] * 3 + 3)));
    const [a, b, c] = vertices, u = b.map((v, j) => v - a[j]), v = c.map((value, j) => value - a[j]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], length = Math.hypot(...n) || 1;
    for (const value of [...n.map(value => value / length), ...vertices.flat()]) { view.setFloat32(offset, value, true); offset += 4; }
    offset += 2;
  }
  return buffer;
}
