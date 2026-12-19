import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { validAutoBatchIterations } from './autoBatchIterations';
import './batchPromptEditor.css';
import { useBatchPopupBounds } from './useBatchPopupBounds';

export function BatchIterationsDialog({ value, onChange, onClose, onProceed }: {
  value: string;
  onChange: (value: string) => void;
  onClose: () => void;
  onProceed: (count: number) => void;
}) {
  const popupBounds = useBatchPopupBounds();
  const panel = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const hintId = useId();
  const errorId = useId();
  const count = validAutoBatchIterations(value);
  const invalid = value.length > 0 && count === null;
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input.current?.focus();
    input.current?.select();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);

  return createPortal(<div className="batch-prompt-layer" style={popupBounds}
    onPointerDown={event => { if (event.target === event.currentTarget) onClose(); }}
    onContextMenu={event => event.stopPropagation()} onPaste={event => event.stopPropagation()}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); onClose(); return; }
      if (event.key !== 'Tab') return;
      const nodes = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input') ?? []);
      const first = nodes[0], last = nodes[nodes.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }}>
    <form ref={panel} className="popup-glass-surface batch-prompt-dialog batch-iterations-dialog" role="dialog"
      aria-modal="true" aria-labelledby={titleId} aria-describedby={hintId} noValidate
      onSubmit={event => { event.preventDefault(); if (count !== null) onProceed(count); }}>
      <header className="batch-prompt-header">
        <h2 id={titleId}>How many variations?</h2>
        <button type="button" className="batch-prompt-close" aria-label="Close variation count" onClick={onClose}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m6 6 12 12M6 18 18 6" /></svg>
        </button>
      </header>
      <p id={hintId} className="batch-iterations-description">Choose how many variations of your idea you want to create. You can review and change this later.</p>
      <input ref={input} id={`${titleId}-input`} className="batch-iterations-input" type="text" inputMode="numeric"
        autoComplete="off" aria-label="Number of variations" placeholder="Enter a number" value={value} aria-invalid={invalid}
        aria-describedby={invalid ? errorId : hintId} onChange={event => onChange(event.target.value)} />
      <p id={errorId} className="batch-iterations-hint batch-iterations-error" aria-live="polite">
        {invalid ? 'Enter a whole number from 1 to 10,000.' : ''}
      </p>
      <footer className="batch-prompt-footer batch-iterations-footer">
        <button type="submit" className="batch-prompt-proceed liquid-glass-btn-primary" aria-label="Create prompt variations" disabled={count === null}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14M12 5l7 7-7 7" /></svg>
        </button>
      </footer>
    </form>
  </div>, document.body);
}
