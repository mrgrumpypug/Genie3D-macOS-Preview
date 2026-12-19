import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type ThreeEvent, useThree } from '@react-three/fiber';
import { TransformControls } from '@react-three/drei';
import type { TransformControls as TransformControlsImpl } from 'three-stdlib';
import * as THREE from 'three';
import { useActiveModelingSession, useModelingStore } from '../useModelingStore';
import {
  buildPrimitiveGeometry,
  meshDataToBufferGeometry,
} from '../scenePersistence';
import type {
  BooleanResultNode,
  MeshBufferData,
  PrimitiveNode,
  SceneNode,
  SdfBlendNode,
} from '../types';

export interface ModelingSceneLayerProps {
  /** Ref populated with the Three.js Group containing all committed modeling meshes (excludes gizmos & unapplied previews). */
  sceneRootRef?: React.RefObject<THREE.Group | null>;
  /** Optional reference to the imported AI model Object3D in Viewport3D so TransformControls & visibility can sync. */
  importedObject?: THREE.Object3D | null;
  /** Called whenever TransformControls drag locks/unlocks OrbitControls. */
  onOrbitLockChange?: (locked: boolean) => void;
  /** Optional viewport wireframe override. */
  wireframe?: boolean;
}

interface OrbitControlsLike {
  enabled: boolean;
}

interface NodeMeshProps {
  node: PrimitiveNode | SdfBlendNode | BooleanResultNode;
  isSelected: boolean;
  wireframe: boolean;
  interactiveSelection: boolean;
  additiveOnClick: boolean;
  onSelect: (id: string, additive: boolean) => void;
  registerMeshRef: (id: string, mesh: THREE.Mesh | null) => void;
}

const NodeMesh: React.FC<NodeMeshProps> = ({
  node,
  isSelected,
  wireframe,
  interactiveSelection,
  additiveOnClick,
  onSelect,
  registerMeshRef,
}) => {
  const meshRef = useRef<THREE.Mesh | null>(null);

  const primitiveKind = node.kind === 'primitive' ? node.primitive : null;
  const primitiveParams = node.kind === 'primitive' ? node.params : null;
  const meshSource = node.kind === 'primitive' ? node.sculptedMesh : node.mesh;

  // Build BufferGeometry for this node; dispose previous geometry on change or unmount.
  const geometry = useMemo(() => {
    if (primitiveKind && primitiveParams) {
      return meshSource
        ? meshDataToBufferGeometry(meshSource)
        : buildPrimitiveGeometry(primitiveKind, primitiveParams);
    }
    if (!meshSource) {
      return new THREE.BufferGeometry();
    }
    return meshDataToBufferGeometry(meshSource);
  }, [primitiveKind, primitiveParams, meshSource]);

  useEffect(() => {
    return () => {
      geometry.dispose();
    };
  }, [geometry]);

  const setRef = useCallback(
    (instance: THREE.Mesh | null) => {
      meshRef.current = instance;
      registerMeshRef(node.id, instance);
    },
    [node.id, registerMeshRef]
  );

  const handleClick = useCallback(
    (e: ThreeEvent<MouseEvent>) => {
      if (!interactiveSelection) return;
      e.stopPropagation();
      onSelect(node.id, e.shiftKey || additiveOnClick);
    },
    [interactiveSelection, onSelect, node.id, additiveOnClick]
  );

  const opacity = node.material.opacity ?? 1;

  return (
    <mesh
      ref={setRef}
      name={node.name}
      visible={node.visible}
      position={node.transform.position}
      rotation={node.transform.rotation}
      scale={node.transform.scale}
      geometry={geometry}
      castShadow
      receiveShadow
      userData={{
        modelingNodeId: node.id,
        modelingNodeKind: node.kind,
        uvsInvalidated:
          node.kind === 'sdf_blend' || node.kind === 'boolean_result'
            ? node.uvsInvalidated
            : false,
      }}
      onClick={handleClick}
    >
      <meshStandardMaterial
        color={node.material.color}
        roughness={node.material.roughness}
        metalness={node.material.metalness}
        transparent={opacity < 1}
        opacity={opacity}
        wireframe={wireframe}
        emissive={isSelected ? '#2563eb' : '#000000'}
        emissiveIntensity={isSelected ? 0.22 : 0}
        side={THREE.DoubleSide}
      />
    </mesh>
  );
};

