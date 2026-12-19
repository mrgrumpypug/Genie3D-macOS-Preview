import { create } from 'zustand';
import type { GuidanceCardSpec, TourSource } from './types';

const STORAGE_KEY = 'genie3d:guidance_v1';
const DEMO_START_STEP = 4;
export const QUICK_TIPS_ID = 'home-quick-tips';

interface PersistedGuidanceState {
  hasCompletedFirstRun: boolean;
  tourSource: TourSource;
  guidedUseEnabled: boolean;
  motionLoopsEnabled: boolean;
  dismissedForeverIds: string[];
}

const DEFAULT_PERSISTED: PersistedGuidanceState = {
  hasCompletedFirstRun: false,
  tourSource: 'first-run',
  guidedUseEnabled: true,
  motionLoopsEnabled: true,
  dismissedForeverIds: [],
};

function readPersisted(): PersistedGuidanceState {
  if (typeof localStorage === 'undefined') return { ...DEFAULT_PERSISTED };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PERSISTED };
    const parsed = JSON.parse(raw) as Partial<PersistedGuidanceState>;
    return {
      hasCompletedFirstRun: Boolean(parsed.hasCompletedFirstRun),
      tourSource: parsed.tourSource === 'manual' ? 'manual' : 'first-run',
      guidedUseEnabled: parsed.guidedUseEnabled !== undefined ? Boolean(parsed.guidedUseEnabled) : true,
      motionLoopsEnabled: parsed.motionLoopsEnabled !== undefined ? Boolean(parsed.motionLoopsEnabled) : true,
      dismissedForeverIds: Array.isArray(parsed.dismissedForeverIds)
        ? parsed.dismissedForeverIds.filter((x): x is string => typeof x === 'string')
        : [],
    };
  } catch {
    return { ...DEFAULT_PERSISTED };
  }
}

function writePersisted(state: PersistedGuidanceState, changes: Partial<PersistedGuidanceState>): void {
  if (typeof localStorage === 'undefined') return;
  // Persist the launch source across preference edits, never the active demo or step.
  const { hasCompletedFirstRun, tourSource, guidedUseEnabled, motionLoopsEnabled, dismissedForeverIds } = state;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      hasCompletedFirstRun, tourSource, guidedUseEnabled, motionLoopsEnabled, dismissedForeverIds, ...changes,
    }));
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export interface SeriousNoticeEntry extends GuidanceCardSpec {
  onConfirm?: () => void;
  onCancel?: () => void;
}

export interface GuidanceState extends PersistedGuidanceState {
  tourStepIndex: number;
  tutorialDemoActive: boolean;
  sessionHiddenIds: string[];
  currentQuickTipId: string | null;
  quickTipsHiddenAtStartup: boolean;
  setSkipQuickTips: (skip: boolean) => void;
  showQuickTip: (id: string) => void;
  activeBanner: GuidanceCardSpec | null;
  activeSeriousNotice: SeriousNoticeEntry | null;
  preferencesOpen: boolean;
  showcaseOpen: boolean;

  setGuidedUseEnabled: (enabled: boolean) => void;
  setMotionLoopsEnabled: (enabled: boolean) => void;
  skipTutorial: () => void;
  advanceTour: (totalSteps: number) => void;
  prevTour: () => void;
  completeTour: () => void;
  restartGuidedTour: () => void;
  startInteractiveTutorial: (source?: TourSource) => void;
  exitInteractiveTutorial: () => void;
  dismissCard: (id: string, forever?: boolean) => void;
  resetDismissedTips: () => void;
  showBanner: (banner: GuidanceCardSpec) => void;
  closeBanner: () => void;
  showSeriousNotice: (notice: SeriousNoticeEntry) => void;
  confirmSeriousNotice: () => void;
  cancelSeriousNotice: () => void;
  setPreferencesOpen: (open: boolean) => void;
  setShowcaseOpen: (open: boolean) => void;
  isCardVisible: (id: string) => boolean;
}

const initialPersisted = readPersisted();

