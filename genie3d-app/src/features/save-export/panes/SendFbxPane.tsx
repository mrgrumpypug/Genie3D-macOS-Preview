import { useEffect, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { useProjectStore, type ExportResult } from '../../../store/useProjectStore';
import { CreativeTargetIcon } from './CreativeTargetIcon';
import './sendFbx.css';

const groups = [
  { title: '3D & animation', targets: [
    ['blender', 'Blender', 'Opens a new, empty scene and imports the FBX.'],
    ['maya', 'Maya', 'Starts Maya with the Autodesk FBX plug-in.'],
    ['max', '3ds Max', 'Starts 3ds Max with the FBX importer.'],
    ['houdini', 'Houdini', 'Imports the FBX into a new Houdini session.'],
    ['cinema', 'Cinema 4D', 'Opens the FBX in Cinema 4D. Confirm the import settings there.'],
  ] },
  { title: 'Game projects', targets: [
    ['unreal', 'Unreal Engine', 'Choose the folder with your .uproject file. Check Content/Genie3D and confirm import, or import manually if monitoring is off.'],
    ['unity', 'Unity', 'Choose the project containing Assets and ProjectSettings. Refresh Unity to import from Assets/Genie3D.'],
    ['godot', 'Godot', 'Choose the folder with project.godot. Godot 4.3+ can import FBX from res://Genie3D.'],
    ['folder', 'Other folder', 'Copy the FBX to any asset folder for another tool or pipeline.'],
  ] },
] as const;
const targets = groups.flatMap(group => [...group.targets]);
type Id = typeof targets[number][0];
type Paths = Partial<Record<Id, string>>;
const preference = 'genie3d:creative_target';
function preferred(): Id | undefined {
  try { return targets.find(([id]) => id === localStorage.getItem(preference))?.[0]; }
  catch { return undefined; }
}

export function SendFbxPane({ meshBlobSupplier, saved }: {
  meshBlobSupplier?: () => Promise<Blob>;
  saved: ExportResult | null;
}) {
  const { closeHub, exportUnits, setExportOption, runExport, isExporting, cancelExport,
    exportStatusLabel, projectName, exportFilename } = useProjectStore();
  const desktop = isTauri() && /Windows/i.test(navigator.userAgent);
  const [paths, setPaths] = useState<Paths>({});
  const [selected, select] = useState<Id>(() => preferred() ?? 'blender');
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState('');
  // Pin the exact result shown on the success screen, even during a background export.
  const [savedFile] = useState(saved);
  const details = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const [, name, hint] = targets.find(([id]) => id === selected)!;
  const application = groups[0].targets.some(([id]) => id === selected);
  const destination = paths[selected];
  const busy = !!pending || isExporting;
  const source = savedFile?.filename ?? (exportFilename || projectName || 'model').replace(/\.[^.]+$/, '') + '.fbx';

  async function scan() {
    setPending('Checking destinations…');
    setError('');
    setReceipt('');
    try {
      const found = Object.fromEntries(await invoke<[Id, string][]>('creative_destinations'));
      setPaths(found);
      select(current => preferred() ?? (found[current] ? current : targets.find(([id]) => found[id])?.[0] ?? current));
    } catch (e) { setError(String(e)); }
    finally { setPending(''); }
  }

  useEffect(() => {
    mounted.current = true;
    if (desktop) void scan();
    return () => { mounted.current = false; };
  }, [desktop]);

  async function browse() {
    setPending('Choosing destination…');
    setError('');
    setReceipt('');
    try {
      const path = await invoke<string | null>('choose_creative_destination', { target: selected });
      if (path) setPaths(current => ({ ...current, [selected]: path }));
    } catch (e) { setError(String(e)); }
    finally { setPending(''); }
  }

  async function send() {
    if (!desktop || busy || !destination) return;
    setError('');
    setReceipt('');
    setPending('Preparing FBX…');
    const before = useProjectStore.getState();
    try {
      const file = savedFile ?? await runExport('fbx', meshBlobSupplier, exportUnits, true);
      const now = useProjectStore.getState();
      if (!mounted.current || !now.isHubOpen || now.hubNav !== before.hubNav) return;
      if (!file) { setError(now.exportError || ''); return; }
      if (file.format !== 'FBX' || file !== now.exportResult || before.documentSessionId !== now.documentSessionId
        || before.activeMeshId !== now.activeMeshId || before.currentRevision !== now.currentRevision) {
        throw new Error('The active model or export changed. Send again from the current model.');
      }
      setPending(application ? 'Launching…' : 'Copying…');
      const path = await invoke<string>('send_creative_asset', { target: selected, destination, filePath: file.path });
      try { localStorage.setItem(preference, selected); } catch { /* Optional preference */ }
      setReceipt(path);
    } catch (e) { setError(String(e)); }
    finally { setPending(''); }
  }

  return <section className="save-export-send creative-pane">
    <div className="save-export-send-body creative-body">
      <header>
        <div className="creative-title">
          <h2>Send to 3D App</h2>
          {desktop && <button type="button" disabled={busy} onClick={scan}>Rescan</button>}
        </div>
        <p>Static FBX with baked transforms and embedded base-color textures.</p>
      </header>
      {!desktop && <p role="status">Open Genie 3D on Windows to send assets.</p>}
      {groups.map(group => <fieldset key={group.title} disabled={busy}>
        <legend>{group.title}</legend>
        <div className="creative-grid">
          {group.targets.map(([id, label]) => <button type="button" key={id}
            title={paths[id] ?? label} aria-pressed={selected === id}
            onClick={() => {
              select(id);
              setError('');
              setReceipt('');
              requestAnimationFrame(() => details.current?.scrollIntoView({ block: 'nearest' }));
            }}>
            <CreativeTargetIcon target={id} />
            {label}
            {paths[id] && <span className="located" aria-hidden="true" />}
          </button>)}
        </div>
      </fieldset>)}
      <div className="creative-details" ref={details}>
        <header>
          <strong>{name}</strong>
          <button type="button" disabled={!desktop || busy} onClick={browse}>
            {destination ? 'Change…' : application ? 'Locate app…' : selected === 'folder' ? 'Choose folder…' : 'Choose project…'}
          </button>
        </header>
        <p>{hint}</p>
        <div className="creative-path">{destination || (application ? 'Application not located' : 'No folder selected')}</div>
      </div>
    </div>
    <footer>
      {error && <p role="alert">{error}</p>}
      {receipt && <div role="status">
        {application ? `Launch requested for ${name}. Check the import there.` : 'FBX copied. ' + (selected === 'folder' ? '' : 'Check the import in ' + name + '.')}
        <button type="button" title={receipt} onClick={() => invoke('open_in_explorer', { path: receipt }).catch(e => setError(String(e)))}>
          Show {receipt.split(/[\\/]/).pop()}
        </button>
      </div>}
      <header>
        <span className="creative-source" title={savedFile?.path ?? source}>{savedFile ? 'Saved' : 'Current'} · {source}</span>
        {!savedFile && <select aria-label="FBX units" value={exportUnits} disabled={busy}
          onChange={event => setExportOption('exportUnits', event.target.value as typeof exportUnits)}>
          {['mm', 'cm', 'm', 'in'].map(unit => <option key={unit}>{unit}</option>)}
        </select>}
      </header>
      <header>
        <button type="button" onClick={isExporting ? cancelExport : closeHub}>{isExporting ? 'Cancel export' : 'Close'}</button>
        <button type="button" className="creative-send" disabled={!desktop || !destination || busy} onClick={send}>
          {isExporting ? exportStatusLabel : pending || (application ? 'Open in ' + name : selected === 'folder' ? 'Copy FBX' : 'Send to ' + name)}
        </button>
      </header>
    </footer>
  </section>;
}
