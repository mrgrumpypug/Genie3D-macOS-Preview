import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function harness(selected = [], expandedRegion = false) {
  const listeners = new Map(), frames = new Map(), timers = new Map();
  let now = 0, next = 0, selection = [...selected], box = null, capture = null;
  const host = {
    addEventListener(name, fn) { listeners.set(name, fn); },
    removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); },
    requestAnimationFrame(fn) { const id = ++next; frames.set(id, () => { frames.delete(id); fn(); }); return id; },
    cancelAnimationFrame(id) { frames.delete(id); },
    setTimeout(fn, delay = 0) { const id = ++next; timers.set(id, {fn, due: now + delay}); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  const exports = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../src/components/mediaSelectionGesture.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText, { exports, window: host });
  const positions = ['a', 'b', 'c', 'd'].map((id, index) => ({id, left: 20, top: 10 + index * 30}));
  const surface = {
    scrollLeft: 0, scrollTop: 0, clientWidth: 140,
    getBoundingClientRect: () => ({left: 100, top: 100, right: 240, bottom: 200}),
    hasPointerCapture: id => capture === id,
    setPointerCapture: id => { capture = id; }, releasePointerCapture: () => { capture = null; },
    querySelectorAll: () => positions.map(p => ({dataset: {mediaId: p.id}, getBoundingClientRect: () => ({left: 100 + p.left, top: 100 + p.top - surface.scrollTop, width: 80, height: 25})})),
  };
  const region = expandedRegion ? {
    ...surface, clientWidth: 180,
    getBoundingClientRect: () => ({left: 80, top: 60, right: 260, bottom: 240}),
  } : surface;
  const controller = exports.createMediaSelectionGesture({
    getSurface: () => region, getScrollSurface: () => surface, getSelectedIds: () => selection,
    setSelection: ids => { selection = [...ids]; }, setBox: value => { box = value; }, setAnchor() {},
  });
  const pointer = (x, y, {id, check = false, button = 0, ctrlKey = false, pointerId = 1} = {}) => ({
    pointerId, button, clientX: 100 + x, clientY: 100 + y, ctrlKey, metaKey: false, shiftKey: false,
    target: {closest: selector => selector === '[data-media-id]' && id ? {dataset: {mediaId: id}} : selector === '.media-check' && check ? {} : null},
    preventDefault() { this.prevented = true; },
  });
  const advance = milliseconds => {
    now += milliseconds;
    for (;;) {
      const ready = [...timers].filter(([, timer]) => timer.due <= now).sort((a, b) => a[1].due - b[1].due)[0];
      if (!ready) break;
      timers.delete(ready[0]); ready[1].fn();
    }
  };
  return {controller, pointer, surface, region, listeners, frames, advance, holdMs: exports.MEDIA_LONG_PRESS_MS,
    clearSelection: () => { selection = []; },
    move: event => listeners.get('pointermove')?.(event), up: event => listeners.get('pointerup')?.(event),
    selection: () => selection, box: () => box, capture: () => capture,
  };
}

test('holding an unselected card sweeps skipped rows and preserves prior selections without a box', () => {
  const h = harness(['a']);
  h.controller.start(h.pointer(40, 50, {id: 'b'}));
  h.advance(h.holdMs);
  h.move(h.pointer(40, 125));
  assert.equal(h.box(), null);
  assert.deepEqual(h.selection(), ['a', 'b', 'c', 'd']);
  assert.equal(h.capture(), 1);
  h.up(h.pointer(40, 125));
  let suppressed = false;
  h.controller.consumeClick({preventDefault() { suppressed = true; }, stopPropagation() {}});
  assert.equal(suppressed, true);
  assert.equal(h.listeners.size, 0);
  assert.equal(h.frames.size, 0);
});

test('selection circle supports one click and hold-to-deselect sweep without toggling twice', () => {
  const h = harness(['a', 'b', 'c']);
  h.controller.start(h.pointer(40, 20, {id: 'a', check: true}));
  assert.deepEqual(h.selection(), ['b', 'c']);
  h.move(h.pointer(40, 80));
  assert.deepEqual(h.selection(), []);
  h.up(h.pointer(40, 80));
});

