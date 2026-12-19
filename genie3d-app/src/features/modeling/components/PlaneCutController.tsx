import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
} from 'react';
import { type ThreeEvent, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { useActiveModelingSession, useModelingStore } from '../useModelingStore';
import { geometryAdapter, isAbortError } from '../geometryAdapter';
import {
  bufferGeometryToMeshData,
  primitiveToMeshBuffer,
} from '../scenePersistence';
import type { CutAxis, MeshBufferData, SceneNode } from '../types';

export interface PlaneCutControllerHandle {
  previewCut: () => Promise<void>;
  applyCut: () => Promise<void>;
  cancelCut: () => void;
}

export interface PlaneCutControllerProps {
  /** Ref to ModelingSceneLayer's group containing primitives/combined/boolean meshes. */
  modelingRootRef: React.RefObject<THREE.Group | null>;
  /** Optional imported AI model Object3D for plane cutting AI meshes non-destructively. */
  importedObject?: THREE.Object3D | null;
  /** Called when dragging the cut plane locks/unlocks OrbitControls. */
  onOrbitLockChange?: (locked: boolean) => void;
  /** Optional enable flag (defaults to true when activeTool === 'cut'). */
  enabled?: boolean;
}

interface OrbitControlsLike {
  enabled: boolean;
}

function getAxisRotation(axis: CutAxis): [number, number, number] {
  switch (axis) {
    case 'x':
      return [0, Math.PI / 2, 0];
    case 'y':
      return [Math.PI / 2, 0, 0];
    case 'z':
      return [0, 0, 0];
  }
}

function getAxisVector(axis: CutAxis): THREE.Vector3 {
  switch (axis) {
    case 'x':
      return new THREE.Vector3(1, 0, 0);
    case 'y':
      return new THREE.Vector3(0, 1, 0);
    case 'z':
      return new THREE.Vector3(0, 0, 1);
  }
}

/**
 * Extracts world-space (or node-baked) MeshBufferData from the target node
 * for plane-cut / Boolean operations.
 */
function extractTargetMeshBuffer(
  node: SceneNode,
  importedObject: THREE.Object3D | null | undefined
): MeshBufferData | null {
  if (node.kind === 'primitive') {
    if (node.sculptedMesh) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute(
        'position',
        new THREE.BufferAttribute(new Float32Array(node.sculptedMesh.positions), 3)
      );
      geo.setAttribute(
        'normal',
        new THREE.BufferAttribute(new Float32Array(node.sculptedMesh.normals), 3)
      );
      if (node.sculptedMesh.uvs) {
        geo.setAttribute(
          'uv',
          new THREE.BufferAttribute(new Float32Array(node.sculptedMesh.uvs), 2)
        );
      }
      geo.setIndex(new THREE.BufferAttribute(new Uint32Array(node.sculptedMesh.indices), 1));
      const mat = new THREE.Matrix4().compose(
        new THREE.Vector3(...node.transform.position),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(...node.transform.rotation)),
        new THREE.Vector3(...node.transform.scale)
      );
      geo.applyMatrix4(mat);
      const data = bufferGeometryToMeshData(geo);
      geo.dispose();
      return data;
    }
    return primitiveToMeshBuffer(node.primitive, node.params, node.transform);
  }

  if (node.kind === 'sdf_blend' || node.kind === 'boolean_result') {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array(node.mesh.positions), 3)
    );
    geo.setAttribute(
      'normal',
      new THREE.BufferAttribute(new Float32Array(node.mesh.normals), 3)
    );
    if (node.mesh.uvs) {
      geo.setAttribute(
        'uv',
        new THREE.BufferAttribute(new Float32Array(node.mesh.uvs), 2)
      );
    }
    geo.setIndex(new THREE.BufferAttribute(new Uint32Array(node.mesh.indices), 1));
    const mat = new THREE.Matrix4().compose(
      new THREE.Vector3(...node.transform.position),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(...node.transform.rotation)),
      new THREE.Vector3(...node.transform.scale)
    );
    geo.applyMatrix4(mat);
    const data = bufferGeometryToMeshData(geo);
    geo.dispose();
    return data;
  }

  if (node.kind === 'imported_mesh' && importedObject) {
    let foundMesh: THREE.Mesh | null = null;
    importedObject.traverseVisible((obj) => {
      if (!foundMesh && obj instanceof THREE.Mesh && obj.geometry?.getAttribute('position')) {
        foundMesh = obj;
      }
    });
    if (!foundMesh) return null;
    const meshObj = foundMesh as THREE.Mesh;
    meshObj.updateWorldMatrix(true, false);
    const cloned = meshObj.geometry.clone();
    cloned.applyMatrix4(meshObj.matrixWorld);
    const data = bufferGeometryToMeshData(cloned);
    cloned.dispose();
    return data;
  }

  return null;
}

