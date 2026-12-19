import { invoke, isTauri } from '@tauri-apps/api/core';
import { create } from 'zustand';
import {
  NOTIFICATIONS_API,
  NotificationHttpError,
  normalizeNotificationList,
  notificationRequest,
  type AppNotification,
} from './notificationsApi';
import { useSchedulesStore } from '../schedules/useSchedulesStore';
import { isDesktopNotificationsEnabled, playCompletionDing } from '../../utils/notificationSound';

interface NotificationsState {
  items: AppNotification[];
  unreadCount: number;
  loading: boolean;
  unsupported: boolean;
  initialized: boolean;
  refresh: () => Promise<void>;
  markRead: (id: string) => Promise<void>;
  markAllRead: () => Promise<void>;
  remove: (id: string) => Promise<void>;
  clear: (readOnly?: boolean) => Promise<void>;
  acquireStream: () => void;
  releaseStream: () => void;
  applyStreamEvent: (type: string, payload: Record<string, unknown>) => void;
  notifyLocalFallback: (item: Pick<AppNotification, 'id' | 'title' | 'message' | 'severity'> & { dedupe_key?: string }) => void;
}

let streamRefs = 0;
let eventSource: EventSource | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectListenerAttached = false;
const seenNotificationKeys = new Set<string>();

function getNotificationKeys(item: { id: string; metadata?: Record<string, unknown>; dedupe_key?: string }): string[] {
  const keys = [item.id];
  const metaKey = typeof item.metadata?.dedupe_key === 'string' ? item.metadata.dedupe_key : item.dedupe_key;
  if (metaKey) keys.push(`dedupe:${metaKey}`);
  return keys;
}

function hasSeenNotification(item: { id: string; metadata?: Record<string, unknown>; dedupe_key?: string }): boolean {
  return getNotificationKeys(item).some(key => seenNotificationKeys.has(key));
}

function markNotificationSeen(item: { id: string; metadata?: Record<string, unknown>; dedupe_key?: string }): void {
  for (const key of getNotificationKeys(item)) {
    seenNotificationKeys.add(key);
  }
}

export async function sendDesktopNotification(
  title: string,
  body: string,
  tag?: string,
  options?: { force?: boolean },
): Promise<void> {
  if (!title.trim()) return;
  if (!options?.force && !isDesktopNotificationsEnabled()) return;
  try {
    if (isTauri()) {
      await invoke('send_desktop_notification', {
        title,
        body,
        tag: tag ?? null,
      });
      return;
    }
  } catch {
    // Fall through or ignore native notification errors.
  }

  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      new Notification(title, { body, tag });
    } catch {
      // Ignore browser notification errors.
    }
  }
}

function triggerExternalFeedback(item: {
  id: string;
  title: string;
  message: string;
  severity: AppNotification['severity'];
  read?: boolean;
  metadata?: Record<string, unknown>;
  dedupe_key?: string;
}): void {
  if (item.read || hasSeenNotification(item)) return;
  markNotificationSeen(item);
  void playCompletionDing({ severity: item.severity });
  void sendDesktopNotification(item.title, item.message, item.id);
}

function stopStream() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
}