test('selected card body keeps native group dragging; an ordinary click does not start a sweep', () => {
  const h = harness(['a']);
  const selected = h.pointer(40, 20, {id: 'a'});
  h.controller.start(selected);
  assert.equal(selected.prevented, undefined);
  assert.equal(h.controller.isSelecting(), false);
  h.controller.start(h.pointer(40, 50, {id: 'b'}));
  h.up(h.pointer(40, 50));
  assert.deepEqual(h.selection(), ['a']); // Short release preserves the existing selection; card clicks no longer select.
});

test('marquee paints a rectangle, recomputes shrinking hits, and samples the release location', () => {
  const h = harness();
  h.controller.start(h.pointer(5, 5));
  h.move(h.pointer(110, 90));
  assert.deepEqual(h.selection(), ['a', 'b', 'c']);
  assert.equal(h.box().width, 105);
  h.move(h.pointer(110, 36));
  assert.deepEqual(h.selection(), ['a']);
  h.up(h.pointer(110, 66));
  assert.deepEqual(h.selection(), ['a', 'b']);
  assert.equal(h.box(), null);
  assert.equal(h.capture(), null);
});

test('Ctrl marquee is additive and scroll offsets stay in content coordinates', () => {
  const h = harness(['d']);
  h.surface.scrollTop = 30;
  h.controller.start(h.pointer(5, 5, {ctrlKey: true}));
  h.move(h.pointer(110, 60));
  assert.deepEqual(h.selection(), ['d', 'b', 'c']);
  h.controller.dispose();
  assert.equal(h.listeners.size, 0);
  assert.equal(h.frames.size, 0);
});

test('cancel or view switch stops capture/listeners/autoscroll, and unrelated pointers are ignored', () => {
  const h = harness();
  h.controller.start(h.pointer(5, 5));
  h.move(h.pointer(110, 90, {pointerId: 2}));
  assert.equal(h.box(), null);
  h.move(h.pointer(110, 90));
  assert.ok(h.frames.size);
  h.listeners.get('pointercancel')(h.pointer(110, 90));
  assert.equal(h.controller.isSelecting(), false);
  assert.equal(h.listeners.size, 0);
  assert.equal(h.frames.size, 0);
});


test('holding near the edge scrolls selection and releasing cancels the scroll loop', () => {
  const h = harness();
  h.controller.start(h.pointer(5, 5));
  h.move(h.pointer(110, 99));
  const tick = h.frames.values().next().value;
  tick();
  assert.ok(h.surface.scrollTop > 0);
  assert.ok(h.box().height > 94);
  h.up(h.pointer(110, 99));
  assert.equal(h.controller.isSelecting(), false);
  assert.equal(h.frames.size, 0);
});


test('a stationary long press selects the starting image before dragging or releasing', () => {
  const h = harness(['a']);
  h.controller.start(h.pointer(40, 50, {id: 'b'}));
  h.advance(h.holdMs - 1);
  assert.deepEqual(h.selection(), ['a']);
  h.advance(1);
  assert.deepEqual(h.selection(), ['a', 'b']);
  assert.equal(h.capture(), 1);
  h.move(h.pointer(40, 80));
  assert.deepEqual(h.selection(), ['a', 'b', 'c']);
  assert.equal(h.box(), null, 'thumbnail hold uses sweep, never rectangle');
  h.up(h.pointer(40, 80));
  let prevented = false;
  h.controller.consumeClick({preventDefault() { prevented = true; }, stopPropagation() {}});
  assert.equal(prevented, true);
  assert.deepEqual(h.selection(), ['a', 'b', 'c']);
});

test('card clicks retain their target until hold activation; selected bodies retain native drag', () => {
  const h = harness(['a']);
  h.controller.start(h.pointer(40, 20, {id: 'a'}));
  assert.equal(h.capture(), null);
  h.controller.start(h.pointer(40, 50, {id: 'b'}));
  assert.equal(h.capture(), null);
  h.advance(h.holdMs);
  assert.equal(h.capture(), 1);
  assert.equal(h.box(), null);
  h.controller.dispose();
  assert.equal(h.capture(), null);
});

test('short release, cancellation, blur and view disposal cancel pending long presses', () => {
  for (const finish of ['up', 'cancel', 'blur', 'dispose']) {
    const h = harness();
    h.controller.start(h.pointer(40, 20, {id: 'a'}));
    h.advance(h.holdMs - 1);
    if (finish === 'up') h.up(h.pointer(40, 20));
    else if (finish === 'blur') h.listeners.get('blur')();
    else h.controller[finish]();
    h.advance(h.holdMs);
    assert.deepEqual(h.selection(), [], finish);
    assert.equal(h.controller.isSelecting(), false);
    assert.equal(h.capture(), null);
  }
});

