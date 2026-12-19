import { useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useThree, events } from '@react-three/fiber';
import { OrbitControls, TransformControls, Grid, Html } from '@react-three/drei';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { disposeScene } from '../../components/disposeScene';
import { previewTransform, snapTranslation } from './evaluate';
import type { surfaceMesh } from './evaluate';
import type { SurfaceDocument, SurfaceOperation, Vec3 } from './types';

type MeshData = Omit<ReturnType<typeof surfaceMesh>, 'patchVertices'>;
export type SelectionKind = 'points' | 'curves' | 'surfaces';
export type TransformKind = 'move' | 'rotate' | 'scale';
interface Props {
  document: SurfaceDocument | null; sourceUrl: string; selected: number[]; selectionKind: SelectionKind;
  frameDocument?: SurfaceDocument | null;
  tool: TransformKind; axis: string; snap: number; snapControls: boolean; wire: boolean; busy: boolean;
  onSelect: (ids: number[], add: boolean) => void; onOperation: (operation: SurfaceOperation) => void;
}

type DisplayFrame = { center: THREE.Vector3; scale: number };
function documentFrame(document: SurfaceDocument): DisplayFrame {
  const bounds = new THREE.Box3().setFromPoints(document.points.map(p => new THREE.Vector3(...p)));
  return { center: bounds.getCenter(new THREE.Vector3()), scale: 2 / Math.max(...bounds.getSize(new THREE.Vector3()).toArray(), 1e-9) };
}

function SourceModel({ url, frame }: { url: string; frame?: DisplayFrame }) {
  const [root, setRoot] = useState<THREE.Group>();
  const { invalidate } = useThree();
  useEffect(() => {
    let alive = true, owned: THREE.Group | undefined;
    new GLTFLoader().load(url, result => {
      owned = result.scene;
      if (!alive) { disposeScene(owned); return; }
      const box = new THREE.Box3().setFromObject(owned), scale = frame?.scale || 2 / Math.max(...box.getSize(new THREE.Vector3()).toArray(), 1e-9);
      owned.position.sub((frame?.center.clone() || box.getCenter(new THREE.Vector3())).multiplyScalar(scale)); owned.scale.setScalar(scale);
      setRoot(owned); invalidate();
    });
    return () => { alive = false; if (owned) disposeScene(owned); };
  }, [url, frame, invalidate]);
  return root ? <primitive object={root} /> : null;
}

