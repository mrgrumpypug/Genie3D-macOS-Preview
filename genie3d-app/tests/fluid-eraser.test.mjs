import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
// Production uses bundler-style extensionless imports; resolve TS only for tests.
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); }
  catch (error) { if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context); throw error; }
} });
import Module from 'manifold-3d';
import * as THREE from 'three';
import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { FluidManifoldKernel } from '../src/features/sculpting/core/FluidManifoldKernel.ts';
const { FluidStrokeQueue } = await import('../src/features/sculpting/core/FluidStrokeQueue.ts');
const { simplifyStroke } = await import('../src/features/sculpting/core/simplifyStroke.ts');
const { EraserController } = await import('../src/features/sculpting/core/EraserController.ts');
import { applySolidTransform, packGeometry, unpackGeometry } from '../src/features/sculpting/core/fluidGeometry.ts';
import { holdDepth, radiusAtDepth, isContinuous } from '../src/features/sculpting/core/brushMath.ts';
import { validateWatertightTopology } from '../src/features/sculpting/utils/WatertightValidator.ts';
import { MeshBVH } from 'three-mesh-bvh';
import { closestFootprintPoint } from '../src/features/sculpting/core/footprintPick.ts';
import { selectionVolume } from '../src/features/sculpting/core/selectionVolume.ts';
import { SceneHistory } from '../src/features/sculpting/core/SceneHistory.ts';

test('footprint acquisition finds subpixel fragments, respects bounds, and excludes behind-camera geometry', () => {
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  camera.position.set(0, 0, 4); camera.updateMatrixWorld();
  const geometry = new THREE.BoxGeometry(0.002, 0.002, 0.002);
  geometry.translate(0.05, 0, 0);
  const bvh = new MeshBVH(geometry);
  const point = closestFootprintPoint(bvh, camera, 800, 800, 400, 400, 20);
  assert.ok(point && point.x > 410 && point.x < 415, 'tiny fragment is inside the disk despite center ray missing');
  assert.equal(closestFootprintPoint(bvh, camera, 800, 800, 400, 400, 5), null);
  const raycaster = new THREE.Raycaster();
  raycaster.setFromCamera(new THREE.Vector2(point.x / 400 - 1, 1 - point.y / 400), camera);
  assert.ok(bvh.raycastFirst(raycaster.ray, THREE.FrontSide), 'chosen silhouette pixel must actually ray-hit');
  geometry.translate(0, 0, 6);
  assert.equal(closestFootprintPoint(new MeshBVH(geometry), camera, 800, 800, 400, 400, 50), null);
  geometry.dispose();
});

const wasm = await Module(); wasm.setup();

test('box, lasso and swept brush selection make sealed complementary solids with UVs', () => {
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  camera.position.z = 4; camera.updateMatrixWorld();
  const base = { mode: 'replace', width: 800, height: 800, radius: 35, near: 0.1, far: 10,
    halfWidth: Math.tan(Math.PI / 8) * 0.1, halfHeight: Math.tan(Math.PI / 8) * 0.1,
    perspective: true, cameraMatrix: camera.matrixWorld.toArray() };
  for (const tool of ['box', 'lasso', 'brush']) {
    const points = tool === 'box' ? [[400, 100], [700, 700]]
      : tool === 'lasso' ? [[400, 100], [700, 100], [700, 700], [400, 700]] : [[400, 250], [400, 550]];
    const volumeTool = selectionVolume(wasm, { ...base, tool, points });
    const geometry = new THREE.BoxGeometry(2, 2, 2);
    const kernel = new FluidManifoldKernel(wasm);
    try {
      kernel.run(init(geometry));
      const { selected, remaining } = kernel.partition(volumeTool);
      checkSolid(selected); checkSolid(remaining);
      assert.ok(volume(selected) > 0.1 && volume(remaining) > 0.1, `${tool}: selected=${volume(selected)}, remaining=${volume(remaining)}, tool=${volumeTool.volume()}`);
      assert.ok(Math.abs(volume(selected) + volume(remaining) - 8) < 1e-4, `${tool} conserves partition volume`);
      assert.ok(selected.uvs.length && remaining.uvs.length);
      assert.ok(selected.groups.some(g => g.materialIndex === 6), 'cap material retained');
      const zero = volumeTool.subtract(volumeTool);
      const cleared = kernel.partition(zero); zero.delete();
      assert.equal(cleared.selected.indices.length, 0);
    } finally { geometry.dispose(); kernel.dispose(); volumeTool.delete(); }
  }
});

