import { Component, Suspense, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { StudioLighting } from './StudioLighting';
import type { ReactNode } from 'react';
import { Canvas } from '@react-three/fiber';
import { Bounds, Center, OrbitControls } from '@react-three/drei';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { disposeScene } from './disposeScene';
import { useProjectStore } from '../store/useProjectStore';
import { useDevStore } from '../store/useDevStore';
import type { ReconstructionSelection } from './MultiImageInput';

const API = 'http://127.0.0.1:8765';
function SupportModel({ url, clay = false, transform }: { url: string; clay?: boolean; transform?: number[][] }) {
  const [model, setModel] = useState<{ url: string; scene: THREE.Group }>();
  const [error, setError] = useState<Error>();
  useEffect(() => {
    let cancelled = false;
    let owned: THREE.Group | undefined;
    let original: THREE.Group | undefined;
    const material = new THREE.MeshStandardMaterial({ color: '#9ca3af', roughness: .65, metalness: .05, side: THREE.DoubleSide });
    new GLTFLoader().load(url, gltf => {
      if (cancelled) { disposeScene(gltf.scene); return; }
      original = gltf.scene;
      const copy = original.clone(true);
      owned = copy;
      if (transform) copy.applyMatrix4(new THREE.Matrix4().set(...transform.flat() as Parameters<THREE.Matrix4['set']>));
      copy.traverse(object => { if (object instanceof THREE.Mesh && clay) object.material = material; });
      const size = new THREE.Box3().setFromObject(copy).getSize(new THREE.Vector3());
      copy.scale.multiplyScalar(2 / (Math.max(size.x, size.y, size.z) || 1));
      setModel({ url, scene: copy });
    }, undefined, cause => { if (!cancelled) setError(cause instanceof Error ? cause : new Error(String(cause))); });
    return () => {
      cancelled = true;
      // Clone shares geometry/textures with original; dispose those exactly once.
      if (original) disposeScene(original);
      owned?.clear();
      material.dispose();
    };
  }, [url, clay, transform]);
  if (error) throw error;
  return model?.url === url ? <Center><primitive object={model.scene} dispose={null} /></Center> : null;
}

type InspectorProps = { onRefine: (selection: ReconstructionSelection, photos: File[]) => void;
  onFuse: (identity: string, sourceId: string, texture: boolean, action?: 'assemble' | 'use_candidate') => Promise<void>;
  disabled?: boolean; attemptIdentity?: string };
type Candidate = { source_id: string; path: string; seed: number; preview_transform?: number[][] };
export function FusionInspector({ onRefine, onFuse, disabled, attemptIdentity }: InspectorProps) {
  const identity = useProjectStore(s => s.meshVersions.find(m => m.id === s.activeMeshId)?.generation?.reconstruction_id);
  return typeof identity === 'string' ? <Inspector key={identity} identity={identity} onRefine={onRefine} onFuse={onFuse} disabled={disabled} attemptIdentity={attemptIdentity} /> : null;
}

class SupportBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <p role="alert">The support mesh could not be loaded. Your rendering asset is unchanged.</p> : this.props.children;
  }
}