export const PlaneCutController = forwardRef<
  PlaneCutControllerHandle,
  PlaneCutControllerProps
>(({ modelingRootRef, importedObject = null, onOrbitLockChange, enabled = true }, ref) => {
  const session = useActiveModelingSession();
  const isActive = enabled && session.activeTool === 'cut';

  const { gl, camera, get: getThree } = useThree();

  const abortRef = useRef<AbortController | null>(null);
  const draggingRef = useRef(false);
  const dragStartOffsetRef = useRef(0);
  const dragPlaneRef = useRef(new THREE.Plane());
  const dragStartPointRef = useRef(new THREE.Vector3());

  // Resolve target node: primary selected visible node, or first visible node
  const targetNode = useMemo(() => {
    const visibleNodes = session.nodes.filter((n) => n.visible);
    if (session.selectedNodeIds.length > 0) {
      const selected = visibleNodes.find((n) => n.id === session.selectedNodeIds[0]);
      if (selected) return selected;
    }
    return visibleNodes[0] ?? null;
  }, [session.nodes, session.selectedNodeIds]);

  // Compute target bounding box center & size for well-proportioned cut plane
  const targetBounds = useMemo(() => {
    const box = new THREE.Box3();
    if (targetNode) {
      if (targetNode.kind === 'imported_mesh' && importedObject) {
        box.setFromObject(importedObject);
      } else if (modelingRootRef.current) {
        modelingRootRef.current.traverseVisible((obj) => {
          if (obj instanceof THREE.Mesh && obj.userData?.modelingNodeId === targetNode.id) {
            box.expandByObject(obj);
          }
        });
      }
    }
    if (box.isEmpty()) {
      box.set(new THREE.Vector3(-0.75, -0.75, -0.75), new THREE.Vector3(0.75, 0.75, 0.75));
    }
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const span = Math.max(size.x, size.y, size.z, 0.8) * 1.45;
    return { center, span };
  }, [targetNode, importedObject, modelingRootRef, isActive]);

  const planeGeo = useMemo(
    () => new THREE.PlaneGeometry(targetBounds.span, targetBounds.span),
    [targetBounds.span]
  );
  const edgesGeo = useMemo(() => new THREE.EdgesGeometry(planeGeo), [planeGeo]);
  const arrowGeo = useMemo(() => new THREE.ConeGeometry(0.045, 0.14, 16), []);

  useEffect(() => {
    return () => {
      planeGeo.dispose();
      edgesGeo.dispose();
    };
  }, [planeGeo, edgesGeo]);

  useEffect(() => {
    return () => {
      arrowGeo.dispose();
    };
  }, [arrowGeo]);

  const setOrbitLocked = useCallback(
    (locked: boolean) => {
      const ctrl = getThree().controls as OrbitControlsLike | null;
      if (ctrl) {
        ctrl.enabled = !locked;
      }
      onOrbitLockChange?.(locked);
    },
    [getThree, onOrbitLockChange]
  );

  const runPreview = useCallback(async () => {
    if (!targetNode) return;
    const meshData = extractTargetMeshBuffer(targetNode, importedObject);
    if (!meshData) return;

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    const store = useModelingStore.getState();
    store.setBusy(true, 'Computing plane cut…');
    store.setError(null);

    try {
      const result = await geometryAdapter.planeCut(
        meshData,
        session.cutAxis,
        session.cutOffset,
        session.cutFlip,
        ac.signal
      );
      if (ac.signal.aborted) return;

      store.setPendingPreview({
        op: {
          kind: 'plane_cut',
          axis: session.cutAxis,
          offset: session.cutOffset,
          flip: session.cutFlip,
          targetId: targetNode.id,
        },
        mesh: result.mesh,
        uvsInvalidated: result.uvsInvalidated,
        uvInvalidationReason: result.uvInvalidationReason,
        engine: result.engine,
      });
    } catch (err) {
      if (!isAbortError(err)) {
        store.setError(err instanceof Error ? err.message : 'Plane cut failed.');
      }
    } finally {
      if (abortRef.current === ac) {
        store.setBusy(false, null);
      }
    }
  }, [
    targetNode,
    importedObject,
    session.cutAxis,
    session.cutOffset,
    session.cutFlip,
  ]);

  const applyCut = useCallback(async () => {
    const store = useModelingStore.getState();
    const activeSession = store.sessions[store.activeSessionId];
    if (activeSession?.pendingPreview?.op.kind === 'plane_cut') {
      store.applyPreview();
      return;
    }
    await runPreview();
    const updated = useModelingStore.getState().sessions[store.activeSessionId];
    if (updated?.pendingPreview?.op.kind === 'plane_cut') {
      useModelingStore.getState().applyPreview();
    }
  }, [runPreview]);

  const cancelCut = useCallback(() => {
    abortRef.current?.abort();
    geometryAdapter.cancelChannel('plane_cut');
    const store = useModelingStore.getState();
    store.cancelPreview();
    store.setBusy(false, null);
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      previewCut: runPreview,
      applyCut,
      cancelCut,
    }),
    [runPreview, applyCut, cancelCut]
  );

  // Cancel in-flight request if tool changes away from cut
  useEffect(() => {
    if (!isActive) {
      abortRef.current?.abort();
      if (draggingRef.current) {
        draggingRef.current = false;
        setOrbitLocked(false);
      }
    }
  }, [isActive, setOrbitLocked]);

  // Handle interactive dragging of the cut plane along its axis
  useEffect(() => {
    if (!isActive) return;

    const canvas = gl.domElement;
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();

    const onPointerMove = (e: PointerEvent) => {
      if (!draggingRef.current) return;
      const rect = canvas.getBoundingClientRect();
      ndc.set(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1
      );
      raycaster.setFromCamera(ndc, camera);
      const hitPt = new THREE.Vector3();
      if (!raycaster.ray.intersectPlane(dragPlaneRef.current, hitPt)) return;
      const axisVec = getAxisVector(session.cutAxis);
      const delta = hitPt.sub(dragStartPointRef.current).dot(axisVec);
      const nextOffset = Math.max(-2.5, Math.min(2.5, dragStartOffsetRef.current + delta));
      useModelingStore.getState().setCutOffset(Number(nextOffset.toFixed(3)));
    };

    const onPointerUp = () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      setOrbitLocked(false);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      if (draggingRef.current) {
        draggingRef.current = false;
        setOrbitLocked(false);
      }
    };
  }, [isActive, gl, camera, session.cutAxis, setOrbitLocked]);

  const handlePlanePointerDown = useCallback(
    (e: ThreeEvent<PointerEvent>) => {
      if (e.button !== 0 || !isActive) return;
      e.stopPropagation();
      draggingRef.current = true;
      dragStartOffsetRef.current = session.cutOffset;
      dragStartPointRef.current.copy(e.point);

      const camDir = new THREE.Vector3();
      camera.getWorldDirection(camDir);
      const axisVec = getAxisVector(session.cutAxis);
      // Plane containing the cut axis and facing the camera as closely as possible
      const tangent = new THREE.Vector3().crossVectors(axisVec, camDir);
      const planeNormal =
        tangent.lengthSq() > 1e-5
          ? new THREE.Vector3().crossVectors(tangent, axisVec).normalize()
          : camDir.clone().negate();
      dragPlaneRef.current.setFromNormalAndCoplanarPoint(planeNormal, e.point);
      setOrbitLocked(true);
    },
    [isActive, session.cutOffset, session.cutAxis, camera, setOrbitLocked]
  );

  if (!isActive) return null;

  const axisPos: [number, number, number] = [
    session.cutAxis === 'x' ? session.cutOffset : targetBounds.center.x,
    session.cutAxis === 'y' ? session.cutOffset : targetBounds.center.y,
    session.cutAxis === 'z' ? session.cutOffset : targetBounds.center.z,
  ];
  const planeRot = getAxisRotation(session.cutAxis);
  const keepSign = session.cutFlip ? -1 : 1;

  // Cone tip points in the kept half-space direction
  const arrowLocalRot: [number, number, number] =
    keepSign > 0 ? [Math.PI / 2, 0, 0] : [-Math.PI / 2, 0, 0];

  return (
    <group position={axisPos} rotation={planeRot} name="Genie3DPlaneCutGizmo">
      <mesh
        geometry={planeGeo}
        onPointerDown={handlePlanePointerDown}
        renderOrder={22}
      >
        <meshBasicMaterial
          color="#f97316"
          transparent
          opacity={0.2}
          side={THREE.DoubleSide}
          depthWrite={false}
        />
      </mesh>
      <lineSegments geometry={edgesGeo} renderOrder={23}>
        <lineBasicMaterial color="#fb923c" transparent opacity={0.95} />
      </lineSegments>
      {/* Normal arrow indicating kept side */}
      <mesh
        geometry={arrowGeo}
        position={[0, 0, keepSign * 0.12]}
        rotation={arrowLocalRot}
        renderOrder={24}
      >
        <meshBasicMaterial color="#38bdf8" transparent opacity={0.9} />
      </mesh>
    </group>
  );
});

PlaneCutController.displayName = 'PlaneCutController';
