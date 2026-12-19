import type { BatchSettings } from '../batch/batchApi';
import type { RemoteWork } from '../phone/workspaceProtocol';

export function remoteWorkLabel(work: RemoteWork) {
  if (work.state === 'running') return 'Generating on host';
  return work.due * 1000 <= Date.now() ? 'Waiting for GPU'
    : new Date(work.due * 1000).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
}

export const SCHEDULES_API = 'http://127.0.0.1:8765/schedules';

export type ScheduleKind = 'prompt_batch' | 'batch_group';
export type ScheduleRecurrence = 'once' | 'daily' | 'weekly';
export type ScheduleGroupAction = 'start' | 'retry_failed' | 'generate_3d';

export interface SchedulePromptInput {
  prompt: string;
  count: number;
}

export interface ScheduledJobPayload {
  prompts?: SchedulePromptInput[];
  settings?: Partial<BatchSettings>;
  stop_after_concepts?: boolean;
  mode?: 'tandem' | 'parallel';
  workers?: number;
  group_id?: string;
  group_action?: ScheduleGroupAction;
}

export interface ScheduledJob {
  id: string;
  name: string;
  kind: ScheduleKind;
  enabled: boolean;
  status: string;
  recurrence: ScheduleRecurrence;
  run_at: number | null;
  time_of_day: string | null;
  days_of_week: number[];
  next_run_at: number | null;
  last_run_at: number | null;
  last_status: string;
  last_error: string;
  last_group_id: string | null;
  payload: ScheduledJobPayload;
  created_at: number;
  updated_at: number;
}

export interface CreateSchedulePayload {
  name?: string;
  kind: ScheduleKind;
  recurrence: ScheduleRecurrence;
  run_at?: number | null;
  time_of_day?: string | null;
  days_of_week?: number[];
  enabled?: boolean;
  prompts?: SchedulePromptInput[];
  settings?: Partial<BatchSettings>;
  stop_after_concepts?: boolean;
  mode?: 'tandem' | 'parallel';
  workers?: number;
  group_id?: string | null;
  group_action?: ScheduleGroupAction;
}

export type UpdateSchedulePayload = Partial<Omit<CreateSchedulePayload, 'kind'>>;

export class ScheduleHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function scheduleRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${SCHEDULES_API}${path}`, init);
  let body: Record<string, unknown> = {};
  try {
    const parsed = await response.json();
    if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
  } catch {
    body = {};
  }
  if (!response.ok) {
    const detail =
      typeof body.detail === 'string'
        ? body.detail
        : body.detail
          ? JSON.stringify(body.detail)
          : 'Schedule request failed.';
    throw new ScheduleHttpError(response.status, detail);
  }
  return body as T;
}

export function normalizeScheduleList(data: unknown): ScheduledJob[] {
  const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  return Array.isArray(record.schedules) ? (record.schedules as ScheduledJob[]) : [];
}

const WEEKDAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatDateTimeLocal(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function defaultOnceDateTimeLocal(nowMs = Date.now()): string {
  const base = new Date(nowMs + 30 * 60 * 1000);
  base.setMinutes(0, 0, 0);
  base.setHours(base.getHours() + 1);
  return formatDateTimeLocal(base);
}

export function quickPresetDateTimeLocal(preset: '1h' | 'tonight' | 'tomorrow', nowMs = Date.now()): string {
  const now = new Date(nowMs);
  if (preset === '1h') {
    const target = new Date(nowMs + 60 * 60 * 1000);
    target.setSeconds(0, 0);
    return formatDateTimeLocal(target);
  }
  if (preset === 'tonight') {
    const target = new Date(now);
    target.setHours(22, 0, 0, 0);
    if (target.getTime() <= nowMs + 5 * 60 * 1000) {
      target.setDate(target.getDate() + 1);
    }
    return formatDateTimeLocal(target);
  }
  const target = new Date(now);
  target.setDate(target.getDate() + 1);
  target.setHours(9, 0, 0, 0);
  return formatDateTimeLocal(target);
}

export function parseDateTimeLocalToEpoch(value: string): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export function formatScheduleMeta(job: ScheduledJob, nowMs = Date.now()): string {
  if (job.status === 'RUNNING') return 'Running';
  if (job.status === 'MISSED') return 'Missed';
  if (job.status === 'FAILED' && !job.enabled) return 'Failed';
  if (job.status === 'COMPLETED' && !job.enabled) return 'Completed';
  if (!job.enabled || job.status === 'PAUSED') return 'Paused';

  if (job.recurrence === 'daily' && job.time_of_day) {
    return `Daily · ${job.time_of_day}`;
  }
  if (job.recurrence === 'weekly' && job.time_of_day) {
    const days = job.days_of_week
      .filter(d => d >= 0 && d <= 6)
      .map(d => WEEKDAY_SHORT[d])
      .slice(0, 3);
    const prefix = days.length ? days.join(', ') : 'Weekly';
    return `${prefix} · ${job.time_of_day}`;
  }
  if (job.next_run_at) {
    const target = new Date(job.next_run_at * 1000);
    const now = new Date(nowMs);
    const timeLabel = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const targetDayStart = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
    const dayDiff = Math.round((targetDayStart - todayStart) / 86_400_000);
    if (dayDiff === 0) return `Today · ${timeLabel}`;
    if (dayDiff === 1) return `Tomorrow · ${timeLabel}`;
    const dateLabel = target.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return `${dateLabel} · ${timeLabel}`;
  }
  return 'Scheduled';
}