interface PendingPreviewMeshProps {
  meshData: MeshBufferData;
  wireframe: boolean;
}

const PendingPreviewMesh: React.FC<PendingPreviewMeshProps> = ({
  meshData,
  wireframe,
}) => {
  const geometry = useMemo(() => meshDataToBufferGeometry(meshData), [meshData]);

  useEffect(() => {
    return () => {
      geometry.dispose();
    };
  }, [geometry]);

  return (
    <mesh geometry={geometry} userData={{ modelingPreview: true }} renderOrder={15}>
      <meshStandardMaterial
        color="#38bdf8"
        roughness={0.35}
        metalness={0.15}
        transparent
        opacity={0.78}
        wireframe={wireframe}
        emissive="#0284c7"
        emissiveIntensity={0.18}
        side={THREE.DoubleSide}
      />
    </mesh>
  );
};

export const ModelingSceneLayer: React.FC<ModelingSceneLayerProps> = ({
  sceneRootRef,
  importedObject = null,
  onOrbitLockChange,
  wireframe = false,
}) => {
  const session = useActiveModelingSession();
  const selectNode = useModelingStore((s) => s.selectNode);
  const updateNodeTransform = useModelingStore((s) => s.updateNodeTransform);

  const getThree = useThree((s) => s.get);
  const internalGroupRef = useRef<THREE.Group | null>(null);
  const [meshMap, setMeshMap] = useState<Record<string, THREE.Mesh>>({});
  const transformControlsRef = useRef<TransformControlsImpl | null>(null);
  const isDraggingGizmoRef = useRef(false);

  const setGroupRef = useCallback(
    (group: THREE.Group | null) => {
      internalGroupRef.current = group;
      if (sceneRootRef) {
        (sceneRootRef as React.MutableRefObject<THREE.Group | null>).current = group;
      }
    },
    [sceneRootRef]
  );

  const registerMeshRef = useCallback((id: string, mesh: THREE.Mesh | null) => {
    setMeshMap((prev) => {
      if (mesh && prev[id] === mesh) return prev;
      if (!mesh && !(id in prev)) return prev;
      const next = { ...prev };
      if (mesh) {
        next[id] = mesh;
      } else {
        delete next[id];
      }
      return next;
    });
  }, []);

  // Sync importedObject visibility if an imported_mesh node exists in session
  useEffect(() => {
    if (!importedObject) return;
    const importedNode = session.nodes.find((n) => n.kind === 'imported_mesh');
    if (importedNode) {
      importedObject.visible = importedNode.visible;
    }
  }, [importedObject, session.nodes]);

  // Resolve the primary selected Three.js Object3D for TransformControls
  const primarySelectedId =
    session.selectedNodeIds.length > 0 ? session.selectedNodeIds[0] : null;

  const selectedTargetObj = useMemo<THREE.Object3D | null>(() => {
    if (session.activeTool !== 'transform' || !primarySelectedId || session.pendingPreview) {
      return null;
    }
    const node = session.nodes.find((n) => n.id === primarySelectedId);
    if (!node || !node.visible) {
      return null;
    }
    if (node.kind === 'imported_mesh') {
      return importedObject ?? null;
    }
    return meshMap[primarySelectedId] ?? null;
  }, [
    session.activeTool,
    session.nodes,
    session.pendingPreview,
    primarySelectedId,
    importedObject,
    meshMap,
  ]);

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

  const commitSelectedTransform = useCallback(() => {
    if (!primarySelectedId || !selectedTargetObj) return;
    updateNodeTransform(
      primarySelectedId,
      {
        position: [
          selectedTargetObj.position.x,
          selectedTargetObj.position.y,
          selectedTargetObj.position.z,
        ],
        rotation: [
          selectedTargetObj.rotation.x,
          selectedTargetObj.rotation.y,
          selectedTargetObj.rotation.z,
        ],
        scale: [
          selectedTargetObj.scale.x,
          selectedTargetObj.scale.y,
          selectedTargetObj.scale.z,
        ],
      },
      true
    );
  }, [primarySelectedId, selectedTargetObj, updateNodeTransform]);

  // Attach Three.js TransformControls 'dragging-changed' event so OrbitControls is
  // reliably disabled during gizmo drag and one Undo snapshot is pushed on drag end.
  useEffect(() => {
    const tc = transformControlsRef.current;
    if (!tc) return;

    const handleDraggingChanged = (event: { value?: boolean }) => {
      const dragging = Boolean(event.value);
      isDraggingGizmoRef.current = dragging;
      setOrbitLocked(dragging);
      if (!dragging) {
        commitSelectedTransform();
      }
    };

    const emitter = tc as unknown as {
      addEventListener: (type: string, fn: (e: { value?: boolean }) => void) => void;
      removeEventListener: (type: string, fn: (e: { value?: boolean }) => void) => void;
    };
    emitter.addEventListener('dragging-changed', handleDraggingChanged);
    return () => {
      emitter.removeEventListener('dragging-changed', handleDraggingChanged);
      if (isDraggingGizmoRef.current) {
        isDraggingGizmoRef.current = false;
        setOrbitLocked(false);
      }
    };
  }, [selectedTargetObj, setOrbitLocked, commitSelectedTransform]);

  const interactiveSelection =
    session.activeTool === 'select' ||
    session.activeTool === 'transform' ||
    session.activeTool === 'combine' ||
    session.activeTool === 'cut' ||
    session.activeTool === 'repair';

  const additiveOnClick = session.activeTool === 'combine';
  const selectedSet = useMemo(
    () => new Set(session.selectedNodeIds),
    [session.selectedNodeIds]
  );

  const renderableNodes = useMemo(
    () =>
      session.nodes.filter(
        (n): n is PrimitiveNode | SdfBlendNode | BooleanResultNode =>
          n.kind !== 'imported_mesh'
      ),
    [session.nodes]
  );

  // If a pending combine/boolean preview is active, hide its source nodes visually during preview
  const hiddenForPreviewSet = useMemo(() => {
    const set = new Set<string>();
    const op = session.pendingPreview?.op;
    if (!op) return set;
    if (op.kind === 'sdf_combine' || op.kind === 'boolean') {
      op.targetIds.forEach((id) => set.add(id));
    } else if (op.kind === 'plane_cut' || op.kind === 'repair') {
      set.add(op.targetId);
    }
    return set;
  }, [session.pendingPreview]);

  return (
    <>
      <group
        ref={setGroupRef}
        name="Genie3DModelingScene"
        onPointerMissed={(e) => {
          if (interactiveSelection && e.type === 'click' && !isDraggingGizmoRef.current) {
            selectNode(null);
          }
        }}
      >
        {renderableNodes.map((node: SceneNode) => {
          if (node.kind === 'imported_mesh') return null;
          const isHiddenByPreview = hiddenForPreviewSet.has(node.id);
          const effectiveNode = isHiddenByPreview ? { ...node, visible: false } : node;
          return (
            <NodeMesh
              key={node.id}
              node={effectiveNode}
              isSelected={selectedSet.has(node.id)}
              wireframe={wireframe}
              interactiveSelection={interactiveSelection}
              additiveOnClick={additiveOnClick}
              onSelect={selectNode}
              registerMeshRef={registerMeshRef}
            />
          );
        })}
      </group>

      {session.pendingPreview && (
        <PendingPreviewMesh
          meshData={session.pendingPreview.mesh}
          wireframe={wireframe}
        />
      )}

      {session.activeTool === 'transform' &&
        selectedTargetObj &&
        !session.pendingPreview && (
          <TransformControls
            ref={transformControlsRef}
            object={selectedTargetObj}
            mode={session.transformMode}
            showX={session.axisConstraint === 'free' || session.axisConstraint === 'x'}
            showY={session.axisConstraint === 'free' || session.axisConstraint === 'y'}
            showZ={session.axisConstraint === 'free' || session.axisConstraint === 'z'}
            translationSnap={session.snapEnabled ? 0.1 : null}
            rotationSnap={session.snapEnabled ? Math.PI / 12 : null}
            scaleSnap={session.snapEnabled ? 0.1 : null}
            onMouseDown={() => {
              isDraggingGizmoRef.current = true;
              setOrbitLocked(true);
            }}
            onMouseUp={() => {
              if (isDraggingGizmoRef.current) {
                isDraggingGizmoRef.current = false;
                setOrbitLocked(false);
                commitSelectedTransform();
              }
            }}
          />
        )}
    </>
  );
};
