import { batchRequest, type BatchGroup } from '../batch/batchApi';
import type { BatchReviewDraft } from '../batch/batchReviewModel';
import { useProjectLibraryStore } from '../../store/useProjectLibraryStore';
import { QueuedGenerationCancelled } from './generationQueue';
import { projectSessions } from './projectSessions';

/** Registration is immediate; admission/start runs under a separate session's
 * FIFO lease, leaving both the visible composer and existing work untouched. */
export function enqueuePromptBatch(group: BatchGroup, draft: BatchReviewDraft) {
  const session = projectSessions.create({ view: 'drop', batchGroupId: group.id,
    composerPrompt: draft.prompts[0]?.prompt, selectedModelId: draft.settings.concept_model }, false);
  session.project.getState().setProjectName(group.name);
  projectSessions.setBatchField('selected', true, session.id);
  projectSessions.setBatchField('group', group, session.id);
  projectSessions.setBatchField('reviewDraft', { ...draft, groupId: group.id, promptSubmissionKey: undefined }, session.id);
  projectSessions.setBatchField('reviewOpen', true, session.id);
  const started = (async () => {
    try {
      await projectSessions.acquire(session.id);
      const updated = group.status === 'DRAFT'
        ? await batchRequest<BatchGroup>(`/${encodeURIComponent(group.id)}/start`, { method: 'POST' }) : group;
      projectSessions.setBatchField('group', updated, session.id);
      void useProjectLibraryStore.getState().refresh();
    } catch (reason) {
      if (!(reason instanceof QueuedGenerationCancelled)) {
        const message = reason instanceof Error ? reason.message : String(reason);
        projectSessions.setWorkspace(session.id, state => ({ ...state, error: message }));
        window.dispatchEvent(new CustomEvent('genie:batch-queue-error', { detail: message }));
      }
    } finally {
      // Backend scheduler owns running work after /start. Its pending-work
      // availability keeps the next frontend entry waiting until that work ends.
      projectSessions.finish(session.id);
    }
  })();
  window.dispatchEvent(new CustomEvent('genie:queue-added', { detail: session.id }));
  return { session, started };
}
