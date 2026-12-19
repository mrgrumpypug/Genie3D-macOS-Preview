import { useLayoutEffect, useRef } from 'react';
import { create } from 'zustand';
import { stageDestinations, type ProjectStage, type StageContext } from './stages';

interface StageNavigation {
  back: ProjectStage | null;
  forward: ProjectStage | null;
  busy: boolean;
  error: string;
  scope: string;
  transition: ((stage: ProjectStage) => Promise<void>) | null;
  go: (direction: -1 | 1) => Promise<void>;
}
export const useStageNavigation = create<StageNavigation>((set, get) => ({
  back: null, forward: null, busy: false, error: '', scope: '', transition: null,
  go: async direction => {
    const state = get(), target = direction === -1 ? state.back : state.forward;
    if (state.busy || !target || !state.transition) return;
    set({ busy: true, error: '' });
    try { await state.transition(target); }
    catch (error) { if (get().scope === state.scope) set({ error: error instanceof Error ? error.message : String(error) }); }
    finally { if (get().scope === state.scope) set({ busy: false }); }
  },
}));

export function useProjectStages(context: StageContext, transition: (stage: ProjectStage) => Promise<void>, scope = 'project') {
  const latest = useRef(transition);
  const { back, forward } = stageDestinations(context);
  useLayoutEffect(() => { latest.current = transition; });
  useLayoutEffect(() => {
    const callback = async (stage: ProjectStage) => { if (useStageNavigation.getState().scope === scope) await latest.current(stage); };
    useStageNavigation.setState({ transition: callback, scope, busy: false, error: '' });
    return () => {
      if (useStageNavigation.getState().transition === callback) useStageNavigation.setState({ transition: null, back: null, forward: null });
    };
  }, [scope]);
  useLayoutEffect(() => { useStageNavigation.setState({ back, forward }); }, [back, forward, scope]);
}