test('scene history restores split membership, geometry, transforms and subsequent edits in order', () => {
  const scene = new THREE.Group();
  const source = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  source.position.x = 2; scene.add(source);
  const history = new SceneHistory(); history.record(scene);
  const part = source.clone(false); part.geometry = new THREE.SphereGeometry(); part.name = 'split'; scene.add(part);
  source.geometry = new THREE.BoxGeometry(0.5, 1, 1); history.record(scene);
  const edited = part.geometry.clone(); edited.scale(0.5, 0.5, 0.5); part.geometry = edited; history.record(scene);
  history.undo(scene); assert.equal(scene.children.length, 2);
  part.geometry.computeBoundingBox(); assert.ok(part.geometry.boundingBox.max.x > 0.9);
  history.undo(scene); assert.equal(scene.children.length, 1);
  source.geometry.computeBoundingBox(); assert.equal(source.geometry.boundingBox.max.x, 0.5);
  history.redo(scene); assert.equal(scene.children.length, 2); assert.equal(part.position.x, 2);
  history.undo(scene); assert.equal(history.record(scene), false); assert.equal(history.canRedo, true);
  source.geometry.scale(0.75, 1, 1); history.record(scene); assert.equal(history.canRedo, false);
  history.dispose(); source.geometry.dispose(); part.geometry.dispose(); source.material.dispose();
});
function init(geometry) { return { type: 'init', geometry: packGeometry(geometry), segments: 32, preserveUVs: true, interiorMaterial: 6 }; }
const sample = (point, radius = 0.35, breakBefore = false) => ({ point, radius, breakBefore });
function volume(packet) {
  let result = 0;
  for (let i = 0; i < packet.indices.length; i += 3) {
    const a = new THREE.Vector3().fromArray(packet.positions, packet.indices[i] * 3);
    const b = new THREE.Vector3().fromArray(packet.positions, packet.indices[i + 1] * 3);
    const c = new THREE.Vector3().fromArray(packet.positions, packet.indices[i + 2] * 3);
    result += a.dot(b.cross(c)) / 6;
  }
  return result;
}
function checkSolid(packet) {
  const mesh = new wasm.Mesh({ numProp: 3, vertProperties: packet.positions, triVerts: packet.indices }); mesh.merge();
  const solid = new wasm.Manifold(mesh);
  try { assert.equal(solid.status(), 'NoError'); } finally { solid.delete(); }
}

test('a swept cut removes the middle, preserves UVs/material groups, and exports a closed STL', () => {
  const source = new THREE.BoxGeometry(2, 2, 2);
  const savedUV = new Float32Array(source.getAttribute('uv').array);
  const kernel = new FluidManifoldKernel(wasm);
  try {
    kernel.run(init(source));
    const cut = kernel.run({ type: 'cut', samples: [sample([-0.65, 0, 1], 0.35, true), sample([0.65, 0, 1])] }).geometry;
    checkSolid(cut);
    assert.ok(volume(cut) < 7.7 && volume(cut) > 7);
    assert.ok(cut.groups.some(g => g.materialIndex === 6), 'new cut uses interior material');
    assert.ok(cut.groups.some(g => g.materialIndex < 6), 'source material groups retained');
    assert.equal(cut.uvs.length, cut.positions.length / 3 * 2);
    assert.deepEqual(source.getAttribute('uv').array, savedUV, 'source attributes untouched');
    const geometry = unpackGeometry(cut);
    const ray = new THREE.Raycaster(new THREE.Vector3(0, 0, 3), new THREE.Vector3(0, 0, -1));
    const hit = ray.intersectObject(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })))[0];
    assert.ok(hit.point.z < 0.8, 'middle of the stroke must be carved, not just endpoint spheres');
    const stl = new STLExporter().parse(new THREE.Mesh(geometry), { binary: true });
    const restored = new STLLoader().parse(stl.buffer);
    assert.equal(validateWatertightTopology(restored).isManifold, true);
    geometry.dispose(); restored.dispose();
  } finally { source.dispose(); kernel.dispose(); }
});

