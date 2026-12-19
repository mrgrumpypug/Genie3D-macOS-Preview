import { useEffect, useId, useState } from 'react';
import type { BatchGroup } from '../batch/batchApi';
import { BatchQueueControls, QueueTransportControls } from '../batch/QueueTransportControls';
import { projectSessions, useProjectSessions } from './projectSessions';
import { useSchedulesStore } from '../schedules/useSchedulesStore';
import { formatScheduleMeta, remoteWorkLabel } from '../schedules/schedulesApi';
import './generationMiniPlayer.css';

const liveStatuses = ['RUNNING', 'WAITING', 'PAUSING', 'CANCELLING'];
const heldStatuses = ['PAUSED', 'INTERRUPTED'];
function hasQueueWork(group: BatchGroup) {
  return liveStatuses.includes(group.status) || (heldStatuses.includes(group.status)
    && ['QUEUED', 'RUNNING', 'PENDING'].some(status => (group.counts[status] ?? 0) > 0));
}
const percent = (progress: number) => Math.round(Math.max(0, Math.min(1, progress || 0)) * 100);
const remaining = (group: BatchGroup) => ['QUEUED', 'RUNNING', 'PENDING'].reduce((sum, status) => sum + (group.counts[status] ?? 0), 0);

/** One transport home outside the sidebar's project scroller. Selecting a queue
 * changes control ownership; navigation never changes the generation owner. */
