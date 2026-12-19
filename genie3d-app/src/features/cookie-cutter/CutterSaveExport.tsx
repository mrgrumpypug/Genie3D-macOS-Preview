import { useEffect, useMemo, useState } from 'react';
import { useProjectStore } from '../../store/useProjectStore';
import { SlicerSetup } from '../save-export/SlicerSetup';
import { isTauri } from '@tauri-apps/api/core';
import { projectActions, SaveExportMenu } from '../save-export/SaveExportMenu';
import type { CutterSlicer } from './export';
import type { CutterMesh } from './geometry';
import type { CutterDesign } from './model';
import { cricutArtwork } from './cricut';

export type CutterExportKind = 'json' | 'stl' | '3mf' | 'svg' | 'cricut' | 'slicer';
type CutterSaveNav = Exclude<CutterExportKind, 'slicer'> | 'send_to_slicer' | typeof projectActions[number];
const OPTIONS = {
  save_project: { title: 'Save Project', help: 'Save an editable .genie3d project with its images, outline, impressions and settings.' },
  save_project_as: { title: 'Save Project As', help: 'Save a separate .genie3d project in a new location.' },
  json: { title: 'Save cutter design', help: 'Export the editable outline, impression strokes and dimensions as JSON.' },
  stl: { title: 'Export STL', help: 'Export the current print part as a solid mesh in millimetres.' },
  '3mf': { title: 'Export 3MF', help: 'Save the current print part as a millimetre 3D print package.' },
  svg: { title: 'Save SVG outline', help: 'Save the cutting boundary and impression lines as a dimensioned vector drawing.' },
  cricut: { title: 'Send to Cricut', help: 'Save the SVG, then upload it to Cricut Design Space. Check the size on the canvas before cutting.' },
  send_to_slicer: { title: 'Send to slicer', help: 'Save the current print part and open it in your installed slicer.' },
};

