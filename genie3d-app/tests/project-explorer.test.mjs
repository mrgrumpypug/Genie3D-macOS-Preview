import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const compile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const tree = {};
vm.runInNewContext(compile('../src/components/projectExplorerTree.ts'), { exports: tree });
const fixture = () => ({ sourceAsset: { file: { name: 'car-front.png' }, prompt: 'A small car' }, multiFiles: null,
  conceptIterations: [{ id: 'c1', sourceKind: 'generated', url: 'concept.png', maskUrl: 'mask.png' }],
  meshVersions: [{ id: 'm1', label: 'Car model', sourceConceptId: 'c1', editedBlob: {} }],
});

test('tree uses real source names and versions, nesting saved masks under their image', () => {
  const nodes = tree.buildProjectTree(fixture());
  assert.equal(nodes[0].children[0].label, 'car-front.png');
  assert.equal(nodes[0].children[1].target.kind, 'prompt');
  assert.equal(nodes[1].children[0].children[0].target.id, 'c1');
  assert.equal(nodes[2].children[0].edited, true);
  assert.equal(nodes[2].children[0].preview, 'concept.png');
});

test('search keeps ancestors of matching descendants and section matches retain their contents', () => {
  const nodes = tree.buildProjectTree(fixture());
  const result = tree.filterProjectTree(nodes, '  MASK  ');
  assert.equal(result.length, 1);
  assert.equal(result[0].id, 'concepts');
  assert.equal(result[0].children[0].children[0].id, 'mask-c1');
  assert.equal(tree.filterProjectTree(nodes, 'sources')[0].children.length, 2);
  assert.equal(tree.filterProjectTree(nodes, 'not present').length, 0);
  assert.equal(nodes.length, 5);
});

test('empty projects have honest empty groups and multi-photo sources retain each file', () => {
  const project = { sourceAsset: null, multiFiles: null, conceptIterations: [], meshVersions: [] };
  const nodes = tree.buildProjectTree(project);
  assert.ok(nodes.slice(0, 3).every(node => node.children.length === 0 && node.empty));
  project.multiFiles = [{ name: 'left.png' }, { name: 'right.png' }];
  assert.equal(tree.buildProjectTree(project)[0].children[1].target.index, 1);
});

test('prompt remains reachable when an archive retained concept history without an original asset', () => {
  const project = fixture();
  project.sourceAsset = null;
  project.conceptIterations[0].prompt = 'A small car';
  assert.equal(tree.projectPrompt(project), 'A small car');
  assert.equal(tree.buildProjectTree(project)[0].children[0].target.kind, 'prompt');
});

test('cutter Project tree exposes real image roles, prompt and editable views without fake versions', () => {
  const project = fixture();
  project.cutterProject = { images: { original: { blob: 'original bytes' }, drawing: { blob: 'drawing bytes' } }, prompt: 'Duck cutter' };
  const nodes = tree.buildProjectTree(project);
  assert.equal(nodes[0].children.length, 3);
  assert.equal(nodes[0].children[1].blob, 'drawing bytes');
  assert.equal(nodes[0].children[1].target.role, 'drawing');
  assert.equal(tree.projectPrompt(project), 'Duck cutter');
  assert.equal(nodes[1].children.map(node => node.target.mode).join(','), 'outline,details,preview');
  assert.equal(tree.targetKey(nodes[1].children[0].target), 'cutter-outline');
  assert.equal(tree.targetKey(nodes[0].children[0].target), 'cutter-source-original');
  assert.equal(nodes.some(node => node.id === 'meshes' || node.id === 'concepts'), false);
});

function navigationHarness() {
  let state;
  let documentState = {};
  const useProjectStore = { getState: () => documentState, setState: value => { documentState = { ...documentState, ...value }; } };
  const effects = [];
  const exports = {};
  const create = initialize => {
    const setState = update => { state = { ...state, ...(typeof update === 'function' ? update(state) : update) }; };
    state = initialize(setState);
    const store = () => state;
    store.getState = () => state;
    store.setState = setState;
    return store;
  };
  vm.runInNewContext(compile('../src/store/useProjectExplorer.ts'), { exports, Error,
    require: name => name === 'zustand' ? { create } : name.includes('useProjectStore') ? { useProjectStore } : { useRef: value => ({ current: value }), useLayoutEffect: fn => fn(), useEffect: fn => effects.push(fn) },
  });
  return { ...exports, effects };
}

test('navigation waits for preservation before changing destination and clears the lock', async () => {
  const h = navigationHarness();
  const events = [];
  let finish;
  h.useProjectExplorer.setState({ guard: () => new Promise(resolve => { finish = () => { events.push('mesh and camera saved'); resolve(); }; }) });
  const pending = h.runProjectNavigation(() => events.push('destination changed'));
  assert.equal(h.useProjectExplorer.getState().navigating, true);
  assert.equal(await h.runProjectNavigation(() => events.push('duplicate')), false);
  assert.equal(events.length, 0);
  finish();
  assert.equal(await pending, true);
  assert.deepEqual(events, ['mesh and camera saved', 'destination changed']);
  assert.equal(h.useProjectExplorer.getState().navigating, false);
});

test('failed snapshot keeps current destination and reports the error; retry succeeds', async () => {
  const h = navigationHarness();
  let destination = 'current model';
  h.useProjectExplorer.setState({ guard: async () => { throw new Error('Mesh is still loading'); } });
  assert.equal(await h.runProjectNavigation(() => { destination = 'other model'; }), false);
  assert.equal(destination, 'current model');
  assert.equal(h.useProjectExplorer.getState().error, 'Mesh is still loading');
  assert.equal(h.useProjectExplorer.getState().navigating, false);
  h.useProjectExplorer.setState({ guard: null });
  assert.equal(await h.runProjectNavigation(() => { destination = 'other model'; }), true);
  assert.equal(h.useProjectExplorer.getState().error, null);
});

test('guard cleanup does not unregister a newer editor and groups persist across toggles', () => {
  const h = navigationHarness();
  h.useProjectNavigationGuard(async () => {});
  const cleanup = h.effects[0]();
  const newer = async () => {};
  h.useProjectExplorer.setState({ guard: newer });
  cleanup();
  assert.equal(h.useProjectExplorer.getState().guard, newer);
  const s = h.useProjectExplorer.getState();
  assert.equal(s.open, false);
  s.toggleGroup('sources');
  s.setOpen(true);
  s.setOpen(false);
  assert.equal(h.useProjectExplorer.getState().expanded.sources, false);
});
