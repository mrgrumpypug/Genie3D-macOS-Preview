import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BatchGroup } from '../batch/batchApi';
import { formatScheduleMeta, remoteWorkLabel, type ScheduleKind, type ScheduledJob } from './schedulesApi';
import { useSchedulesStore } from './useSchedulesStore';
import { ScheduleDialog } from './ScheduleDialog';
import './schedules.css';

export function ScheduledSection({
  groups,
  onToast,
}: {
  groups: BatchGroup[];
  onToast: (message: string) => void;
}) {
  const schedules = useSchedulesStore(state => state.schedules);
  const remote = useSchedulesStore(state => state.remoteWork);
  const unsupported = useSchedulesStore(state => state.unsupported);
  const initialized = useSchedulesStore(state => state.initialized);
  const error = useSchedulesStore(state => state.error);
  const unavailable = !initialized || unsupported || Boolean(error);
  const toggleSchedule = useSchedulesStore(state => state.toggle);
  const runScheduleNow = useSchedulesStore(state => state.runNow);
  const removeSchedule = useSchedulesStore(state => state.remove);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<ScheduledJob | null>(null);
  const [source, setSource] = useState<ScheduleKind>('prompt_batch');
  const [menuId, setMenuId] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState({ top: 0, left: 0 });
  const closeDialog = useCallback(() => {
    setDialogOpen(false);
    setEditing(null);
  }, []);
  const openNew = (kind: ScheduleKind) => {
    setEditing(null);
    setSource(kind);
    setDialogOpen(true);
  };

  useEffect(() => {
    if (!menuId) return;
    const handlePointer = (event: PointerEvent) => {
      if (!(event.target as Element).closest('.project-actions, .project-options')) {
        setMenuId(null);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuId(null);
    };
    window.addEventListener('pointerdown', handlePointer);
    window.addEventListener('keydown', handleEscape);
    return () => {
      window.removeEventListener('pointerdown', handlePointer);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [menuId]);

  const activeMenuJob = !unavailable && menuId ? schedules.find(item => item.id === menuId) : undefined;
  const canEditMenuJob = activeMenuJob?.status !== 'RUNNING';

  return (
    <>
      <div className="sidebar-submenu-toolbar">
        <button type="button" disabled={unavailable} onClick={() => openNew('prompt_batch')}>
          Schedule prompt
        </button>
        <button type="button" disabled={unavailable || groups.length === 0}
          title={groups.length === 0 ? 'Save a batch to schedule it' : undefined}
          onClick={() => openNew('batch_group')}>
          Schedule saved batch
        </button>
      </div>
      <div className="sidebar-submenu-scroll-area">
        {unavailable && (
          <div className="drawer-empty-search">
            {unsupported ? 'Restart backend to enable scheduling' : error ? 'Scheduling is offline' : 'Loading schedules…'}
          </div>
        )}
        {!unavailable && !remote.length && schedules.length === 0 && <div className="drawer-empty-search">No scheduled runs</div>}
        {remote.map(item => <div key={item.id} className="project-list-row scheduled-row">
          <div className="scheduled-row-main">
            <span className="scheduled-row-name" title={item.name}>Remote · {item.id.slice(-4)} · {item.name}</span>
            <span className="scheduled-row-meta">{remoteWorkLabel(item)}</span>
          </div>
          {item.state === 'waiting' && <button type="button" className="btn btn-ghost" disabled={unavailable}
            onClick={() => void useSchedulesStore.getState().cancelRemote(item.id)
              .then(() => onToast('Removed from the host queue.'))
              .catch(reason => onToast(reason.message))}>Remove</button>}
        </div>)}
        {schedules.length > 0 && (
          <div className="project-list-container">
            {schedules.map(item => {
              const isMuted = !item.enabled && item.status !== 'RUNNING';
              const isMissed = item.status === 'MISSED';
              const isFailed = item.status === 'FAILED';
              const isRunning = item.status === 'RUNNING';
              return (
                <div
                  key={item.id}
                  className={`project-list-row scheduled-row${isMuted ? ' is-muted' : ''}${isMissed ? ' is-missed' : ''}${isFailed ? ' is-failed' : ''}`}
                  title={item.last_error || item.name}
                >
                  <button
                    type="button"
                    className="scheduled-row-main"
                    disabled={unavailable || isRunning}
                    onClick={() => {
                      setEditing(item);
                      setDialogOpen(true);
                    }}
                  >
                    <span className="scheduled-row-name">{item.name}</span>
                    <span className="scheduled-row-meta">{formatScheduleMeta(item)}</span>
                  </button>
                  <div className="scheduled-row-right">
                    {isRunning && (
                      <span className="project-generation-spinner" role="status" aria-label="Running" />
                    )}
                    {!isRunning && (isMissed || isFailed) && (
                      <span
                        className={`scheduled-status-dot${isFailed ? ' is-failed' : ''}`}
                        aria-hidden="true"
                      />
                    )}
                    <div
                      className={`project-actions${menuId === item.id ? ' is-open' : ''}`}
                      onClick={event => event.stopPropagation()}
                      onKeyDown={event => {
                        if (event.key !== 'Tab') event.stopPropagation();
                      }}
                    >
                      <button
                        type="button"
                        className="project-more"
                        aria-label={`Options for ${item.name}`}
                        disabled={unavailable || (isRunning && !item.enabled && !item.last_group_id)}
                        aria-expanded={menuId === item.id}
                        onClick={event => {
                          const rect = event.currentTarget.getBoundingClientRect();
                          setMenuPos({
                            top: Math.min(rect.bottom + 3, window.innerHeight - 160),
                            left: Math.max(8, rect.right - 156),
                          });
                          setMenuId(menuId === item.id ? null : item.id);
                        }}
                      >
                        ⋯
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {activeMenuJob &&
        createPortal(
          <div
            className="project-options"
            role="menu"
            style={{ position: 'fixed', ...menuPos, right: 'auto', zIndex: 12000 }}
          >
            {canEditMenuJob && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const job = activeMenuJob;
                  setMenuId(null);
                  void runScheduleNow(job.id)
                    .then(() => onToast(`Started "${job.name}"`))
                    .catch(error => onToast(error instanceof Error ? error.message : String(error)));
                }}
              >
                Run now
              </button>
            )}
            {(canEditMenuJob || activeMenuJob.enabled) && <button
              type="button"
              role="menuitem"
              onClick={() => {
                const job = activeMenuJob;
                setMenuId(null);
                void toggleSchedule(job.id, !job.enabled)
                  .then(updated => onToast(updated.enabled ? `Resumed "${job.name}"` : `Paused "${job.name}"`))
                  .catch(error => onToast(error instanceof Error ? error.message : String(error)));
              }}
            >
              {canEditMenuJob ? (activeMenuJob.enabled ? 'Pause' : 'Resume') : 'Pause future runs'}
            </button>}
            {canEditMenuJob && <button
              type="button"
              role="menuitem"
              onClick={() => {
                setEditing(activeMenuJob);
                setMenuId(null);
                setDialogOpen(true);
              }}
            >
              Edit
            </button>}
            {activeMenuJob.last_group_id && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const targetGroupId = activeMenuJob.last_group_id;
                  setMenuId(null);
                  if (targetGroupId) {
                    window.dispatchEvent(new CustomEvent('genie:open-batch', { detail: targetGroupId }));
                  }
                }}
              >
                Open output
              </button>
            )}
            {canEditMenuJob && <button
              type="button"
              role="menuitem"
              onClick={() => {
                const job = activeMenuJob;
                setMenuId(null);
                void removeSchedule(job.id)
                  .then(() => onToast(`Deleted "${job.name}"`))
                  .catch(error => onToast(error instanceof Error ? error.message : String(error)));
              }}
            >
              Delete
            </button>}
          </div>,
          document.body,
        )}

      {dialogOpen && (
        <ScheduleDialog editing={editing} source={source} groups={groups} onClose={closeDialog} onSaved={onToast} />
      )}
    </>
  );
}
