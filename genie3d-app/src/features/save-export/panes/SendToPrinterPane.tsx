import { useEffect, useRef, useState } from 'react';
import { useProjectStore } from '../../../store/useProjectStore';
import { getSlicerBranding } from '../slicerBranding';
import { SlicerSetup } from '../SlicerSetup';
import { FeedbackDialog } from '../../feedback/FeedbackDialog';
import { preparePrinterCopy, printerRoutes, type PrinterRoute } from '../printerHandoff';
import './sendToPrinter.css';

const [bambu, creality, orca, prusa] = printerRoutes;

export function SendToPrinterPane({ onClose }: { onClose: () => void }) {
  const { slicers, selectedSlicerId, isDetectingSlicers, refreshSlicers, isExporting, setHubNav } = useProjectStore();
  const [route, select] = useState<PrinterRoute>(() => printerRoutes.find(r => r.id === selectedSlicerId) ?? bambu);
  const [busy, setBusy] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const target = slicers.find(s => s.id === route.id);
  const ready = target?.installed && target.path;
  const other = route.label === 'Other' ? route : slicers.some(s => s.id === prusa.id && s.installed) ? prusa : orca;

  useEffect(() => {
    void refreshSlicers();
    return () => request.current?.abort();
  }, [refreshSlicers]);

  function choose(next: PrinterRoute) {
    select(next);
    setError('');
    setPath('');
  }

  async function prepare() {
    if (busy || !ready || isExporting) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    setPath('');
    try {
      const file = await preparePrinterCopy(route, controller.signal);
      if (file) setPath(file);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      request.current = null;
      setBusy(false);
    }
  }

  return <section className="save-export-pane printer-pane">
    <header>
      <h2>Send to Printer</h2>
      <p>Open the current model in a slicer. Choose your printer and material, check the size, then slice and send there.</p>
    </header>
    <div role="group" aria-label="Printer brand" className="printer-brands">
      {[bambu, creality, other].map(item => (
        <button key={item.label} type="button" disabled={busy} aria-pressed={route.label === item.label}
          onClick={() => choose(item)}>
          {item.label === 'Other' ? (
            <svg aria-hidden="true" width="26" height="26" viewBox="0 0 26 26" fill="none"
              stroke="#60A5FA" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 22V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v17M2 23h22" />
              <path d="M3 10h7m6 0h7M10 7.5h6v5l-3 2.5-3-2.5z" />
              <path d="M8.5 18h9l2 3h-13z" />
            </svg>
          ) : getSlicerBranding(item.id).renderLogo(26)}
          {item.label}
        </button>
      ))}
    </div>
    {route.label === 'Other' && <div className="printer-options">
      <select aria-label="Slicer" disabled={busy} value={route.id}
        onChange={event => choose(event.target.value === prusa.id ? prusa : orca)}>
        <option value={orca.id}>OrcaSlicer</option>
        <option value={prusa.id}>PrusaSlicer</option>
      </select>
      <button type="button" disabled={busy} onClick={() => setHubNav('stl')}>Export STL for another app</button>
    </div>}
    <div className="printer-target">
      <strong>{target?.name ?? 'Slicer'}</strong>
      <span>{route.format.toUpperCase()} · mm</span>
      {target && <SlicerSetup key={target.id} slicer={target} busy={busy || isExporting} />}
    </div>
    {error && <div role="alert">{error}</div>}
    {path && <div role="status">Launch requested for {target?.name}. Confirm the model there before sending.<p>{path}</p></div>}
    {(path || error) && <button type="button" onClick={() => setReporting(true)}>Report print result…</button>}
    {reporting && <FeedbackDialog initial="Print result" onClose={() => setReporting(false)} />}
    <footer>
      <p>Genie saves a separate print copy. No print starts automatically.</p>
      <div className="save-export-actions">
        <button type="button" onClick={busy ? () => request.current?.abort() : onClose}>{busy ? 'Cancel' : 'Close'}</button>
        <button className="save-export-primary" type="button" disabled={busy || isExporting || isDetectingSlicers || !ready}
          onClick={() => void prepare()}>{busy ? 'Preparing…' : `Open in ${target?.name ?? 'slicer'}`}</button>
      </div>
    </footer>
  </section>;
}