test('quick thumbnail drag commits to rectangle and cannot change to sweep after the deadline', () => {
  const h = harness();
  h.controller.start(h.pointer(40, 20, {id: 'a'}));
  h.advance(h.holdMs - 1);
  h.move(h.pointer(110, 50));
  assert.deepEqual(h.selection(), ['a', 'b']);
  assert.ok(h.box());
  assert.equal(h.capture(), 1);
  h.advance(h.holdMs);
  h.move(h.pointer(110, 30));
  assert.ok(h.box());
  assert.deepEqual(h.selection(), ['a']);
  h.up(h.pointer(110, 30));
  let suppressed = false;
  h.controller.consumeClick({preventDefault() { suppressed = true; }, stopPropagation() {}});
  assert.equal(suppressed, true, 'rectangle release must not become a card click');
});

test('full-container margins start a box outside the inner list, including its top and right sides', () => {
  for (const start of [[-10, -20], [150, -20], [150, 120]]) {
    const h = harness([], true);
    h.controller.start(h.pointer(...start));
    assert.equal(h.controller.isSelecting(), true);
    h.move(h.pointer(50, 50));
    assert.ok(h.box());
    assert.ok(h.selection().includes('b'));
    h.controller.dispose();
  }
});

test('a separate inner scroll surface updates hits and overlay position without scrolling the container', () => {
  const h = harness([], true);
  h.controller.start(h.pointer(-10, -20));
  h.move(h.pointer(110, 66));
  assert.deepEqual(h.selection(), ['a', 'b']);
  assert.equal(h.box().top, 20);
  h.surface.scrollTop = 30;
  h.move(h.pointer(110, 66));
  assert.deepEqual(h.selection(), ['a', 'b', 'c']);
  assert.equal(h.box().top, -10);
  assert.equal(h.region.scrollTop, 0);
  h.controller.dispose();
});

test('inner native scrollbar remains excluded while the outer right margin stays usable', () => {
  const h = harness([], true);
  h.surface.clientWidth = 130;
  h.controller.start(h.pointer(135, 20));
  assert.equal(h.controller.isSelecting(), false);
  h.controller.start(h.pointer(150, 20));
  assert.equal(h.controller.isSelecting(), true);
  h.controller.dispose();
});

test('held sweep retains visited photos when reversing, instead of shrinking like a rectangle', () => {
  const h = harness(['d']);
  h.controller.start(h.pointer(40, 20, {id: 'a'}));
  h.advance(h.holdMs);
  h.move(h.pointer(40, 80));
  assert.deepEqual(h.selection(), ['d', 'a', 'b', 'c']);
  h.move(h.pointer(40, 20));
  assert.deepEqual(h.selection(), ['d', 'a', 'b', 'c']);
  assert.equal(h.box(), null);
  h.up(h.pointer(40, 20));
});

test('blank-space rectangle stays a rectangle when crossing thumbnails and after the hold delay', () => {
  const h = harness(['d']);
  h.controller.start(h.pointer(5, 5));
  h.move(h.pointer(90, 80, {id: 'c'}));
  assert.deepEqual(h.selection(), ['a', 'b', 'c']);
  h.advance(h.holdMs);
  h.move(h.pointer(90, 30, {id: 'a'}));
  assert.deepEqual(h.selection(), ['a']);
  assert.ok(h.box());
  h.controller.dispose();
});

test('Clear cancels an armed or active sweep so later movement and timers cannot reselect photos', () => {
  for (const active of [false, true]) {
    const h = harness(['d']);
    h.controller.start(h.pointer(40, 20, {id: 'a'}));
    if (active) h.advance(h.holdMs);
    h.controller.cancel(); // Clear cancels the controller before clearing the store.
    h.clearSelection();
    h.advance(h.holdMs);
    h.move(h.pointer(40, 80));
    assert.deepEqual(h.selection(), []);
    assert.equal(h.box(), null);
    assert.equal(h.capture(), null);
    assert.equal(h.listeners.size, 0);
    assert.equal(h.frames.size, 0);
  }
});