export const useNotificationsStore = create<NotificationsState>((set, get) => ({
  items: [],
  unreadCount: 0,
  loading: false,
  unsupported: false,
  initialized: false,

  refresh: async () => {
    set({ loading: true });
    try {
      const raw = await notificationRequest<unknown>('?limit=50');
      const normalized = normalizeNotificationList(raw);
      for (const item of normalized.items) {
        markNotificationSeen(item);
      }
      set({
        items: normalized.items,
        unreadCount: normalized.unread_count,
        loading: false,
        unsupported: false,
        initialized: true,
      });
    } catch (error) {
      if (error instanceof NotificationHttpError && error.status === 404) {
        set({ loading: false, unsupported: true, initialized: true });
        return;
      }
      set({ loading: false, initialized: true });
    }
  },

  markRead: async (id: string) => {
    const previous = get().items;
    const target = previous.find(item => item.id === id);
    if (target && !target.read) {
      const nextItems = previous.map(item => (item.id === id ? { ...item, read: true } : item));
      set({
        items: nextItems,
        unreadCount: Math.max(0, nextItems.filter(item => !item.read).length),
      });
    }
    try {
      const updated = await notificationRequest<AppNotification>(`/${encodeURIComponent(id)}/read`, {
        method: 'POST',
      });
      set(state => {
        const items = state.items.map(item => (item.id === id ? updated : item));
        return { items, unreadCount: items.filter(item => !item.read).length };
      });
    } catch {
      void get().refresh();
    }
  },

  markAllRead: async () => {
    const previous = get().items;
    set({
      items: previous.map(item => ({ ...item, read: true })),
      unreadCount: 0,
    });
    try {
      await notificationRequest('/read-all', { method: 'POST' });
    } catch {
      void get().refresh();
    }
  },

  remove: async (id: string) => {
    set(state => {
      const items = state.items.filter(item => item.id !== id);
      return { items, unreadCount: items.filter(item => !item.read).length };
    });
    try {
      const res = await notificationRequest<{ unread_count?: number }>(`/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (typeof res.unread_count === 'number') {
        set({ unreadCount: res.unread_count });
      }
    } catch {
      void get().refresh();
    }
  },

  clear: async (readOnly = false) => {
    try {
      const res = await notificationRequest<{ unread_count?: number }>(readOnly ? '?read_only=true' : '', {
        method: 'DELETE',
      });
      set(state => {
        const items = readOnly ? state.items.filter(item => !item.read) : [];
        const unreadCount = typeof res.unread_count === 'number' ? res.unread_count : items.filter(i => !i.read).length;
        return { items, unreadCount };
      });
    } catch {
      void get().refresh();
    }
  },

  applyStreamEvent: (type: string, payload: Record<string, unknown>) => {
    const unread = typeof payload.unread_count === 'number' ? payload.unread_count : undefined;
    if (type === 'snapshot') {
      if (unread !== undefined) set({ unreadCount: unread, unsupported: false });
      return;
    }
    if (type === 'notification' && payload.item && typeof payload.item === 'object') {
      const incoming = payload.item as AppNotification;
      set(state => {
        const rest = state.items.filter(item => item.id !== incoming.id);
        const items = [incoming, ...rest].slice(0, 50);
        return {
          items,
          unreadCount: unread ?? items.filter(item => !item.read).length,
          unsupported: false,
        };
      });
      triggerExternalFeedback(incoming);
      if (incoming.category === 'schedule') {
        void useSchedulesStore.getState().refresh();
      }
      return;
    }
    if (type === 'updated') {
      if (payload.item && typeof payload.item === 'object') {
        const updated = payload.item as AppNotification;
        set(state => ({
          items: state.items.map(item => (item.id === updated.id ? updated : item)),
          unreadCount: unread ?? state.unreadCount,
        }));
      } else {
        set(state => ({
          items: state.items.map(item => ({ ...item, read: true })),
          unreadCount: unread ?? 0,
        }));
      }
      return;
    }
    if (type === 'deleted' && typeof payload.id === 'string') {
      set(state => ({
        items: state.items.filter(item => item.id !== payload.id),
        unreadCount: unread ?? state.unreadCount,
      }));
      return;
    }
    if (type === 'cleared') {
      void get().refresh();
    }
  },

  acquireStream: () => {
    streamRefs += 1;
    if (streamRefs === 1) {
      void get().refresh();
    }
    if (typeof EventSource === 'undefined' || eventSource || get().unsupported) return;

    const connect = () => {
      if (streamRefs <= 0 || eventSource || get().unsupported || typeof EventSource === 'undefined') return;
      const es = new EventSource(`${NOTIFICATIONS_API}/stream`);
      eventSource = es;

      const handleEvent = (type: string) => (event: MessageEvent) => {
        try {
          const parsed = JSON.parse(event.data || '{}') as Record<string, unknown>;
          get().applyStreamEvent(type, parsed);
        } catch {
          // Ignore malformed keepalive/event payloads
        }
      };

      es.addEventListener('snapshot', handleEvent('snapshot'));
      es.addEventListener('notification', handleEvent('notification'));
      es.addEventListener('updated', handleEvent('updated'));
      es.addEventListener('deleted', handleEvent('deleted'));
      es.addEventListener('cleared', handleEvent('cleared'));

      es.onerror = () => {
        if (eventSource === es) {
          es.close();
          eventSource = null;
        }
        if (streamRefs > 0 && !get().unsupported && !reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connect();
          }, 5000);
        }
      };
    };

    connect();

    if (!reconnectListenerAttached && typeof window !== 'undefined') {
      reconnectListenerAttached = true;
      window.addEventListener('genie3d:api-reconnected', () => {
        if (streamRefs > 0) {
          set({ unsupported: false });
          void get().refresh();
          if (!eventSource) connect();
        }
      });
    }
  },

  releaseStream: () => {
    streamRefs = Math.max(0, streamRefs - 1);
    if (streamRefs === 0) {
      stopStream();
    }
  },

  notifyLocalFallback: item => {
    triggerExternalFeedback(item);
  },
}));
