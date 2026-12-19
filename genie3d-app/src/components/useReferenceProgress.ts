import { useEffect, useState } from 'react';

export type ReferenceProgress = { percent: number | null; stage: string };
const initial: ReferenceProgress = { percent: 0, stage: 'Starting' };

/** Poll only the current request, never replay a previous reference's percent. */
export function useReferenceProgress(api: string, requestId?: string): ReferenceProgress {
  const [state, setState] = useState<{ id: string; value: ReferenceProgress }>();
  useEffect(() => {
    if (!requestId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController;
    let missing = 0;
    const poll = async () => {
      controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      let done = false;
      try {
        const response = await fetch(`${api}/text2image/progress/${encodeURIComponent(requestId)}`, {
          cache: 'no-store', signal: controller.signal,
        });
        if (disposed) return;
        if (response.status === 404 && ++missing < 4) return;
        if (!response.ok) throw new Error('Progress unavailable');
        const data = await response.json();
        if (disposed) return;
        if (!Number.isFinite(data.percent) || typeof data.stage !== 'string') throw new Error('Invalid progress');
        missing = 0;
        done = data.done === true;
        setState(previous => ({ id: requestId, value: {
          percent: Math.max(previous?.id === requestId ? previous.value.percent ?? 0 : 0,
            Math.min(99, Math.max(0, Math.round(data.percent)))),
          stage: data.stage,
        } }));
      } catch {
        if (!disposed) setState({ id: requestId, value: { percent: null, stage: 'Waiting for progress updates' } });
      } finally {
        clearTimeout(timeout);
        if (!disposed && !done) timer = setTimeout(poll, 750);
      }
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); controller?.abort(); };
  }, [api, requestId]);
  if (!requestId) return { percent: null, stage: 'Preparing image' };
  return state?.id === requestId ? state.value : initial;
}
