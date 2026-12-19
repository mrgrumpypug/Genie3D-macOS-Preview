import React, { useEffect, useRef } from 'react';
import { useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { useActiveModelingSession, useModelingStore } from '../useModelingStore';
import {
  applySculptDab,
  beginSculptStroke,
  cancelSculptStroke,
  endSculptStroke,
  getSculptBVH,
  type SculptStrokeSession,
} from '../engines/sculptBrushes';
import type { SculptBrushKind } from '../types';

export interface SculptBrushControllerProps {
  /** Ref to ModelingSceneLayer's group containing primitives/combined/boolean meshes. */
  modelingRootRef: React.RefObject<THREE.Group | null>;
  /** Optional imported AI model Object3D for direct UV-preserving mesh sculpting. */
  importedObject?: THREE.Object3D | null;
  /** Called after an imported AI mesh finishes a sculpt stroke so SceneHistory can record undo. */
  onImportedMeshStrokeCommit?: (mesh: THREE.Mesh) => void;
  /** Called when a sculpt stroke locks/unlocks OrbitControls. */
  onOrbitLockChange?: (locked: boolean) => void;
  /** Optional enable flag (defaults to true when activeTool === 'sculpt'). */
  enabled?: boolean;
}

interface OrbitControlsLike {
  enabled: boolean;
}

const BRUSH_COLORS: Record<SculptBrushKind, string> = {
  draw: '#38bdf8',
  inflate: '#34d399',
  smooth: '#a78bfa',
  grab: '#fbbf24',
  flatten: '#f472b6',
};

const UP_VEC = new THREE.Vector3(0, 0, 1);

interface RayHit {
  mesh: THREE.Mesh;
  point: THREE.Vector3;
  normal: THREE.Vector3;
  distance: number;
}

export const SculptBrushController: React.FC<SculptBrushControllerProps> = ({
  modelingRootRef,
  importedObject = null,
  onImportedMeshStrokeCommit,
  onOrbitLockChange,
  enabled = true,
}) => {
  const session = useActiveModelingSession();
  const isActive = enabled && session.activeTool === 'sculpt' && !session.pendingPreview;

  const { gl, camera, scene, get: getThree } = useThree();

  const liveRef = useRef({
    brush: session.sculptBrush,
    radius: session.sculptRadius,
    strength: session.sculptStrength,
    selectedIds: session.selectedNodeIds,
    importedObject,
    onImportedMeshStrokeCommit,
    onOrbitLockChange,
    getThree,
  });

  useEffect(() => {
    liveRef.current = {
      brush: session.sculptBrush,
      radius: session.sculptRadius,
      strength: session.sculptStrength,
      selectedIds: session.selectedNodeIds,
      importedObject,
      onImportedMeshStrokeCommit,
      onOrbitLockChange,
      getThree,
    };
  }, [
    session.sculptBrush,
    session.sculptRadius,
    session.sculptStrength,
    session.selectedNodeIds,
    importedObject,
    onImportedMeshStrokeCommit,
    onOrbitLockChange,
    getThree,
  ]);

  useEffect(() => {
    if (!isActive) return;

    const canvas = gl.domElement;
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();

    // Build 3D surface-aligned brush ring preview
    const ringGroup = new THREE.Group();
    ringGroup.visible = false;
    ringGroup.renderOrder = 25;

    const ringGeo = new THREE.RingGeometry(0.92, 1.0, 48);
    const ringMat = new THREE.MeshBasicMaterial({
      color: BRUSH_COLORS[liveRef.current.brush],
      transparent: true,
      opacity: 0.92,
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.raycast = () => {};

    const discGeo = new THREE.CircleGeometry(0.92, 48);
    const discMat = new THREE.MeshBasicMaterial({
      color: BRUSH_COLORS[liveRef.current.brush],
      transparent: true,
      opacity: 0.14,
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    });
    const discMesh = new THREE.Mesh(discGeo, discMat);
    discMesh.raycast = () => {};

    ringGroup.add(ringMesh, discMesh);
    ringGroup.raycast = () => {};
    scene.add(ringGroup);

    let activeStroke: SculptStrokeSession | null = null;
    let activePointerId: number | null = null;
    let grabPlane: THREE.Plane | null = null;
    let lastGrabPoint = new THREE.Vector3();
    let lastDabPoint = new THREE.Vector3();

    const setOrbitLocked = (locked: boolean) => {
      const ctrl = liveRef.current.getThree().controls as OrbitControlsLike | null;
      if (ctrl) {
        ctrl.enabled = !locked;
      }
      liveRef.current.onOrbitLockChange?.(locked);
    };

    const collectTargetMeshes = (): THREE.Mesh[] => {
      const targets: THREE.Mesh[] = [];
      const addFromRoot = (root: THREE.Object3D | null | undefined) => {
        if (!root) return;
        root.traverseVisible((obj) => {
          if (
            obj instanceof THREE.Mesh &&
            obj.visible &&
            obj.geometry?.getAttribute('position')?.count >= 3 &&
            !obj.userData?.modelingPreview
          ) {
            targets.push(obj);
          }
        });
      };
      addFromRoot(modelingRootRef.current);
      addFromRoot(liveRef.current.importedObject);
      return targets;
    };

    const setRayFromEvent = (clientX: number, clientY: number): boolean => {
      const rect = canvas.getBoundingClientRect();
      if (
        clientX < rect.left ||
        clientX >= rect.right ||
        clientY < rect.top ||
        clientY >= rect.bottom
      ) {
        return false;
      }
      ndc.set(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -((clientY - rect.top) / rect.height) * 2 + 1
      );
      raycaster.setFromCamera(ndc, camera);
      return true;
    };

    const raycastMeshes = (
      clientX: number,
      clientY: number,
      restrictToMesh?: THREE.Mesh
    ): RayHit | null => {
      if (!setRayFromEvent(clientX, clientY)) return null;
      const targets = restrictToMesh ? [restrictToMesh] : collectTargetMeshes();
      if (targets.length === 0) return null;

      let best: RayHit | null = null;
      const localRay = new THREE.Ray();
      const invMat = new THREE.Matrix4();
      const normalMat = new THREE.Matrix3();

      for (const mesh of targets) {
        if (!mesh.visible) continue;
        mesh.updateWorldMatrix(true, false);
        const bvh = getSculptBVH(mesh.geometry);
        if (bvh) {
          invMat.copy(mesh.matrixWorld).invert();
          localRay.copy(raycaster.ray).applyMatrix4(invMat);
          const hit = bvh.raycastFirst(localRay, THREE.FrontSide);
          if (!hit) continue;
          const worldPt = hit.point.clone().applyMatrix4(mesh.matrixWorld);
          const dist = raycaster.ray.origin.distanceTo(worldPt);
          if (!best || dist < best.distance) {
            const worldN = new THREE.Vector3(0, 1, 0);
            if (hit.face) {
              normalMat.getNormalMatrix(mesh.matrixWorld);
              worldN.copy(hit.face.normal).applyMatrix3(normalMat).normalize();
            }
            best = { mesh, point: worldPt, normal: worldN, distance: dist };
          }
        } else {
          const hits = raycaster.intersectObject(mesh, false);
          if (hits.length > 0 && (!best || hits[0].distance < best.distance)) {
            const worldN = new THREE.Vector3(0, 1, 0);
            if (hits[0].face) {
              normalMat.getNormalMatrix(mesh.matrixWorld);
              worldN.copy(hits[0].face.normal).applyMatrix3(normalMat).normalize();
            }
            best = {
              mesh,
              point: hits[0].point.clone(),
              normal: worldN,
              distance: hits[0].distance,
            };
          }
        }
      }

      return best;
    };

    const updateRingPreview = (hit: RayHit | null) => {
      const { brush, radius } = liveRef.current;
      const color = BRUSH_COLORS[brush];
      ringMat.color.set(color);
      discMat.color.set(color);

      if (!hit) {
        ringGroup.visible = false;
        return;
      }

      ringGroup.visible = true;
      ringGroup.position.copy(hit.point).addScaledVector(hit.normal, 0.0025);
      ringGroup.quaternion.setFromUnitVectors(UP_VEC, hit.normal);
      ringGroup.scale.setScalar(radius);
    };

    const finishStroke = (cancelled = false) => {
      if (activePointerId !== null && canvas.hasPointerCapture(activePointerId)) {
        canvas.releasePointerCapture(activePointerId);
      }
      activePointerId = null;
      grabPlane = null;
      setOrbitLocked(false);

      if (!activeStroke) return;
      const stroke = activeStroke;
      activeStroke = null;

      if (cancelled) {
        cancelSculptStroke(stroke);
        return;
      }

      const resultMeshData = endSculptStroke(stroke);
      if (!resultMeshData) return;

      const nodeId = stroke.mesh.userData?.modelingNodeId as string | undefined;
      if (nodeId) {
        useModelingStore
          .getState()
          .updateNodeMesh(nodeId, resultMeshData, `Sculpt (${stroke.brush})`);
      } else {
        liveRef.current.onImportedMeshStrokeCommit?.(stroke.mesh);
        useModelingStore.getState().recordSculptRefStroke(`Sculpt (${stroke.brush})`);
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      // Right-drag (button 2) or middle-drag (button 1) must pass through to OrbitControls
      if (e.button !== 0 || activeStroke) return;

      const hit = raycastMeshes(e.clientX, e.clientY);
      if (!hit) return;

      e.preventDefault();
      e.stopImmediatePropagation();

      activePointerId = e.pointerId;
      canvas.setPointerCapture(e.pointerId);
      setOrbitLocked(true);

      const { brush, radius, strength } = liveRef.current;
      const invert = e.altKey || e.ctrlKey || e.metaKey;

      const stroke = beginSculptStroke(hit.mesh, brush, {
        brush,
        worldPoint: hit.point,
        worldNormal: hit.normal,
        radius,
        strength,
        invert,
      });
      if (!stroke) {
        setOrbitLocked(false);
        return;
      }

      activeStroke = stroke;
      lastDabPoint.copy(hit.point);

      if (brush === 'grab') {
        const camDir = new THREE.Vector3();
        camera.getWorldDirection(camDir).negate();
        grabPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(camDir, hit.point);
        lastGrabPoint.copy(hit.point);
      } else {
        applySculptDab(stroke, {
          brush,
          worldPoint: hit.point,
          worldNormal: hit.normal,
          radius,
          strength,
          invert,
        });
      }

      updateRingPreview(hit);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (activeStroke && e.pointerId === activePointerId) {
        e.stopImmediatePropagation();
        const { brush, radius, strength } = liveRef.current;
        const invert = e.altKey || e.ctrlKey || e.metaKey;

        if (brush === 'grab' && grabPlane) {
          if (!setRayFromEvent(e.clientX, e.clientY)) return;
          const nextPt = new THREE.Vector3();
          if (!raycaster.ray.intersectPlane(grabPlane, nextPt)) return;
          const delta = nextPt.clone().sub(lastGrabPoint);
          lastGrabPoint.copy(nextPt);

          applySculptDab(activeStroke, {
            brush,
            worldPoint: nextPt,
            worldNormal: UP_VEC,
            radius,
            strength,
            worldDelta: delta,
            invert,
          });
          ringGroup.position.copy(nextPt);
          return;
        }

        const hit = raycastMeshes(e.clientX, e.clientY, activeStroke.mesh);
        updateRingPreview(hit);
        if (!hit) return;

        // Apply dab if moved meaningfully (or step smoothly for continuous strokes)
        const dist = hit.point.distanceTo(lastDabPoint);
        const step = Math.max(0.005, radius * 0.25);
        if (dist >= step * 0.35) {
          applySculptDab(activeStroke, {
            brush,
            worldPoint: hit.point,
            worldNormal: hit.normal,
            radius,
            strength,
            invert,
          });
          lastDabPoint.copy(hit.point);
        }
        return;
      }

      // Hover preview when not dragging
      if (!activeStroke) {
        const hit = raycastMeshes(e.clientX, e.clientY);
        updateRingPreview(hit);
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (activeStroke && e.pointerId === activePointerId) {
        e.stopImmediatePropagation();
        finishStroke(false);
      }
    };

    const onPointerCancel = () => {
      if (activeStroke) {
        finishStroke(true);
      }
    };

    const onPointerLeave = () => {
      if (!activeStroke) {
        ringGroup.visible = false;
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeStroke) {
        e.preventDefault();
        finishStroke(true);
      }
    };

    canvas.addEventListener('pointerdown', onPointerDown, true);
    canvas.addEventListener('pointermove', onPointerMove, true);
    canvas.addEventListener('pointerup', onPointerUp, true);
    canvas.addEventListener('pointercancel', onPointerCancel);
    canvas.addEventListener('lostpointercapture', onPointerCancel);
    canvas.addEventListener('pointerleave', onPointerLeave);
    window.addEventListener('keydown', onKeyDown);

    return () => {
      if (activeStroke) {
        finishStroke(true);
      }
      setOrbitLocked(false);
      canvas.removeEventListener('pointerdown', onPointerDown, true);
      canvas.removeEventListener('pointermove', onPointerMove, true);
      canvas.removeEventListener('pointerup', onPointerUp, true);
      canvas.removeEventListener('pointercancel', onPointerCancel);
      canvas.removeEventListener('lostpointercapture', onPointerCancel);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      window.removeEventListener('keydown', onKeyDown);

      scene.remove(ringGroup);
      ringGeo.dispose();
      ringMat.dispose();
      discGeo.dispose();
      discMat.dispose();
    };
  }, [isActive, gl, camera, scene, modelingRootRef]);

  return null;
};