export const useGuidanceStore = create<GuidanceState>((set, get) => ({
  ...initialPersisted,
  tourStepIndex: 0,
  tutorialDemoActive: false,
  sessionHiddenIds: [],
  currentQuickTipId: null,
  // Keep the current deck readable and the checkbox reversible until next launch.
  quickTipsHiddenAtStartup: initialPersisted.dismissedForeverIds.includes(QUICK_TIPS_ID),
  setSkipQuickTips: skip => set(state => {
    const ids = state.dismissedForeverIds.filter(id => id !== QUICK_TIPS_ID);
    if (skip) ids.push(QUICK_TIPS_ID);
    writePersisted(state, { dismissedForeverIds: ids });
    return { dismissedForeverIds: ids };
  }),
  showQuickTip: id => set({ currentQuickTipId: id }),
  activeBanner: null,
  activeSeriousNotice: null,
  preferencesOpen: false,
  showcaseOpen: false,

  setGuidedUseEnabled: (enabled) =>
    set((state) => {
      if (enabled === state.guidedUseEnabled) return state;
      const next = enabled
        ? { guidedUseEnabled: true, hasCompletedFirstRun: false, tourSource: 'manual' as const }
        : { guidedUseEnabled: false };
      writePersisted(state, next);
      return {
        ...next,
        // A finished demo can still be open for practice. Keep the guide on the robot.
        tourStepIndex: enabled && state.tutorialDemoActive && state.hasCompletedFirstRun
          ? DEMO_START_STEP : state.tourStepIndex,
        sessionHiddenIds: enabled ? [] : state.sessionHiddenIds,
      };
    }),

  setMotionLoopsEnabled: (enabled) =>
    set((state) => {
      writePersisted(state, { motionLoopsEnabled: enabled });
      return { motionLoopsEnabled: enabled };
    }),

  skipTutorial: () =>
    set((state) => {
      writePersisted(state, { hasCompletedFirstRun: true });
      return {
        hasCompletedFirstRun: true,
        tourStepIndex: 0,
        tutorialDemoActive: false,
      };
    }),

  advanceTour: (totalSteps) =>
    set((state) => {
      const nextIndex = state.tourStepIndex + 1;
      if (nextIndex >= totalSteps) {
        writePersisted(state, { hasCompletedFirstRun: true });
        return { hasCompletedFirstRun: true, tourStepIndex: 0 };
      }
      return { tourStepIndex: nextIndex };
    }),

  prevTour: () =>
    set((state) => ({
      tourStepIndex: Math.max(0, state.tourStepIndex - 1),
    })),

  completeTour: () =>
    set((state) => {
      writePersisted(state, { hasCompletedFirstRun: true });
      return { hasCompletedFirstRun: true, tourStepIndex: 0 };
    }),

  restartGuidedTour: () =>
    set((state) => {
      const next = { hasCompletedFirstRun: false, guidedUseEnabled: true, tourSource: 'manual' as const };
      writePersisted(state, next);
      return {
        ...next,
        tourStepIndex: 0,
        tutorialDemoActive: false,
        sessionHiddenIds: [],
      };
    }),

  startInteractiveTutorial: (tourSource = 'manual') =>
    set((state) => {
      const next = { hasCompletedFirstRun: false, guidedUseEnabled: true, tourSource };
      writePersisted(state, next);
      return {
        ...next,
        tourStepIndex: DEMO_START_STEP,
        tutorialDemoActive: true,
        sessionHiddenIds: [],
      };
    }),

  exitInteractiveTutorial: () => get().skipTutorial(),

  dismissCard: (id, forever = false) =>
    set((state) => {
      const sessionHiddenIds = state.sessionHiddenIds.includes(id)
        ? state.sessionHiddenIds
        : [...state.sessionHiddenIds, id];
      const dismissedForeverIds =
        forever && !state.dismissedForeverIds.includes(id)
          ? [...state.dismissedForeverIds, id]
          : state.dismissedForeverIds;

      if (forever) {
        writePersisted(state, { dismissedForeverIds });
      }

      return {
        sessionHiddenIds,
        dismissedForeverIds,
        activeBanner: state.activeBanner?.id === id ? null : state.activeBanner,
      };
    }),

  resetDismissedTips: () =>
    set((state) => {
      writePersisted(state, { guidedUseEnabled: true, dismissedForeverIds: [] });
      return {
        guidedUseEnabled: true,
        dismissedForeverIds: [],
        sessionHiddenIds: [],
        currentQuickTipId: null,
        quickTipsHiddenAtStartup: false,
      };
    }),

  showBanner: (banner) => set({ activeBanner: banner }),
  closeBanner: () => set({ activeBanner: null }),

  showSeriousNotice: (notice) => set({ activeSeriousNotice: notice }),
  confirmSeriousNotice: () => {
    const current = get().activeSeriousNotice;
    set({ activeSeriousNotice: null });
    current?.onConfirm?.();
  },
  cancelSeriousNotice: () => {
    const current = get().activeSeriousNotice;
    set({ activeSeriousNotice: null });
    current?.onCancel?.();
  },

  setPreferencesOpen: (open) => set({ preferencesOpen: open }),
  setShowcaseOpen: (open) => set({ showcaseOpen: open }),

  isCardVisible: (id) => {
    const state = get();
    return !state.dismissedForeverIds.includes(id) && !state.sessionHiddenIds.includes(id);
  },
}));
