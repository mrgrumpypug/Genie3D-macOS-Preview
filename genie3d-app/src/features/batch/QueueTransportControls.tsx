import { useState } from 'react';
import { batchRequest, type BatchGroup } from './batchApi';
import './queueTransport.css';

export function QueueTransportControls({ paused, busy = false, onPause, onResume, onStop, label = 'queue', stopTitle }: {
  paused: boolean; busy?: boolean; onPause: () => void; onResume: () => void; onStop: () => void; label?: string;
  stopTitle?: string;
}) {
  return <span className="queue-transport liquid-glass-surface" role="group" aria-label={`${label} controls`} onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
    <button type="button" disabled={busy} aria-pressed={paused} aria-label={`${paused ? 'Resume' : 'Pause'} ${label}`} title={paused ? 'Resume queued work' : 'Pause after current item'} onClick={paused ? onResume : onPause}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paused ? <path d="M7 5.5 18 12 7 18.5Z" /> : <><rect x="6.5" y="5" width="3.5" height="14" rx="1" /><rect x="14" y="5" width="3.5" height="14" rx="1" /></>}</svg>
    </button>
    <button type="button" className="queue-transport-stop" disabled={busy} aria-label={`Stop ${label}`} title={stopTitle ?? 'Stop unfinished work; keep completed results'} onClick={onStop}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
    </button>
  </span>;
}

export function BatchQueueControls({ group, onChange }: { group: BatchGroup; onChange: (group: BatchGroup) => void }) {
  const [pending, setPending] = useState<'pause' | 'resume' | 'cancel' | null>(null);
  const [error, setError] = useState('');
  const active = ['RUNNING', 'WAITING', 'PAUSING'].includes(group.status);
  const paused = pending === 'pause' || (pending !== 'resume' && ['PAUSING', 'PAUSED', 'CANCELLED', 'INTERRUPTED'].includes(group.status));
  if (!active && !['PAUSED', 'CANCELLED', 'INTERRUPTED'].includes(group.status)) return null;
  const action = async (command: 'pause' | 'resume' | 'cancel') => {
    if (pending) return;
    setPending(command); setError('');
    try { const updated = await batchRequest<BatchGroup>(`/${encodeURIComponent(group.id)}/${command}`, { method: 'POST' }); onChange(updated); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setPending(null); }
  };
  return <span className="batch-queue-controls">
    <QueueTransportControls paused={paused} busy={pending !== null} label={`batch ${group.name}`}
      onPause={() => void action('pause')} onResume={() => void action('resume')} onStop={() => void action('cancel')} />
    {group.status === 'PAUSING' && <span className="queue-pause-status" role="status">Finishing current item</span>}
    {error && <span role="alert" className="queue-control-error">{error}</span>}
  </span>;
}