function Inspector({ identity, onRefine, onFuse, disabled, attemptIdentity }: InspectorProps & { identity: string }) {
  const experimentalAssembly = useDevStore(s => s.experimentalFusionAssembly);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [candidateIndex, setCandidateIndex] = useState(0);
  const [choosing, setChoosing] = useState(false);
  const [texture, setTexture] = useState(false);
  const [showResult, setShowResult] = useState(false);
  const [resolution, setResolution] = useState<number>();
  const [assemblySummary, setAssemblySummary] = useState('');
  const [isIncomplete, setIncomplete] = useState(false);
  const [hasRegions, setHasRegions] = useState(false);
  const [showRegions, setShowRegions] = useState(false);
  const [detailSummary, setDetailSummary] = useState('');
  const [savedProposal, setProposal] = useState<{ identity: string; asset: string; transform?: number[][] }>();
  const proposal = savedProposal?.identity === attemptIdentity ? savedProposal : undefined;
  const [canUseCandidate, setCanUseCandidate] = useState(false);
  const [showProposal, setShowProposal] = useState(false);
  useEffect(() => {
    if (!attemptIdentity) return;
    const controller = new AbortController();
    void fetch(`${API}/reconstruction/${encodeURIComponent(attemptIdentity)}`, { signal: controller.signal })
      .then(async response => { if (!response.ok) throw new Error('Saved attempt unavailable'); return response.json(); })
      .then(document => {
        if (document.parent_reconstruction_id !== identity) return;
        const asset = document.regional_fusion?.proposal_asset;
        if (typeof asset === 'string' && /^[\w-]+\.glb$/.test(asset)) {
          setShowProposal(false);
          setProposal({ identity: attemptIdentity, asset, transform: document.canonical_transform });
        }
      }).catch(() => { /* A missing attempt does not replace the saved reference. */ });
    return () => controller.abort();
  }, [attemptIdentity, identity]);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    if (typeof identity === 'string') {
      void fetch(`${API}/reconstruction/${encodeURIComponent(identity)}`, { signal: controller.signal })
        .then(async response => { if (!response.ok) throw new Error('Reconstruction support is unavailable.'); return response.json(); })
        .then(state => { setWarnings(state.result?.warnings || []); setCandidates(state.candidates || []);
          setCanUseCandidate(state.cached_actions?.includes('use_candidate') === true);
          setResolution(state.settings?.octree_res);
          setAssemblySummary(state.regional_fusion?.summary || '');
          setIncomplete(['rejected', 'candidate_only'].includes(state.regional_fusion?.decision));
          setHasRegions(Boolean(state.has_assembly_regions));
          setDetailSummary(state.photo_detail?.status === 'complete'
            ? `${state.photo_detail.patch_count || 0} verified sparse detail patches. Dense close-up refinement is not implemented yet.` : '');
          const preferred = (state.candidates || []).findIndex((candidate: Candidate) => candidate.source_id === state.settings?.preferred_source_id);
          setCandidateIndex(Math.max(0, preferred)); })
        .catch(cause => { if (!controller.signal.aborted) setError(String(cause)); });
    }
    return () => { controller.abort(); pending.current?.abort(); };
  }, [identity, choosing]);
  useEffect(() => {
    if (!open && !choosing) return;
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { setOpen(false); setChoosing(false); } };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [open, choosing]);
  const base = `${API}/reconstruction/${encodeURIComponent(identity)}`;
  const addPhotos = async (added: File[]) => {
    if (!added.length || busy) return;
    setBusy(true); setError('');
    const controller = new AbortController();
    pending.current = controller;
    try {
      const response = await fetch(base, { signal: controller.signal });
      if (!response.ok) throw new Error('Reconstruction sources are unavailable.');
      const state = await response.json();
      if (state.sources.length + added.length > 20) throw new Error('Use at most 20 photos in total.');
      const load = async (name: string) => {
        const response = await fetch(`${base}/asset/${encodeURIComponent(name)}`, { signal: controller.signal });
        if (!response.ok) throw new Error('A source photo could not be restored.');
        return new File([await response.blob()], name, { type: 'image/png' });
      };
      const pairs = await Promise.all(state.sources.map(async (source: { image: string; mask: string }) =>
        Promise.all([load(source.image), load(source.mask)])));
      const sources = pairs.map(pair => pair[0]);
      if (controller.signal.aborted) return;
      onRefine({ reconstructionId: identity, sources, files: pairs.map(pair => pair[1]), kind: 'photos', views: [],
        settings: { ...state.settings, image_settings: state.settings.image_settings && Object.keys(state.settings.image_settings).length ? state.sources.map((source: { id: string }) => state.settings.image_settings[source.id] ?? { steps: state.settings.steps, guidance: state.settings.guidance }) : [], bas_relief: false, mesh_upscale: false } }, [...sources, ...added]);
    } catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return <>
    <div style={{ position: 'absolute', left: 72, bottom: 100, zIndex: 40, display: 'flex', gap: 8, alignItems: 'center' }}>
      <button className="btn btn-ghost" type="button" onClick={() => setOpen(true)}>Reconstruction support{warnings.length ? ` (${warnings.length} notes)` : ''}</button>
      <button className="btn btn-ghost" type="button" disabled={disabled || busy}
        onClick={() => setChoosing(true)}>Advanced inspection</button>
      <label className="btn btn-ghost" style={{ cursor: busy ? 'wait' : 'pointer' }}>
        {busy ? 'Restoring photos…' : 'Add photos'}
        <input aria-label="Add photos to this reconstruction" type="file" accept="image/*" multiple disabled={busy}
          style={{ width: 1, height: 1, opacity: 0 }} onChange={event => { void addPhotos(Array.from(event.target.files || [])); event.target.value = ''; }} />
      </label>
      {isIncomplete && <span role="status" style={{ color: '#fbbf24', fontSize: 12 }}>Reconstruction incomplete · Original surface retained</span>}
      {error && <span role="alert">{error}</span>}
    </div>
    {choosing && <div role="dialog" aria-modal="true" aria-label="Advanced reconstruction inspection" style={{ position: 'absolute', inset: 60, zIndex: 100, background: 'var(--popup-glass-background)', backdropFilter: 'var(--popup-glass-filter)', WebkitBackdropFilter: 'var(--popup-glass-filter)', display: 'flex', flexDirection: 'column', border: '1px solid #475569', borderRadius: 12 }}>
      <div style={{ padding: 16, display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" autoFocus onClick={() => setChoosing(false)}>Close</button>
        <label>Inspect surface <select value={candidateIndex} onChange={event => { setCandidateIndex(Number(event.target.value)); setShowResult(false); }}>
          {candidates.map((candidate, index) => <option key={candidate.path} value={index}>Source surface {index + 1}</option>)}
        </select></label>
        <label><input type="checkbox" checked={showResult} onChange={event => setShowResult(event.target.checked)} /> Show saved result</label>
        {proposal && <label><input type="checkbox" checked={showProposal} onChange={event => setShowProposal(event.target.checked)} /> Inspect rejected proposal</label>}
        {showResult && hasRegions && <label><input type="checkbox" checked={showRegions} onChange={event => setShowRegions(event.target.checked)} /> Surface sources</label>}
        <label><input type="checkbox" checked={texture} onChange={event => setTexture(event.target.checked)} /> Rebake photo textures (slower)</label>
        {experimentalAssembly && <button className="btn btn-primary" type="button" disabled={busy || disabled || !candidates[candidateIndex]}
          onClick={async () => { setBusy(true); setError(''); try { await onFuse(identity, candidates[candidateIndex].source_id, texture); setChoosing(false); }
            catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { setBusy(false); } }}>
          {busy ? 'Starting assembly…' : 'Experimental: assemble saved surfaces'}
        </button>}
        <button className="btn btn-ghost" type="button" disabled={busy || disabled || !canUseCandidate || !candidates[candidateIndex]}
          onClick={async () => { setBusy(true); setError(''); try { await onFuse(identity, candidates[candidateIndex].source_id, texture, 'use_candidate'); setChoosing(false); }
            catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { setBusy(false); } }}>
          Recover this original surface
        </button>
        <p style={{ width: '100%' }}>Optional inspection. Photo generation automatically selects and preserves a registered source surface. Experimental assembly is available only when enabled in Developer Tools. Saved geometry resolution: {resolution ?? 'unknown'}.</p>
        {assemblySummary && <p>{assemblySummary}</p>}
        {detailSummary && <p>{detailSummary}</p>}
        {!candidates.length && <p>No saved registered candidates are available yet. Generate a Fusion reconstruction first.</p>}
        {error && <p role="alert">{error}</p>}
      </div>
      {candidates[candidateIndex] && <SupportBoundary key={`${candidateIndex}-${showResult}`}><Canvas camera={{ position: [0, 1.5, 4], fov: 45 }} gl={{ antialias: true, toneMapping: THREE.ACESFilmicToneMapping, toneMappingExposure: .95 }} style={{ flex: 1, background: 'radial-gradient(ellipse at center, #0a0a18 0%, #050508 100%)' }}>
        <StudioLighting />
        <Suspense fallback={null}><Bounds fit clip observe margin={1.3}><SupportModel clay={showProposal || !(showResult && showRegions && hasRegions)}
          transform={showProposal && proposal ? proposal.transform : showResult ? undefined : candidates[candidateIndex].preview_transform}
          url={showProposal && proposal ? `${API}/reconstruction/${encodeURIComponent(proposal.identity)}/asset/${encodeURIComponent(proposal.asset)}` : `${base}/asset/${encodeURIComponent(showResult ? (showRegions && hasRegions ? 'assembly-regions.glb' : 'result.glb') : candidates[candidateIndex].path)}`} /></Bounds></Suspense>
        <OrbitControls makeDefault />
      </Canvas></SupportBoundary>}
    </div>}
    {open && <div role="dialog" aria-modal="true" aria-label="Reconstruction support" style={{ position: 'absolute', inset: 60, zIndex: 100, background: 'var(--popup-glass-background)', backdropFilter: 'var(--popup-glass-filter)', WebkitBackdropFilter: 'var(--popup-glass-filter)', display: 'flex', flexDirection: 'column', border: '1px solid #475569', borderRadius: 12 }}>
      <div style={{ padding: 16 }}><button type="button" autoFocus onClick={() => setOpen(false)}>Close</button>
        <p>Experimental · Green: supported by multiple photos · Grey: inferred · Orange: conflicting evidence.</p>
        <p>Add sharp, overlapping views of uncertain areas. These colors show photographic support, not a probability of correctness.</p>
        {warnings.map(warning => <p key={warning}>{warning}</p>)}
      </div>
      <SupportBoundary><Canvas camera={{ position: [3, 2, 3], fov: 45 }} style={{ flex: 1 }}>
        <ambientLight intensity={2} /><directionalLight position={[3, 4, 3]} intensity={2} />
        <Suspense fallback={null}><SupportModel url={`${base}/asset/support.glb`} /></Suspense><OrbitControls makeDefault />
      </Canvas></SupportBoundary>
    </div>}
  </>;
}
