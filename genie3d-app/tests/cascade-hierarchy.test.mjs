import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const exports = {};
vm.runInNewContext(
  ts.transpileModule(
    readFileSync(new URL('../src/components/cascadeHierarchy.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText,
  { exports },
);

const ORDER = ['model', 'instructions', 'view'];

test('prefix-only invariant prevents opening a child when direct parent is closed', () => {
  const empty = exports.createCascadeState(ORDER);
  assert.equal(exports.getCascadeDepth(empty), 0);
  const blockedInstructions = exports.openCascadePanel(empty, 'instructions', { id: 'i' });
  assert.equal(blockedInstructions.changed, false);
  assert.equal(exports.getCascadeDepth(blockedInstructions.state), 0);

  const rootOnly = exports.createCascadeState(ORDER, { id: 'm' });
  const blockedView = exports.openCascadePanel(rootOnly, 'view', { id: 'v' });
  assert.equal(blockedView.changed, false);
  assert.equal(exports.isCascadePanelOpen(blockedView.state, 'view'), false);
  assert.equal(exports.getCascadeDepth(blockedView.state), 1);
});

test('reopening a parent atomically truncates all deeper descendants even with identical value', () => {
  const s1 = exports.createCascadeState(ORDER, { id: 'm' });
  const s2 = exports.openCascadePanel(s1, 'instructions', { id: 'i' }).state;
  const s3 = exports.openCascadePanel(s2, 'view', { id: 'v' }).state;
  assert.equal(exports.getCascadeDepth(s3), 3);

  const reopened = exports.openCascadePanel(
    s3,
    'instructions',
    { id: 'i' },
    (a, b) => a.id === b.id,
  );
  assert.equal(reopened.changed, true);
  assert.equal(reopened.hiddenFrom, 'view');
  assert.deepEqual(Array.from(reopened.removed), ['view']);
  assert.equal(exports.getCascadeDepth(reopened.state), 2);
  assert.equal(exports.isCascadePanelOpen(reopened.state, 'view'), false);
  assert.equal(exports.isCascadePanelOpen(reopened.state, 'instructions'), true);
});

test('closing any ancestor atomically closes the entire descendant branch and increments generation', () => {
  let state = exports.createCascadeState(ORDER, { id: 'm' });
  state = exports.openCascadePanel(state, 'instructions', { id: 'i' }).state;
  state = exports.openCascadePanel(state, 'view', { id: 'v' }).state;
  const genBefore = state.generation;

  const trimmed = exports.collapseCascadeToRoot(state);
  assert.equal(trimmed.changed, true);
  assert.equal(trimmed.hiddenFrom, 'instructions');
  assert.deepEqual(Array.from(trimmed.removed), ['instructions', 'view']);
  assert.equal(exports.getCascadeDepth(trimmed.state), 1);
  assert.equal(trimmed.state.generation, genBefore + 1);
  assert.equal(exports.isCascadePanelOpen(trimmed.state, 'instructions'), false);
  assert.equal(exports.isCascadePanelOpen(trimmed.state, 'view'), false);
});

test('stepCascadeBack removes strictly deepest level one at a time', () => {
  let state = exports.createCascadeState(ORDER, { id: 'm' });
  state = exports.openCascadePanel(state, 'instructions', { id: 'i' }).state;
  state = exports.openCascadePanel(state, 'view', { id: 'v' }).state;

  const back1 = exports.stepCascadeBack(state);
  assert.equal(back1.hiddenFrom, 'view');
  assert.equal(exports.getDeepestCascadePanel(back1.state), 'instructions');

  const back2 = exports.stepCascadeBack(back1.state);
  assert.equal(back2.hiddenFrom, 'instructions');
  assert.equal(exports.getDeepestCascadePanel(back2.state), 'model');

  const back3 = exports.stepCascadeBack(back2.state);
  assert.equal(back3.hiddenFrom, 'model');
  assert.equal(exports.getDeepestCascadePanel(back3.state), null);
});

test('assertCascadeHierarchyInvariant throws on fabricated non-contiguous state', () => {
  assert.throws(
    () =>
      exports.assertCascadeHierarchyInvariant({
        order: ORDER,
        entries: [
          { panel: 'model', value: 1 },
          { panel: 'view', value: 2 },
        ],
        generation: 2,
      }),
    /Cascade hierarchy violation/,
  );
});
