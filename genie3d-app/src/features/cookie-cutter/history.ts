import type { CutterDesign } from './model';

export interface CutterHistory {
  present: CutterDesign;
  past: CutterDesign[];
  future: CutterDesign[];
  checkpointPending: boolean;
}
export type CutterHistoryAction =
  | { type: 'edit'; update: CutterDesign | ((current: CutterDesign) => CutterDesign); record: boolean }
  | { type: 'checkpoint' | 'undo' | 'redo' | 'clear' };

export function createCutterHistory(design: CutterDesign): CutterHistory {
  return { present: design, past: [], future: [], checkpointPending: false };
}
const append = (stack: CutterDesign[], design: CutterDesign) => [...stack.slice(-39), structuredClone(design)];

export function cutterHistoryReducer(state: CutterHistory, action: CutterHistoryAction): CutterHistory {
  if (action.type === 'checkpoint') return { ...state, checkpointPending: true };
  if (action.type === 'clear') return createCutterHistory(state.present);
  if (action.type === 'undo') {
    if (!state.past.length) return state;
    return { present: state.past[state.past.length - 1], past: state.past.slice(0, -1), future: append(state.future, state.present), checkpointPending: false };
  }
  if (action.type === 'redo') {
    if (!state.future.length) return state;
    return { present: state.future[state.future.length - 1], past: append(state.past, state.present), future: state.future.slice(0, -1), checkpointPending: false };
  }
  if (action.type === 'edit') {
    const next = typeof action.update === 'function' ? action.update(state.present) : action.update;
    if (JSON.stringify(next) === JSON.stringify(state.present)) return state;
    // A gesture checkpoints once, then its pointer moves replace the present only.
    // Scalar edits record directly; every effective edit invalidates the redo branch.
    return { present: next, past: state.checkpointPending || action.record ? append(state.past, state.present) : state.past, future: [], checkpointPending: false };
  }
  return state;
}
