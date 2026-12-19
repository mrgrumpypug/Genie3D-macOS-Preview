import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useIsPresent, usePresence, useReducedMotion } from 'framer-motion';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { menuKeys, menuPanels, menuPanelStyle } from './ModelMenuPanels';
import { actionGate, panelWidths, rectOf, serialMenuStarts } from './modelMenuProtocol';
import type { MenuAction, MenuMessage, MenuPanel, MenuRect, MenuSnapshot } from './modelMenuProtocol';
import {
  collapseCascadeToRoot,
  createCascadeState,
  getCascadeDepth,
  getCascadeParent,
  getCascadeSuffix,
  getDeepestCascadePanel,
  isCascadePanelOpen,
  openCascadePanel,
  stepCascadeBack,
} from './cascadeHierarchy';
import type { CascadeState, CascadeTransition } from './cascadeHierarchy';

type Anchor = { rect: MenuRect; caller: string; keyboard: boolean; focusToken?: string };
type Session = { id: string; native: boolean; caller: string; sequence: { current: number } };
type Layout = 'left' | 'right' | 'compact';
const order: readonly MenuPanel[] = ['model', 'instructions', 'view'];
const beginMenuSession = serialMenuStarts();
const exitSeconds = .26;

function sameAnchor(a: Anchor, b: Anchor): boolean {
  return (
    a.caller === b.caller &&
    a.keyboard === b.keyboard &&
    a.focusToken === b.focusToken &&
    a.rect.left === b.rect.left &&
    a.rect.top === b.rect.top &&
    a.rect.right === b.rect.right &&
    a.rect.bottom === b.rect.bottom
  );
}

export function containedMenuPosition(panel: MenuPanel, anchor: MenuRect, width: number, height: number,
  viewport: { width: number; height: number }, placement: 'top' | 'bottom', alignRight: boolean, layout: Layout = 'right') {
  let left = panel === 'model' ? (alignRight ? anchor.right - width : anchor.left) : anchor.right + 4;
  let top = panel === 'model' ? (placement === 'top' ? anchor.top - height - 8 : anchor.bottom + 8) : anchor.top;
  if (panel !== 'model' && (layout === 'left' || left + width > viewport.width - 8)) left = anchor.left - width - 4;
  if (panel === 'model' && (top < 8 || top + height > viewport.height - 8)) {
    const opposite = placement === 'top' ? anchor.bottom + 8 : anchor.top - height - 8;
    if (opposite >= 8 && opposite + height <= viewport.height - 8) top = opposite;
  }
  return { left: Math.max(8, Math.min(left, viewport.width - width - 8)),
    top: Math.max(8, Math.min(top, viewport.height - height - 8)) };
}

