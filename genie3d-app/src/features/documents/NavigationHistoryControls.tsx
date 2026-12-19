import { useStageNavigation } from '../navigation/store';
import './NavigationHistoryControls.css';

export function NavigationHistoryControls() {
  const canBack = useStageNavigation(state => Boolean(state.back) && !state.busy);
  const canForward = useStageNavigation(state => Boolean(state.forward) && !state.busy);

  return <div className="titlebar-history" role="group" aria-label="Project stage navigation">
    <button type="button" title="Back (Alt+Left)" aria-label="Navigation back" disabled={!canBack}
      onClick={() => void useStageNavigation.getState().go(-1)}>
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M13 8H3m4-4L3 8l4 4" /></svg>
    </button>
    <button type="button" title="Forward (Alt+Right)" aria-label="Navigation forward" disabled={!canForward}
      onClick={() => void useStageNavigation.getState().go(1)}>
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M3 8h10M9 4l4 4-4 4" /></svg>
    </button>
  </div>;
}
