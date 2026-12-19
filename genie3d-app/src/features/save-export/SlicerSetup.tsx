import { useEffect, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { useProjectStore, type SlicerInfo } from '../../store/useProjectStore';
import './slicerSetup.css';

export function SlicerSetup({ slicer, busy }: {
  slicer: Pick<SlicerInfo, 'id' | 'name' | 'installed' | 'path'>;
  busy: boolean;
}) {
  const scanning = useProjectStore(s => s.isDetectingSlicers);
  const refresh = useProjectStore(s => s.refreshSlicers);
  const browse = useProjectStore(s => s.browseSlicer);
  const error = useProjectStore(s => s.slicerError);
  const [waiting, setWaiting] = useState(false);
  const [linkError, setLinkError] = useState('');
  const ready = slicer.installed && slicer.path;
  const disabled = busy || scanning;

  useEffect(() => {
    if (!waiting || ready || busy) return;
    const check = () => void refresh();
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, [waiting, ready, busy, refresh]);

  async function download() {
    setLinkError('');
    setWaiting(true);
    try {
      await invoke('open_slicer_download', { slicerId: slicer.id });
    } catch (reason) {
      setWaiting(false);
      setLinkError(String(reason));
    }
  }

  if (!isTauri()) return null;
  return <div className="slicer-setup">
    <p role="status">{scanning ? 'Checking installed slicers…' : ready ||
      (waiting ? 'Finish installing, then return to Genie or choose Rescan. For a portable copy, choose its extracted folder.'
        : `${slicer.name} wasn’t found. Choose its installation folder or download it.`)}</p>
    <div className="slicer-setup-actions">
      <button type="button" disabled={disabled} onClick={() => void browse(slicer.id, true)}>Choose folder…</button>
      <button type="button" disabled={disabled} onClick={() => void browse(slicer.id)}>Browse .exe…</button>
      <button type="button" disabled={disabled} onClick={() => void refresh()}>Rescan</button>
      {!ready && !scanning && <button type="button" className="slicer-download" disabled={busy}
        title="Open the official download page in your browser" onClick={() => void download()}>
        Download {slicer.name} <span aria-hidden="true">↗</span>
      </button>}
    </div>
    {(linkError || error) && <p role="alert">{linkError || error}</p>}
  </div>;
}
