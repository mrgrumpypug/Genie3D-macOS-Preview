import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ModelInstaller } from '../../components/ModelInstaller';
import { useExpandedView } from '../../store/useExpandedView';
import type { ModelPreflightInfo, PreflightResponse } from '../../types/model_manifest';
import type { BatchGroup } from '../batch/batchApi';
import {
  defaultOnceDateTimeLocal,
  formatDateTimeLocal,
  parseDateTimeLocalToEpoch,
  quickPresetDateTimeLocal,
  type CreateSchedulePayload,
  type ScheduleKind,
  type ScheduleRecurrence,
  type ScheduledJob,
} from './schedulesApi';
import { useSchedulesStore } from './useSchedulesStore';
import './schedules.css';

const WEEKDAYS = [
  { day: 0, short: 'M', label: 'Monday' },
  { day: 1, short: 'T', label: 'Tuesday' },
  { day: 2, short: 'W', label: 'Wednesday' },
  { day: 3, short: 'T', label: 'Thursday' },
  { day: 4, short: 'F', label: 'Friday' },
  { day: 5, short: 'S', label: 'Saturday' },
  { day: 6, short: 'S', label: 'Sunday' },
];

export function ScheduleDialog({
  editing,
  source,
  groups,
  onClose,
  onSaved,
}: {
  editing: ScheduledJob | null;
  source: ScheduleKind;
  groups: BatchGroup[];
  onClose: () => void;
  onSaved?: (message: string) => void;
}) {
  useExpandedView(true);
  const dialogRef = useRef<HTMLFormElement>(null);
  const titleId = useId();
  const createSchedule = useSchedulesStore(state => state.create);
  const updateSchedule = useSchedulesStore(state => state.update);
  const removeSchedule = useSchedulesStore(state => state.remove);

  const kind = editing?.kind ?? source;
  const originalPrompts = editing?.payload.prompts ?? [];
  const [name, setName] = useState(editing?.name ?? '');
  const [promptText, setPromptText] = useState(() => originalPrompts.map(row => row.prompt).join('\n'));
  const [variations, setVariations] = useState(originalPrompts[0]?.count ?? 1);
  const [selectedGroup, setSelectedGroup] = useState(editing?.payload.group_id);
  const groupId = selectedGroup ?? (!editing && groups.length === 1 ? groups[0].id : '');
  const [recurrence, setRecurrence] = useState<ScheduleRecurrence>(editing?.recurrence ?? 'once');
  const [onceValue, setOnceValue] = useState(() => editing?.run_at
    ? formatDateTimeLocal(new Date(editing.run_at * 1000))
    : defaultOnceDateTimeLocal());
  const [timeOfDay, setTimeOfDay] = useState(editing?.time_of_day || '09:00');
  const [daysOfWeek, setDaysOfWeek] = useState(editing?.days_of_week.length ? editing.days_of_week : [0, 2, 4]);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [octreeRes, setOctreeRes] = useState(editing?.payload.settings?.octree_res ?? 256);
  const [generateTexture, setGenerateTexture] = useState(Boolean(editing?.payload.settings?.generate_texture));
  const [stopAfterConcepts, setStopAfterConcepts] = useState(Boolean(editing?.payload.stop_after_concepts));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [missingModel, setMissingModel] = useState<ModelPreflightInfo | null>(null);
  const [installerOpen, setInstallerOpen] = useState(false);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    return () => { if (previousFocus?.isConnected) previousFocus.focus(); };
  }, []);

  useEffect(() => {
    if (installerOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!saving) onClose();
        return;
      }
      if (event.key !== 'Tab' || !dialogRef.current) return;
      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)',
        ),
      ).filter(node => node.getClientRects().length > 0);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialogRef.current)) {
        event.preventDefault();
        first?.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [saving, onClose, installerOpen]);

  const closeInstaller = () => {
    setInstallerOpen(false);
    setMissingModel(null);
    setError('');
    requestAnimationFrame(() => dialogRef.current?.focus());
  };

  const toggleDay = (day: number) => {
    setDaysOfWeek(current =>
      current.includes(day) ? current.filter(d => d !== day) : [...current, day].sort((a, b) => a - b),
    );
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setError('');
    setMissingModel(null);

    let runAt: number | undefined;
    if (recurrence === 'once') {
      const parsed = parseDateTimeLocalToEpoch(onceValue);
      if (!parsed) {
        setError('Choose a valid date and time.');
        return;
      }
      const originalRunAt = editing?.run_at;
      const keptDate = originalRunAt != null && onceValue === formatDateTimeLocal(new Date(originalRunAt * 1000));
      if (parsed <= Math.floor(Date.now() / 1000) && !(keptDate && editing?.enabled === false)) {
        setError('Scheduled time must be in the future.');
        return;
      }
      runAt = keptDate ? originalRunAt : parsed;
    } else if (recurrence === 'weekly' && daysOfWeek.length === 0) {
      setError('Select at least one day of the week.');
      return;
    }

    const lines = promptText
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);

    if (kind === 'prompt_batch' && lines.length === 0) {
      setError('Enter at least one prompt.');
      return;
    }
    if (kind === 'batch_group' && !groups.some(group => group.id === groupId)) {
      setError('Select a saved batch group.');
      return;
    }

    const keepPromptCounts = variations === originalPrompts[0]?.count
      && lines.length === originalPrompts.length
      && lines.every((line, index) => line === originalPrompts[index].prompt);
    const payload: CreateSchedulePayload = {
      name: name.trim(),
      kind,
      recurrence,
      run_at: recurrence === 'once' ? runAt : null,
      time_of_day: recurrence !== 'once' ? timeOfDay : null,
      days_of_week: recurrence === 'weekly' ? daysOfWeek : [],
      ...(kind === 'prompt_batch'
        ? {
            prompts: keepPromptCounts
              ? originalPrompts
              : lines.map(prompt => ({ prompt, count: Math.max(1, Math.min(10000, variations || 1)) })),
            stop_after_concepts: stopAfterConcepts,
            settings: {
              ...editing?.payload.settings,
              octree_res: octreeRes,
              generate_texture: generateTexture,
            },
          }
        : {
            group_id: groupId,
            group_action: editing?.payload.group_action ?? 'start',
          }),
    };

    setSaving(true);
    try {
      if (import.meta.env.VITE_GENIE_AUTO_SETUP === '1' && kind === 'prompt_batch' && editing?.enabled !== false) {
        const modelId = editing?.payload.settings?.concept_model ?? 'flux2-klein-4b';
        const result = await fetch(`http://127.0.0.1:8765/models/preflight?active_model=${encodeURIComponent(modelId)}`, {
          signal: AbortSignal.timeout(10000),
        });
        if (!result.ok) throw new Error('Could not check the text-to-image module. Try Schedule again.');
        const { models } = await result.json() as PreflightResponse;
        const model = models.find(item => item.id === modelId);
        if (!model?.adapter_available) {
          setError('This text-to-image module is unavailable. You can schedule a saved photo batch.');
          return;
        }
        if (!model.is_installed) {
          setMissingModel(model);
          setError('Install the text-to-image module before scheduling prompts.');
          return;
        }
      }
      if (editing) {
        await updateSchedule(editing.id, payload);
        onSaved?.(`Updated "${name.trim() || editing.name}"`);
      } else {
        const created = await createSchedule(payload);
        onSaved?.(`Scheduled "${created.name}"`);
      }
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!editing || saving) return;
    setSaving(true);
    try {
      await removeSchedule(editing.id);
      onSaved?.(`Deleted "${editing.name}"`);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setSaving(false);
    }
  };

  if (installerOpen && missingModel) {
    return <ModelInstaller models={[missingModel]} initialModelId={missingModel.id} onClose={closeInstaller}
      onInstalled={closeInstaller} />;
  }

  return createPortal(
    <div
      className="media-library-backdrop"
      onPointerDown={event => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <form
        ref={dialogRef}
        className="popup-glass-surface schedule-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onSubmit={handleSubmit}
        onKeyDown={event => event.stopPropagation()}
      >
        <header className="schedule-dialog-header">
          <h2 id={titleId}>{editing ? 'Edit schedule' : kind === 'prompt_batch' ? 'Schedule prompt' : 'Schedule saved batch'}</h2>
          <button
            type="button"
            className="schedule-dialog-close"
            aria-label="Close schedule dialog"
            disabled={saving}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        {kind === 'prompt_batch' ? (
          <div className="schedule-field">
            <textarea
              className="schedule-textarea"
              aria-label="Prompts"
              placeholder="Describe the 3D models to generate… (one per line)"
              value={promptText}
              onChange={event => setPromptText(event.target.value)}
            />
          </div>
        ) : (
          <label className="schedule-field">
            <span className="schedule-field-label">Saved batch</span>
            <select
              className="schedule-select"
              value={groupId}
              onChange={event => setSelectedGroup(event.target.value)}
            >
              {!groups.some(group => group.id === groupId) && (
                <option value={groupId} disabled>{groupId ? 'Saved batch unavailable' : 'Choose a saved batch'}</option>
              )}
              {groups.map(group => (
                <option key={group.id} value={group.id}>
                  {group.name} ({group.total})
                </option>
              ))}
            </select>
          </label>
        )}

        <div className="schedule-field">
          {recurrence === 'once' ? (
            <label className="schedule-field">
              <span className="schedule-field-label">Date and time on this computer</span>
              <input
                type="datetime-local"
                aria-label="Date and time"
                className="schedule-input"
                value={onceValue}
                onChange={event => setOnceValue(event.target.value)}
              />
            </label>
          ) : (
            <label className="schedule-field">
              <span className="schedule-field-label">{recurrence === 'daily' ? 'Daily' : 'Weekly'} · Time on this computer</span>
              <input
                type="time"
                aria-label="Time of day"
                className="schedule-input"
                value={timeOfDay}
                onChange={event => setTimeOfDay(event.target.value)}
              />
            </label>
          )}

          {recurrence === 'weekly' && (
            <div className="schedule-weekdays" role="group" aria-label="Days of week">
              {WEEKDAYS.map(item => (
                <button
                  key={item.day}
                  type="button"
                  className="schedule-weekday-btn"
                  aria-label={item.label}
                  aria-pressed={daysOfWeek.includes(item.day)}
                  onClick={() => toggleDay(item.day)}
                >
                  {item.short}
                </button>
              ))}
            </div>
          )}
        </div>

        <button
          type="button"
          className="schedule-options-toggle"
          aria-expanded={optionsOpen}
          onClick={() => setOptionsOpen(current => !current)}
        >
          <span>Options</span>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
            style={{ transform: optionsOpen ? 'rotate(180deg)' : undefined }} aria-hidden="true">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>

        {optionsOpen && (
          <div className="schedule-options-panel">
            <div className="schedule-segments" role="group" aria-label="Repeat">
              {(['once', 'daily', 'weekly'] as const).map(mode => (
                <button key={mode} type="button" aria-pressed={recurrence === mode} onClick={() => setRecurrence(mode)}>
                  {mode === 'once' ? 'Once' : mode === 'daily' ? 'Daily' : 'Weekly'}
                </button>
              ))}
            </div>
            {recurrence === 'once' && (
              <div className="schedule-presets">
                <button
                  type="button"
                  className="schedule-preset-btn"
                  onClick={() => setOnceValue(quickPresetDateTimeLocal('1h'))}
                >
                  +1h
                </button>
                <button
                  type="button"
                  className="schedule-preset-btn"
                  onClick={() => setOnceValue(quickPresetDateTimeLocal('tonight'))}
                >
                  Tonight 22:00
                </button>
                <button
                  type="button"
                  className="schedule-preset-btn"
                  onClick={() => setOnceValue(quickPresetDateTimeLocal('tomorrow'))}
                >
                  Tomorrow 09:00
                </button>
              </div>
            )}
            <label className="schedule-field">
              <span className="schedule-field-label">Name</span>
              <input
                type="text"
                className="schedule-input"
                placeholder={kind === 'prompt_batch' ? 'Auto from prompt' : 'Auto from batch'}
                value={name}
                onChange={event => setName(event.target.value)}
              />
            </label>
            {kind === 'prompt_batch' && (
              <>
                <label className="schedule-field">
                  <span className="schedule-field-label">Variations per prompt</span>
                  <input type="number" min={1} max={10000} className="schedule-input" value={variations}
                    onChange={event => setVariations(Math.max(1, Number(event.target.value) || 1))} />
                </label>
                <label className="schedule-field">
                  <span className="schedule-field-label">Mesh resolution</span>
                  <select
                    className="schedule-select"
                    value={octreeRes}
                    onChange={event => setOctreeRes(Number(event.target.value) || 256)}
                  >
                    <option value={256}>256 (Fast)</option>
                    <option value={384}>384 (Balanced)</option>
                    <option value={512}>512 (High detail)</option>
                  </select>
                </label>
                <label className="schedule-checkbox-row">
                  <input
                    type="checkbox"
                    checked={generateTexture}
                    onChange={event => setGenerateTexture(event.target.checked)}
                  />
                  <span>Generate textures</span>
                </label>
                <label className="schedule-checkbox-row">
                  <input
                    type="checkbox"
                    checked={stopAfterConcepts}
                    onChange={event => setStopAfterConcepts(event.target.checked)}
                  />
                  <span>Concepts only (review before 3D)</span>
                </label>
              </>
            )}
          </div>
        )}

        {error && (
          <p role="alert" className="schedule-error">
            {error}
          </p>
        )}

        <footer className="schedule-dialog-footer">
          {editing && (
            <button
              type="button"
              className="schedule-delete-btn"
              disabled={saving}
              onClick={() => void handleDelete()}
            >
              Delete
            </button>
          )}
          {missingModel ? (
            <button type="button" className="schedule-submit-btn glass-action" onClick={() => setInstallerOpen(true)}>
              Install text-to-image module
            </button>
          ) : (
            <button type="submit" className="schedule-submit-btn glass-action" disabled={saving}>
              {saving ? 'Saving…' : editing ? 'Save' : 'Schedule'}
            </button>
          )}
        </footer>
      </form>
    </div>,
    document.body,
  );
}
