import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { MarchingCubes } from 'three/examples/jsm/objects/MarchingCubes.js';
import { EXTENT, RESOLUTION, FORM_SECONDS, updateLiquid } from '../src/features/generation/liquidField.ts';
import { meshDistance } from '../src/features/generation/meshDistance.ts';

function surface() {
  const mesh = new MarchingCubes(RESOLUTION, new THREE.MeshBasicMaterial(), false, false, 100000);
  mesh.isolation = 1;
  return mesh;
}

function bounds(mesh) {
  assert.ok(mesh.count > 0 && mesh.count * 3 <= mesh.positionArray.length);
  const box = new THREE.Box3().setFromArray(mesh.positionArray.subarray(0, mesh.count * 3));
  assert.ok(box.min.toArray().every(n => n > -.96) && box.max.toArray().every(n => n < .96));
  return box;
}

test('live surfaces stay inside the volume through all four forms and wrap without a cut', () => {
  const mesh = surface();
  for (let frame = 0; frame <= 4 * FORM_SECONDS * 2; frame++) {
    updateLiquid(mesh, frame / 2);
    bounds(mesh);
  }
  for (let form = 1; form <= 4; form++) {
    const t = form * FORM_SECONDS;
    updateLiquid(mesh, t - .001);
    const before = mesh.field.slice();
    updateLiquid(mesh, t + .001);
    assert.ok(mesh.field.every((value, i) => Math.abs(value - before[i]) < .06));
  }
});

test('morph follows fitted, transformed GLB parts including sparse faces without mutating geometry', () => {
  const root = new THREE.Group();
  root.position.set(.1, -.2, 0);
  root.scale.setScalar(.5);
  const part = new THREE.Mesh(new THREE.BoxGeometry(1, 2, .5));
  part.position.x = -.9;
  const other = new THREE.Mesh(part.geometry.toNonIndexed());
  other.position.x = .9;
  root.add(part, other);
  const original = part.geometry.attributes.position.array.slice();
  const field = meshDistance(root);
  assert.deepEqual(part.geometry.attributes.position.array, original);
  assert.equal(part.parent, root);
  const mesh = surface();
  updateLiquid(mesh, 3.5);
  const initial = mesh.field.slice();
  updateLiquid(mesh, 3.5, field, 0);
  assert.deepEqual(mesh.field, initial);
  for (let i = 1; i <= 20; i++) {
    updateLiquid(mesh, 3.5 + i / 10, field, i / 20);
    bounds(mesh);
  }
  const box = bounds(mesh);
  const center = box.getCenter(new THREE.Vector3()).multiplyScalar(EXTENT);
  const size = box.getSize(new THREE.Vector3()).multiplyScalar(EXTENT);
  assert.ok(center.distanceTo(root.position) < .05);
  assert.ok(Math.abs(size.x - 1.4) < .16 && Math.abs(size.y - 1) < .16 && Math.abs(size.z - .25) < .16);
  const at = (x, y, z) => {
    const cell = v => Math.round((v / EXTENT + 1) * RESOLUTION / 2);
    return mesh.field[cell(x) + RESOLUTION * (cell(y) + RESOLUTION * cell(z))];
  };
  assert.ok(at(-.35, -.2, .125) > 1 && at(.55, -.2, .125) > 1);
  assert.ok(at(.1, -.2, .125) < 1, 'separate parts must not be bridged at the end');
  root.visible = false;
  assert.equal(meshDistance(root), undefined);
});
