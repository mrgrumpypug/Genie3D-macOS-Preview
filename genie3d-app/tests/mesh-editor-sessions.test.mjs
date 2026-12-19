import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as THREE from 'three';
import { create } from 'zustand';

function load(path, dependencies) {
  const exports = {};
  const { outputText } = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  vm.runInNewContext(outputText, { exports, require: name => dependencies[name] });
  return exports;
}

test('returning to a mesh preserves undo/redo and replacing the document disposes its session', () => {
  const store = create(() => ({ meshVersions: [{ id: 'a', glbUrl: 'blob:a' }] }));
  const { SceneHistory } = load('../src/features/sculpting/core/SceneHistory.ts', { three: THREE });
  const sessions = load('../src/features/sculpting/core/MeshEditorSessions.ts', {
    three: THREE, './SceneHistory': { SceneHistory }, '../../../store/useProjectStore': { useProjectStore: store },
  });
  const root = new THREE.Group();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  root.add(mesh);
  const history = new SceneHistory();
  history.record(root);
  mesh.position.x = 2;
  history.record(root);
  assert.equal(sessions.keepMeshEditorSession('a', { root, history, textureMaps: new WeakMap(), originalUrl: 'blob:a' }), true);
  const restored = sessions.getMeshEditorSession('a');
  assert.equal(restored.history.canUndo, true);
  restored.history.undo(restored.root);
  assert.equal(mesh.position.x, 0);
  restored.history.redo(restored.root);
  assert.equal(mesh.position.x, 2);
  let disposed = false;
  mesh.geometry.addEventListener('dispose', () => { disposed = true; });
  // Imported project may reuse IDs, but never the old asset URL/session.
  store.setState({ meshVersions: [{ id: 'a', glbUrl: 'blob:new-document' }] });
  assert.equal(sessions.getMeshEditorSession('a'), undefined);
  assert.equal(disposed, true);
  assert.equal(history.canUndo, false);
});
