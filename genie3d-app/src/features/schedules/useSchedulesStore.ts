import { create } from 'zustand';
import type { RemoteWork } from '../phone/workspaceProtocol';
import {
  ScheduleHttpError,
  normalizeScheduleList,
  scheduleRequest,
  type CreateSchedulePayload,
  type ScheduledJob,
  type UpdateSchedulePayload,
} from './schedulesApi';

interface SchedulesState {
  remoteWork: RemoteWork[];
  cancelRemote: (id: string) => Promise<void>;
  schedules: ScheduledJob[];
  loading: boolean;
  error: string | null;
  unsupported: boolean;
  initialized: boolean;
  refresh: () => Promise<void>;
  create: (payload: CreateSchedulePayload) => Promise<ScheduledJob>;
  update: (id: string, payload: UpdateSchedulePayload) => Promise<ScheduledJob>;
  toggle: (id: string, enabled: boolean) => Promise<ScheduledJob>;
  runNow: (id: string) => Promise<ScheduledJob>;
  remove: (id: string) => Promise<void>;
}

export const useSchedulesStore = create<SchedulesState>((set, get) => ({
  remoteWork: [],
  cancelRemote: async id => {
    try {
      await scheduleRequest('/remote/' + encodeURIComponent(id), { method: 'DELETE' });
    } finally {
      await get().refresh();
    }
  },
  schedules: [],
  loading: false,
  error: null,
  unsupported: false,
  initialized: false,

  refresh: async () => {
    set({ loading: true });
    try {
      const raw = await scheduleRequest<{remoteWork?: RemoteWork[]}>('');
      set({
        remoteWork: Array.isArray(raw.remoteWork) ? raw.remoteWork : [],
        schedules: normalizeScheduleList(raw),
        loading: false,
        error: null,
        unsupported: false,
        initialized: true,
      });
    } catch (error) {
      if (error instanceof ScheduleHttpError && error.status === 404) {
        set({ loading: false, unsupported: true, error: null, initialized: true });
        return;
      }
      set({
        loading: false,
        unsupported: false,
        error: error instanceof Error ? error.message : String(error),
        initialized: true,
      });
    }
  },

  create: async (payload: CreateSchedulePayload) => {
    const created = await scheduleRequest<ScheduledJob>('', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    await get().refresh();
    return created;
  },

  update: async (id: string, payload: UpdateSchedulePayload) => {
    const updated = await scheduleRequest<ScheduledJob>(`/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    await get().refresh();
    return updated;
  },

  toggle: async (id: string, enabled: boolean) => {
    const updated = await scheduleRequest<ScheduledJob>(`/${encodeURIComponent(id)}/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    set(state => ({
      schedules: state.schedules.map(item => (item.id === id ? updated : item)),
    }));
    return updated;
  },

  runNow: async (id: string) => {
    const result = await scheduleRequest<{ schedule: ScheduledJob; group_id?: string }>(
      `/${encodeURIComponent(id)}/run-now`,
      { method: 'POST' },
    );
    await get().refresh();
    return result.schedule;
  },

  remove: async (id: string) => {
    await scheduleRequest(`/${encodeURIComponent(id)}`, { method: 'DELETE' });
    set(state => ({
      schedules: state.schedules.filter(item => item.id !== id),
    }));
  },
}));
