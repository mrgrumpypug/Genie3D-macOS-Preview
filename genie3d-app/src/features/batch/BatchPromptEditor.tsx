import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import './batchPromptEditor.css';
import { useBatchPopupBounds } from './useBatchPopupBounds';
import { useProjectNavigationGuard } from '../../store/useProjectExplorer';

export function BatchPromptEditor({ prompts, onChange, onClose, onProceed, toolbar, notice, rowActions, title, generationSettings, busy = false }: {
  prompts: string[];
  onChange: (prompts: string[]) => void;
  onClose: () => void;
  onProceed: (prompts: string[]) => void | Promise<void>;
  generationSettings?: ReactNode;
  toolbar?: ReactNode;
  notice?: ReactNode;
  rowActions?: (index: number) => ReactNode;
  busy?: boolean;
  title?: ReactNode;
}) {
  const popupBounds = useBatchPopupBounds();
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [editing, setEditing] = useState<{ index: number; value: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const submittingRef = useRef(false);
  useProjectNavigationGuard(async () => {
    if (submittingRef.current) throw new Error('Wait for the batch to be added to the queue.');
  }, submitting ? 'Wait for the batch to be added to the queue.' : '', submitting);
  const editingIndex = editing?.index;
  const readyPrompts = prompts.map((prompt, index) => editing?.index === index ? editing.value : prompt).map(prompt => prompt.trim()).filter(Boolean);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel.current?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);

  useEffect(() => {
    if (editingIndex === undefined) return;
    input.current?.focus();
    input.current?.select();
  }, [editingIndex]);

  const finishEdit = (save: boolean, restoreFocus = false) => {
    if (!editing) return;
    if (save) onChange(prompts.map((prompt, index) => index === editing.index ? editing.value.trim() : prompt));
    const index = editing.index;
    setEditing(null);
    if (restoreFocus) requestAnimationFrame(() => panel.current?.querySelector<HTMLButtonElement>(`[data-prompt-index="${index}"]`)?.focus());
  };
  const close = () => { if (!submittingRef.current) { finishEdit(true); onClose(); } };
  const proceed = async () => {
    if (busy || submittingRef.current || !readyPrompts.length) return;
    submittingRef.current = true; setSubmitting(true); setSubmitError('');
    finishEdit(true);
    try { await onProceed(readyPrompts); }
    catch (reason) { setSubmitError(reason instanceof Error ? reason.message : String(reason)); }
    finally { submittingRef.current = false; setSubmitting(false); }
  };

  return createPortal(
    <div className="batch-prompt-layer" style={popupBounds} onPointerDown={event => {
      if (event.target === event.currentTarget) close();
    }} onContextMenu={event => event.stopPropagation()} onPaste={event => event.stopPropagation()} onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); close(); return; }
      if (event.key !== 'Tab') return;
      const nodes = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled), textarea:not(:disabled), select:not(:disabled), input:not(:disabled)') || []).filter(node => node.getClientRects().length > 0);
      const first = nodes[0], last = nodes[nodes.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) {
        event.preventDefault(); last?.focus();
      } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panel.current)) {
        event.preventDefault(); first?.focus();
      }
    }}>
      <div ref={panel} className={`popup-glass-surface batch-prompt-dialog${busy ? ' is-loading' : ''}`} role="dialog" aria-modal="true" aria-label="Customize each prompt" aria-busy={busy || submitting} tabIndex={-1}>
        <header className="batch-prompt-header">
          <h2 aria-live="polite">{title ?? 'Customize each prompt'}</h2>
          <span inert={submitting}>{toolbar}</span>
          <button type="button" className="batch-prompt-close" aria-label="Close custom prompts" disabled={submitting} onClick={close}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m6 6 12 12M6 18 18 6" /></svg>
          </button>
        </header>
        {notice}
        {submitError && <p role="alert" className="batch-auto-message batch-iterations-error">{submitError}</p>}
        <ol className="batch-prompt-list" aria-label="Batch prompts" inert={submitting}>
          {prompts.map((prompt, index) => <li key={index} className={rowActions ? 'batch-auto-row' : undefined}>
            {editing?.index === index ? <div className="batch-prompt-row batch-prompt-row-editing">
              <span className="batch-prompt-number" aria-hidden="true">{index + 1}</span>
              <textarea ref={input} aria-label={`Prompt ${index + 1}`} value={editing.value} rows={Math.min(6, Math.max(2, editing.value.split('\n').length))}
                onChange={event => setEditing({ index, value: event.target.value })}
                onBlur={() => finishEdit(true)}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === 'Escape' || (event.key === 'Enter' && !event.shiftKey)) {
                    event.preventDefault(); event.stopPropagation(); finishEdit(event.key === 'Enter', true);
                  }
                }} />
            </div> : <button type="button" className="batch-prompt-row" data-prompt-index={index} aria-label={`Edit prompt ${index + 1}`} onClick={() => setEditing({ index, value: prompt })}>
              <span className="batch-prompt-number" aria-hidden="true">{index + 1}</span>
              <span className={`batch-prompt-text${prompt ? '' : ' batch-prompt-placeholder'}`}>{prompt || 'Write a prompt'}</span>
              <svg className="batch-prompt-pen" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="m14 5 5 5M4 20l5-1L21 7a2 2 0 0 0-5-5L4 14Z" />
              </svg>
            </button>}
            {rowActions?.(index)}
          </li>)}
        </ol>
        {!busy && generationSettings && <div className="batch-generation-options" inert={submitting}>{generationSettings}</div>}
        <footer className="batch-prompt-footer">
          <button type="button" className="batch-prompt-add" disabled={busy || submitting} onClick={() => {
            onChange([...prompts, '']);
            setEditing({ index: prompts.length, value: '' });
          }}><span aria-hidden="true">+</span> Add prompt</button>
          <button type="button" className="batch-prompt-proceed batch-prompt-enqueue liquid-glass-btn-primary" aria-label="Add to queue" disabled={busy || submitting || !readyPrompts.length}
            data-tooltip={`${readyPrompts.length} concepts`} data-tooltip-align="right"
            onClick={() => void proceed()}>
            <span>{submitting ? 'Adding…' : 'Add to queue'}</span>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 12h14M12 5l7 7-7 7" />
            </svg>
          </button>
        </footer>
      </div>
    </div>, document.body,
  );
}
