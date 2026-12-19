import { navigationKey } from './core';

/** One owner, one action per pointer/mouse sequence; cancel the rest of Chromium's auxiliary sequence. */
export function installDocumentShortcuts(target: Window, options: {
  history: boolean; dock: boolean; go: (direction: -1 | 1) => void; reopen: () => void;
  leaveExpanded?: () => boolean;
}) {
  let lastMouse = -Infinity;
  const pressed = new Set<number>();
  const handled = new Set<number>();
  let exitKey: string | null = null;
  const consume = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation(); };
  const key = (event: KeyboardEvent) => {
    if (event.key === exitKey) { consume(event); return; }
    if (options.dock && event.key === 'Escape' && !event.repeat && options.leaveExpanded?.()) {
      exitKey = event.key; consume(event); return;
    }
    const element = event.target instanceof Element ? event.target : null;
    const editing = Boolean(element?.closest('input,textarea,select,[contenteditable="true"],[role="textbox"]'));
    const direction = navigationKey(event);
    if (direction) {
      // Some mouse drivers emit both auxiliary mouse input and a browser key.
      if (performance.now() - lastMouse <= 250) {
        if (options.history || (options.dock && direction === -1)) consume(event);
        return;
      }
      if (options.dock && direction === -1 && !event.repeat && (!editing || event.key === 'BrowserBack') && options.leaveExpanded?.()) {
        exitKey = event.key; consume(event); return;
      }
      if (!options.history) return;
      consume(event); // Even in inputs, never hand this chord to native WebView history.
      if (!editing && !event.repeat && performance.now() - lastMouse > 250) options.go(direction);
    } else if (options.dock && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === 't' && !editing) {
      consume(event); if (!event.repeat) options.reopen();
    }
  };
  const keyUp = (event: KeyboardEvent) => {
    if (event.key === exitKey) { consume(event); exitKey = null; }
  };
  const mouse = (event: MouseEvent) => {
    if (event.button !== 3 && event.button !== 4) return;
    if (event.type === 'pointerdown' || event.type === 'mousedown') {
      if (event.type === 'mousedown' && pressed.has(event.button)) { consume(event); return; }
      handled.delete(event.button);
      const exited = event.button === 3 && options.dock && options.leaveExpanded?.();
      if (!exited && !options.history) return;
      pressed.add(event.button); handled.add(event.button); lastMouse = performance.now();
      consume(event);
      if (!exited) options.go(event.button === 3 ? -1 : 1);
    } else if (handled.has(event.button)) {
      // The dock is already restored here, but the remaining native sequence
      // still belongs to the press that dismissed it, even with history off.
      consume(event);
      if (event.type === 'pointerup' || event.type === 'mouseup') pressed.delete(event.button);
    }
  };
  const events = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'auxclick', 'click'] as const;
  const reset = () => { exitKey = null; pressed.clear(); handled.clear(); lastMouse = -Infinity; };
  target.addEventListener('blur', reset);
  target.addEventListener('keydown', key, true);
  target.addEventListener('keyup', keyUp, true);
  events.forEach(name => target.addEventListener(name, mouse as EventListener, { capture: true, passive: false }));
  return () => {
    target.removeEventListener('blur', reset);
    target.removeEventListener('keydown', key, true);
    target.removeEventListener('keyup', keyUp, true);
    events.forEach(name => target.removeEventListener(name, mouse as EventListener, true));
  };
}
