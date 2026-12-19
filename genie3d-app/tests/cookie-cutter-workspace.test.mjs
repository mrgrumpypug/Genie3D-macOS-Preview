import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createCutterHistory, cutterHistoryReducer as reduce } from '../src/features/cookie-cutter/history.ts';
import { commitNumericDraft, parseLiveNumericDraft, resolveSimplificationSource } from '../src/features/cookie-cutter/numericInput.ts';

test('numeric draft helpers never produce NaN and clamp/revert cleanly on commit', () => {
  assert.equal(parseLiveNumericDraft('', 20, 250), null);
  assert.equal(parseLiveNumericDraft('   ', 20, 250), null);
  assert.equal(parseLiveNumericDraft('1', 20, 250), null);
  assert.equal(parseLiveNumericDraft('300', 20, 250), null);
  assert.equal(parseLiveNumericDraft('120', 20, 250), 120);

  assert.equal(commitNumericDraft('', 90, 20, 250), 90);
  assert.equal(commitNumericDraft('abc', 90, 20, 250), 90);
  assert.equal(commitNumericDraft('5', 90, 20, 250), 20);
  assert.equal(commitNumericDraft('400', 90, 20, 250), 250);
  assert.equal(commitNumericDraft('1.4', 0.8, 0.6, 2), 1.4);
});

test('resolveSimplificationSource falls back to outline points when raw is null', () => {
  const outline = [[100, 100], [900, 100], [900, 900], [100, 900]];
  const raw = [[100, 100], [500, 100], [900, 100], [900, 900], [100, 900]];
  assert.deepEqual(resolveSimplificationSource(raw, outline), raw);
  assert.deepEqual(resolveSimplificationSource(null, outline), outline);
  assert.equal(resolveSimplificationSource(null, [[100, 100], [200, 200]]), null);
});

test('checkpoint + record=false batches scalar/detail edits into a single undo step', () => {
  const initial = {
    version: 1,
    name: 'Cutter',
    points: [[100, 100], [900, 100], [900, 900]],
    settings: { size: 90, height: 16, wall: 1.4, edge: 0.6, rim: 4 },
    details: { mode: 'combined', width: 0.8, setback: 2, relief: 3, paths: [{ closed: false, points: [[300, 300], [600, 600]] }] },
  };
  let state = createCutterHistory(initial);
  state = reduce(state, { type: 'checkpoint' });
  for (const width of [0.9, 1.0, 1.1, 1.2]) {
    state = reduce(state, { type: 'edit', update: current => ({ ...current, details: { ...current.details, width } }), record: false });
  }
  assert.equal(state.past.length, 1);
  assert.equal(state.present.details.width, 1.2);
  state = reduce(state, { type: 'undo' });
  assert.equal(state.present.details.width, 0.8);
});

test('workspace fixes: preparedInput actions, projectManaged name sync, Experimental badge, and backend /trace bounds', () => {
  const workspace = readFileSync(new URL('../src/features/cookie-cutter/CookieCutterWorkspace.tsx', import.meta.url), 'utf8');
  const saveExport = readFileSync(new URL('../src/features/cookie-cutter/CutterSaveExport.tsx', import.meta.url), 'utf8');
  const routes = readFileSync(new URL('../../genie3d_api/cookie_cutter_routes.py', import.meta.url), 'utf8');

  assert.equal(workspace.includes('{!preparedInput && <div className="cutter-actions">'), false);
  assert.equal(workspace.includes('{!preparedInput && image && <div className="cutter-source">'), false);
  assert.equal(workspace.includes('if (!image || preparedInput) return;'), false);
  assert.equal(workspace.includes('useProjectStore.getState().setProjectName(name)'), true);
  assert.equal(workspace.includes('cutter-experimental-badge">EXPERIMENTAL<'), true);
  assert.equal(workspace.includes('liquid-glass-btn-primary'), true);
  assert.equal(workspace.includes('liquid-glass-pill'), false);
  assert.equal(workspace.includes('liquid-glass-btn '), false);
  assert.equal(workspace.includes('liquid-glass-btn"'), false);
  assert.match(saveExport, /<SaveExportMenu/);
  assert.match(saveExport, /className="save-export-primary"/);
  assert.equal(saveExport.includes('liquid-glass-btn"'), false);

  const traceSection = routes.slice(routes.indexOf('@router.post("/trace")'));
  assert.equal(traceSection.includes('_validate_drawing_params(threshold, minimum_length)'), true);
  assert.equal(routes.includes('40 <= threshold <= 220'), true);
  assert.equal(routes.includes('3 <= minimum_length <= 40'), true);
});
