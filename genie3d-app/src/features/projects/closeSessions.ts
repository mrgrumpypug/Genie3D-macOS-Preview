import { useProjectStore } from '../../store/useProjectStore';
import { projectSessions, sessionHasUnsavedWork, useProjectSessions } from './projectSessions';

/** Reuse the existing Save / Don't Save / Cancel guard for every unsaved document. */
export async function reviewProjectSessionsBeforeClose(): Promise<boolean> {
  const visible = projectSessions.active();
  if (visible?.status === 'idle') {
    try { await useProjectStore.getState().preserveEditor?.(); }
    catch (error) { useProjectStore.setState({ saveError: String(error) }); return false; }
  }
  const reviewed = new Map<string, string>();
  let computationApproved = false;
  while (true) {
    const pending = useProjectSessions.getState().sessions.find(session => {
      const document = session.project.getState();
      const fingerprint = `${document.currentRevision}:${session.workspace.composerPrompt ?? ''}`;
      return sessionHasUnsavedWork(session) && reviewed.get(session.id) !== fingerprint;
    });
    if (pending) {
      const before = pending.project.getState();
      const fingerprint = `${before.currentRevision}:${pending.workspace.composerPrompt ?? ''}`;
      projectSessions.activate(pending.id);
      const confirmed = await confirm(`Save changes in “${before.projectName}” before closing? Other open projects will be reviewed too.`);
      if (!confirmed) return false;
      reviewed.set(pending.id, fingerprint);
      continue; // A background result may have arrived while another guard was open.
    }
    if (!computationApproved && useProjectSessions.getState().sessions.some(session => session.status !== 'idle')) {
      computationApproved = await confirm('Closing stops running generation and removes this session’s queued requests. Keep the app open to finish them.', true);
      if (!computationApproved) return false;
      continue;
    }
    return true;
  }
}

function confirm(reason: string, stopWork = false): Promise<boolean> {
  return new Promise(resolve => {
    useProjectStore.getState().openCloseGuard(reason, () => resolve(true));
    useProjectStore.setState({ closeGuardCancelled: () => resolve(false), closeGuardMode: stopWork ? 'stop-work' : 'save' });
  });
}
