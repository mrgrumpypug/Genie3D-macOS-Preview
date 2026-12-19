import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
        return next(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

async function loadGuidanceModules() {
  const { useGuidanceStore } = await import('../src/features/guidance/useGuidanceStore.ts');
  const catalog = await import('../src/features/guidance/guidanceCatalog.ts');
  return { useGuidanceStore, ...catalog };
}

test('guidance store: first-run tour, skip, restart Guided Use, and dont_show_again persistence', async () => {
  const storeMem = new Map();
  globalThis.localStorage = {
    getItem: (k) => storeMem.get(k) ?? null,
    setItem: (k, v) => storeMem.set(k, String(v)),
    removeItem: (k) => storeMem.delete(k),
  };

  const { useGuidanceStore, tourCardsFor, FEATURE_TIP_CARDS, createResetSceneSeriousNotice } =
    await loadGuidanceModules();

  const initial = useGuidanceStore.getState();
  assert.equal(initial.guidedUseEnabled, true);
  assert.equal(initial.hasCompletedFirstRun, false);
  assert.equal(initial.tourSource, 'first-run');
  const tour = tourCardsFor(initial.tourSource);
  assert.equal(initial.tourStepIndex, 0);

  // Advance and skip tutorial
  initial.advanceTour(tour.length);
  assert.equal(useGuidanceStore.getState().tourStepIndex, 1);
  useGuidanceStore.getState().skipTutorial();
  assert.equal(useGuidanceStore.getState().hasCompletedFirstRun, true);
  assert.equal(useGuidanceStore.getState().tourStepIndex, 0);

  // Turn Guided Use back on via restartGuidedTour
  useGuidanceStore.getState().restartGuidedTour();
  assert.equal(useGuidanceStore.getState().tourSource, 'manual');
  assert.equal(useGuidanceStore.getState().hasCompletedFirstRun, false);
  assert.equal(useGuidanceStore.getState().guidedUseEnabled, true);

  // Don't show again vs session-only dismiss
  useGuidanceStore.getState().dismissCard('tip-viewport-rail', true);
  useGuidanceStore.getState().dismissCard('tip-viewport-context', false);
  assert.equal(useGuidanceStore.getState().isCardVisible('tip-viewport-rail'), false);
  assert.equal(useGuidanceStore.getState().isCardVisible('tip-viewport-context'), false);
  assert.ok(useGuidanceStore.getState().dismissedForeverIds.includes('tip-viewport-rail'));
  assert.ok(!useGuidanceStore.getState().dismissedForeverIds.includes('tip-viewport-context'));

  // Reset restores all tips
  useGuidanceStore.getState().resetDismissedTips();
  assert.equal(useGuidanceStore.getState().isCardVisible('tip-viewport-rail'), true);

  // Serious timed notice lifecycle
  let confirmed = false;
  const notice = createResetSceneSeriousNotice(() => {
    confirmed = true;
  });
  assert.equal(notice.dismissMode, 'timed_serious');
  assert.ok((notice.timerSeconds ?? 0) >= 3);
  useGuidanceStore.getState().showSeriousNotice(notice);
  assert.equal(useGuidanceStore.getState().activeSeriousNotice?.id, 'serious-reset-scene');
  useGuidanceStore.getState().confirmSeriousNotice();
  assert.equal(confirmed, true);
  assert.equal(useGuidanceStore.getState().activeSeriousNotice, null);

  // Catalog covers both types, placements, and dismiss modes
  const all = [...tour, ...FEATURE_TIP_CARDS, notice];
  assert.ok(all.some((c) => c.variant === 'graphic'));
  assert.ok(all.some((c) => c.variant === 'video'));
  assert.ok(all.some((c) => c.placement.kind === 'anchored'));
  assert.ok(all.some((c) => c.placement.kind === 'banner'));
  assert.ok(all.some((c) => c.dismissMode === 'skippable'));
  assert.ok(all.some((c) => c.dismissMode === 'dont_show_again'));
  assert.ok(all.some((c) => c.dismissMode === 'timed_serious'));
});

test('Home tips have unique identities and the guidance illustrations ship in the app', async () => {
  const { QUICK_TIPS, FEATURE_TIP_CARDS, tourCardsFor, createResetSceneSeriousNotice } =
    await import('../src/features/guidance/guidanceCatalog.ts');
  const copy = QUICK_TIPS.map(tip => tip.title + ' ' + tip.body).join(' ');
  assert.doesNotMatch(copy, /multi[- ]?view/i);
  assert.match(copy, /Batch processing/);
  assert.match(copy, /Companion/);
  assert.match(copy, /GLB.*STL/);
  assert.equal(QUICK_TIPS.length, 8);
  assert.ok(QUICK_TIPS.every(tip => tip.eyebrow === 'Quick Tips'));
  const cookie = QUICK_TIPS.find(tip => tip.id === 'tip-cookie-cutter');
  assert.equal(cookie.graphicId, 'tip_cookie');
  assert.match(cookie.body, /Cookie cutter in Modes.*one image.*describe/);
  assert.ok(new Set(QUICK_TIPS.map(tip => tip.tone)).size >= 4);
  assert.equal(QUICK_TIPS[0].id, 'tip-image-prompt');
  assert.equal(QUICK_TIPS[0].graphicId, 'tip_input');
  assert.match(QUICK_TIPS[0].body, /Drag and drop an image.*type a prompt.*Enter/);
  assert.ok(QUICK_TIPS.every(tip => tip.surface === 'drop' && !tip.requiresSidebarOpen));
  const illustrations = new Map(QUICK_TIPS.map(tip => [tip.id, tip.graphicId]));
  assert.equal(new Set(illustrations.values()).size, QUICK_TIPS.length);
  assert.equal(illustrations.get('tip-empty-scene'), 'tip_axes');
  assert.equal(illustrations.get('tip-export'), 'tip_save');
  const all = [...FEATURE_TIP_CARDS, ...tourCardsFor('first-run'), createResetSceneSeriousNotice(() => {})];
  assert.equal(new Set(all.map(card => card.id)).size, all.length);
  const washes = ['ink', 'lagoon', 'ember', 'solar', 'tide', 'aurora', 'honey', 'jade'];
  for (const id of new Set([...washes, 'connected_check', ...all.map(card => card.graphicId)])) {
    const asset = readFileSync(new URL(`../public/guidance/${id}.webp`, import.meta.url));
    assert.equal(asset.toString('ascii', 8, 12), 'WEBP', id);
  }
});

test('Guided Use names the current controls and keeps practice in the demo chapter', async () => {
  const { tourCardsFor, useGuidanceStore: store } = await loadGuidanceModules();
  const tour = tourCardsFor('first-run');
  const manual = tourCardsFor('manual');
  const anchors = [null, 'omnibox', 'modes', null, 'sculpt', 'edit-history', 'surface-materials', 'export-hub'];
  assert.deepEqual(tour.map(card => card.placement.anchorId ?? null), anchors);
  assert.deepEqual(tour.map(card => card.surface), [...Array(4).fill('drop'), ...Array(4).fill('viewport')]);
  for (const [index, card] of tour.entries()) {
    assert.equal(card.stepIndex, index);
    assert.equal(card.stepTotal, tour.length);
    assert.equal(card.eyebrow, `Tutorial · ${index + 1} of ${tour.length}`);
    assert.deepEqual(manual[index], {
      ...card, eyebrow: `Guided Use · ${index + 1} of ${tour.length}`,
      secondaryLabel: index === tour.length - 1 ? undefined : 'Skip tour',
    });
    assert.doesNotMatch(card.body, /hand tool|multi[- ]?view/i);
  }
  assert.match(tour[1].body, /Drag and drop an image.*type a prompt.*generate an image/);
  assert.match(tour[3].primaryLabel, /Open 3D demo/);
  assert.match(tour[4].body, /Sculpt.*left-drag.*wheel.*orbit.*Right-drag to pan/);
  assert.match(tour[7].body, /Save Project.*GLB.*STL/);
  store.getState().startInteractiveTutorial();
  assert.equal(store.getState().tourStepIndex, 4);
  store.getState().advanceTour(tour.length);
  store.getState().prevTour();
  assert.equal(store.getState().tourStepIndex, 4);
  store.getState().completeTour();
  assert.equal(store.getState().tutorialDemoActive, true);
  store.getState().exitInteractiveTutorial();
  assert.equal(store.getState().tutorialDemoActive, false);
});

test('turning guidance back on opens Guided Use and keeps the demo and tip preferences intact', async t => {
  const { useGuidanceStore: store } = await loadGuidanceModules();
  const before = store.getState();
  t.after(() => store.setState(before));
  const state = store.getState;
  state().startInteractiveTutorial('first-run');
  assert.equal(state().tourSource, 'first-run');
  state().exitInteractiveTutorial();
  state().dismissCard('tip-cookie-cutter', true);
  state().setGuidedUseEnabled(true);
  assert.equal(state().hasCompletedFirstRun, true);
  state().setGuidedUseEnabled(false);
  state().setGuidedUseEnabled(true);
  assert.equal(state().hasCompletedFirstRun, false);
  assert.equal(state().tourSource, 'manual');
  assert.equal(state().tourStepIndex, 0);
  assert.equal(state().isCardVisible('tip-cookie-cutter'), false);
  state().startInteractiveTutorial();
  state().completeTour();
  state().setGuidedUseEnabled(false);
  state().setGuidedUseEnabled(true);
  assert.equal(state().tutorialDemoActive, true);
  assert.equal(state().tourStepIndex, 4);
  assert.equal(state().tourSource, 'manual');
});

test('next-launch Quick Tips checkbox leaves the current deck and individual dismissals alone', async t => {
  const previous = globalThis.localStorage;
  const memory = new Map();
  globalThis.localStorage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) };
  const { useGuidanceStore: store, QUICK_TIPS_ID } = await import('../src/features/guidance/useGuidanceStore.ts');
  const before = store.getState();
  t.after(() => {
    globalThis.localStorage = previous;
    store.setState(before);
  });
  store.getState().resetDismissedTips();
  store.getState().dismissCard('tip-companion', true);
  store.getState().setSkipQuickTips(true);
  store.getState().setMotionLoopsEnabled(false);
  const saved = () => JSON.parse(globalThis.localStorage.getItem('genie3d:guidance_v1'));
  assert.ok(saved().dismissedForeverIds.includes(QUICK_TIPS_ID));
  assert.equal(store.getState().quickTipsHiddenAtStartup, false);
  assert.equal(store.getState().guidedUseEnabled, true);
  store.getState().setSkipQuickTips(false);
  assert.deepEqual(saved().dismissedForeverIds,['tip-companion']);
  store.getState().resetDismissedTips();
  assert.deepEqual(saved().dismissedForeverIds,[]);
  assert.equal(saved().motionLoopsEnabled, false);
});

test('guidance design doc exists and covers sizes, ratios, and dismissal', () => {
  const doc = readFileSync(resolve('..', 'docs', 'design', 'FLOATING_GUIDANCE_CARDS.md'), 'utf8');
  for (const token of ['mini', 'normal', 'large', 'maxi', 'compact', 'standard', 'square', 'wide', 'timed_serious', 'dont_show_again']) {
    assert.ok(doc.includes(token), `doc missing ${token}`);
  }
});