function HostedPanel({ panel, anchor, root, layout, activeDepth, isStillOpen, session, snapshot, forceNative, placement, alignRight, active, onMode, onFailure, onAction }: {
  root: MenuRect;
  layout: Layout;
  panel: MenuPanel; anchor: Anchor; activeDepth: number; isStillOpen: () => boolean;
  session: Session; snapshot: MenuSnapshot; forceNative: boolean;
  placement: 'top' | 'bottom'; alignRight: boolean;
  active: boolean;
  onFailure: (error: unknown) => void;
  onMode: (panel: MenuPanel, native: boolean) => void; onAction: (action: MenuAction, caller: string) => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const present = useIsPresent();
  const reduced = useReducedMotion();
  // Never supersede a live HWND while it is being created. Scheduling on the
  // promise chain also lets StrictMode cancel the first mount before IPC.
  const [presentInOrder] = useState(serialMenuStarts);
  const [host, setHost] = useState<'pending' | 'contained' | 'native'>('pending');
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const serialized = JSON.stringify(snapshot);
  const actionRef = useRef(onAction);
  const modeRef = useRef(onMode);
  const failureRef = useRef(onFailure);
  const openCheckRef = useRef(isStillOpen);
  const focusedAnchor = useRef<Anchor | null>(null);
  useLayoutEffect(() => {
    actionRef.current = onAction;
    modeRef.current = onMode;
    failureRef.current = onFailure;
    openCheckRef.current = isStillOpen;
  });
  const compact = layout === 'compact';
  const width = panelWidths[compact ? 'model' : panel];
  // Measure the real shared content before choosing containment. No viewport
  // clamping is allowed to turn a required native escape into a false fit.
  // Pending panels are hidden. Schedule in the passive phase so StrictMode
  // replays setup/cleanup before the queue can start a native window. A
  // layout effect can start IPC in the microtask before that replay.
  useEffect(() => {
    if (!present || !openCheckRef.current()) return;
    let cancelled = false;
    const height = (element.current?.scrollHeight ?? 44) + 2;
    const contained = () => {
      if (cancelled || !openCheckRef.current()) return;
      setPosition(containedMenuPosition(compact ? 'model' : panel, compact ? root : anchor.rect, width, height,
        { width: window.innerWidth, height: window.innerHeight }, placement, alignRight, layout));
      setHost('contained'); modeRef.current(panel, false);
    };
    if (!session.native) contained();
    else void presentInOrder(async () => {
      if (cancelled || !openCheckRef.current()) return;
      const native = await invoke<boolean>('model_menu_present', {
        session: session.id, sequence: ++session.sequence.current, panel, activeDepth, anchor: anchor.rect, caller: anchor.caller, width, height,
        placement, alignRight, forceNative, keyboard: anchor.keyboard, focusRequest: anchor.focusToken, snapshot: JSON.parse(serialized),
      });
      if (cancelled || !openCheckRef.current()) return;
      if (!native) contained();
      else { setHost('native'); modeRef.current(panel, true); }
    }).catch(error => { if (!cancelled) { console.error(`Model menu ${panel} native fallback:`, error); failureRef.current(error); } });
    return () => { cancelled = true; };
  }, [session, panel, anchor, root, activeDepth, width, serialized, forceNative, placement, alignRight, layout, compact, present, presentInOrder]);
  // Focus after the contained panel has committed visibility. A queued
  // animation frame can run while React still has the measuring copy hidden.
  useLayoutEffect(() => {
    if (!present || !active || host !== 'contained' || !anchor.keyboard || focusedAnchor.current === anchor) return;
    focusedAnchor.current = anchor;
    element.current?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)')?.focus();
  }, [active, anchor, host, present]);
  const Panel = menuPanels[panel];
  return createPortal(<motion.div ref={element} role="menu" aria-label={panel === 'model' ? 'Model' : panel === 'view' ? 'View' : 'Instructions'}
    aria-hidden={!present || !active || host !== 'contained'}
    data-model-submenu={panel} data-menu-session={session.id} data-native-measure={host === 'native' || undefined}
    className="popup-glass-surface omnibox-popup" data-menu-layout={layout}
    initial={{ opacity: 0, y: reduced ? 0 : placement === 'top' ? 6 : -6 }}
    animate={{ opacity: 1, y: 0 }}
    exit={{ opacity: 0, y: reduced ? 0 : placement === 'top' ? 4 : -4,
      transition: { duration: reduced ? 0 : exitSeconds, ease: 'easeInOut' } }}
    transition={{ duration: reduced ? 0 : .34, ease: 'easeOut' }}
    onMouseEnter={() => actionRef.current({ type: 'enter', panel }, session.caller)}
    onMouseLeave={() => actionRef.current({ type: 'leave', panel }, session.caller)}
    onKeyDown={event => menuKeys(event, () => actionRef.current({ type: 'back', panel, keyboard: true }, session.caller))}
    style={{ ...menuPanelStyle, position: 'fixed', zIndex: 20000 + order.indexOf(panel), width,
      ...position, visibility: active && host === 'contained' ? 'visible' : 'hidden', pointerEvents: present && active && host === 'contained' ? 'auto' : 'none',
      maxWidth: host === 'contained' ? 'calc(100vw - 16px)' : undefined,
      maxHeight: host === 'contained' ? 'calc(100dvh - 16px)' : 'none' }}>
    <Panel snapshot={snapshot} onAction={action => actionRef.current(action, session.caller)} />
  </motion.div>, document.body);
}

