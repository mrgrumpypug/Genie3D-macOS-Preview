import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getVersion } from '@tauri-apps/api/app';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { buildReport, questions, reportKinds, type ReportKind } from './report';
import './feedback.css';

async function saveReport(text: string) {
  const name = 'Genie3D-feedback';
  if (isTauri()) {
    const path = await invoke<string | null>('pick_save_path', {
      defaultName: name, extension: 'txt', filterName: 'Text file', defaultFolder: null,
    });
    if (!path) return 'Save cancelled.';
    await invoke('atomic_write_file', { path, data: Array.from(new TextEncoder().encode(text)) });
    return 'Saved to your computer.';
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  link.download = name + '.txt';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  return 'Download requested.';
}

export function FeedbackDialog({ onClose, initial = 'Bug report' }: { onClose: () => void; initial?: ReportKind }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [kind, setKind] = useState(initial);
  const [drafts, setDrafts] = useState<Partial<Record<ReportKind, Record<string, string>>>>({});
  const [includeVersion, setIncludeVersion] = useState(false);
  const [review, setReview] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const answers = drafts[kind] ?? {};
  const valid = !!buildReport(kind, answers);

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);

  async function act(action: 'review' | 'copy' | 'save') {
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      if (action === 'review') {
        setReview(buildReport(kind, answers, includeVersion ? await getVersion() : undefined));
      } else if (action === 'copy') {
        await navigator.clipboard.writeText(review);
        setNotice('Copied to clipboard.');
      } else {
        setNotice(await saveReport(review));
      }
    } catch {
      setNotice(action === 'review' ? 'Cannot read the app version. Uncheck it to continue.'
        : action === 'save' ? 'Could not save. Try another location or copy the text.'
        : 'Clipboard unavailable. Select the text to copy it manually.');
    } finally { setBusy(false); }
  }

  return createPortal(<dialog ref={dialog} className="genie-feedback" aria-label="Feedback"
    onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}
    onKeyDown={e => { e.stopPropagation(); if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') e.preventDefault(); }}>
    <header>
      <h2>{review ? 'Review your report' : 'Feedback'}</h2>
      <button type="button" aria-label="Close feedback" disabled={busy} onClick={onClose}>×</button>
    </header>
    <p>{review ? 'Only this text will be copied or saved. Share it yourself when ready.'
      : 'Prepare a report on this device. Genie won’t send it anywhere.'}</p>
    {review ? <pre tabIndex={0}>{review}</pre> : <>
      <div className="feedback-kinds" role="group" aria-label="Report type">
        {reportKinds.map(item => <button key={item} type="button" aria-pressed={kind === item} disabled={busy}
          onClick={() => {
            if (item !== kind) setIncludeVersion(false);
            setKind(item);
            setNotice('');
          }}>{item}</button>)}
      </div>
      <div className="feedback-questions" key={kind}>
        {questions[kind].map(({label, options, optional, hint}) => {
          const props = {
            'aria-label': label, required: !optional, value: answers[label] ?? '', disabled: busy,
            onChange: (event: React.ChangeEvent<HTMLTextAreaElement | HTMLSelectElement>) =>
              setDrafts({ ...drafts, [kind]: { ...answers, [label]: event.target.value } }),
          };
          return <label key={label} className={options && kind === 'Print result' ? '' : 'wide'}>
            {label} {optional && <small>Optional</small>}
            {options ? <select {...props}><option value="">Choose…</option>
              {options.map(option => <option key={option}>{option}</option>)}</select>
              : <textarea {...props} rows={optional ? 2 : 3} maxLength={2000} placeholder={hint} spellCheck={false} />}
          </label>;
        })}
      </div>
      {isTauri() && <label className="feedback-version">
        <input type="checkbox" checked={includeVersion} disabled={busy}
          onChange={e => { setIncludeVersion(e.target.checked); setNotice(''); }} />
        Include Genie version in this report
      </label>}
    </>}
    <p role="status">{notice || 'Leave out names, file paths, passwords and printer addresses.'}</p>
    <footer>
      {review ? <>
        <button type="button" disabled={busy} onClick={() => { setReview(''); setNotice(''); }}>Edit</button>
        <button type="button" disabled={busy} onClick={() => void act('copy')}>Copy text</button>
        <button type="button" disabled={busy} onClick={() => void act('save')}>Save as .txt</button>
      </> : <>
        <button type="button" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="button" disabled={busy || !valid} onClick={() => void act('review')}>Review report</button>
      </>}
    </footer>
  </dialog>, document.body);
}
