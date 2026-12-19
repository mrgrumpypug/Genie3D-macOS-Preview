import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { readInstructions, saveInstructions } from './referenceInstructions';
import './referenceInstructions.css';

const examples = [
  ['Material', 'Use matte, unpainted clay with a subtle surface texture.'],
  ['Shape', 'Keep the silhouette simple with softly rounded edges.'],
  ['Framing', 'Show the entire object with extra space around the edges.'],
];

export function ReferenceInstructionsDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(readInstructions);
  const [error, setError] = useState(false);
  const updateText = (text: string) => setDraft(previous => ({
    text, enabled: !previous.text.trim() || previous.enabled,
  }));
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    field.current?.focus();
    return () => element.close();
  }, []);

  const save = () => {
    try { saveInstructions(draft); }
    catch { setError(true); return; }
    onClose();
  };
  return createPortal(
    <dialog ref={dialog} data-model-dialog className="reference-instructions" aria-labelledby="guidance-title"
      onCancel={event => { event.preventDefault(); onClose(); }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); save(); }
      }}>
      <header>
        <h2 id="guidance-title">Custom instructions</h2>
        <button type="button" aria-label="Close without saving" onClick={onClose}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M6 18 18 6" />
          </svg>
        </button>
      </header>
      <p>Save preferences on this device for new reference images and re-rolls. Uploaded photos stay unchanged.</p>
      <label htmlFor="reference-guidance">How should your images look?</label>
      <textarea id="reference-guidance" ref={field} rows={5} value={draft.text}
        placeholder="For example, use a smooth ceramic finish and soft studio lighting."
        onChange={event => updateText(event.target.value)} />
      <div className="guidance-examples">
        {examples.map(([label, example]) => <button key={label} type="button" title={example}
          disabled={draft.text.includes(example)} onClick={() => {
            updateText([draft.text.trimEnd(), example].filter(Boolean).join('\n'));
            field.current?.focus();
          }}>+ {label}</button>)}
      </div>
      <label className="guidance-toggle">
        Use these instructions
        <input type="checkbox" role="switch" checked={!!draft.text.trim() && draft.enabled} disabled={!draft.text.trim()}
          onChange={event => setDraft({ ...draft, enabled: event.target.checked })} />
      </label>
      {error && <p role="alert">Couldn’t save on this device. Your edits are still here.</p>}
      <footer>
        <button type="button" disabled={!draft.text} onClick={() => { updateText(''); field.current?.focus(); }}>Clear</button>
        <button type="button" onClick={onClose}>Cancel</button>
        <button type="button" onClick={save}>Save</button>
      </footer>
    </dialog>, document.body);
}
