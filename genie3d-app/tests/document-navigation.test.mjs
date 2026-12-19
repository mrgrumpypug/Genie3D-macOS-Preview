import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function load(name, dependencies = {}, globals = {}) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL(`../src/features/documents/${name}.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  vm.runInNewContext(code, { exports, require: id => dependencies[id], ...globals });
  return exports;
}
const core = load('core');
const doc = id => ({ id, type: 'image', label: id, source: { provider: 'test', key: id }, view: { zoom: 2 } });

test('tabs deduplicate, hide separately, choose adjacent tab, cap closed references and retain context', () => {
  let state = core.emptyTabs();
  state = core.openTab(state, doc('a')); state = core.openTab(state, doc('b'));
  state = core.openTab(state, doc('a'));
  assert.equal(state.tabs.length, 2); assert.equal(state.active, 'a');
  state = { ...state, visible: false };
  assert.equal(state.tabs.length, 2);
  state = core.openTab(state, state.tabs[1]);
  assert.equal(state.visible, true);
  state = core.closeTabs(state, ['b']); assert.equal(state.active, 'a');
  assert.equal(state.closed[0].view.zoom, 2);
  state = core.openTab(state, state.closed.at(-1)); assert.equal(state.closed.length, 0);
  for (let i = 0; i < 30; i++) { state = core.openTab(state, doc(String(i))); state = core.closeTabs(state, [String(i)]); }
  assert.equal(state.closed.length, 20);
  state = core.closeTabs(state, state.tabs.map(tab => tab.id));
  assert.equal(state.tabs.length, 0); assert.equal(state.active, null); assert.equal(state.visible, false);
});

test('dock preferences default off, ignore obsolete history flag, validate widths and survive blocked storage', () => {
  let value = null;
  const prefs = load('preferences', {}, { localStorage: { getItem: () => value, setItem: (_, next) => value = next } });
  assert.equal(prefs.readDocumentPreferences().dock, false); assert.equal(prefs.readDocumentPreferences().history, undefined);
  value = JSON.stringify({history:false}); prefs.saveDocumentPreferences({ dock: true }); prefs.saveDocumentPreferences({ width: 900 });
  assert.equal(prefs.readDocumentPreferences().dock, true); assert.equal(prefs.readDocumentPreferences().width, 900);
  prefs.saveDocumentPreferences({ dock: false }); assert.equal(prefs.readDocumentPreferences().history, undefined);
  const blocked = load('preferences', {}, { localStorage: { getItem() { throw Error(); }, setItem() { throw Error(); } } });
  assert.equal(blocked.readDocumentPreferences().dock, false); blocked.saveDocumentPreferences({ dock: true });
});

test('mouse auxiliary sequence navigates once, keys avoid inputs/edits/repeats, cleanup removes listeners', () => {
  class Element { constructor(editing = false) { this.editing = editing; } closest() { return this.editing; } }
  const listeners = new Map();
  const target = { addEventListener: (name, callback) => { const group = listeners.get(name) || new Set(); group.add(callback); listeners.set(name, group); }, removeEventListener: (name, callback) => listeners.get(name)?.delete(callback) };
  let now = 0, navigations = [], reopen = 0, expanded = false;
  const { installDocumentShortcuts } = load('interaction', { './core': core }, { Element, performance: { now: () => now } });
  const send = (type, data = {}) => {
    const event = { type, key: '', target: new Element(), preventDefault() { this.prevented = true; }, stopImmediatePropagation() {}, ...data };
    for (const callback of listeners.get(type) || []) callback(event);
    return event;
  };
  const install = (history = true, dock = true) => installDocumentShortcuts(target, { history, dock, go: direction => navigations.push(direction), reopen: () => reopen++, leaveExpanded: () => {
    if (!expanded) return false;
    expanded = false; return true;
  } });
  let cleanup = install();
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'auxclick']) assert.equal(send(type, { button: 3 }).prevented, true);
  assert.equal(navigations.join(','), '-1');
  send('keydown', { key: 'BrowserBack' }); assert.equal(navigations.length, 1);
  now = 400; send('keydown', { key: 'ArrowRight', altKey: true }); assert.equal(navigations.at(-1), 1);
  send('keydown', { key: 'ArrowLeft', altKey: true, target: new Element(true) });
  send('keydown', { key: 'ArrowLeft', altKey: true, repeat: true });
  send('keydown', { key: 'z', ctrlKey: true }); assert.equal(navigations.length, 2);
  send('keydown', { key: 'T', ctrlKey: true, shiftKey: true }); assert.equal(reopen, 1);
  cleanup(); assert.equal([...listeners.values()].reduce((sum, set) => sum + set.size, 0), 0);
  cleanup = install(false, true); assert.equal(send('mousedown', { button: 3 }).prevented, undefined); cleanup();
  cleanup = install(false, true); expanded = true;
  assert.equal(send('keydown', { key: 'Escape' }).prevented, true); assert.equal(expanded, false);
  assert.equal(send('keydown', { key: 'Escape', repeat: true }).prevented, true);
  send('keyup', { key: 'Escape' });
  assert.equal(send('keydown', { key: 'Escape' }).prevented, undefined);
  expanded = true; send('keydown', { key: 'Escape' });
  send('blur'); // Native focus loss can swallow keyup; do not latch the next press.
  expanded = true; send('keydown', { key: 'Escape' }); assert.equal(expanded, false);
  send('keyup', { key: 'Escape' });
  expanded = true; now = 1000;
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'auxclick', 'click']) assert.equal(send(type, { button: 3 }).prevented, true);
  assert.equal(expanded, false); assert.equal(navigations.length, 2);
  assert.equal(send('keydown', { key: 'BrowserBack' }).prevented, true); assert.equal(navigations.length, 2);
  now = 1400; assert.equal(send('mousedown', { button: 3 }).prevented, undefined);
  cleanup(); cleanup = install(true, true); expanded = true; now = 2000;
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'auxclick']) send(type, { button: 3 });
  assert.equal(navigations.length, 2); assert.equal(expanded, false);
  now = 2400;
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'auxclick']) send(type, { button: 3 });
  assert.equal(navigations.length, 3); assert.equal(navigations.at(-1), -1);
  cleanup();
  for (let i = 0; i < 20; i++) { const stop = install(); stop(); }
  assert.equal([...listeners.values()].reduce((sum, set) => sum + set.size, 0), 0);
});
