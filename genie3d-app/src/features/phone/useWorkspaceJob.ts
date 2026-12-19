import { workspaceJobUpdate } from './workspaceJobState';
import { useEffect, useState } from 'react';
import type { WorkspaceSnapshot } from './workspaceProtocol';
export function useWorkspaceJob(id?: string) {
  const [job, setJob] = useState<WorkspaceSnapshot['job']>();
  useEffect(() => {
    if (!id) { setJob(undefined); return; }
    setJob({ id, state: 'Synchronizing' });
    const stream = new EventSource(`http://127.0.0.1:8765/status/${encodeURIComponent(id)}`);
    stream.onmessage = event => {
      try {
        const data = JSON.parse(event.data);
        setJob(previous => workspaceJobUpdate(id, data, previous));
        if (data.done) stream.close();
      } catch { setJob(previous => previous && ({ ...previous, state: 'Unknown' })); }
    };
    stream.onerror = () => setJob(previous => previous && ({ ...previous, state: 'Unknown' }));
    return () => stream.close();
  }, [id]);
  return job;
}
