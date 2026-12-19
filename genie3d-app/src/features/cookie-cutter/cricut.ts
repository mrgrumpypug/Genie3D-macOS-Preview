import { bounds, physicalOutline, validateDetails, validateSettings } from './model';
import type { CutterDesign, Point } from './model';

// Model coordinates are centred and Y-up. Both cut layers share the cavity's
// origin, including asymmetric designs and stamps with an inset backing.
export function cutPath(loops: Point[][], box: ReturnType<typeof bounds>) {
  return loops.map(loop => 'M' + loop.map(([x, y]) =>
    `${+(x - box.minX).toFixed(5)} ${+(box.maxY - y).toFixed(5)}`).join('L') + 'Z').join('');
}

export function cricutArtwork(design: CutterDesign, fittedDetails = '') {
  validateSettings(design.settings);
  validateDetails(design.details);
  const outline = physicalOutline(design.points, design.settings.size, design.curvature, design.cornerPoints);
  const box = bounds(outline);
  const width = +(box.maxX - box.minX).toFixed(5), height = +(box.maxY - box.minY).toFixed(5);
  const layers = [{ id: 'cookie-outline', fill: '#EDB775', d: cutPath([outline], box) }];
  if (fittedDetails && design.details && design.details.mode !== 'outline') {
    layers.push({ id: 'stamp-details', fill: '#235999', d: fittedDetails });
  }
  return { width, height, viewBox: `0 0 ${width} ${height}`, layers };
}

export function cricutSvg({ width, height, viewBox, layers }: ReturnType<typeof cricutArtwork>) {
  const paths = layers.map(({ id, fill, d }) => `<path id="${id}" fill="${fill}" fill-rule="evenodd" d="${d}"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}mm" height="${height}mm" viewBox="${viewBox}">${paths.join('')}</svg>`;
}