function EditableModel(props: Props & { document: SurfaceDocument; displayFrame: DisplayFrame }) {
  const { document, selected, selectionKind, onSelect, tool, axis, snap, busy, wire, onOperation } = props;
  const [draft, setDraft] = useState<SurfaceDocument>();
  const [data, setData] = useState<MeshData>();
  const [focused, setFocused] = useState(0);
  const [failure, setFailure] = useState('');
  const [gizmoEpoch, setGizmoEpoch] = useState(0);
  const preview = draft?.revision === document.revision ? draft : document;
  const worker = useRef<Worker | null>(null), waiting = useRef<SurfaceDocument | undefined>(undefined), inflight = useRef(false);
  const serial = useRef(0), active = useRef(true), baseline = useRef(document), anchor = useRef<THREE.Group>(null);
  const dragging = useRef(false), lastOperation = useRef<SurfaceOperation | undefined>(undefined);
  const gizmo = useRef<React.ComponentRef<typeof TransformControls>>(null);
  const { invalidate, controls } = useThree();
  const frame = props.displayFrame;
  const kick = () => {
    if (inflight.current || !waiting.current || !worker.current) return;
    inflight.current = true;
    const next = waiting.current; waiting.current = undefined;
    worker.current.postMessage({ id: ++serial.current, document: next, resolution: dragging.current ? 2 : next.patches.length < 32 ? 16 : 6 });
  };
  useEffect(() => {
    active.current = true;
    const instance = new Worker(new URL('./evaluate.worker.ts', import.meta.url), { type: 'module' }); worker.current = instance;
    instance.onmessage = event => {
      if (!active.current) return;
      inflight.current = false;
      if (!waiting.current) {
        if (event.data.error) setFailure(event.data.error);
        else { setData(event.data.data); setFailure(''); invalidate(); }
      }
      kick();
    };
    instance.onerror = () => { if (active.current) { inflight.current = false; setFailure('Surface preview worker failed. Close and reopen Surface.'); } };
    return () => { active.current = false; instance.terminate(); worker.current = null; waiting.current = undefined; inflight.current = false; };
  }, [invalidate]);
  useEffect(() => { waiting.current = preview; kick(); }, [preview]);
  const geometry = useMemo(() => {
    if (!data) return undefined;
    const result = new THREE.BufferGeometry();
    result.setAttribute('position', new THREE.BufferAttribute(data.positions, 3)); result.setIndex(new THREE.BufferAttribute(data.indices, 1)); result.computeVertexNormals();
    return result;
  }, [data]);
  const lines = useMemo(() => data ? new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(data.wire, 3)) : undefined, [data]);
  useEffect(() => () => geometry?.dispose(), [geometry]);
  useEffect(() => () => lines?.dispose(), [lines]);
  const ids = document.patches[Math.min(focused, document.patches.length - 1)]?.controls.flat() || [];
  const center = useMemo(() => selected.reduce((p, id) => p.add(new THREE.Vector3(...document.points[id])), new THREE.Vector3()).divideScalar(selected.length || 1), [selected, document]);
  useEffect(() => {
    if (anchor.current && !dragging.current) {
      anchor.current.position.copy(center); anchor.current.rotation.set(0, 0, 0); anchor.current.scale.setScalar(1); invalidate();
    }
  }, [document, selected, center, tool, invalidate]);
  const operation = (): SurfaceOperation | undefined => {
    if (!anchor.current) return;
    let value: Vec3;
    if (tool === 'move') {
      value = anchor.current.position.clone().sub(center).toArray();
      if (props.snapControls) value = snapTranslation(document, selected, value, .025 / frame.scale, axis);
    }
    else if (tool === 'scale') value = anchor.current.scale.toArray();
    else {
      const e = new THREE.Euler().setFromQuaternion(anchor.current.quaternion, 'ZYX');
      value = [e.x, e.y, e.z].map(THREE.MathUtils.radToDeg) as Vec3;
    }
    return { kind: tool, ids: selected, value };
  };
  const cancel = () => {
    if (!dragging.current) return;
    dragging.current = false; lastOperation.current = undefined; setDraft(undefined);
    gizmo.current?.reset(); setGizmoEpoch(value => value + 1);
    // Three controls are mutable scene resources, not React state.
    // oxlint-disable-next-line react/immutability
    if (controls && 'enabled' in controls) controls.enabled = true;
    if (anchor.current) { anchor.current.position.copy(center); anchor.current.rotation.set(0, 0, 0); anchor.current.scale.setScalar(1); }
    invalidate();
  };
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape' && dragging.current) { event.stopImmediatePropagation(); cancel(); } };
    const lost = () => cancel();
    window.addEventListener('keydown', key, true); window.addEventListener('blur', lost);
    return () => { window.removeEventListener('keydown', key, true); window.removeEventListener('blur', lost); };
  });
  const selectedSet = new Set(selected), pins = new Set(document.pins);
  const view = preview;
  const controlLines = useMemo(() => {
    const grid = view.patches[Math.min(focused, view.patches.length - 1)].controls, values: number[] = [];
    grid.forEach((row, i) => row.forEach((id, j) => {
      for (const next of [grid[i + 1]?.[j], row[j + 1]]) if (next !== undefined && next !== id) values.push(...view.points[id], ...view.points[next]);
    }));
    return new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(values, 3));
  }, [view, focused]);
  useEffect(() => () => controlLines.dispose(), [controlLines]);
  const hasGizmo = !!selected.length && !busy;
  useEffect(() => {
    const owned = gizmo.current;
    return () => owned?.dispose();
  }, [gizmoEpoch, hasGizmo]);
  if (failure) return <Html center><div role="alert" className="surface-error">{failure}</div></Html>;
  return <group scale={frame.scale} position={frame.center.clone().multiplyScalar(-frame.scale)}>
    {geometry && <mesh geometry={geometry} onPointerDown={event => {
      if (busy || dragging.current || event.button !== 0) return;
      event.stopPropagation();
      const patchIndex = data?.facePatches[event.faceIndex ?? 0] ?? 0, patch = document.patches[patchIndex]; setFocused(patchIndex);
      if (selectionKind === 'surfaces') onSelect([...new Set(patch.controls.flat())], event.shiftKey);
      else if (selectionKind === 'curves') {
        const hit = event.object.worldToLocal(event.point.clone());
        const g = patch.controls, edges = [g[0], g[g.length - 1], g.map(row => row[0]), g.map(row => row[row.length - 1])];
        edges.sort((a, b) => Math.min(...a.map(id => hit.distanceTo(new THREE.Vector3(...document.points[id])))) - Math.min(...b.map(id => hit.distanceTo(new THREE.Vector3(...document.points[id])))));
        onSelect([...new Set(edges[0])], event.shiftKey);
      }
    }}><meshStandardMaterial color="#aab5c1" roughness={.4} metalness={.15} side={THREE.DoubleSide} wireframe={wire} /></mesh>}
    {!wire && lines && <lineSegments geometry={lines} raycast={() => {}}><lineBasicMaterial color="#263445" transparent opacity={.7} depthWrite={false} /></lineSegments>}
    {!busy && selectionKind === 'points' && <lineSegments geometry={controlLines} raycast={() => {}}><lineBasicMaterial color="#4a9cf7" transparent opacity={.35} depthWrite={false} depthTest={false} /></lineSegments>}
    {!busy && selectionKind === 'points' && [...new Set(ids)].map(id => <mesh key={id} position={view.points[id]} userData={{ surfaceControl: true }}
      onPointerDown={event => { if (event.button !== 0) return; event.stopPropagation(); onSelect([id], event.shiftKey); }}>
      <sphereGeometry args={[.009 / frame.scale, 8, 6]} /><meshBasicMaterial color={pins.has(id) ? '#efaa46' : selectedSet.has(id) ? '#f8faff' : '#4a9cf7'} depthTest={false} /></mesh>)}
    <group ref={anchor} />
    {hasGizmo && <TransformControls key={gizmoEpoch} ref={gizmo} object={anchor as React.RefObject<THREE.Object3D>} mode={tool === 'move' ? 'translate' : tool}
      space="world" showX={axis === 'free' || axis.includes('x')} showY={axis === 'free' || axis.includes('y')} showZ={axis === 'free' || axis.includes('z')}
      translationSnap={snap || null} rotationSnap={snap ? THREE.MathUtils.degToRad(5) : null} scaleSnap={snap ? .1 : null}
      onMouseDown={() => { dragging.current = true; baseline.current = document; lastOperation.current = undefined; }}
      onObjectChange={() => {
        if (!dragging.current) return; const next = operation(); if (!next) return;
        lastOperation.current = next; setDraft(previewTransform(baseline.current, next)); invalidate();
      }}
      onMouseUp={() => {
        if (!dragging.current) return; dragging.current = false;
        const next = lastOperation.current; lastOperation.current = undefined;
        setDraft(undefined); if (next) onOperation(next);
      }} />}
  </group>;
}

