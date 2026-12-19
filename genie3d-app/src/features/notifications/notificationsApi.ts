export const NOTIFICATIONS_API = 'http://127.0.0.1:8765/notifications';

export type NotificationCategory = 'generation' | 'batch' | 'schedule' | 'model' | 'system';
export type NotificationSeverity = 'info' | 'success' | 'warning' | 'error';
export type NotificationActionKind = 'none' | 'open_batch' | 'open_project' | 'open_schedule';

export interface AppNotification {
  id: string;
  created_at: number;
  category: NotificationCategory;
  severity: NotificationSeverity;
  title: string;
  message: string;
  read: boolean;
  read_at: number | null;
  action_kind: NotificationActionKind;
  action_target: string;
  metadata?: Record<string, unknown>;
}

export interface NotificationListResponse {
  items: AppNotification[];
  total: number;
  unread_count: number;
}

export class NotificationHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function notificationRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${NOTIFICATIONS_API}${path}`, init);
  let body: Record<string, unknown> = {};
  try {
    const parsed = await response.json();
    if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
  } catch {
    body = {};
  }
  if (!response.ok) {
    const detail = typeof body.detail === 'string' ? body.detail : 'Notification request failed.';
    throw new NotificationHttpError(response.status, detail);
  }
  return body as T;
}

export function normalizeNotificationList(data: unknown): NotificationListResponse {
  const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const items = Array.isArray(record.items) ? (record.items as AppNotification[]) : [];
  const total = typeof record.total === 'number' && Number.isFinite(record.total) ? record.total : items.length;
  const unread_count =
    typeof record.unread_count === 'number' && Number.isFinite(record.unread_count)
      ? record.unread_count
      : items.filter(item => !item.read).length;
  return { items, total, unread_count };
}

export function formatRelativeTime(epochSec: number, nowMs = Date.now()): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return '';
  const diffSec = Math.max(0, Math.floor(nowMs / 1000 - epochSec));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays === 1) return 'Yesterday';
  return new Date(epochSec * 1000).toLocaleDateString([], { month: 'short', day: 'numeric' });
}