export function ModelMenuCascade({ anchor, snapshot, placement, align, onClose, onAction }: {
  anchor: RefObject<HTMLDivElement | null>; snapshot: MenuSnapshot; placement: 'top' | 'bottom'; align?: 'left' | 'right';
  onClose: () => void; onAction: (action: MenuAction) => void;
}) {
  const [isPresent, safeToRemove] = usePresence();
  const [session, setSession] = useState<Session | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const cascadeRef = useRef<CascadeState<MenuPanel, Anchor>>(createCascadeState(order));
  const [cascade, setCascade] = useState<CascadeState<MenuPanel, Anchor>>(() => createCascadeState(order));
  const [native, setNative] = useState<Partial<Record<MenuPanel, boolean>>>({});
  const nativeRef = useRef<Partial<Record<MenuPanel, boolean>>>({});
  const closeRef = useRef(onClose);
  const callbackRef = useRef(onAction);
  useLayoutEffect(() => {
    closeRef.current = onClose;
    callbackRef.current = onAction;
    sessionRef.current = session;
    nativeRef.current = native;
  });
  const dispatchRef = useRef<(action: MenuAction, caller: string) => void>(() => {});
  const terminalTaken = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelGrace = () => { clearTimeout(timer.current); timer.current = undefined; };

  const hideNativeBranch = (panel: MenuPanel) => {
    setNative(previous => {
      let dirty = false;
      const next = { ...previous };
      for (const kind of getCascadeSuffix(order, panel)) {
        if (kind in next) { delete next[kind]; dirty = true; }
      }
      if (dirty) nativeRef.current = next;
      return dirty ? next : previous;
    });
    const current = sessionRef.current;
    if (current?.native) {
      void invoke('model_menu_hide', { session: current.id, sequence: ++current.sequence.current, panel }).catch(console.error);
    }
  };

  // Single authoritative transition gateway enforcing the prefix-only cascade
  // hierarchy rule synchronously before React re-renders.
  const commitTransition = (transition: CascadeTransition<MenuPanel, Anchor>) => {
    if (!transition.changed) return transition;
    cascadeRef.current = transition.state;
    setCascade(transition.state);
    if (transition.hiddenFrom) hideNativeBranch(transition.hiddenFrom);
    return transition;
  };

  useEffect(() => {
    if (isPresent) return;
    clearTimeout(timer.current);
    // Only the visual exit remains. The session effect releases input and
    // native resources immediately so a fast reopen has a single owner.
    const exit = setTimeout(() => safeToRemove?.(), (exitSeconds * 1000) + 60);
    return () => clearTimeout(exit);
  }, [isPresent, safeToRemove]);

  useEffect(() => {
    if (!isPresent) return;
    let disposed = false;
    const id = crypto.randomUUID();
    let unlisten: (() => void) | undefined;
    const gate = actionGate(id);
    const caller = isTauri() ? getCurrentWindow().label : 'browser';
    const start = async () => {
      let supported = false;
      if (isTauri()) {
        unlisten = await listen<MenuMessage>('model-menu:action', event => {
          if (gate(event.payload)) dispatchRef.current(event.payload.action, event.payload.caller);
        });
        if (disposed) { unlisten(); return; }
        // StrictMode and fast reopen may overlap async startup. Finish the
        // previous begin before starting a newer session for this document.
        supported = await beginMenuSession(() => disposed ? Promise.resolve(false) : invoke<boolean>('model_menu_begin', { session: id }));
      }
      if (disposed) { if (supported) await invoke('model_menu_end', { session: id }); unlisten?.(); return; }
      const nextSession: Session = { id, native: supported, caller, sequence: { current: 0 } };
      sessionRef.current = nextSession;
      setSession(nextSession);
      if (anchor.current) {
        const initial = createCascadeState<MenuPanel, Anchor>(order, {
          rect: rectOf(anchor.current),
          caller,
          keyboard: document.activeElement === anchor.current.querySelector('button'),
          focusToken: id,
        });
        cascadeRef.current = initial;
        setCascade(initial);
      }
    };
    void start().catch(error => {
      console.error('Model menu owner readiness:', error);
      if (!disposed) {
        const fallbackSession: Session = { id, native: false, caller, sequence: { current: 0 } };
        sessionRef.current = fallbackSession;
        setSession(fallbackSession);
        if (anchor.current) {
          const initial = createCascadeState<MenuPanel, Anchor>(order, {
            rect: rectOf(anchor.current),
            caller,
            keyboard: false,
          });
          cascadeRef.current = initial;
          setCascade(initial);
        }
      }
    });
    const outside = (event: MouseEvent) => {
      const target = event.target as Element;
      if (!anchor.current?.contains(target) && !target.closest?.('[data-model-submenu]')) closeRef.current();
    };
    const dismiss = () => closeRef.current();
    const visibility = () => { if (document.hidden) dismiss(); };
    const blur = () => { if (!isTauri()) dismiss(); };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !(event.target as Element).closest?.('[data-model-submenu]')) {
        event.preventDefault(); event.stopPropagation();
        dispatchRef.current({ type: 'back', panel: 'model', keyboard: true }, caller);
      }
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('blur', blur);
    window.addEventListener('keydown', keyboard);
    window.addEventListener('resize', dismiss);
    window.addEventListener('pagehide', dismiss);
    window.addEventListener('popstate', dismiss);
    window.addEventListener('hashchange', dismiss);
    return () => {
      disposed = true; clearTimeout(timer.current); unlisten?.();
      document.removeEventListener('mousedown', outside); document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('blur', blur); window.removeEventListener('resize', dismiss);
      window.removeEventListener('keydown', keyboard);
      window.removeEventListener('pagehide', dismiss); window.removeEventListener('popstate', dismiss); window.removeEventListener('hashchange', dismiss);
      if (isTauri()) void invoke('model_menu_end', { session: id }).catch(console.error);
    };
  }, [anchor, isPresent]);

  const focusTrigger = (panel: MenuPanel) => {
    const parent = getCascadeParent(order, panel);
    if (!parent) return;
    const current = sessionRef.current;
    if (nativeRef.current[parent] && current) {
      void invoke('model_menu_focus', { session: current.id, panel: parent, trigger: panel }).catch(console.error);
    } else {
      requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-menu-session="${current?.id}"][data-model-submenu="${parent}"] [data-menu-trigger="${panel}"]`)?.focus());
    }
  };

  const dispatch = (action: MenuAction, caller: string) => {
    if (!isPresent) return;
    // Only a deliberate hover over a different row trims the branch. Crossing
    // a window boundary (including a slow native show) is never a dismissal.
    cancelGrace();
    if (action.type === 'enter' || action.type === 'leave') return;
    if (action.type === 'open' && action.dialog) {
      if (!isCascadePanelOpen(cascadeRef.current, 'instructions') || terminalTaken.current) return;
      terminalTaken.current = true;
      const current = sessionRef.current;
      if (current?.native) void invoke('model_menu_focus_owner', { session: current.id }).catch(console.error);
      callbackRef.current(action);
      return;
    }
    if (action.type === 'open' && action.anchor && action.panel !== 'model') {
      const next: Anchor = { rect: action.anchor, caller, keyboard: !!action.keyboard, focusToken: action.keyboard ? crypto.randomUUID() : undefined };
      commitTransition(openCascadePanel(cascadeRef.current, action.panel, next, sameAnchor));
      return;
    }
    if (action.type === 'trim') {
      if (isCascadePanelOpen(cascadeRef.current, 'instructions')) {
        timer.current = setTimeout(() => commitTransition(collapseCascadeToRoot(cascadeRef.current)), 800);
      }
      return;
    }
    if (action.type === 'back') {
      const deepest = getDeepestCascadePanel(cascadeRef.current) ?? 'model';
      if (deepest === 'model') {
        const current = sessionRef.current;
        if (current?.native) void invoke('model_menu_focus_owner', { session: current.id }).catch(console.error);
        closeRef.current();
        anchor.current?.querySelector('button')?.focus();
      } else {
        commitTransition(stepCascadeBack(cascadeRef.current));
        focusTrigger(deepest);
      }
      return;
    }
    // Rust uses a scoped back/model message for owner deactivation/geometry.
    if (action.type === 'model' && action.id === undefined) { closeRef.current(); return; }
    if (terminalTaken.current) return;
    terminalTaken.current = true;
    callbackRef.current(action);
  };
  useLayoutEffect(() => { dispatchRef.current = dispatch; });

  const activeDepth = getCascadeDepth(cascade);
  const currentSnapshot = {
    ...snapshot,
    instructionsOpen: isCascadePanelOpen(cascade, 'instructions'),
    viewOpen: isCascadePanelOpen(cascade, 'view'),
  };

  // Reserve space for both descendants so View never folds back over Model.
  // Windows delegates off-frame placement to the original native host.
  const root = cascade.entries[0]?.value.rect;
  const alignRight = align === 'right' || (!align && placement === 'top');
  const left = root ? (alignRight ? root.right - panelWidths.model : root.left) : 0;
  const needed = panelWidths.instructions + panelWidths.view + 8;
  const layout: Layout = session?.native || window.innerWidth - 8 - Math.max(8, left) - panelWidths.model >= needed
    ? 'right' : left - 8 >= needed ? 'left' : 'compact';
  // Keep the last visible geometry mounted during exit, but remove hit testing
  // immediately. This also animates a single Back or a hover collapse.
  return <AnimatePresence>{isPresent && session && cascade.entries.map(({ panel, value }, index) => <HostedPanel
    key={panel}
    panel={panel}
    layout={layout}
    root={root}
    anchor={value}
    activeDepth={activeDepth}
    isStillOpen={() => isCascadePanelOpen(cascadeRef.current, panel)}
    active={layout !== 'compact' || index === activeDepth - 1}
    session={session}
    snapshot={currentSnapshot}
    placement={placement}
    alignRight={alignRight}
    forceNative={panel === 'view' ? !!native.instructions : panel === 'instructions' ? !!native.model : false}
    onFailure={error => {
      // A newer branch transition already invalidated this pending show.
      if (/superseded/.test(String(error))) return;
      const current = sessionRef.current;
      if (current?.native) void invoke('model_menu_end', { session: current.id }).catch(console.error);
      if (/stale|closed/.test(String(error))) { closeRef.current(); return; }
      if (current) {
        const fallback = { ...current, native: false };
        sessionRef.current = fallback;
        setSession(fallback);
      }
      nativeRef.current = {};
      setNative({});
      commitTransition(collapseCascadeToRoot(cascadeRef.current));
    }}
    onMode={(kind, isNative) => {
      if (!isCascadePanelOpen(cascadeRef.current, kind)) return;
      setNative(previous => {
        if (previous[kind] === isNative) return previous;
        const next = { ...previous, [kind]: isNative };
        nativeRef.current = next;
        return next;
      });
    }}
    onAction={(action, caller) => dispatchRef.current(action, caller)} />)}</AnimatePresence>;
}
