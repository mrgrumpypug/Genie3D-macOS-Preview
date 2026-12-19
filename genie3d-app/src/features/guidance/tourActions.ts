import { useModelingStore } from '../modeling/useModelingStore';
import { useGuidanceStore } from './useGuidanceStore';
import type { GuidanceCardSpec } from './types';

/** Listen only while the live tour owns this target. Don't synthesize clicks,
 * consume input, or count state already present when Back reopens a step. */
export function watchTourAction(card: GuidanceCardSpec, target: Element) {
  if (card.placement.kind !== 'anchored' || card.stepIndex === undefined || !card.stepTotal) return;
  const { stepIndex, stepTotal } = card;
  const { anchorId } = card.placement;
  const workspace = target.closest<HTMLElement>('.history-workspace');
  const advance = () => {
    const state = useGuidanceStore.getState();
    if (state.tourStepIndex !== stepIndex || state.hasCompletedFirstRun || !state.guidedUseEnabled ||
        state.preferencesOpen || state.showcaseOpen || state.activeSeriousNotice || !target.isConnected) return;
    state.advanceTour(stepTotal);
  };

  if (anchorId === 'omnibox') {
    const files = Number(target.getAttribute('data-guide-files'));
    const staged = new MutationObserver(() => {
      if (Number(target.getAttribute('data-guide-files')) > files) advance();
    });
    staged.observe(target, { attributes: true, attributeFilter: ['data-guide-files'] });
    const onPrompt = (event: Event) => {
      const field = event.target;
      if (field instanceof HTMLTextAreaElement && !field.disabled && !field.readOnly &&
          (event.type === 'click' || field.value.trim())) advance();
    };
    const onClick = (event: Event) => {
      if (!(event.target instanceof Element)) return;
      const control = event.target.closest('button, input, textarea, [role="menu"], [role^="menuitem"]');
      if (!control || control.matches('button.is-add:enabled')) advance();
      else onPrompt(event);
    };
    target.addEventListener('click', onClick, true);
    target.addEventListener('input', onPrompt);
    return () => {
      staged.disconnect();
      target.removeEventListener('click', onClick, true);
      target.removeEventListener('input', onPrompt);
    };
  }

  if (anchorId === 'modes') {
    const menu = new MutationObserver(() => {
      if (target.getAttribute('aria-expanded') === 'true') advance();
    });
    menu.observe(target, { attributes: true, attributeFilter: ['aria-expanded'] });
    return () => menu.disconnect();
  }

  if (anchorId === 'sculpt' || anchorId === 'edit-history') {
    // Listen for actual changes so keyboard shortcuts count and unavailable
    // history actions, camera gestures and ordinary edits don't count as Undo.
    return useModelingStore.subscribe((state, previous) => {
      if (workspace?.hasAttribute('data-tour-paused') || state.activeSessionId !== previous.activeSessionId) return;
      const session = state.sessions[state.activeSessionId];
      const before = previous.sessions[state.activeSessionId];
      if (!session || !before || session === before) return;
      const { entries, index } = session.history;
      if (anchorId === 'sculpt') {
        if (session.activeTool === 'sculpt' && (before.activeTool !== 'sculpt' ||
            (entries !== before.history.entries && entries[index]?.kind === 'sculpt_ref'))) advance();
      } else if (entries === before.history.entries && index !== before.history.index) {
        advance();
      }
    });
  }

  if (workspace && (anchorId === 'surface-materials' || anchorId === 'export-hub')) {
    // A panel can take time to open. Count it only after it succeeds. The guide
    // stays out of the way until the panel closes, including on the final step.
    const panel = new MutationObserver(() => {
      const open = workspace.dataset.tourPaused;
      if (anchorId === 'export-hub' ? open === 'export' : open === 'surface' || open === 'materials') advance();
    });
    panel.observe(workspace, { attributes: true, attributeFilter: ['data-tour-paused'] });
    return () => panel.disconnect();
  }
}
