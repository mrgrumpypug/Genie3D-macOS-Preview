import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { applySolidTransform, packGeometry, unpackGeometry } from '../core/fluidGeometry';
import type { SelectionInput, SelectionMode, SelectionResult, SelectionStroke, SelectionTool } from '../core/selectionVolume';
import { useDevStore } from '../../../store/useDevStore';

export interface SelectionState { count: number; busy: boolean; message: string }
export interface MeshSelectionHandle { clear(): void; apply(action: 'delete' | 'split'): void }
interface Props {
  model: THREE.Object3D; enabled: boolean; tool: SelectionTool; mode: SelectionMode; radius: number;
  onState(state: SelectionState): void; commit(): void;
}
interface Source { mesh: THREE.Mesh; geometry: THREE.BufferGeometry; matrix: THREE.Matrix4; materials: THREE.Material[] }

export const MeshSelection = forwardRef<MeshSelectionHandle, Props>((props, ref) => {
  const { gl, camera, scene } = useThree();
  const live = useRef(props);
  useEffect(() => { live.current = props; }, [props]);
  const api = useRef<MeshSelectionHandle>({ clear() {}, apply() {} });
  const tick = useRef(() => {});
  useFrame(() => tick.current());
  useImperativeHandle(ref, () => ({ clear: () => api.current.clear(), apply: action => api.current.apply(action) }), []);
  useEffect(() => {
    if (!props.enabled) return;
    const canvas = gl.domElement;
    let worker: Worker | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false, busy = false;
    let revision = 0;
    let points: [number, number][] = [];
    let pointer: number | null = null;
    let strokeTool: SelectionTool = 'box', strokeMode: SelectionMode = 'replace';
    let cameraStart = camera.matrixWorld.clone();
    let sources = new Map<string, Source>();
    let results: SelectionResult[] = [];
    let count = 0;
    const preview = new THREE.Group(); scene.add(preview);
    const material = new THREE.MeshBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.55,
      side: THREE.DoubleSide, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:5;overflow:hidden';
    svg.setAttribute('data-testid', 'mesh-selection-marquee');
    const path = document.createElementNS(svg.namespaceURI, 'path'); svg.append(path);
    canvas.parentElement!.append(svg);
    const publish = (message: string) => {
      live.current.onState({ count, busy: busy || pointer !== null, message });
      useDevStore.getState().setFluidActivity(busy || pointer !== null, message);
    };
    const disposePreview = () => {
      for (const child of [...preview.children]) { (child as THREE.Mesh).geometry.dispose(); preview.remove(child); }
    };
    const release = () => {
      const id = pointer; pointer = null;
      if (id !== null && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
      path.setAttribute('d', '');
    };
    const clear = () => {
      revision++;
      worker?.terminate(); worker = null; clearTimeout(timer);
      busy = false; release(); points = []; results = []; sources.clear(); count = 0;
      disposePreview(); publish('Draw a selection · selects through the mesh');
    };
    const validSources = () => [...sources.values()].every(s => {
      s.mesh.updateWorldMatrix(true, false);
      return s.mesh.geometry === s.geometry && s.mesh.matrixWorld.equals(s.matrix) && s.mesh.parent;
    });
    const apply = (action: 'delete' | 'split') => {
      if (busy || pointer !== null || !count) return;
      if (!validSources()) { clear(); return; }
      // Prepare every geometry before mutating any scene object.
      const prepared = results.filter(r => r.selected.indices.length).map(r => {
        const source = sources.get(r.id)!;
        const inverse = source.matrix.clone().invert();
        return { source, remaining: applySolidTransform(unpackGeometry(r.remaining), inverse),
          selected: action === 'split' ? applySolidTransform(unpackGeometry(r.selected), inverse) : null };
      });
      for (const { source, remaining, selected } of prepared) {
        const interior = new THREE.MeshStandardMaterial({ color: '#b7d4eb', roughness: 0.65, side: THREE.DoubleSide });
        interior.userData.fluidInterior = true;
        const materials = [...source.materials, interior];
        if (selected) {
          const part = source.mesh.clone(false);
          part.geometry = selected; part.material = materials;
          part.name = `${source.mesh.name || 'Mesh'} — split part`;
          source.mesh.parent!.add(part);
        }
        source.mesh.geometry.dispose(); source.mesh.geometry = remaining; source.mesh.material = materials;
        source.mesh.visible = (remaining.index?.count ?? 0) > 0;
      }
      live.current.commit();
      clear(); publish(action === 'split' ? 'Split into separate mesh parts · Undo restores the original' : 'Selection deleted · Undo restores it');
    };
    api.current = { clear, apply };
    const draw = () => {
      if (!points.length) return;
      const first = points[0], last = points[points.length - 1];
      const pts = strokeTool === 'box' ? [first, [last[0], first[1]], last, [first[0], last[1]]] : points;
      path.setAttribute('d', `M ${pts.map(p => p.join(',')).join(' L ')}${strokeTool === 'brush' ? '' : ' Z'}`);
      path.setAttribute('fill', strokeTool === 'brush' ? 'none' : 'rgba(56,189,248,.15)');
      path.setAttribute('stroke', strokeMode === 'subtract' ? '#fb7185' : '#38bdf8');
      path.setAttribute('stroke-width', String(strokeTool === 'brush' ? live.current.radius * 2 : 2));
      path.setAttribute('stroke-linecap', 'round'); path.setAttribute('stroke-linejoin', 'round');
      path.setAttribute('stroke-opacity', strokeTool === 'brush' ? '.35' : '1');
    };
    const location = (event: PointerEvent): [number, number] => {
      const rect = canvas.getBoundingClientRect();
      return [Math.max(0, Math.min(rect.width, event.clientX - rect.left)), Math.max(0, Math.min(rect.height, event.clientY - rect.top))];
    };
    const down = (event: PointerEvent) => {
      if (event.button !== 0 || busy || pointer !== null) return;
      event.preventDefault(); event.stopImmediatePropagation();
      pointer = event.pointerId; canvas.setPointerCapture(pointer);
      strokeTool = live.current.tool;
      strokeMode = event.altKey || event.ctrlKey || event.metaKey ? 'subtract' : event.shiftKey ? 'add' : live.current.mode;
      points = [location(event)]; cameraStart = camera.matrixWorld.clone();
      publish('Drawing selection… · Esc cancels'); draw();
    };
    const move = (event: PointerEvent) => {
      if (event.pointerId !== pointer) return;
      event.stopImmediatePropagation();
      const point = location(event), last = points[points.length - 1];
      if (strokeTool === 'box') points = [points[0], point];
      else if (Math.hypot(point[0] - last[0], point[1] - last[1]) >= 3) {
        if (points.length >= 1023) { release(); publish('Selection too long — try a shorter gesture'); return; }
        points.push(point);
      }
      draw();
    };
    const up = (event: PointerEvent) => {
      if (event.pointerId !== pointer || event.button !== 0) return;
      event.stopImmediatePropagation(); move(event); release();
      if (strokeTool !== 'brush' && (points.length < (strokeTool === 'box' ? 2 : 3)
        || (strokeTool === 'box' && Math.abs(points[0][0] - points[1][0]) * Math.abs(points[0][1] - points[1][1]) < 9))) {
        publish('Draw a larger selection'); return;
      }
      if (!validSources()) { clear(); return; }
      const rect = canvas.getBoundingClientRect();
      const perspective = camera instanceof THREE.PerspectiveCamera;
      const near = Math.max(0.01, (camera as THREE.PerspectiveCamera).near);
      const nearCorner = new THREE.Vector3(1, 1, -1).applyMatrix4(camera.projectionMatrixInverse);
      const bounds = new THREE.Box3().setFromObject(props.model);
      const far = Math.min((camera as THREE.PerspectiveCamera).far,
        camera.position.distanceTo(bounds.getCenter(new THREE.Vector3())) + bounds.getSize(new THREE.Vector3()).length() + 1);
      const stroke: SelectionStroke = { tool: strokeTool, mode: strokeMode, points, radius: live.current.radius,
        width: rect.width, height: rect.height, near, far, halfWidth: perspective ? nearCorner.x * near / Math.abs(nearCorner.z) : nearCorner.x,
        halfHeight: perspective ? nearCorner.y * near / Math.abs(nearCorner.z) : nearCorner.y,
        perspective, cameraMatrix: camera.matrixWorld.toArray() };
      const meshes: SelectionInput['meshes'] = [];
      try {
        props.model.traverseVisible(object => {
          if (!(object instanceof THREE.Mesh) || !object.geometry.getAttribute('position')?.count || object.geometry.index?.count === 0) return;
          if (object instanceof THREE.SkinnedMesh || Object.keys(object.geometry.morphAttributes).length) throw new Error('Selection currently supports static meshes only.');
          object.updateWorldMatrix(true, false);
          const materials = Array.isArray(object.material) ? [...object.material] : [object.material];
          sources.set(object.uuid, { mesh: object, geometry: object.geometry, matrix: object.matrixWorld.clone(), materials });
          const geometry = applySolidTransform(object.geometry.clone(), object.matrixWorld);
          meshes.push({ id: object.uuid, geometry: packGeometry(geometry), interior: materials.length }); geometry.dispose();
        });
        busy = true; publish('Resolving sealed selection… · Esc cancels');
        const requestRevision = ++revision;
        worker ??= new Worker(new URL('../workers/selection.worker.ts', import.meta.url), { type: 'module' });
        worker.onerror = () => { clear(); publish('Selection worker failed; mesh unchanged'); };
        worker.onmessageerror = () => { clear(); publish('Selection worker returned unreadable data; mesh unchanged'); };
        worker.onmessage = (message: MessageEvent<{ result?: SelectionResult[]; error?: string }>) => {
          if (disposed || requestRevision !== revision) return;
          clearTimeout(timer); busy = false;
          if (message.data.error) { publish(`Selection failed: ${message.data.error}`); return; }
          if (!validSources()) { clear(); return; }
          results = message.data.result!; count = results.reduce((sum, r) => sum + r.selected.indices.length / 3, 0);
          disposePreview();
          for (const result of results) if (result.selected.indices.length) {
            const overlay = new THREE.Mesh(unpackGeometry(result.selected), material); overlay.raycast = () => {};
            preview.add(overlay);
          }
          publish(count ? `${count.toLocaleString()} selected triangles · cuts will be sealed` : 'Nothing selected');
        };
        timer = setTimeout(() => { clear(); publish('Selection timed out; mesh unchanged'); }, 30000);
        worker.postMessage({ stroke, meshes } satisfies SelectionInput);
      } catch (error) { busy = false; publish(error instanceof Error ? error.message : String(error)); }
    };
    const cancelGesture = () => { if (pointer !== null) { release(); publish('Selection gesture cancelled'); } };
    const key = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && (event.target.isContentEditable || /INPUT|TEXTAREA|SELECT/.test(event.target.tagName))) return;
      if (event.key === 'Escape') { event.preventDefault(); clear(); }
      if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); apply('delete'); }
    };
    tick.current = () => {
      if (pointer !== null && !camera.matrixWorld.equals(cameraStart)) cancelGesture();
      if (results.length && !validSources()) clear();
    };
    canvas.addEventListener('pointerdown', down, true); canvas.addEventListener('pointermove', move, true);
    canvas.addEventListener('pointerup', up, true); canvas.addEventListener('pointercancel', cancelGesture);
    canvas.addEventListener('lostpointercapture', cancelGesture); canvas.addEventListener('wheel', cancelGesture, true);
    window.addEventListener('keydown', key); window.addEventListener('blur', clear);
    publish('Draw a selection · selects through the mesh');
    return () => {
      disposed = true; clear(); tick.current = () => {};
      canvas.removeEventListener('pointerdown', down, true); canvas.removeEventListener('pointermove', move, true);
      canvas.removeEventListener('pointerup', up, true); canvas.removeEventListener('pointercancel', cancelGesture);
      canvas.removeEventListener('lostpointercapture', cancelGesture); canvas.removeEventListener('wheel', cancelGesture, true);
      window.removeEventListener('keydown', key); window.removeEventListener('blur', clear);
      svg.remove(); scene.remove(preview); material.dispose();
      api.current = { clear() {}, apply() {} };
    };
  }, [props.model, props.enabled, gl, camera, scene]);
  return null;
});
