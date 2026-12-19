import { useEffect, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { useDevStore } from '../../../store/useDevStore';
import { FluidWorkerClient } from '../core/FluidWorkerClient';
import { FluidStrokeQueue } from '../core/FluidStrokeQueue';
import { applySolidTransform, packGeometry, unpackGeometry } from '../core/fluidGeometry';
import { holdDepth, isContinuous, radiusAtDepth } from '../core/brushMath';
import type { FluidSample } from '../core/fluidTypes';
import { closestFootprintPoint } from '../core/footprintPick';

interface Props {
  model: THREE.Object3D;
  enabled: boolean;
  selectMesh: (mesh: THREE.Mesh) => void;
  commit: () => void;
}

interface Collider { mesh: THREE.Mesh; source: THREE.BufferGeometry; positionVersion: number; matrix: THREE.Matrix4; geometry: THREE.BufferGeometry; bvh: MeshBVH }
interface Contact { collider: Collider; point: THREE.Vector3; normal: THREE.Vector3; radius: number; ray: THREE.Vector3 }

/** Isolated beta interaction: the legacy controller is not involved in this path. */
export function FluidEraser({ model, enabled, selectMesh, commit }: Props) {
  const { gl, camera, scene } = useThree();
  const callbacks = useRef({ selectMesh, commit });
  useEffect(() => { callbacks.current = { selectMesh, commit }; }, [selectMesh, commit]);
  const tick = useRef<(time: number) => void>(() => {});
  useFrame(() => tick.current(performance.now()));

  useEffect(() => {
    if (!enabled) return;
    const canvas = gl.domElement;
    const colliders = new Map<THREE.Mesh, Collider>();
    let worker: FluidWorkerClient | null = null;
    let queue: FluidStrokeQueue | null = null;
    let target: Collider | null = null;
    let before: THREE.BufferGeometry | null = null;
    let beforeMaterial: THREE.Material | THREE.Material[] | null = null;
    let beforeMetrics = { ...useDevStore.getState().metrics };
    let active = false;
    let armed = false;
    let ending = false;
    const pending: { kind: 'down' | 'move' | 'up'; event: PointerEvent }[] = [];
    let pendingPointer: number | null = null;
    let replaying = false;
    let pointerID: number | null = null;
    let serial = 0;
    let pointer: THREE.Vector2 | null = null;
    let dwellOrigin = new THREE.Vector2();
    let dwellStart = 0;
    let lastSample: FluidSample | null = null;
    let lastContact: Contact | null = null;
    let breakBefore = true;
    let lastTick = 0;
    let settings = useDevStore.getState();
    let cameraMatrix = camera.matrixWorld.clone();
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const neutral = new THREE.MeshStandardMaterial({ color: '#b7d4eb', roughness: 0.65, side: THREE.DoubleSide });
    neutral.userData.fluidInterior = true;
    let neutralUsed = false;

    // Added to the renderer scene, outside the exported model and all pick targets.
    const ball = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 20), new THREE.MeshBasicMaterial({
      color: '#ff6674', transparent: true, opacity: 0.09, depthWrite: false,
    }));
    const outline = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({
      color: '#ff8791', transparent: true, opacity: 0.95, depthTest: false, depthWrite: false,
    }));
    ball.visible = outline.visible = false;
    ball.renderOrder = 20; outline.renderOrder = 21;
    ball.raycast = outline.raycast = () => {};
    scene.add(ball, outline);

    const status = (busy: boolean, text: string) => useDevStore.getState().setFluidActivity(busy, text);
    const release = () => {
      if (!replaying && pointerID !== null && canvas.hasPointerCapture(pointerID)) canvas.releasePointerCapture(pointerID);
      pointerID = null;
    };
    const cancel = (message = 'Stroke cancelled — mesh restored') => {
      if (!active && !ending && !armed && !pending.length) return;
      serial++;
      active = ending = armed = false;
      replaying = false;
      pending.length = 0;
      if (pendingPointer !== null && canvas.hasPointerCapture(pendingPointer)) canvas.releasePointerCapture(pendingPointer);
      pendingPointer = null;
      queue?.cancel(); queue = null;
      worker?.dispose(); worker = null;
      if (target && before) {
        target.mesh.geometry.dispose();
        target.mesh.geometry = before;
        before = null;
        if (beforeMaterial) target.mesh.material = beforeMaterial;
      }
      target = null; beforeMaterial = null;
      release();
      ball.visible = outline.visible = false;
      useDevStore.getState().setMetrics(beforeMetrics);
      status(false, message);
    };

    const colliderFor = (mesh: THREE.Mesh): Collider | null => {
      if (!mesh.geometry.getAttribute('position')?.count || mesh.geometry.index?.count === 0) return null;
      mesh.updateWorldMatrix(true, false);
      const cached = colliders.get(mesh);
      const positionVersion = (mesh.geometry.getAttribute('position') as THREE.BufferAttribute).version;
      if (cached?.source === mesh.geometry && cached.positionVersion === positionVersion && cached.matrix.equals(mesh.matrixWorld)) return cached;
      cached?.geometry.dispose();
      const geometry = applySolidTransform(mesh.geometry.clone(), mesh.matrixWorld);
      // BVH may reorder its index, so it only ever owns a disposable picking copy.
      const collider = { mesh, source: mesh.geometry, positionVersion, matrix: mesh.matrixWorld.clone(), geometry, bvh: new MeshBVH(geometry) };
      colliders.set(mesh, collider);
      return collider;
    };
    const setRay = (x: number, y: number) => {
      const rect = canvas.getBoundingClientRect();
      ndc.set((x - rect.left) / rect.width * 2 - 1, -(y - rect.top) / rect.height * 2 + 1);
      raycaster.setFromCamera(ndc, camera);
      return rect;
    };
    const pick = (x: number, y: number, magnet = true): Contact | null => {
      const rect = setRay(x, y);
      if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return null;
      if (document.elementFromPoint(x, y) !== canvas) return null;
      let nearest: Contact | null = null;
      let distance = Infinity;
      const candidates: Collider[] = [];
      if (target) candidates.push(target);
      else model.traverseVisible(object => {
        if (object instanceof THREE.Mesh) {
          const collider = colliderFor(object);
          if (collider) candidates.push(collider);
        }
      });
      for (const collider of candidates) {
        const hit = collider.bvh.raycastFirst(raycaster.ray, THREE.FrontSide);
        if (!hit?.face || hit.distance >= distance) continue;
        distance = hit.distance;
        const config = active ? settings : useDevStore.getState();
        const radius = config.fluidScreenSize
          ? radiusAtDepth(camera, hit.point, config.brushRadius * 200, rect.height)
          : config.brushRadius;
        const normal = hit.face.normal.clone().normalize();
        const normals = collider.geometry.getAttribute('normal');
        if (normals) {
          const positions = collider.geometry.getAttribute('position');
          const { a, b, c } = hit.face;
          const weights = THREE.Triangle.getBarycoord(hit.point,
            new THREE.Vector3().fromBufferAttribute(positions, a), new THREE.Vector3().fromBufferAttribute(positions, b),
            new THREE.Vector3().fromBufferAttribute(positions, c), new THREE.Vector3());
          if (weights) normal.copy(new THREE.Vector3().fromBufferAttribute(normals, a).multiplyScalar(weights.x)
            .addScaledVector(new THREE.Vector3().fromBufferAttribute(normals, b), weights.y)
            .addScaledVector(new THREE.Vector3().fromBufferAttribute(normals, c), weights.z)).normalize();
        }
        nearest = { collider, point: hit.point, normal, radius, ray: raycaster.ray.direction.clone() };
      }
      if (nearest || !magnet) return nearest;
      const config = active ? settings : useDevStore.getState();
      let nearestPixels = Infinity;
      for (const collider of candidates) {
        const center = collider.bvh.getBoundingBox(new THREE.Box3()).getCenter(new THREE.Vector3());
        const pixels = config.fluidScreenSize ? config.brushRadius * 200
          : config.brushRadius / radiusAtDepth(camera, center, 1, rect.height);
        const point = closestFootprintPoint(collider.bvh, camera, rect.width, rect.height,
          x - rect.left, y - rect.top, Math.min(24, pixels * 0.85));
        if (!point) continue;
        const offset = point.distanceTo(new THREE.Vector2(x - rect.left, y - rect.top));
        if (offset >= nearestPixels) continue;
        // Ray-test the chosen pixel against all candidates: never select through
        // a nearer surface just because the footprint found a hidden triangle.
        const contact = pick(point.x + rect.left, point.y + rect.top, false);
        if (contact) { nearest = contact; nearestPixels = offset; }
      }
      return nearest;
    };

    const update = (x: number, y: number, now: number, force = false, draw = true) => {
      const contact = pick(x, y);
      if (!contact) {
        breakBefore = true; lastContact = null; lastSample = null;
        dwellStart = now; dwellOrigin.set(x, y);
        ball.visible = outline.visible = false;
        return;
      }
      const config = active ? settings : useDevStore.getState();
      if (dwellOrigin.distanceTo(new THREE.Vector2(x, y)) > 3) {
        if (active && holdDepth(now - dwellStart, config.fluidHoldToDeepen) > 0) {
          breakBefore = true; lastSample = null;
        }
        dwellStart = now; dwellOrigin.set(x, y);
      }
      const deepening = active ? holdDepth(now - dwellStart, config.fluidHoldToDeepen) : 0;
      const center = contact.point.clone().addScaledVector(contact.normal, contact.radius * (1 - config.fluidDepth))
        .addScaledVector(contact.ray, contact.radius * deepening);
      if (draw) {
        ball.position.copy(center); ball.scale.setScalar(contact.radius); ball.visible = true;
        // Project the brush footprint onto the picked object's actual topology.
        // Missing/depth-jumping arcs remain broken instead of crossing empty space.
        const rect = canvas.getBoundingClientRect();
        const pixelWorldUnit = radiusAtDepth(camera, contact.point, 1, rect.height);
        const footprint = contact.radius * Math.sqrt(Math.max(0, 1 - (1 - config.fluidDepth) ** 2));
        const pixelRadius = footprint / pixelWorldUnit;
        const projectedContact = contact.point.clone().project(camera);
        const contactX = rect.left + (projectedContact.x + 1) * rect.width / 2;
        const contactY = rect.top + (1 - projectedContact.y) * rect.height / 2;
        const points: (THREE.Vector3 | null)[] = [];
        for (let i = 0; i <= 32; i++) {
          const angle = i / 32 * Math.PI * 2;
          setRay(contactX + Math.cos(angle) * pixelRadius, contactY + Math.sin(angle) * pixelRadius);
          const hit = contact.collider.bvh.raycastFirst(raycaster.ray, THREE.FrontSide);
          points.push(hit && hit.point.distanceTo(center) <= contact.radius * 1.15 ? hit.point : null);
        }
        const line: number[] = [];
        for (let i = 1; i < points.length; i++) {
          const a = points[i - 1], b = points[i];
          if (a && b && a.distanceTo(b) < contact.radius * 0.5) line.push(...a.toArray(), ...b.toArray());
        }
        outline.geometry.dispose();
        outline.geometry = new THREE.BufferGeometry();
        outline.geometry.setAttribute('position', new THREE.Float32BufferAttribute(line, 3));
        outline.visible = line.length > 0;
      }
      if (!active || !queue) return;
      if (lastContact && !isContinuous(lastContact.point, contact.point, Math.min(lastContact.radius, contact.radius), lastContact.normal, contact.normal)) breakBefore = true;
      const sample: FluidSample = { point: center.toArray() as [number, number, number], radius: contact.radius, breakBefore };
      if (force || !lastSample || center.distanceTo(new THREE.Vector3(...lastSample.point)) >= contact.radius / 8) {
        queue.append(sample);
        lastSample = sample; lastContact = contact; breakBefore = false;
      }
    };

    const buffer = (kind: 'down' | 'move' | 'up', event: PointerEvent) => {
      if (pending.length >= 512) { cancel('Input queue full — unfinished stroke restored; try a shorter drag'); return; }
      pending.push({ kind, event });
    };
    const begin = (contact: Contact, x: number, y: number) => {
      armed = false;
      callbacks.current.selectMesh(contact.collider.mesh);
      beforeMetrics = { ...useDevStore.getState().metrics };
      settings = useDevStore.getState();
      target = contact.collider;
      before = target.mesh.geometry.clone();
      beforeMaterial = target.mesh.material;
      const materials = Array.isArray(beforeMaterial) ? [...beforeMaterial] : [beforeMaterial];
      let interiorMaterial = materials.findIndex(m => m.userData.fluidInterior);
      if (interiorMaterial < 0) { interiorMaterial = materials.length; materials.push(neutral); }
      target.mesh.material = materials;
      if (!target.mesh.geometry.groups.length) target.mesh.geometry.addGroup(0, target.mesh.geometry.index?.count ?? target.mesh.geometry.getAttribute('position').count, 0);
      active = true;
      pointer = new THREE.Vector2(x, y);
      dwellOrigin.copy(pointer); dwellStart = performance.now();
      lastSample = null; lastContact = null; breakBefore = true;
      cameraMatrix = camera.matrixWorld.clone();
      const revision = ++serial;
      const targetMesh = target.mesh;
      const inverse = target.matrix.clone().invert();
      const worldGeometry = applySolidTransform(before.clone(), target.matrix);
      const geometry = packGeometry(worldGeometry);
      worldGeometry.dispose();
      try {
        worker ??= new FluidWorkerClient();
        const transport = worker;
        queue = new FluidStrokeQueue(command => transport.request(command), {
          type: 'init', geometry, segments: settings.fluidSegments, preserveUVs: settings.preserveUVs, interiorMaterial,
        }, result => {
          if (revision !== serial || !result.geometry) return;
          const replacement = applySolidTransform(unpackGeometry(result.geometry), inverse);
          targetMesh.geometry.dispose(); targetMesh.geometry = replacement;
          status(true, ending ? 'Finishing stroke…' : 'Erasing — release to finish · Esc to cancel');
          useDevStore.getState().setMetrics({ lastOpTimeMs: result.elapsedMs, triangleCount: result.triangles,
            vertexCount: replacement.getAttribute('position').count, validation: 'checking' });
        }, error => { if (revision === serial) cancel(error.message); });
        status(true, 'Preparing solid… · Esc to cancel');
        update(x, y, dwellStart, true);
      } catch (error) { cancel(error instanceof Error ? error.message : String(error)); }
    };
    const down = (event: PointerEvent, replay = false) => {
      if (event.button !== 0) { cancel('Stroke cancelled before camera navigation'); return; }
      if (ending) {
        event.preventDefault(); event.stopImmediatePropagation();
        pendingPointer = event.pointerId;
        canvas.setPointerCapture(event.pointerId);
        buffer('down', event);
        return;
      }
      if (active || armed) return;
      event.preventDefault(); event.stopImmediatePropagation();
      beforeMetrics = { ...useDevStore.getState().metrics };
      armed = true; pointerID = event.pointerId;
      if (!replay) canvas.setPointerCapture(event.pointerId);
      pointer = new THREE.Vector2(event.clientX, event.clientY);
      cameraMatrix = camera.matrixWorld.clone();
      const contact = pick(event.clientX, event.clientY);
      if (contact) begin(contact, event.clientX, event.clientY);
      else status(true, 'Brush ready — drag onto the surface · Esc to cancel');
    };
    const move = (event: PointerEvent) => {
      if (ending) {
        if (pendingPointer === event.pointerId) { event.stopImmediatePropagation(); buffer('move', event); }
        pointer = new THREE.Vector2(event.clientX, event.clientY);
        return;
      }
      if ((active || armed) && event.pointerId !== pointerID) return;
      const now = performance.now();
      if (active || armed) {
        event.stopImmediatePropagation();
        const events = event.getCoalescedEvents?.() ?? [];
        for (const e of events.length ? events : [event]) {
          const from = pointer ?? new THREE.Vector2(e.clientX, e.clientY);
          const distance = from.distanceTo(new THREE.Vector2(e.clientX, e.clientY));
          const steps = Math.ceil(distance / 3);
          // An enormous jump is a discontinuity, never a diagonal carving shortcut.
          const sampleAt = (x: number, y: number) => {
            if (armed) {
              const contact = pick(x, y);
              if (contact) begin(contact, x, y);
            } else update(x, y, now, false, false);
          };
          if (steps > 64) { breakBefore = true; sampleAt(e.clientX, e.clientY); }
          else for (let i = 1; i <= Math.max(1, steps); i++) {
            const t = i / Math.max(1, steps);
            sampleAt(THREE.MathUtils.lerp(from.x, e.clientX, t), THREE.MathUtils.lerp(from.y, e.clientY, t));
          }
          pointer = new THREE.Vector2(e.clientX, e.clientY);
        }
      } else pointer = new THREE.Vector2(event.clientX, event.clientY);
    };
    const up = async (event: PointerEvent) => {
      if (ending) {
        if (event.pointerId === pendingPointer && event.button === 0) {
          event.stopImmediatePropagation(); buffer('up', event);
          pendingPointer = null;
          if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
        }
        return;
      }
      if (armed && event.pointerId === pointerID && event.button === 0) {
        const contact = pick(event.clientX, event.clientY);
        if (contact) begin(contact, event.clientX, event.clientY);
        else { armed = false; release(); status(false, 'Ready · No surface touched'); return; }
      }
      if (!active || event.pointerId !== pointerID || event.button !== 0) return;
      event.stopImmediatePropagation();
      update(event.clientX, event.clientY, performance.now(), true);
      if (!queue || !active) return;
      active = false; ending = true; release();
      const revision = serial;
      status(true, 'Finishing stroke… · Esc to cancel');
      try {
        await queue.finish();
        if (revision !== serial) return;
        neutralUsed ||= (Array.isArray(target!.mesh.material) && target!.mesh.material.includes(neutral));
        callbacks.current.commit();
        before?.dispose(); before = null;
        const empty = target!.mesh.geometry.index?.count === 0;
        if (empty) useDevStore.getState().setMetrics({ validation: 'empty' });
        target = null; beforeMaterial = null; queue = null; ending = false;
        status(false, empty ? 'Object erased — Undo restores it' : 'Ready · One drag = one undo');
        // Reproject buffered clicks/drag points against the newly committed mesh.
        // Each release still produces its own history entry. Never replay dwell time.
        replaying = true;
        try {
          while (!ending && pending.length) {
            const input = pending.shift()!;
            if (input.kind === 'down') down(input.event, true);
            else if (input.kind === 'move') move(input.event);
            else void up(input.event);
          }
        } finally { replaying = false; }
        if (!ending) pendingPointer = null;
      } catch (error) { if (revision === serial) cancel(error instanceof Error ? error.message : String(error)); }
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); cancel(); }
    };
    const interrupted = () => cancel();
    const lost = () => { if (active || armed) cancel(); };
    const leave = () => { if (!active && !armed && !ending) { pointer = null; ball.visible = outline.visible = false; } };
    const wheel = () => cancel('Stroke cancelled before zoom');
    const unsubscribe = useDevStore.subscribe((state, previous) => {
      if (state.activeMethod !== previous.activeMethod || state.fluidEraser !== previous.fluidEraser) cancel('Stroke cancelled before changing eraser');
    });
    tick.current = now => {
      if ((active || armed || ending) && !camera.matrixWorld.equals(cameraMatrix)) { cancel('Stroke cancelled before camera navigation'); return; }
      if (!ending && pointer && now - lastTick >= 33) {
        lastTick = now;
        update(pointer.x, pointer.y, now);
      }
    };
    canvas.addEventListener('pointerdown', down, true);
    canvas.addEventListener('pointermove', move, true);
    canvas.addEventListener('pointerup', up, true);
    canvas.addEventListener('pointercancel', interrupted);
    canvas.addEventListener('lostpointercapture', lost);
    canvas.addEventListener('pointerleave', leave);
    canvas.addEventListener('wheel', wheel, true);
    window.addEventListener('keydown', key);
    window.addEventListener('blur', interrupted);
    status(false, 'Fluid beta · Surface brush ready');
    return () => {
      tick.current = () => {};
      cancel('Stroke cancelled before changing tools');
      unsubscribe(); worker?.dispose();
      canvas.removeEventListener('pointerdown', down, true);
      canvas.removeEventListener('pointermove', move, true);
      canvas.removeEventListener('pointerup', up, true);
      canvas.removeEventListener('pointercancel', interrupted);
      canvas.removeEventListener('lostpointercapture', lost);
      canvas.removeEventListener('pointerleave', leave);
      canvas.removeEventListener('wheel', wheel, true);
      window.removeEventListener('keydown', key);
      window.removeEventListener('blur', interrupted);
      for (const collider of colliders.values()) collider.geometry.dispose();
      scene.remove(ball, outline);
      ball.geometry.dispose(); ball.material.dispose(); outline.geometry.dispose(); outline.material.dispose();
      if (!neutralUsed) neutral.dispose();
    };
  }, [enabled, model, gl, camera, scene]);
  return null;
}
