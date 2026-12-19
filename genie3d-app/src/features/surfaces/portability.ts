import type { Object3D } from 'three';
import type { SurfaceDocument } from './types';

export function surfaceDocumentOf(root: Object3D): SurfaceDocument | undefined {
  let document: SurfaceDocument | undefined;
  root.traverse(object => { if (object.userData.genie_surface) document = object.userData.genie_surface; });
  return document;
}

export function calibrationMeters(document?: SurfaceDocument): number {
  if (!document || document.calibration.unit === 'model') return 1;
  return document.calibration.scale * { mm: .001, cm: .01, m: 1, in: .0254 }[document.calibration.unit];
}