test('dense and sparse samples of the same straight path produce comparable volume', () => {
  const source = new THREE.BoxGeometry(2, 2, 2);
  const run = count => {
    const k = new FluidManifoldKernel(wasm);
    try {
      k.run(init(source));
      const samples = Array.from({ length: count }, (_, i) => sample([-0.6 + 1.2 * i / (count - 1), 0, 1], 0.25, i === 0));
      const p = k.run({ type: 'cut', samples }).geometry; checkSolid(p); return volume(p);
    } finally { k.dispose(); }
  };
  assert.ok(Math.abs(run(2) - run(25)) < 0.001);
  source.dispose();
});

test('discontinuity does not carve a bridge; empty and invalid inputs are explicit', () => {
  const k = new FluidManifoldKernel(wasm);
  const box = new THREE.BoxGeometry(2, 2, 2);
  try {
    k.run(init(box));
    const p = k.run({ type: 'cut', samples: [sample([-0.7, 0, 1], 0.2, true), sample([0.7, 0, 1], 0.2, true)] }).geometry;
    const geometry = unpackGeometry(p);
    const hit = new THREE.Raycaster(new THREE.Vector3(0, 0, 3), new THREE.Vector3(0, 0, -1)).intersectObject(new THREE.Mesh(geometry))[0];
    assert.ok(Math.abs(hit.point.z - 1) < 1e-5);
    const empty = k.run({ type: 'cut', samples: [sample([0, 0, 0], 10, true)] });
    assert.equal(empty.triangles, 0);
    const open = new THREE.PlaneGeometry(1, 1);
    assert.throws(() => k.run(init(open)), /Solid check failed/);
    open.dispose(); geometry.dispose();
  } finally { k.dispose(); box.dispose(); }
});

test('world-coordinate brush remains spherical on a nonuniformly transformed mesh', () => {
  const geometry = new THREE.SphereGeometry(1, 32, 24);
  const transform = new THREE.Matrix4().compose(new THREE.Vector3(3, 1, -2), new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, 0.5, 0)), new THREE.Vector3(2, 0.6, 1.2));
  geometry.applyMatrix4(transform);
  const k = new FluidManifoldKernel(wasm);
  try {
    const initial = packGeometry(geometry);
    k.run(init(geometry));
    const p = k.run({ type: 'cut', samples: [sample([4, 1, -2], 0.6, true)] }).geometry;
    checkSolid(p); assert.ok(volume(p) < volume(initial));
    const roundtrip = unpackGeometry(p).applyMatrix4(transform.clone().invert()).applyMatrix4(transform);
    assert.ok(Math.abs(volume(packGeometry(roundtrip)) - volume(p)) < 1e-4);
    roundtrip.dispose();
  } finally { k.dispose(); geometry.dispose(); }
});

test('screen sizing doubles world radius at double depth; hold has a delay and limit', () => {
  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100);
  camera.updateMatrixWorld();
  assert.equal(radiusAtDepth(camera, new THREE.Vector3(0, 0, -4), 20, 800), 2 * radiusAtDepth(camera, new THREE.Vector3(0, 0, -2), 20, 800));
  assert.equal(holdDepth(450, true), 0); assert.equal(holdDepth(100000, true), 2); assert.equal(holdDepth(5000, false), 0);
  assert.ok(holdDepth(1000, true) > 0);
  assert.equal(isContinuous(new THREE.Vector3(), new THREE.Vector3(10, 0, 0), 1, new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 1, 0)), false);
});

test('mirrored transforms keep outward winding and invalid numerical faces never pass', () => {
  const geometry = new THREE.BoxGeometry(2, 2, 2);
  const matrix = new THREE.Matrix4().makeScale(-2, 0.5, 1);
  applySolidTransform(geometry, matrix);
  checkSolid(packGeometry(geometry));
  assert.ok(volume(packGeometry(geometry)) > 0);
  applySolidTransform(geometry, matrix.clone().invert());
  assert.ok(Math.abs(volume(packGeometry(geometry)) - 8) < 1e-5);
  geometry.getAttribute('position').setX(0, NaN);
  assert.equal(validateWatertightTopology(geometry).isManifold, false);
  geometry.dispose();
});

