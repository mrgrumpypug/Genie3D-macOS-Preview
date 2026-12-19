import type { WorkspaceSnapshot } from './workspaceProtocol.ts';
const states: Record<string, string> = { QUEUED: 'Queued', RUNNING: 'Running', CANCELLING: 'Cancelling', CANCELLED: 'Cancelled', FAILED: 'Failed', SUCCEEDED: 'Completed' };
export function workspaceJobUpdate(id: string, data: Record<string, unknown>, previous?: WorkspaceSnapshot['job']): NonNullable<WorkspaceSnapshot['job']> {
  const progress = typeof data.progress === 'number' && Number.isFinite(data.progress) && data.progress >= 0 && data.progress <= 1 ? data.progress : previous?.progress;
  const stage = typeof data.log === 'string' && data.log.trim() ? data.log.trim().slice(0, 300) : previous?.stage;
  const error = typeof data.error === 'string' && data.error ? data.error.slice(0, 1000) : undefined;
  const state = typeof data.state === 'string' && states[data.state] ? states[data.state] : data.done === true ? error ? error === 'Generation cancelled' ? 'Cancelled' : 'Failed' : 'Completed' : 'Running';
  return { id, state, ...(progress !== undefined ? { progress } : {}), ...(stage ? { stage } : {}), ...(error ? { error } : {}) };
}