export function GenerationMiniPlayer({ groups, onGroupChange, onInspectGroup, onScheduled }: {
  onScheduled: () => void;
  groups: BatchGroup[]; onGroupChange: (group: BatchGroup) => void; onInspectGroup: (id: string) => Promise<void>;
}) {
  const sessions = useProjectSessions(state => state.sessions);
  const remote = useSchedulesStore(state => state.remoteWork);
  const scheduled = useSchedulesStore(state => state.schedules);
  const offline = useSchedulesStore(state => !!state.error || state.unsupported);
  const paused = useProjectSessions(state => state.queuePaused);
  const jobs = sessions.filter(session => session.status !== 'idle' && !liveStatuses.includes(session.batch.group?.status ?? '')).sort((a, b) => a.queueOrder - b.queueOrder);
  // Newly registered groups are visible before the library's next poll. Server
  // summaries win once present, so completed groups cannot be revived by a cache.
  const queueGroups = new Map(sessions.flatMap(session => session.batch.group ? [[session.batch.group.id, session.batch.group] as const] : []));
  groups.forEach(group => {
    const local = queueGroups.get(group.id);
    // A /start receipt is newer than the library's pre-start DRAFT summary.
    if (group.status === 'DRAFT' && local && liveStatuses.includes(local.status)) return;
    queueGroups.set(group.id, group);
  });
  const batches = Array.from(queueGroups.values()).filter(hasQueueWork);
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState('');
  const listId = useId();
  useEffect(() => {
    const added = () => { setSelected('projects'); setExpanded(true); };
    window.addEventListener('genie:queue-added', added);
    return () => window.removeEventListener('genie:queue-added', added);
  }, []);
  const selectedBatch = batches.find(group => group.id === selected);
  const batch = selectedBatch ?? (selected === 'projects' && jobs.length ? undefined : batches.find(group => liveStatuses.includes(group.status)) ?? batches[0]);
  const current = jobs.find(session => session.status === 'running') ?? jobs[0];
  const groupId = batch?.id;
  // Fetch real item names/stages only while inspecting the queue. Parent summary
  // polling keeps the compact player current while collapsed.
  useEffect(() => {
    if (!expanded || !groupId) return;
    void onInspectGroup(groupId);
    const timer = window.setInterval(() => { void onInspectGroup(groupId); }, 2500);
    return () => window.clearInterval(timer);
  }, [expanded, groupId, onInspectGroup]);
  const later = [
    ...remote.map(item => ({id:item.id, name:'Remote · ' + item.name + ' · ' + item.id.slice(-4), label:remoteWorkLabel(item), due:item.due})),
    ...scheduled.filter(item => item.enabled && item.status !== 'RUNNING' && item.next_run_at)
      .map(item => ({id:item.id, name:item.name, label:formatScheduleMeta(item), due:item.next_run_at!})),
  ].sort((a,b) => a.due-b.due);
  const onlyLater = !batch && !current;
  if (onlyLater && !later.length) return null;
  const title = batch?.name ?? current?.project.getState().projectName ?? later[0].name;
  const progress = percent(batch?.progress ?? current?.progress ?? 0);
  const waiting = later.length + batches.reduce((sum, group) => sum + remaining(group), 0) + jobs.reduce((sum, session) => sum + (session.batch.group?.total || 1), 0);
  const status = batch ? batch.status === 'PAUSING' ? 'Finishing current item' : batch.status === 'PAUSED' || batch.status === 'INTERRUPTED' ? 'Queue paused' : batch.status === 'CANCELLING' ? 'Stopping…' : batch.status === 'WAITING' ? 'Waiting to start' : 'Generating'
    : paused ? current?.status === 'running' ? 'Finishing current project' : 'Queue paused' : current?.status === 'running' ? 'Generating' : 'Waiting to start';
  return <section className="generation-mini-player" aria-label="Generation queue">
    {expanded && <div id={listId} className="generation-mini-queue" role="region" aria-label="Queued work">
      <div className="generation-mini-queue-heading">Generation queue <span>{waiting} remaining</span></div>
      {later.map(item => <button key={item.id} type="button" className="generation-mini-queue-row" title="Manage in Scheduled"
        onClick={() => { setExpanded(false); onScheduled(); }}>
        <span>{item.name}</span><small>{offline ? 'Last known' : item.label}</small>
      </button>)}
      {jobs.length > 0 && <button type="button" className={`generation-mini-queue-row${!batch ? ' is-selected' : ''}`} aria-pressed={!batch} onClick={() => setSelected('projects')}>
        <span>Project queue</span><small>{jobs.length}</small>
      </button>}
      {!batch && jobs.map(session => <button type="button" className="generation-mini-item" key={session.id} title="Open project" onClick={() => window.dispatchEvent(new CustomEvent('genie:open-project-session', { detail: session.id }))}>
        <span>{session.project.getState().projectName}</span><small>{session.status === 'running' ? `${percent(session.progress)}%` : session.batch.group ? `${session.batch.group.total} waiting` : 'Waiting'}</small>
      </button>)}
      {batches.map(group => <div key={group.id}>
        <button type="button" className={`generation-mini-queue-row${batch?.id === group.id ? ' is-selected' : ''}`} aria-pressed={batch?.id === group.id} onClick={() => setSelected(group.id)}>
          <span>{group.name}</span><small>{remaining(group)}</small>
        </button>
        {batch?.id === group.id && group.items?.filter(item => ['QUEUED', 'RUNNING', 'PENDING'].includes(item.status)).map(item => <div className="generation-mini-item" key={item.id} title={item.name}>
          <span>{item.name}</span><small>{item.status === 'RUNNING' ? `${percent(item.progress)}%` : 'Waiting'}</small>
        </div>)}
      </div>)}
    </div>}
    <button type="button" className="generation-mini-summary" aria-label={`${expanded ? 'Collapse' : 'Expand'} generation queue`} aria-expanded={expanded} aria-controls={expanded ? listId : undefined} onClick={() => setExpanded(value => !value)}>
      <span className="generation-mini-title" title={title}>{title}</span>
      <span className="generation-mini-count">{waiting}</span>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d={expanded ? 'm6 9 6 6 6-6' : 'm6 15 6-6 6 6'}/></svg>
    </button>
    {onlyLater ? <button type="button" className="generation-mini-queue-row" onClick={onScheduled}>
      <span>{offline ? 'Last known · offline' : later[0].label}</span>Open Scheduled
    </button> : <>
    <div className="generation-mini-transport">
      <span className="generation-mini-status" role="status">{status}<small>{progress}%</small></span>
      {batch ? <BatchQueueControls key={batch.id} group={batch} onChange={onGroupChange} /> : <QueueTransportControls paused={paused} label="project queue" stopTitle="Cancel waiting projects; current generation continues" onPause={() => projectSessions.pauseQueue()} onResume={() => projectSessions.resumeQueue()} onStop={() => projectSessions.stopQueue()} />}
    </div>
    <div className="generation-mini-progress" role="progressbar" aria-label={`${title} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}><span style={{ width: `${progress}%` }}/></div>
    </>}
  </section>;
}