test('queue overflow fails once instead of silently losing stroke segments', async () => {
  let ready, failures = 0;
  const barrier = new Promise(resolve => { ready = resolve; });
  const queue = new FluidStrokeQueue(async () => { await barrier; return { elapsedMs: 0, triangles: 1 }; }, { type: 'init' }, () => {}, () => failures++);
  for (let i = 0; i < 600; i++) queue.append(sample([i, 0, 0]));
  assert.equal(failures, 1);
  ready(); await assert.rejects(queue.finish(), /too complex/);
});

test('queue waits for initialization and drains every accepted sample before finish', async () => {
  const calls = []; let ready;
  const barrier = new Promise(resolve => { ready = resolve; });
  const send = async command => {
    if (command.type === 'init') await barrier;
    calls.push(command);
    await new Promise(resolve => setTimeout(resolve, 2));
    return { elapsedMs: 1, triangles: 1 };
  };
  const queue = new FluidStrokeQueue(send, { type: 'init' }, () => {}, e => { throw e; });
  for (let i = 0; i < 15; i++) queue.append(sample([i, 0, 0]));
  const finishing = queue.finish();
  assert.equal(calls.length, 0);
  ready(); await finishing;
  assert.equal(calls[0].type, 'init'); assert.equal(calls.at(-1).type, 'finish');
  const sent = calls.filter(c => c.type === 'cut').flatMap(c => c.samples);
  assert.deepEqual(sent[0].point, [0, 0, 0]); assert.deepEqual(sent.at(-1).point, [14, 0, 0]);
});

test('cancel suppresses a late worker result; failures surface once', async () => {
  let published = 0, failed = 0, release;
  const pending = new Promise(resolve => { release = resolve; });
  const queue = new FluidStrokeQueue(async c => c.type === 'init' ? { triangles: 1, elapsedMs: 0 } : pending, { type: 'init' }, () => published++, () => failed++);
  queue.append(sample([0, 0, 0]));
  await new Promise(resolve => setTimeout(resolve, 0));
  queue.cancel(); release({ elapsedMs: 1, triangles: 10 });
  await assert.rejects(queue.finish(), /cancelled/);
  assert.equal(published, 0); assert.equal(failed, 0);
  const broken = new FluidStrokeQueue(async () => { throw new Error('invalid input'); }, { type: 'init' }, () => {}, () => failed++);
  broken.append(sample([0, 0, 0]));
  await assert.rejects(broken.finish(), /invalid input/);
  assert.equal(failed, 1);
});

test('path simplification preserves bends, radius changes, miss boundaries and endpoints', () => {
  const straight = Array.from({ length: 60 }, (_, i) => sample([i / 60, 0, 0], 0.1, i === 0));
  assert.equal(simplifyStroke(straight).length, 2);
  const bent = [sample([0, 0, 0]), sample([1, 1, 0]), sample([2, 0, 0])];
  assert.equal(simplifyStroke(bent).length, 3);
  const pressure = [sample([0, 0, 0], 0.1), sample([1, 0, 0], 0.5), sample([2, 0, 0], 0.1)];
  assert.equal(simplifyStroke(pressure).length, 3);
  straight[30].breakBefore = true;
  assert.deepEqual(simplifyStroke(straight).map(s => s.point[0]), [0, 29 / 60, 30 / 60, 59 / 60]);
});

test('legacy A drains immediate pointer-up, renders after beta material arrays, and cancels initialization safely', async () => {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), [new THREE.MeshStandardMaterial(), new THREE.MeshStandardMaterial()]);
  const controller = new EraserController(mesh);
  controller.onPointerDown(new THREE.Vector3(-0.3, 0, 1));
  controller.onPointerMove(new THREE.Vector3(0.3, 0, 1));
  const result = await controller.onPointerUp();
  assert.ok(result?.groups.length, 'array material must retain a drawable group');
  assert.equal(validateWatertightTopology(result).isManifold, true);
  controller.dispose();
  const before = new Float32Array(mesh.geometry.getAttribute('position').array);
  const cancelled = new EraserController(mesh);
  const pending = cancelled.onPointerDown(new THREE.Vector3(0, 0.5, 1));
  cancelled.dispose(); await pending;
  assert.deepEqual(mesh.geometry.getAttribute('position').array, before);
  assert.equal(await cancelled.onPointerUp(), null);
  mesh.geometry.dispose(); mesh.material.forEach(m => m.dispose());
});
