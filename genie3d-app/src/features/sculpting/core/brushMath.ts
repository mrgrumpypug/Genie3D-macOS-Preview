import * as THREE from 'three';

export function radiusAtDepth(camera: THREE.Camera, point: THREE.Vector3, pixelRadius: number, viewportHeight: number): number {
  if (camera instanceof THREE.PerspectiveCamera) {
    const depth = -point.clone().applyMatrix4(camera.matrixWorldInverse).z;
    return Math.max(1e-6, 2 * depth * Math.tan(THREE.MathUtils.degToRad(camera.getEffectiveFOV()) / 2) * pixelRadius / viewportHeight);
  }
  if (camera instanceof THREE.OrthographicCamera) return (camera.top - camera.bottom) * pixelRadius / (camera.zoom * viewportHeight);
  return 0.1;
}

export function holdDepth(elapsedMs: number, enabled: boolean): number {
  // Fraction of the starting brush radius. Deliberate delay, smooth ramp, hard stop.
  if (!enabled) return 0;
  const seconds = Math.max(0, elapsedMs - 450) / 1000;
  return Math.min(2, 0.65 * seconds * Math.min(1, seconds / 0.3));
}

export function isContinuous(a: THREE.Vector3, b: THREE.Vector3, radius: number, normalA: THREE.Vector3, normalB: THREE.Vector3): boolean {
  return a.distanceTo(b) <= radius * 1.5 && normalA.dot(normalB) > 0.25;
}
