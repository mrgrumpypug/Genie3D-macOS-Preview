import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { create } from 'zustand';

function lifecycle() {
  const exports = {}, effects = [];
  const source = readFileSync(new URL('../src/store/useExpandedView.ts', import.meta.url), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, require: name => name === 'react'
    ? { useEffect: effect => effects.push(effect) }
    : { create: setup => {
      const store = create(setup);
      return Object.assign(selector => selector(store.getState()), store);
    } },
  });
  return { ...exports, effects };
}

test('expanded views collapse an open sidebar and restore its preference after the last close', () => {
  const { useExpandedViewStore: store, navigationVisible } = lifecycle();
  const visible = requested => navigationVisible(requested, store.getState().activeCount);
  assert.equal(visible(true), true);
  const closeLibrary = store.getState().acquire();
  assert.equal(visible(true), false);
  const closeOtherPanel = store.getState().acquire();
  closeLibrary();
  assert.equal(visible(true), false);
  closeLibrary(); // Repeated cleanup cannot release another panel's lease.
  assert.equal(store.getState().activeCount, 1);
  closeOtherPanel();
  assert.equal(visible(true), true);
  assert.equal(visible(false), false);
});

test('initially closed sidebar remains closed and preference changes are retained during expansion', () => {
  const { useExpandedViewStore: store, navigationVisible } = lifecycle();
  let requested = false;
  const close = store.getState().acquire();
  assert.equal(navigationVisible(requested, store.getState().activeCount), false);
  requested = true;
  assert.equal(navigationVisible(requested, store.getState().activeCount), false);
  close();
  assert.equal(navigationVisible(requested, store.getState().activeCount), true);
  const closeAgain = store.getState().acquire();
  requested = false;
  closeAgain();
  assert.equal(navigationVisible(requested, store.getState().activeCount), false);
});

test('shared hook releases on close/back/unmount and balances StrictMode remounts', () => {
  const c = lifecycle(), store = c.useExpandedViewStore;
  c.useExpandedView(false);
  assert.equal(c.effects.shift()(), undefined);
  assert.equal(store.getState().activeCount, 0);
  c.useExpandedView();
  const mount = c.effects.shift();
  const cleanup = mount();
  assert.equal(store.getState().activeCount, 1);
  cleanup();
  assert.equal(store.getState().activeCount, 0);
  const secondCleanup = mount();
  assert.equal(store.getState().activeCount, 1);
  secondCleanup();
  assert.equal(store.getState().activeCount, 0);
});

test('hover preview hides during expansion without unmounting its dialog owner', () => {
  const exports = {}, jsx = (type, props) => ({ type, props });
  const source = readFileSync(new URL('../src/components/Shell/NavigationHoverPreview.tsx', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  let count = 1;
  vm.runInNewContext(compiled, { exports, require: name => name.includes('useExpandedView')
    ? {useExpandedViewStore: selector => selector({activeCount: count})}
    : name === 'react/jsx-runtime' ? {jsx, jsxs: jsx}
    : name === 'framer-motion' ? {motion: {div: 'motion-div'}, AnimatePresence: 'presence'}
    : name.includes('ProjectHubContent') ? {ProjectHubContent: 'hub'} : {},
  });
  const content = {type: 'dialog-owner'};
  const render = () => exports.NavigationHoverPreview({isOpen: true, children: content}).props.children;
  let preview = render();
  assert.equal(preview.props.style.visibility, 'hidden');
  assert.equal(preview.props['aria-hidden'], true);
  assert.equal(preview.props.children, content);
  count = 0;
  preview = render();
  assert.equal(preview.props.style.visibility, undefined);
  assert.equal(preview.props['aria-hidden'], false);
  assert.equal(preview.props.children, content);
});

test('pending hover dismissal and outside clicks retain an expanded dialog owner', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const callbacks = [...app.matchAll(/hoverLeaveTimerRef.current = setTimeout\(\(\) => \{([\s\S]*?)\}, (?:180|240)\)/g)].map(match => match[1]);
  assert.equal(callbacks.length, 2);
  callbacks.push(app.match(/const handleGlobalMouseDown = \(e: MouseEvent\) => \{([\s\S]*?)\n    \};/)[1]);
  for (const callback of callbacks) {
    let dismissals = 0, count = 1;
    const context = {useExpandedViewStore: {getState: () => ({activeCount: count})}, setIsHoverPreviewOpen: () => dismissals++, e: {target: {closest: () => false}}};
    const compiled = ts.transpileModule(`(() => {${callback}})()`, {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText;
    vm.runInNewContext(compiled, context);
    assert.equal(dismissals, 0);
    count = 0;
    vm.runInNewContext(compiled, context);
    assert.equal(dismissals, 1);
  }
});