export function CutterSaveExport({ projectManaged = false, onSaveProject, initialSaveAs = false, initialExport, design, name, onNameChange, onNameFocus, mesh, validDesign, designIssue, busy, error, notice, draftStatus, slicers, selectedSlicer, onSelectSlicer, onExport, onClose }: {
  design: CutterDesign;
  projectManaged?: boolean; onSaveProject?: (saveAs: boolean) => void; initialSaveAs?: boolean; initialExport?: CutterExportKind;
  name: string; onNameChange: (value: string) => void; onNameFocus?: () => void; mesh?: CutterMesh; validDesign: boolean;
  designIssue: string; busy: string; error: string; notice: string; draftStatus: string;
  slicers: CutterSlicer[]; selectedSlicer: string;
  onSelectSlicer: (id: string) => void;
  onExport: (kind: CutterExportKind, artwork?: ReturnType<typeof cricutArtwork>) => void; onClose: () => void;
}) {
  const [nav, setNav] = useState<CutterSaveNav>(initialExport === 'slicer' ? 'send_to_slicer' : initialExport || (projectManaged ? initialSaveAs ? 'save_project_as' : 'save_project' : 'json'));
  const option = OPTIONS[nav];
  const needsMesh = nav === 'stl' || nav === '3mf' || nav === 'send_to_slicer';
  const desktopOnly = nav === '3mf' || nav === 'send_to_slicer';
  const slicer = slicers.find(item => item.id === selectedSlicer);
  const scanning = useProjectStore(state => state.isDetectingSlicers);
  const refresh = useProjectStore(state => state.refreshSlicers);
  useEffect(() => {
    if (nav === 'send_to_slicer' && isTauri()) void refresh();
  }, [nav, refresh]);
  const projectSave = nav === 'save_project' || nav === 'save_project_as';
  const [includeDetails, setIncludeDetails] = useState(false);
  const detailed = design.details && design.details.mode !== 'outline';
  const part = !detailed ? 'Simple cutter' : design.details?.mode === 'stamp' ? 'Separate stamp' : 'Cutter with built-in stamp';
  const cut = useMemo(() => {
    if (nav !== 'cricut' || !validDesign) return null;
    try { return cricutArtwork(design, includeDetails ? mesh?.detailCutPath : undefined); }
    catch (e) { return e instanceof Error ? e.message : 'Check the outline before cutting.'; }
  }, [nav, validDesign, design, includeDetails, mesh]);
  const artwork = cut && typeof cut !== 'string' ? cut : undefined;
  const disabled = !!busy || (!projectSave && !validDesign) || (needsMesh && !mesh) || (nav === 'cricut' && !artwork)
    || (desktopOnly && !isTauri()) || (nav === 'send_to_slicer' && (scanning || !slicer?.installed || !slicer.path));
  return <SaveExportMenu<CutterSaveNav>
    active={nav} onSelect={setNav} onClose={onClose} compact
    save={projectManaged ? projectActions : undefined}
    files={['stl', '3mf', 'svg', 'json']}
    send={['send_to_slicer', 'cricut']}
  >
    <section className="save-export-pane cutter-export-pane">
      <header><h2>{option.title}</h2><p>{option.help}</p></header>
      <label className="cutter-field cutter-name">Name<input aria-label="Cutter name" value={name} maxLength={80} disabled={!!busy} onFocus={() => onNameFocus?.()} onChange={event => onNameChange(event.target.value)} /></label>
      {!validDesign && <p role="alert" className="cutter-help">{designIssue}{projectSave ? ' Your editable project can still be saved.' : ''}</p>}
      {typeof cut === 'string' && <p role="alert">{cut}</p>}
      {artwork && <>
        <figure className="cutter-cut-preview">
          <svg viewBox={artwork.viewBox} role="img" aria-label="Cricut cut preview">
            {artwork.layers.map(layer => <path key={layer.id} d={layer.d} fill={layer.fill} fillRule="evenodd" />)}
          </svg>
          <figcaption>{artwork.width.toFixed(1)} × {artwork.height.toFixed(1)} mm · {artwork.layers.length === 1 ? 'Outline only' : 'Outline + detail layer'}</figcaption>
        </figure>
        {detailed && (mesh?.detailCutPath
          ? <label className="cutter-check"><input type="checkbox" checked={includeDetails} disabled={!!busy} onChange={event => setIncludeDetails(event.target.checked)} />Include stamp details as a second cut layer</label>
          : <p className="cutter-help">{mesh || designIssue ? 'No fitted details available. Only the outline will cut.' : 'Preparing stamp details…'}</p>)}
        <p className="cutter-help">{artwork.layers.length === 2 ? 'Both colors cut. Blue follows the fitted stamp details.' : 'Only the full-size outline will cut.'}</p>
      </>}
      {needsMesh && mesh && <p className="cutter-help">{part} · {mesh.dimensions.map(value => value.toFixed(1)).join(' × ')} mm overall · {mesh.triangles.toLocaleString()} triangles</p>}
      {needsMesh && !mesh && <p role="status" className="cutter-help">{designIssue || 'Fix the outline or dimensions before exporting a printable solid.'} You can still save a valid editable design.</p>}
      {desktopOnly && !isTauri() && <p className="cutter-help">Available in the desktop app.</p>}
      {nav === 'send_to_slicer' && <>
        <label className="cutter-field">Slicer
          <select aria-label="Slicer" value={selectedSlicer} disabled={!!busy} onChange={event => onSelectSlicer(event.target.value)}>
            {slicers.map(item => <option key={item.id} value={item.id}>{item.name}{item.installed ? '' : ' (not detected)'}</option>)}
          </select>
        </label>
        {slicer && <SlicerSetup key={slicer.id} slicer={slicer} busy={!!busy} />}
      </>}
      <footer>
        <div aria-live="polite">{error ? <p role="alert">{error}</p> : <p>{busy ? `${busy}…` : notice || draftStatus}</p>}</div>
        <div className="save-export-actions">
          <button type="button" aria-label="Close Save & Export" onClick={onClose}>Close</button>
          <button type="button" className="save-export-primary" disabled={disabled}
            onClick={() => projectSave ? onSaveProject?.(nav === 'save_project_as') : onExport(nav === 'send_to_slicer' ? 'slicer' : nav, artwork)}>
            {nav === 'cricut' ? 'Save Cricut SVG' : nav === 'json' ? 'Save design' : option.title}
          </button>
        </div>
      </footer>
    </section>
  </SaveExportMenu>;
}
