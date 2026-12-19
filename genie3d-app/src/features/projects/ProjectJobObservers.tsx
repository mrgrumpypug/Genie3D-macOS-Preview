import { useEffect, useRef } from 'react';
import { projectSessions, useProjectSessions, type ProjectSession } from './projectSessions';
import { notificationRequest } from '../notifications/notificationsApi';
import { useNotificationsStore } from '../notifications/useNotificationsStore';

interface Props {
  onComplete: (url: string, jobId: string, report?: Record<string, any>) => Promise<void>;
  onError: (message: string, jobId: string) => void;
}
const API = 'http://127.0.0.1:8765';

function emitProjectNotification(
  session: ProjectSession,
  jobId: string,
  severity: 'success' | 'error',
  errorMessage?: string,
) {
  const doc = session.project.getState();
  const projectName = (doc.projectName || '').trim();
  const projectFilePath = (doc.projectFilePath || '').trim();
  const title =
    severity === 'success'
      ? projectName
        ? `${projectName} is ready`
        : '3D model ready'
      : projectName
        ? `${projectName} failed`
        : 'Generation failed';
  const message =
    severity === 'success'
      ? session.workspace.multiFiles?.length
        ? 'Multi-view 3D generation completed.'
        : '3D generation completed.'
      : errorMessage || 'Generation failed.';
  const dedupeKey = `generation:${jobId}:${severity}`;

  void notificationRequest('', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: title.slice(0, 160),
      message: message.slice(0, 600),
      category: 'generation',
      severity,
      action_kind: projectFilePath ? 'open_project' : 'none',
      action_target: projectFilePath.slice(0, 512),
      dedupe_key: dedupeKey,
      metadata: { job_id: jobId, dedupe_key: dedupeKey },
    }),
  }).catch(() => {
    useNotificationsStore.getState().notifyLocalFallback({
      id: dedupeKey,
      dedupe_key: dedupeKey,
      title,
      message,
      severity,
    });
  });
}

function JobObserver({ jobId, onComplete, onError }: Props & { jobId: string }) {
  const callbacks = useRef({ onComplete, onError });
  callbacks.current = { onComplete, onError };
  useEffect(() => {
    let disposed = false, delivered = false, checking = false;
    let stream: EventSource;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    const onMessage = (event: MessageEvent) => {
      if (disposed || delivered) return;
      let data;
      try { data = JSON.parse(event.data); } catch { return; }
      const session = projectSessions.forJob(jobId);
      if (!session) return;
      if (typeof data.progress === 'number') projectSessions.capture(session.id).setGenerationProgress(data.progress);
      if (!data.done) return;
      delivered = true; stream.close();
      if (data.error) {
        callbacks.current.onError(data.error, jobId);
        emitProjectNotification(session, jobId, 'error', String(data.error));
      } else {
        void callbacks.current
          .onComplete(
            `${API}/download/${encodeURIComponent(jobId)}`,
            jobId,
            data.surface_report ? { ...data.material_report, surface_finish: data.surface_report } : data.material_report,
          )
          .then(() => {
            emitProjectNotification(session, jobId, 'success');
          })
          .catch(error => {
            session.runtime.completing = false;
            const message = `Result handoff failed: ${String(error)}`;
            callbacks.current.onError(message, jobId);
            emitProjectNotification(session, jobId, 'error', message);
          });
      }
    };
    const onError = async () => {
      // Resume observation after transient loss. Never start another model
      // merely because an event connection dropped while the old job still runs.
      if (disposed || delivered || checking) return;
      checking = true;
      stream.close();
      try {
        const response = await fetch(`${API}/jobs/${encodeURIComponent(jobId)}`, { signal: AbortSignal.timeout(5000) });
        if (response.status === 404 && !disposed && !delivered) {
          // Older backends have no identity route. The existing status route
          // distinguishes a missing job from a missing optional endpoint.
          const status = await fetch(`${API}/status/${encodeURIComponent(jobId)}`, { signal: AbortSignal.timeout(5000) });
          void status.body?.cancel().catch(() => {});
          if (status.status !== 404 || disposed || delivered) return;
          delivered = true; stream.close();
          const msg = 'Generation is no longer available after the backend reconnected. Existing project inputs and results have been retained.';
          callbacks.current.onError(msg, jobId);
          const session = projectSessions.forJob(jobId);
          if (session) emitProjectNotification(session, jobId, 'error', msg);
        }
      } catch { /* Keep the owner while the backend is unreachable. */ }
      finally {
        checking = false;
        if (!disposed && !delivered) reconnect = setTimeout(connect, 1500);
      }
    };
    function connect() {
      stream = new EventSource(`${API}/status/${encodeURIComponent(jobId)}`);
      stream.onmessage = onMessage;
      stream.onerror = onError;
    }
    connect();
    return () => { disposed = true; stream.close(); if (reconnect) clearTimeout(reconnect); };
  }, [jobId]);
  return null;
}

export function ProjectJobObservers(props: Props) {
  const sessions = useProjectSessions(state => state.sessions);
  return <>{sessions.map(session => session.runtime.activeMeshJobRef.current
    ? <JobObserver key={session.runtime.activeMeshJobRef.current} jobId={session.runtime.activeMeshJobRef.current} {...props} /> : null)}</>;
}