export function SurfaceView(props: Props) {
  const [frame] = useState(() => {
    const document = props.frameDocument || props.document;
    return document ? documentFrame(document) : undefined;
  });
  return <Canvas camera={{ position: [2.5, 1.5, 3.5], fov: 45 }} dpr={[1, 1.5]} frameloop="demand"
    events={state => ({ ...events(state), filter: intersections => [...intersections].sort((a, b) => Number(!!b.object.userData.surfaceControl) - Number(!!a.object.userData.surfaceControl)) })}
    onPointerMissed={() => { if (!props.busy) props.onSelect([], false); }}>
    <color attach="background" args={['#111820']} />
    <ambientLight intensity={1.1} /><directionalLight position={[4, 5, 3]} intensity={3} /><directionalLight position={[-3, 2, -2]} intensity={1.5} />
    {props.document ? <EditableModel key={props.document.id} {...props} document={props.document} displayFrame={frame || documentFrame(props.document)} /> : <SourceModel url={props.sourceUrl} frame={frame} />}
    <Grid position={[0, -1.1, 0]} args={[10, 10]} cellSize={.2} sectionSize={1} fadeDistance={8} cellColor="#283343" sectionColor="#40536a" />
    <OrbitControls makeDefault enableDamping dampingFactor={.08} />
  </Canvas>;
}
