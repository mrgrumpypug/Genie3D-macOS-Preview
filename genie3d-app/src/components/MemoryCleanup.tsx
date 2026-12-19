import { useEffect, useRef, useState, type ReactNode } from 'react';

export function MemoryCleanup({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape);
    return () => { window.removeEventListener('pointerdown', outside); window.removeEventListener('keydown', escape); };
  }, [open]);
  const clean = async () => {
    setBusy(true); setMessage('Releasing idle models…');
    try {
      const response = await fetch('http://127.0.0.1:8765/memory/clean', { method: 'POST' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || 'Memory cleanup failed.');
      setMessage(`Idle models released. Genie backend RAM reduced by ${(data.released_bytes / 1024 ** 2).toFixed(0)} MB. Memory may grow again when used.`);
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  return <div ref={root} style={{ position: 'relative', display: 'flex' }}>
    <button type="button" aria-label="RAM memory options" aria-expanded={open} onClick={() => setOpen(!open)}
      style={{ border: 0, padding: 0, background: 'none', cursor: 'pointer' }}>{children}</button>
    {open && <div role="dialog" aria-label="Memory cleanup" style={{ position: 'absolute', bottom: 25, right: 0, width: 290, padding: 16, background: 'var(--popup-glass-background)', backdropFilter: 'var(--popup-glass-filter)', WebkitBackdropFilter: 'var(--popup-glass-filter)', border: '1px solid var(--border)', borderRadius: 10, boxShadow: '0 8px 30px #0008', fontSize: 12 }}>
      <strong>Genie memory</strong>
      <p>Release idle AI models and unused backend RAM. Your project and undo history stay open. Other apps are unaffected.</p>
      <button type="button" className="btn-primary" disabled={busy} onClick={clean}>{busy ? 'Cleaning…' : 'Clean unused RAM'}</button>
      <p role="status" style={{ marginBottom: 0 }}>{message || 'Models reload when needed. The RAM meter shows total system usage.'}</p>
    </div>}
  </div>;
}
