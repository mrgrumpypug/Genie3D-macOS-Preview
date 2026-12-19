import { useStageNavigation } from '../features/navigation/store';
import { companionWorkspace } from '../features/phone/workspaceDesktop';
import {
  DEFAULT_PREVIEW_EDIT_STATE,
  sanitizePreviewEditState,
  type PreviewEditPayload,
  type PreviewEditState,
  type PreviewLightingPreset,
  type PreviewMaterialPreset,
} from '../features/phone/workspaceProtocol';
import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Canvas, useThree, useFrame } from '@react-three/fiber';
import { OrbitControls, Grid, Center, Environment } from '@react-three/drei';
import { StudioLighting } from './StudioLighting';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { OBJExporter } from 'three/examples/jsm/exporters/OBJExporter.js';
import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js';
import { ConvexHull } from 'three/examples/jsm/math/ConvexHull.js';
import { motion, AnimatePresence } from 'framer-motion';
import { EraserController } from '../features/sculpting/core/EraserController';
import { validateWatertightTopology } from '../features/sculpting/utils/WatertightValidator';
import { denseViewportPolicy, validateTopologyAsync } from '../features/sculpting/utils/topologyAsync';
import { useDevStore } from '../store/useDevStore';
import { FluidEraser } from '../features/sculpting/components/FluidEraser';
import { SceneHistory } from '../features/sculpting/core/SceneHistory';
import { MeshSelection } from '../features/sculpting/components/MeshSelection';
import type { MeshSelectionHandle, SelectionState } from '../features/sculpting/components/MeshSelection';
import type { SelectionMode, SelectionTool } from '../features/sculpting/core/selectionVolume';
import { useProjectStore } from '../store/useProjectStore';
import { runProjectNavigation, useProjectExplorer, useProjectNavigationGuard } from '../store/useProjectExplorer';
import { ProjectExplorerToggle } from './ProjectExplorer';
import { useToolStore } from '../store/useToolStore';
import { useViewportEdits } from '../store/useViewportEdits';
import { FloatingToolRail } from './ToolRail/FloatingToolRail';
import { ViewportRegenerate } from './ToolRail/ViewportControls';
import { TOOL_HINT_MS, ViewportHint } from './ToolRail/ViewportHint';
import { ModelingContextBar, type MeshSelectionControlsProps } from './ToolRail/ModelingContextBar';
import { ModelingSceneLayer } from '../features/modeling/components/ModelingSceneLayer';
import { SculptBrushController } from '../features/modeling/components/SculptBrushController';
import { PlaneCutController, type PlaneCutControllerHandle } from '../features/modeling/components/PlaneCutController';
import { useActiveModelingSession, useModelingStore } from '../features/modeling/useModelingStore';
import { geometryAdapter, isAbortError } from '../features/modeling/geometryAdapter';
import { bufferGeometryToMeshData, primitiveToMeshBuffer } from '../features/modeling/scenePersistence';
import {
  SCRATCH_SCENE_ID,
  TUTORIAL_SCENE_ID,
  type BooleanOp,
  type MeshBufferData,
  type RepairOperation,
  type SceneNode,
  type SdfOperand,
} from '../features/modeling/types';
import { GenerationHistoryRail, type HistoryPreview } from './GenerationHistoryRail';
import { ReferenceGenerationVisualizer } from './ReferenceGenerationVisualizer';
import { BATCH_API, type BatchGroup } from '../features/batch/batchApi';
import { batchItemHasPreview, batchItemStatusLabel, batchWaitingMessage, selectActiveBatchJob } from '../features/batch/batchReviewModel';
import { captureMeshPreview } from './meshPreview';
import type { LiquidTarget } from '../features/generation/liquidScene';
import { disposeScene } from './disposeScene';
import { hasModelAppearance, ViewportMaterials } from './modelAppearance';
import { MaterialEditor } from '../features/materials/MaterialEditor';
import { surfaceDocumentOf, calibrationMeters } from '../features/surfaces/portability';
import type { MaterialSurfaceHit } from '../features/materials/materialClient';
import { ClaySculptIcon, SmoothIcon, EraserIcon, BoxSelectIcon, BrushSelectIcon, LassoIcon } from './icons/ToolIcons';
import { WireframeIcon } from './icons/ModelingIcons';


const SurfaceEditor = React.lazy(() => import('../features/surfaces/SurfaceEditor'));
const EDIT_NAVIGATION_HINT = 'Hold the wheel and drag to orbit · Right-drag to pan';

export interface SculptRef {
  flushEdits: () => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  selectionAction: (action: 'clear' | 'delete' | 'split') => void;
  exportMesh: (format: 'glb' | 'obj' | 'stl', sourceFrame?: boolean) => Promise<Blob>;
  rotateGeometry: (axis: 'x' | 'y' | 'z', degrees: number) => void;
  autoLevel: () => boolean;
  resetOrientation: () => void;
}

export type SculptTool = 'none' | 'clay' | 'smooth' | 'delete';

interface ModelProps {
  onLiquidReady?: (target: LiquidTarget | null) => void;
  onMaterialPaint?: ((hit: MaterialSurfaceHit) => void) | null;
  url: string;
  meshId?: string | null;
  showTexture: boolean;
  wireframe: boolean;
  materialPreset?: PreviewMaterialPreset;
  tintHex?: string | null;
  sculptMode: SculptTool;
  brushRadius: number;
  brushStrength: number;
  onHistoryChange: () => void;
  onProjectEdit?: (strokeBytes?: number) => void;
  autoRotate?: boolean;
  selectionTool: SelectionTool | null;
  selectionMode: SelectionMode;
  selectionRadius: number;
  onSelectionState: (state: SelectionState) => void;
  onFloorChange?: (floorY: number) => void;
  onDensityChange?: (triangles: number) => void;
  onAppearanceChange?: (available: boolean) => void;
  onSurfaceChange?: (available: boolean) => void;
}

const Model = React.forwardRef<SculptRef, ModelProps>(({
  onLiquidReady,
  url,
  meshId,
  showTexture,
  wireframe,
  materialPreset = 'original',
  tintHex = null,
  sculptMode,
  brushRadius,
  brushStrength,
  onHistoryChange,
  onProjectEdit,
  autoRotate = true,
  selectionTool, selectionMode, selectionRadius, onSelectionState, onFloorChange, onDensityChange, onAppearanceChange, onSurfaceChange,
  onMaterialPaint,
}, ref) => {
  const [scene, setScene] = useState<THREE.Group | null>(null);
  const liquidReady = useRef(onLiquidReady);
  useEffect(() => { liquidReady.current = onLiquidReady; }, [onLiquidReady]);
  const { camera, gl, get } = useThree();
  const groupRef = useRef<THREE.Group>(null);
  const meshRef = useRef<THREE.Mesh | null>(null);
  const neighborMap = useRef<number[][]>([]);
  const eraserControllerRef = useRef<EraserController | null>(null);
  const fluidEnabled = useDevStore(s => s.fluidEraser && s.activeMethod === 'manifold-csg');
  const sceneHistory = useRef(new SceneHistory());
  const selectionRef = useRef<MeshSelectionHandle>(null);
  const [previewMaterials] = useState(() => new ViewportMaterials());
  const initialPositionsRef = useRef<Float32Array | null>(null);


  
  const isDragging = useRef(false);
  const isFinalizing = useRef(false);
  const hasModifiedInStroke = useRef(false);
  const lastPointRef = useRef<THREE.Vector3 | null>(null);
  const lastNormalRef = useRef<THREE.Vector3 | null>(null);

  const rebuildNeighbors = useCallback(() => { neighborMap.current = []; }, []);

  const ensureNeighbors = useCallback(() => {
    if (neighborMap.current.length) return;
    const geom = meshRef.current?.geometry;
    if (!geom) return;
    const neighbors = Array.from({ length: geom.getAttribute('position').count }, () => new Set<number>());
    const indices = geom.index?.array ?? Uint32Array.from({ length: neighbors.length }, (_, i) => i);
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2];
      neighbors[a].add(b).add(c); neighbors[b].add(a).add(c); neighbors[c].add(a).add(b);
    }
    neighborMap.current = neighbors.map(n => [...n]);
  }, []);

  const selectMesh = useCallback((mesh: THREE.Mesh) => {
    if (meshRef.current === mesh) return;
    meshRef.current = mesh;
    eraserControllerRef.current?.dispose();
    eraserControllerRef.current = new EraserController(mesh);
    rebuildNeighbors();
    const report = validateWatertightTopology(mesh.geometry);
    useDevStore.getState().setMetrics({ ...report, hasHoles: report.openEdgesCount > 0, validation: report.triangleCount ? 'checked' : 'empty' });
    onHistoryChange();
  }, [onHistoryChange, rebuildNeighbors]);

  useEffect(() => {
    return () => {
      if (eraserControllerRef.current) {
        eraserControllerRef.current.dispose();
        eraserControllerRef.current = null;
      }
    };
  }, []);

  const restoreHistory = (direction: 'undo' | 'redo') => {
    if (!scene || useDevStore.getState().fluidBusy || isDragging.current || isFinalizing.current) return;
    selectionRef.current?.clear();
    if (!sceneHistory.current[direction](scene)) return;
    onProjectEdit?.(0);
    let selected: THREE.Mesh | null = null;
    scene.traverse(o => { if (!selected && o instanceof THREE.Mesh && o.geometry.getAttribute('position')?.count) selected = o; });
    if (selected) { meshRef.current = null; selectMesh(selected); }
    rebuildNeighbors(); onHistoryChange();
  };
const regroundScene = useCallback((targetScene: THREE.Group) => {
    targetScene.position.set(0, 0, 0);
    targetScene.scale.setScalar(1);
    const box = new THREE.Box3().setFromObject(targetScene);
    const centre = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z);
    const scale = 2.0 / (maxDim || 1.0);
    targetScene.position.sub(centre.multiplyScalar(scale));
    targetScene.scale.setScalar(scale);

    const scaledHeight = size.y * scale;
    onFloorChange?.(-scaledHeight / 2);
  }, [onFloorChange]);

  const handleAutoLevel = useCallback((): boolean => {
    const mesh = meshRef.current;
    if (!mesh || !scene) return false;
    if (surfaceDocumentOf(scene)) return false;
    const geom = mesh.geometry as THREE.BufferGeometry;
    const posAttr = geom.getAttribute('position');
    if (!posAttr || posAttr.count < 4) return false;

    try {
      geom.computeBoundingBox();
      const bBox = geom.boundingBox!;
      const yMin = bBox.min.y;
      const ySpan = bBox.max.y - bBox.min.y;
      const bottomCutoff = yMin + ySpan * 0.15;

      const stride = Math.max(1, Math.floor(posAttr.count / 3000));
      const points: THREE.Vector3[] = [];
      const v = new THREE.Vector3();
      for (let i = 0; i < posAttr.count; i += stride) {
        v.fromBufferAttribute(posAttr, i);
        if (v.y <= bottomCutoff) {
          points.push(v.clone());
        }
      }

      if (points.length < 12) {
        for (let i = 0; i < posAttr.count; i += stride) {
          points.push(new THREE.Vector3().fromBufferAttribute(posAttr, i));
        }
      }

      const hull = new ConvexHull().setFromPoints(points);
      let bestFace: any = null;
      let bestScore = -1;
      const targetDown = new THREE.Vector3(0, -1, 0);

      for (const face of (hull as any).faces) {
        const dot = face.normal.dot(targetDown);
        if (dot >= 0.985) {
          const score = face.area * Math.pow(dot, 8);
          if (score > bestScore) {
            bestScore = score;
            bestFace = face;
          }
        }
      }

      if (bestFace && bestFace.normal) {
        const normal = bestFace.normal.clone().normalize();
        const angle = normal.angleTo(targetDown);
        if (angle > 0.005) {
          const q = new THREE.Quaternion().setFromUnitVectors(normal, targetDown);
          geom.applyQuaternion(q);
        }
      }

      geom.computeVertexNormals();
      geom.computeBoundingBox();
      rebuildNeighbors();
      regroundScene(scene);
      if (sceneHistory.current.record(scene)) onProjectEdit?.(0);
      onHistoryChange();
      return true;
    } catch (err) {
      console.warn('Auto-level failed:', err);
    }
    return false;
  }, [scene, regroundScene, rebuildNeighbors, onHistoryChange, onProjectEdit]);

  const handleRotateGeometry = useCallback((axis: 'x' | 'y' | 'z', degrees: number) => {
    const mesh = meshRef.current;
    if (!mesh || !scene) return;
    if (surfaceDocumentOf(scene)) return;
    const geom = mesh.geometry as THREE.BufferGeometry;
    const rad = THREE.MathUtils.degToRad(degrees);
    const axisVec = axis === 'x' ? new THREE.Vector3(1, 0, 0) : axis === 'y' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
    const q = new THREE.Quaternion().setFromAxisAngle(axisVec, rad);
    geom.applyQuaternion(q);
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    rebuildNeighbors();
    regroundScene(scene);
    if (sceneHistory.current.record(scene)) onProjectEdit?.(0);
    onHistoryChange();
  }, [scene, regroundScene, rebuildNeighbors, onHistoryChange, onProjectEdit]);

  const handleResetOrientation = useCallback(() => {
    const mesh = meshRef.current;
    if (!mesh || !scene || !initialPositionsRef.current) return;
    if (surfaceDocumentOf(scene)) return;
    const geom = mesh.geometry as THREE.BufferGeometry;
    const posAttr = geom.getAttribute('position') as THREE.BufferAttribute;
    if (!posAttr) return;
    posAttr.copyArray(initialPositionsRef.current);
    posAttr.needsUpdate = true;
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    rebuildNeighbors();
    regroundScene(scene);
    if (sceneHistory.current.record(scene)) onProjectEdit?.(0);
    onHistoryChange();
  }, [scene, regroundScene, rebuildNeighbors, onHistoryChange, onProjectEdit]);

    React.useImperativeHandle(ref, () => ({
    selectionAction: action => {
      if (scene && surfaceDocumentOf(scene) && action !== 'clear') return;
      action === 'clear' ? selectionRef.current?.clear() : selectionRef.current?.apply(action);
    },
    flushEdits: () => {
      if (isDragging.current || isFinalizing.current || useDevStore.getState().fluidBusy) throw new Error('Finish the mesh operation before continuing.');
      if (scene && sceneHistory.current.record(scene)) { onProjectEdit?.(0); onHistoryChange(); }
    },
    undo: () => restoreHistory('undo'),
    redo: () => restoreHistory('redo'),
    get canUndo() { return !useDevStore.getState().fluidBusy && !isDragging.current && !isFinalizing.current && sceneHistory.current.canUndo; },
    get canRedo() { return !useDevStore.getState().fluidBusy && !isDragging.current && !isFinalizing.current && sceneHistory.current.canRedo; },
    rotateGeometry: (axis, degrees) => handleRotateGeometry(axis, degrees),
    autoLevel: () => handleAutoLevel(),
    resetOrientation: () => handleResetOrientation(),
    exportMesh: async (format, sourceFrame = false) => {
      if (!scene) throw new Error("Scene not loaded");
      if (useDevStore.getState().fluidBusy || isDragging.current || isFinalizing.current) throw new Error('Finish or cancel the current stroke before exporting.');
      const exportScene = scene.clone(true);
      let portableMaterials = false;
      let portableSurfaces = false;
      exportScene.traverse(object => { if (object.userData.genie_material_reconstruction) portableMaterials = true; });
      exportScene.traverse(object => { if (object.userData.genie_surface) portableSurfaces = true; });
      if (sourceFrame || portableSurfaces || (format === 'glb' && portableMaterials)) {
        // Viewer centering/fit is presentation. Material cameras, region masks
        // and brush correspondence stay in the source asset's coordinate frame.
        exportScene.position.set(0, 0, 0);
        exportScene.scale.setScalar(1);
        exportScene.updateMatrixWorld(true);
      }
      if (format !== 'glb' && portableSurfaces) {
        const physicalScale = calibrationMeters(surfaceDocumentOf(exportScene));
        // STL/OBJ have no portable measurement metadata; bake millimetres.
        exportScene.scale.multiplyScalar(physicalScale * 1000);
        exportScene.updateMatrixWorld(true);
      }
      const exportMaterials: THREE.Material[] = [];
      const exportGeometries: THREE.BufferGeometry[] = [];
      exportScene.traverse(object => {
        if (!(object instanceof THREE.Mesh)) return;
        object.geometry = object.geometry.clone(); exportGeometries.push(object.geometry);
        const cloneMaterial = (material: THREE.Material) => {
          const cloned = previewMaterials.cloneForExport(material);
          exportMaterials.push(cloned); return cloned;
        };
        object.material = Array.isArray(object.material) ? object.material.map(cloneMaterial) : cloneMaterial(object.material);
      });
      return new Promise<Blob>((resolve, reject) => {
        if (format === 'glb') {
          const exporter = new GLTFExporter();
          exporter.parse(exportScene, (gltf) => {
            const blob = new Blob([gltf as ArrayBuffer], { type: 'model/gltf-binary' });
            resolve(blob);
          }, (err) => reject(err), { binary: true });
        } else if (format === 'obj') {
          const exporter = new OBJExporter();
          const data = exporter.parse(exportScene);
          resolve(new Blob([data], { type: 'text/plain' }));
        } else if (format === 'stl') {
          const exporter = new STLExporter();
          const data = exporter.parse(exportScene, { binary: true });
          resolve(new Blob([data.buffer], { type: 'model/stl' }));
        }
      }).finally(() => { exportMaterials.forEach(m => m.dispose()); exportGeometries.forEach(g => g.dispose()); });
    }
  }), [scene, onHistoryChange, rebuildNeighbors, onProjectEdit, previewMaterials]);

  useEffect(() => {
    let cancelled = false;
    let ownedScene: THREE.Group | undefined;
    let loadRafId: number | null = null;
    const topologyChecks: (() => void)[] = [];
    const loader = new GLTFLoader();
    loader.load(
      url,
      (gltf) => {
        if (cancelled) { disposeScene(gltf.scene); return; }
        const root = gltf.scene;
        ownedScene = root;
        let editableSurface = false;
        root.traverse(object => { if (object.userData.genie_surface) editableSurface = true; });
        onSurfaceChange?.(editableSurface);
        onAppearanceChange?.(hasModelAppearance(root));
        let triangleCount = 0;
        root.traverse(object => {
          if (object instanceof THREE.Mesh) triangleCount += Math.floor((object.geometry.index?.count
            ?? object.geometry.getAttribute('position')?.count ?? 0) / 3);
        });
        onDensityChange?.(triangleCount);
        const box    = new THREE.Box3().setFromObject(root);
        const centre = box.getCenter(new THREE.Vector3());
        const size   = box.getSize(new THREE.Vector3());
        const maxDim = Math.max(size.x, size.y, size.z);
        const scale  = 2.0 / (maxDim || 1.0);
        root.position.sub(centre.multiplyScalar(scale));
        root.scale.setScalar(scale);

        const scaledHeight = size.y * scale;
        onFloorChange?.(-scaledHeight / 2);

        root.traverse((child) => {
          if (child instanceof THREE.Mesh) {
            meshRef.current = child;

            if (eraserControllerRef.current) {
              eraserControllerRef.current.dispose();
            }
            eraserControllerRef.current = new EraserController(child);

            const geom = child.geometry as THREE.BufferGeometry;
            if (geom && !geom.attributes.normal) {
              geom.computeVertexNormals();
            }
            if (geom.attributes.position && !initialPositionsRef.current) {
              initialPositionsRef.current = new Float32Array(geom.attributes.position.array);
            }
            if (geom.index && geom.attributes.position) {
              onHistoryChange();
              const publish = (report: ReturnType<typeof validateWatertightTopology>) => {
                if (!cancelled && child.geometry === geom) useDevStore.getState().setMetrics({
                  ...report, hasHoles: report.openEdgesCount > 0,
                });
              };
              if (denseViewportPolicy(triangleCount).dense) {
                useDevStore.getState().setMetrics({ validation: 'checking', triangleCount,
                  vertexCount: geom.attributes.position.count });
                const position = geom.getAttribute('position');
                const version = 'version' in position ? position.version : position.data.version;
                const indexVersion = geom.index.version;
                try {
                  topologyChecks.push(validateTopologyAsync(geom, report => {
                    const currentVersion = 'version' in position ? position.version : position.data.version;
                    if (geom.getAttribute('position') === position && currentVersion === version
                      && geom.index?.version === indexVersion) publish(report);
                  }, message => {
                    if (!cancelled && child.geometry === geom) {
                      useDevStore.getState().setMetrics({ validation: 'inconclusive' });
                      console.warn(message);
                    }
                  }));
                } catch (error) {
                  useDevStore.getState().setMetrics({ validation: 'inconclusive' });
                  console.warn('Background topology check unavailable:', error);
                }
              } else {
                publish(validateWatertightTopology(geom));
              }
              // No eager native mirror: all active sculpt engines own their data.
              // Serializing millions of numbers into unused Rust state blocked load.
            }

            // Ensure DoubleSide on all meshes so raycasting and thin geometry are 100% responsive
            if (child.material) {
              if (Array.isArray(child.material)) {
                child.material.forEach(m => { m.side = THREE.DoubleSide; });
              } else {
                child.material.side = THREE.DoubleSide;
              }
            }
          }
        });

        sceneHistory.current.record(root);
        // Refresh on load so older previews with baked-in dark backgrounds are replaced.
        if (meshId) {
          try { useProjectStore.getState().updateMeshPreview(meshId, captureMeshPreview(gl, root)); }
          catch (error) { console.warn('Mesh thumbnail unavailable:', error); }
        }
        setScene(root);
        onHistoryChange();
        const savedCamera = useProjectStore.getState().meshVersions.find(mesh => mesh.id === meshId)?.camera;
        const controls = get().controls as any;
        controls?.reset();
        if (savedCamera && Array.isArray(savedCamera.position) && Array.isArray(savedCamera.target)
          && savedCamera.position.length === 3 && savedCamera.target.length === 3
          && [...savedCamera.position, ...savedCamera.target, savedCamera.zoom].every(Number.isFinite) && savedCamera.zoom > 0) {
          camera.position.fromArray(savedCamera.position);
          camera.zoom = savedCamera.zoom;
          controls?.target.fromArray(savedCamera.target);
          camera.lookAt(new THREE.Vector3().fromArray(savedCamera.target));
        } else {
          camera.position.set(0, 1.5, 4);
          camera.zoom = 1;
          controls?.target.set(0, 0, 0);
        }
        controls?.update();
        (camera as THREE.PerspectiveCamera).near = 0.01;
        camera.updateProjectionMatrix?.();
        get().invalidate();
        loadRafId = window.requestAnimationFrame(() => {
          loadRafId = null;
          if (!cancelled) get().invalidate();
        });
      },
      undefined,
      (err) => {
        if (!cancelled) liquidReady.current?.(null);
        console.error('GLB load error:', err);
      }
    );
    return () => {
      cancelled = true;
      if (loadRafId !== null) window.cancelAnimationFrame(loadRafId);
      topologyChecks.forEach(stop => stop());
      sceneHistory.current.dispose();
      eraserControllerRef.current?.dispose(); eraserControllerRef.current = null;
      meshRef.current = null;
      if (ownedScene) {
        ownedScene.traverse(object => {
          if (!(object instanceof THREE.Mesh)) return;
          for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
            previewMaterials.restoreMaps(material);
          }
        });
        disposeScene(ownedScene);
      }
      initialPositionsRef.current = null;
      neighborMap.current = [];
    };
  }, [url, meshId, onHistoryChange, onDensityChange, onAppearanceChange, camera, gl, get, previewMaterials]);

  // Traverse imported meshes only on a display change, never on every frame.
  useEffect(() => {
    if (!scene) return;
    previewMaterials.sync(scene, showTexture, wireframe, materialPreset, tintHex);
    get().invalidate();
  }, [scene, showTexture, wireframe, materialPreset, tintHex, get, previewMaterials]);

  // The result must be mounted under Center with its fitted camera before
  // sampling it. Releasing the presentation must not reload the model.
  useEffect(() => {
    if (!scene || !onLiquidReady) return;
    const id = requestAnimationFrame(() => onLiquidReady({ model: scene, camera, gl, invalidate: get().invalidate }));
    return () => cancelAnimationFrame(id);
  }, [scene, camera, gl, get, onLiquidReady]);

  // ── 1. Clay Carve: Carves / depresses surface inward without creating holes ──
  const clayCarveAt = useCallback((worldPoint: THREE.Vector3, localNormalHint?: THREE.Vector3 | null) => {
    if (!meshRef.current) return;
    const mesh = meshRef.current;
    const geom = mesh.geometry as THREE.BufferGeometry;
    if (!geom.attributes.position) return;

    const localPoint = mesh.worldToLocal(worldPoint.clone());
    const worldScale = mesh.getWorldScale(new THREE.Vector3()).x || 1.0;
    const localRadius = brushRadius / worldScale;
    const localRSq = localRadius * localRadius;

    const positions = geom.attributes.position.array as Float32Array;
    const count = geom.attributes.position.count;

    const px = localPoint.x;
    const py = localPoint.y;
    const pz = localPoint.z;

    const norm = localNormalHint ? localNormalHint.clone().normalize() : new THREE.Vector3(0, 1, 0);
    const nx = norm.x;
    const ny = norm.y;
    const nz = norm.z;

    const stepStrength = localRadius * 0.16 * brushStrength;
    let movedAny = false;

    for (let i = 0; i < count; i++) {
      const idx3 = i * 3;
      const vx = positions[idx3];
      const vy = positions[idx3 + 1];
      const vz = positions[idx3 + 2];

      // Fast AABB pre-check
      if (Math.abs(vx - px) > localRadius ||
          Math.abs(vy - py) > localRadius ||
          Math.abs(vz - pz) > localRadius) {
        continue;
      }

      const dx = vx - px;
      const dy = vy - py;
      const dz = vz - pz;
      const dSq = dx * dx + dy * dy + dz * dz;

      if (dSq < localRSq) {
        const dist = Math.sqrt(dSq);
        const t = dist / localRadius;
        const w = (1 - t * t) ** 2; // Smooth cubic falloff

        const delta = stepStrength * w;
        positions[idx3] -= nx * delta;
        positions[idx3 + 1] -= ny * delta;
        positions[idx3 + 2] -= nz * delta;
        movedAny = true;
        hasModifiedInStroke.current = true;
      }
    }

    if (movedAny) {
      geom.attributes.position.needsUpdate = true;
    }
  }, [brushRadius, brushStrength]);

  // ── 2. Smooth: Relaxes vertices towards average of neighbors ──────────
  const smoothAt = useCallback((worldPoint: THREE.Vector3) => {
    if (!meshRef.current) return;
    const mesh = meshRef.current;
    const geom = mesh.geometry as THREE.BufferGeometry;
    if (!geom.attributes.position) return;

    const localPoint = mesh.worldToLocal(worldPoint.clone());
    const worldScale = mesh.getWorldScale(new THREE.Vector3()).x || 1.0;
    const localRadius = brushRadius / worldScale;
    const localRSq = localRadius * localRadius;

    const positions = geom.attributes.position.array as Float32Array;
    const count = geom.attributes.position.count;
    ensureNeighbors();
    const nMap = neighborMap.current;

    const px = localPoint.x;
    const py = localPoint.y;
    const pz = localPoint.z;

    let movedAny = false;

    for (let i = 0; i < count; i++) {
      const idx3 = i * 3;
      const vx = positions[idx3];
      const vy = positions[idx3 + 1];
      const vz = positions[idx3 + 2];

      // Fast AABB pre-check
      if (Math.abs(vx - px) > localRadius ||
          Math.abs(vy - py) > localRadius ||
          Math.abs(vz - pz) > localRadius) {
        continue;
      }

      const dx = vx - px;
      const dy = vy - py;
      const dz = vz - pz;
      const dSq = dx * dx + dy * dy + dz * dz;

      if (dSq < localRSq) {
        const neighbors = nMap[i];
        if (neighbors && neighbors.length > 0) {
          let avgX = 0, avgY = 0, avgZ = 0;
          for (let j = 0; j < neighbors.length; j++) {
            const ni = neighbors[j] * 3;
            avgX += positions[ni];
            avgY += positions[ni + 1];
            avgZ += positions[ni + 2];
          }
          avgX /= neighbors.length;
          avgY /= neighbors.length;
          avgZ /= neighbors.length;

          const dist = Math.sqrt(dSq);
          const t = dist / localRadius;
          const w = (1 - t * t) ** 2 * 0.45 * brushStrength;

          positions[idx3] += (avgX - positions[idx3]) * w;
          positions[idx3 + 1] += (avgY - positions[idx3 + 1]) * w;
          positions[idx3 + 2] += (avgZ - positions[idx3 + 2]) * w;
          movedAny = true;
          hasModifiedInStroke.current = true;
        }
      }
    }

    if (movedAny) {
      geom.attributes.position.needsUpdate = true;
    }
  }, [brushRadius, brushStrength, ensureNeighbors]);

  // ── 3. Remove / Erase: True 3D ball eraser (radius is identical in all 3 dimensions) ──
  const removeAt = useCallback((worldPoint: THREE.Vector3) => {
    if (!meshRef.current) return;
    const mesh = meshRef.current;
    const geom = mesh.geometry as THREE.BufferGeometry;
    if (!geom.index || !geom.attributes.position) return;

    const localPoint = mesh.worldToLocal(worldPoint.clone());
    const worldScale = mesh.getWorldScale(new THREE.Vector3()).x || 1.0;
    const localRadius = brushRadius / worldScale;
    const localRSq = localRadius * localRadius;

    const positions = geom.attributes.position.array as Float32Array;
    const indices = geom.index.array as Uint32Array;
    const numFaces = indices.length / 3;

    const px = localPoint.x;
    const py = localPoint.y;
    const pz = localPoint.z;

    // Camera view direction in mesh local space to prevent deleting rear-facing surfaces on the opposite side
    const camWorldDir = camera.getWorldDirection(new THREE.Vector3());
    const camLocalDir = camWorldDir.clone().transformDirection(mesh.matrixWorld.clone().invert()).normalize();

    const keepIndices: number[] = [];
    let removedAny = false;

    // Fast AABB bounding box for the 3D ball
    const minX = px - localRadius;
    const maxX = px + localRadius;
    const minY = py - localRadius;
    const maxY = py + localRadius;
    const minZ = pz - localRadius;
    const maxZ = pz + localRadius;

    for (let f = 0; f < numFaces; f++) {
      const i3 = f * 3;
      const a = indices[i3];
      const b = indices[i3 + 1];
      const c = indices[i3 + 2];

      const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
      const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
      const cx = positions[c * 3], cy = positions[c * 3 + 1], cz = positions[c * 3 + 2];

      // Centroid
      const mx = (ax + bx + cx) / 3;
      const my = (ay + by + cy) / 3;
      const mz = (az + bz + cz) / 3;

      // Fast AABB rejection
      if (mx < minX || mx > maxX || my < minY || my > maxY || mz < minZ || mz > maxZ) {
        keepIndices.push(a, b, c);
        continue;
      }

      // True 3D Euclidean distance squared from centroid to ball center (identical in X, Y, Z)
      const dCentroidSq = (mx - px) ** 2 + (my - py) ** 2 + (mz - pz) ** 2;

      // Vertex distances squared
      const daSq = (ax - px) ** 2 + (ay - py) ** 2 + (az - pz) ** 2;
      const dbSq = (bx - px) ** 2 + (by - py) ** 2 + (bz - pz) ** 2;
      const dcSq = (cx - px) ** 2 + (cy - py) ** 2 + (cz - pz) ** 2;

      const vertsInside = (daSq <= localRSq ? 1 : 0) + (dbSq <= localRSq ? 1 : 0) + (dcSq <= localRSq ? 1 : 0);
      const isInsideBall = (dCentroidSq <= localRSq) || (vertsInside >= 2);

      // Guard against deleting elongated faces that stretch far outside the ball
      const maxVertDistSq = Math.max(daSq, dbSq, dcSq);
      const isOverExtended = maxVertDistSq > localRSq * 2.25;

      if (!isInsideBall || isOverExtended) {
        keepIndices.push(a, b, c);
        continue;
      }

      // Check face normal in local space
      const abx = bx - ax, aby = by - ay, abz = bz - az;
      const acx = cx - ax, acy = cy - ay, acz = cz - az;
      const fnx = aby * acz - abz * acy;
      const fny = abz * acx - abx * acz;
      const fnz = abx * acy - aby * acx;
      const fnLen = Math.sqrt(fnx * fnx + fny * fny + fnz * fnz) || 1;
      const normDotCam = (fnx * camLocalDir.x + fny * camLocalDir.y + fnz * camLocalDir.z) / fnLen;

      // Protect rear-facing surfaces on the opposite side of the body facing away into the background
      if (normDotCam > 0.35) {
        keepIndices.push(a, b, c);
        continue;
      }

      removedAny = true;
    }

    if (removedAny) {
      const trimmed = new Uint32Array(keepIndices);
      geom.setIndex(new THREE.BufferAttribute(trimmed, 1));
      if (geom.index) geom.index.needsUpdate = true;
      hasModifiedInStroke.current = true;
    }
  }, [brushRadius, camera]);

  const applyBrush = useCallback((worldPoint: THREE.Vector3, localNormalHint?: THREE.Vector3 | null) => {
    if (sculptMode === 'clay') {
      clayCarveAt(worldPoint, localNormalHint);
    } else if (sculptMode === 'smooth') {
      smoothAt(worldPoint);
    } else if (sculptMode === 'delete') {
      removeAt(worldPoint);
    }
  }, [sculptMode, clayCarveAt, smoothAt, removeAt]);

  const finishStroke = useCallback(() => {
    if (!meshRef.current) return;
    const geom = meshRef.current.geometry as THREE.BufferGeometry;
    if (!geom.attributes.position) return;
    
    geom.computeVertexNormals();

    if (!scene || !sceneHistory.current.record(scene)) return;
    rebuildNeighbors();
    onHistoryChange();
    onProjectEdit?.();

    const report = validateWatertightTopology(geom);
    useDevStore.getState().setMetrics({
      triangleCount: report.triangleCount,
      vertexCount: report.vertexCount,
      isManifold: report.isManifold,
      hasHoles: report.openEdgesCount > 0,
      openEdgesCount: report.openEdgesCount,
      duplicateEdgesCount: report.duplicateEdgesCount,
    });

  }, [onHistoryChange, rebuildNeighbors, scene, onProjectEdit]);

  // Robust front-facing raycast picker: guarantees ray hits front-facing visible surfaces, never interior backfaces
  const getFrontIntersection = useCallback((e: any) => {
    if (!e.intersections || e.intersections.length === 0) {
      return e.point ? { point: e.point, face: e.face, object: e.object } : null;
    }
    const rayDir = e.ray?.direction;

    for (const hit of e.intersections) {
      if (hit.face && hit.object && rayDir) {
        const worldNormal = hit.face.normal.clone().transformDirection(hit.object.matrixWorld).normalize();
        if (worldNormal.dot(rayDir) < 0.25) {
          return hit;
        }
      }
    }
    return e.intersections[0];
  }, []);

  const handlePointerDown = (e: any) => {
    if (onMaterialPaint && e.button === 0) {
      const hit = getFrontIntersection(e);
      if (hit?.object instanceof THREE.Mesh && hit.faceIndex != null) {
        e.stopPropagation();
        const point = hit.object.worldToLocal(hit.point.clone());
        hit.object.geometry.computeBoundingBox();
        const size = hit.object.geometry.boundingBox!.getSize(new THREE.Vector3());
        onMaterialPaint({ face: hit.faceIndex, position: point.toArray(), extent: Math.max(size.x, size.y, size.z) });
      }
      return;
    }
    if (isFinalizing.current) return;
    if ((fluidEnabled && sculptMode === 'delete') || useDevStore.getState().fluidBusy) return;
    if (sculptMode === 'none') return;
    if (e.button !== 0) return; // Left click only for sculpting
    e.stopPropagation();

    const hit = getFrontIntersection(e);
    if (!hit) return;
    if (hit.object instanceof THREE.Mesh) selectMesh(hit.object);

    isDragging.current = true;
    hasModifiedInStroke.current = false;
    lastPointRef.current = hit.point.clone();

    let localNormal: THREE.Vector3 | null = null;
    if (hit.face?.normal) {
      localNormal = hit.face.normal.clone().normalize();
    }
    lastNormalRef.current = localNormal;

    if (sculptMode === 'delete') {
      hasModifiedInStroke.current = true;
      eraserControllerRef.current?.onPointerDown(hit.point, localNormal || undefined);
    } else {
      applyBrush(hit.point, localNormal);
    }
  };

  const handlePointerMove = (e: any) => {
    if (onMaterialPaint) {
      if (e.buttons === 1) handlePointerDown({ ...e, button: 0, stopPropagation: () => e.stopPropagation() });
      return;
    }
    if ((fluidEnabled && sculptMode === 'delete') || useDevStore.getState().fluidBusy) return;
    if (sculptMode === 'none') return;
    e.stopPropagation();

    if (isDragging.current) {
      const hit = getFrontIntersection(e);
      if (!hit) return;

      const currPt = hit.point;
      let localNormal: THREE.Vector3 | null = null;
      if (hit.face?.normal) {
        localNormal = hit.face.normal.clone().normalize();
      }
      const effLocalNorm = localNormal || lastNormalRef.current || new THREE.Vector3(0, 1, 0);

      if (sculptMode === 'delete') {
        hasModifiedInStroke.current = true;
        eraserControllerRef.current?.onPointerMove(currPt, effLocalNorm);
        lastPointRef.current = currPt.clone();
        if (localNormal) lastNormalRef.current = localNormal;
        return;
      }

      const lastPt = lastPointRef.current;
      if (lastPt) {
        const dist = lastPt.distanceTo(currPt);
        const stepSize = brushRadius * 0.25; // 25% dab spacing for velvety continuous dragging
        if (dist > stepSize && dist <= brushRadius * 2.0) {
          const steps = Math.min(Math.ceil(dist / stepSize), 6);
          for (let s = 1; s <= steps; s++) {
            const t = s / steps;
            const interpPt = new THREE.Vector3().lerpVectors(lastPt, currPt, t);
            applyBrush(interpPt, effLocalNorm);
          }
        } else {
          applyBrush(currPt, effLocalNorm);
        }
      } else {
        applyBrush(currPt, effLocalNorm);
      }
      lastPointRef.current = currPt.clone();
      if (localNormal) lastNormalRef.current = localNormal;
    }
  };

  // Global pointerup so releasing anywhere concludes the sculpt stroke safely
  useEffect(() => {
    const handleGlobalPointerUp = (e: PointerEvent) => {
      if (e.button === 0 && isDragging.current) {
        isDragging.current = false;
        lastPointRef.current = null;
        lastNormalRef.current = null;
        if (sculptMode === 'delete' && eraserControllerRef.current) {
          isFinalizing.current = true;
          eraserControllerRef.current.onPointerUp().then((geometry) => {
            if (geometry) finishStroke();
          }).finally(() => { isFinalizing.current = false; onHistoryChange(); });
        } else if (hasModifiedInStroke.current) {
          hasModifiedInStroke.current = false;
          finishStroke();
        }
      }
    };
    window.addEventListener('pointerup', handleGlobalPointerUp);
    return () => window.removeEventListener('pointerup', handleGlobalPointerUp);
  }, [sculptMode, finishStroke, onHistoryChange]);

  useEffect(() => {
    const interruptLegacy = () => {
      if (!isDragging.current && !isFinalizing.current) return;
      isDragging.current = false; isFinalizing.current = false;
      if (sculptMode === 'delete') {
        eraserControllerRef.current?.dispose();
        eraserControllerRef.current = meshRef.current ? new EraserController(meshRef.current) : null;
      } else if (hasModifiedInStroke.current) finishStroke();
      hasModifiedInStroke.current = false;
      lastPointRef.current = null; lastNormalRef.current = null;
      onHistoryChange();
    };
    window.addEventListener('blur', interruptLegacy);
    window.addEventListener('pointercancel', interruptLegacy);
    return () => {
      window.removeEventListener('blur', interruptLegacy);
      window.removeEventListener('pointercancel', interruptLegacy);
      interruptLegacy();
    };
  }, [sculptMode, fluidEnabled, finishStroke, onHistoryChange]);

  useFrame((_, delta) => {
    if (groupRef.current && !wireframe && sculptMode === 'none' && !selectionTool && !onMaterialPaint && autoRotate) {
      groupRef.current.rotation.y += delta * 0.12;
    }
  });

  // React Three Fiber raycasts interactive objects before it calls their
  // handlers. Keeping these handlers registered while no legacy brush is
  // active makes ordinary pointer movement scan every triangle in dense
  // high-octree meshes. Fluid erase and selection own their picking paths.
  const needsLegacyMeshPicking = sculptMode !== 'none'
    && !(fluidEnabled && sculptMode === 'delete');

  if (!scene) return null;
  return (
    <group ref={groupRef}>
      <MeshSelection ref={selectionRef} model={scene} enabled={selectionTool !== null}
        tool={selectionTool ?? 'box'} mode={selectionMode} radius={selectionRadius}
        onState={onSelectionState} commit={finishStroke} />
      <FluidEraser model={scene} enabled={fluidEnabled && sculptMode === 'delete'} selectMesh={selectMesh} commit={finishStroke} />
      <primitive 
        object={scene} 
        onPointerDown={needsLegacyMeshPicking || onMaterialPaint ? handlePointerDown : undefined}
        onPointerMove={needsLegacyMeshPicking || onMaterialPaint ? handlePointerMove : undefined}
      />
    </group>
  );
});

// ── Main Viewport component ──────────────────────────────────────
export interface ViewportPreviewController {
  applyPreviewEdit: (payload: PreviewEditPayload) => Promise<{ editState: PreviewEditState; geometryChanged: boolean; exportedGlb?: Blob }>;
  exportPreviewGlb: () => Promise<Blob>;
  getEditState: () => PreviewEditState;
}

interface Viewport3DProps {
  onLiquidReady?: ModelProps['onLiquidReady'];
  glbUrl?: string;
  jobId: string;
  hasTexture?: boolean;
  originalFileName?: string;
  onStartNew?: () => void;
  isGenerating?: boolean;
  onRegenerate?: (sourceId: string) => Promise<void>;
  batchGroup?: BatchGroup | null;
  batchActiveItemId?: string | null;
  onSelectBatchItem?: (itemId: string) => void;
  onOpenBatchReferences?: () => void;
  previewEditState?: PreviewEditState;
  onPreviewEditStateChange?: (state: PreviewEditState) => void;
  onPreviewControllerReady?: (controller: ViewportPreviewController | null) => void;
  scratchScene?: boolean;
  onNewEmptyScene?: () => void;
}

function ZoomTracker({ 
  onZoomChange, 
  onDistanceChange 
}: { 
  onZoomChange: (pct: number) => void;
  onDistanceChange?: (dist: number) => void;
}) {
  const { camera } = useThree();
  const controls = useThree((state) => (state as any).controls);
  const lastPct = useRef(100);
  const lastDist = useRef(new THREE.Vector3(0, 1.5, 4).length());
  const defaultDist = useRef(new THREE.Vector3(0, 1.5, 4).length());

  useFrame(() => {
    const target = controls?.target || new THREE.Vector3(0, 0, 0);
    const dist = camera.position.distanceTo(target);
    if (dist > 0.05) {
      const pct = Math.round((defaultDist.current / dist) * 100);
      if (pct !== lastPct.current) {
        lastPct.current = pct;
        onZoomChange(pct);
      }
      if (Math.abs(dist - lastDist.current) > 0.02) {
        lastDist.current = dist;
        onDistanceChange?.(dist);
      }
    }
  });

  return null;
}

function ModelSkoochGroup({
  isShifted,
  floorY,
  children,
}: {
  isShifted: boolean;
  floorY: number;
  children: React.ReactNode;
}) {
  const groupRef = useRef<THREE.Group>(null);
  const rightVec = useRef(new THREE.Vector3());
  const { viewport, size, camera, invalidate } = useThree();

  useFrame((_, delta) => {
    if (!groupRef.current) return;
    // Hub is at right: 32px, width: min(780, windowWidth - 64).
    // The occupied area on the right is min(780, size.width - 64) + 32.
    // To center the model in the visible area on the left:
    const modalW = Math.min(780, Math.max(0, size.width - 64)) + 32;
    const pxShift = modalW / 2;
    const worldShift = pxShift * (viewport.width / Math.max(1, size.width));

    // Camera local right vector in world space:
    // With camera.up = (0, 1, 0), rightVec is strictly horizontal in the XZ plane.
    // Moving along -rightVec moves the model to the screen-left from ANY orbit angle.
    rightVec.current.set(1, 0, 0).applyQuaternion(camera.quaternion);
    const targetX = isShifted ? -worldShift * rightVec.current.x : 0;
    const targetZ = isShifted ? -worldShift * rightVec.current.z : 0;

    // Available visible space in Three.js world units on the left
    const leftAreaW_units = viewport.width * (Math.max(200, size.width - modalW) / Math.max(1, size.width));
    const leftAreaH_units = viewport.height;

    // Fit to view: comfortably fit the 2.0 unit model inside the visible left opening
    // Leaving comfortable breathing room (e.g. 70% of available width, 65% of available height)
    const fitDim = Math.min(leftAreaW_units * 0.70, leftAreaH_units * 0.65);
    const fitScale = Math.min(1.0, fitDim / 2.0);
    const targetScale = isShifted ? fitScale : 1.0;

    // Keep grounded/nicely positioned relative to floor grid
    const targetY = isShifted ? floorY * (1.0 - targetScale) : 0;

    groupRef.current.position.x = THREE.MathUtils.damp(
      groupRef.current.position.x,
      targetX,
      8,
      delta
    );

    groupRef.current.position.y = THREE.MathUtils.damp(
      groupRef.current.position.y,
      targetY,
      8,
      delta
    );

    groupRef.current.position.z = THREE.MathUtils.damp(
      groupRef.current.position.z,
      targetZ,
      8,
      delta
    );

    const currentScale = groupRef.current.scale.x;
    const nextScale = THREE.MathUtils.damp(currentScale, targetScale, 8, delta);
    groupRef.current.scale.setScalar(nextScale);
    // Demand rendering still needs frames while the hub shift settles.
    if (Math.abs(groupRef.current.position.x - targetX) + Math.abs(groupRef.current.position.y - targetY)
      + Math.abs(groupRef.current.position.z - targetZ) + Math.abs(nextScale - targetScale) > 0.0001) invalidate();
  });

  return <group ref={groupRef}>{children}</group>;
}

const VIEWPORT_STUDIO_BACKGROUND = 'radial-gradient(ellipse at center, #0a0a18 0%, #050508 100%)';

function StudioLightingFallback({ floorY = -1, preset = 'studio' }: { floorY?: number; preset?: PreviewLightingPreset }) {
  if (preset === 'soft') {
    return (
      <>
        <ambientLight intensity={0.55} />
        <hemisphereLight args={[0xffffff, 0x475569, 0.5]} />
        <directionalLight position={[4, 7, 6]} intensity={0.55} castShadow />
        <directionalLight position={[-5, 4, -3]} intensity={0.4} color="#E2E8F0" />
      </>
    );
  }
  if (preset === 'dramatic') {
    return (
      <>
        <ambientLight intensity={0.08} />
        <directionalLight position={[6, 9, 4]} intensity={1.35} castShadow />
        <directionalLight position={[-5, 4, -4]} intensity={0.65} color="#60A5FA" />
        <pointLight position={[0, floorY - 0.85, 0]} intensity={0.3} color="#3B82F6" />
      </>
    );
  }
  return (
    <>
      <ambientLight intensity={0.35} />
      <hemisphereLight args={[0xffffff, 0x334155, 0.45]} />
      <directionalLight position={[5, 8, 5]} intensity={0.85} castShadow />
      <directionalLight position={[-4, 3, -4]} intensity={0.3} color="#A78BFA" />
      <pointLight position={[0, floorY - 0.95, 0]} intensity={0.15} color="#3B82F6" />
    </>
  );
}

function ViewportPresetLighting({ floorY = -1, preset }: { floorY?: number; preset: PreviewLightingPreset }) {
  if (preset === 'studio') {
    return <StudioLighting floorY={floorY} />;
  }
  if (preset === 'soft') {
    return (
      <>
        <ambientLight intensity={0.55} />
        <hemisphereLight args={[0xffffff, 0x475569, 0.5]} />
        <directionalLight position={[4, 7, 6]} intensity={0.55} castShadow />
        <directionalLight position={[-5, 4, -3]} intensity={0.4} color="#E2E8F0" />
        <Environment preset="city" environmentIntensity={0.5} />
      </>
    );
  }
  return (
    <>
      <ambientLight intensity={0.08} />
      <directionalLight position={[6, 9, 4]} intensity={1.35} castShadow />
      <directionalLight position={[-5, 4, -4]} intensity={0.65} color="#60A5FA" />
      <pointLight position={[0, floorY - 0.85, 0]} intensity={0.3} color="#3B82F6" />
      <Environment preset="city" environmentIntensity={0.2} />
    </>
  );
}

class StudioLightingErrorBoundary extends React.Component<
  { floorY: number; preset?: PreviewLightingPreset; children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    console.warn('StudioLighting environment failed; using fallback lights:', error);
  }
  render() {
    if (this.state.failed) return <StudioLightingFallback floorY={this.props.floorY} preset={this.props.preset} />;
    return this.props.children;
  }
}

function ViewportRenderGuard({ denseModel, frameloop }: { denseModel: boolean; frameloop: 'always' | 'demand' }) {
  const { gl, invalidate } = useThree();

  // Force a fresh frame whenever dpr or frameloop changes (e.g. dense model policy
  // drops dpr [1, 2] -> 1 and switches frameloop 'always' -> 'demand' simultaneously,
  // resizing the WebGL drawing buffer without automatically scheduling a render).
  useEffect(() => {
    invalidate();
    const rafId = window.requestAnimationFrame(() => invalidate());
    return () => window.cancelAnimationFrame(rafId);
  }, [denseModel, frameloop, invalidate]);

  // Prevent permanent blank white frames if the WebGL/D3D11 context is lost and restored.
  useEffect(() => {
    const canvas = gl.domElement;
    if (!canvas) return;
    let restoreRafId: number | null = null;
    const handleContextLost = (event: Event) => {
      event.preventDefault();
    };
    const handleContextRestored = () => {
      invalidate();
      if (restoreRafId !== null) window.cancelAnimationFrame(restoreRafId);
      restoreRafId = window.requestAnimationFrame(() => {
        restoreRafId = null;
        invalidate();
      });
    };
    canvas.addEventListener('webglcontextlost', handleContextLost, false);
    canvas.addEventListener('webglcontextrestored', handleContextRestored, false);
    return () => {
      if (restoreRafId !== null) window.cancelAnimationFrame(restoreRafId);
      canvas.removeEventListener('webglcontextlost', handleContextLost, false);
      canvas.removeEventListener('webglcontextrestored', handleContextRestored, false);
    };
  }, [gl, invalidate]);

  return null;
}

export const Viewport3D: React.FC<Viewport3DProps> = ({
  onLiquidReady,
  glbUrl = '',
  jobId,
  hasTexture = false,
  originalFileName: _originalFileName,
  onStartNew: _onStartNew,
  isGenerating = false,
  onRegenerate,
  batchGroup = null,
  batchActiveItemId = null,
  onSelectBatchItem,
  onOpenBatchReferences,
  previewEditState,
  onPreviewEditStateChange,
  onPreviewControllerReady,
  scratchScene = false,
  onNewEmptyScene,
}) => {
  const [materialSource, setMaterialSource] = useState<string | null>(null);
  const [surfaceSource, setSurfaceSource] = useState<{ model: string; original?: string } | null>(null);
  const [surfaceAvailable, setSurfaceAvailable] = useState(false);
  const [materialPaint, setMaterialPaint] = useState<((hit: MaterialSurfaceHit) => void) | null>(null);
  const setMaterialBrush = useCallback((brush: ((hit: MaterialSurfaceHit) => void) | null) => {
    setMaterialPaint(() => brush);
  }, []);
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const sourcePickerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!sourcePickerOpen) return;
    const outside = (event: PointerEvent) => {
      if (!sourcePickerRef.current?.contains(event.target as Node)) setSourcePickerOpen(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setSourcePickerOpen(false); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [sourcePickerOpen]);
  const [displayUrl, setDisplayUrl] = useState(() => {
    if (!glbUrl) return '';
    const state = useProjectStore.getState();
    return state.meshVersions.find(mesh => mesh.id === state.activeMeshId)?.editedUrl || glbUrl;
  });
  const previousInputUrl = useRef(glbUrl);
  useEffect(() => {
    if (previousInputUrl.current !== glbUrl) {
      previousInputUrl.current = glbUrl;
      if (!glbUrl) { setDisplayUrl(''); return; }
      const project = useProjectStore.getState();
      setDisplayUrl(project.meshVersions.find(mesh => mesh.id === project.activeMeshId)?.editedUrl || glbUrl);
    }
  }, [glbUrl]);
  const [switchingMesh, setSwitchingMesh] = useState(false);
  const switchingRef = useRef(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const containerRef                = useRef<HTMLDivElement>(null);
  const sculptRef                   = useRef<SculptRef>(null);
  const controlsRef                 = useRef<any>(null);
  const modelingRootRef             = useRef<THREE.Group>(null);
  const importedGroupRef            = useRef<THREE.Group>(null);
  const planeCutRef                 = useRef<PlaneCutControllerHandle>(null);
  const [orbitLocked, setOrbitLocked] = useState(false);
  const [zoomPct, setZoomPct]       = useState(100);
  const [autoRotate, setAutoRotate] = useState(true);
  const [denseModel, setDenseModel] = useState(false);
  const handleDensityChange = useCallback((triangles: number) => {
    const dense = denseViewportPolicy(triangles).dense;
    setDenseModel(dense);
    if (dense) setAutoRotate(false);
  }, []);
  const [floorY, setFloorY] = useState(-1.0);
  const [levelFeedback, setLevelFeedback] = useState<string | null>(null);
  const [orientMenuOpen, setOrientMenuOpen] = useState(false);
  const orientMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!orientMenuOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (orientMenuRef.current && !orientMenuRef.current.contains(e.target as Node)) {
        setOrientMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', handleClickOutside);
    return () => window.removeEventListener('mousedown', handleClickOutside);
  }, [orientMenuOpen]);

  const [lightingPreset, setLightingPreset] = useState<PreviewLightingPreset>(() => previewEditState?.lighting ?? DEFAULT_PREVIEW_EDIT_STATE.lighting);
  const [materialPreset, setMaterialPreset] = useState<PreviewMaterialPreset>(() => previewEditState?.materialPreset ?? DEFAULT_PREVIEW_EDIT_STATE.materialPreset);
  const [tintHex, setTintHex] = useState<string | null>(() => previewEditState?.tintHex ?? null);
  const orientationRef = useRef({
    pitchDeg: previewEditState?.pitchDeg ?? DEFAULT_PREVIEW_EDIT_STATE.pitchDeg,
    yawDeg: previewEditState?.yawDeg ?? DEFAULT_PREVIEW_EDIT_STATE.yawDeg,
    rollDeg: previewEditState?.rollDeg ?? DEFAULT_PREVIEW_EDIT_STATE.rollDeg,
    autoLeveled: previewEditState?.autoLeveled ?? DEFAULT_PREVIEW_EDIT_STATE.autoLeveled,
  });

  const clampOrientationDeg = (deg: number) => Math.max(-360, Math.min(360, deg));

  const handleAutoLevelClick = () => {
    const success = sculptRef.current?.autoLevel();
    if (success) {
      orientationRef.current = { ...orientationRef.current, autoLeveled: true };
      setLevelFeedback('Leveled to bed!');
    } else {
      setLevelFeedback('Already level');
    }
    setTimeout(() => setLevelFeedback(null), 2500);
    emitEditState();
  };
  const defaultDistRef              = useRef(new THREE.Vector3(0, 1.5, 4).length());
  const [camDistance, setCamDistance] = useState(new THREE.Vector3(0, 1.5, 4).length());
  const [showTex, setShowTex]       = useState(hasTexture);
  const [textureAvailable, setTextureAvailable] = useState(hasTexture);
  const handleAppearanceChange = useCallback((available: boolean) => {
    setTextureAvailable(available);
    setShowTex(available);
  }, []);
  const devWireframe = useDevStore((s) => s.showWireframe);
  const devBrushRadius = useDevStore((s) => s.brushRadius);
  const fluidBusy = useDevStore(s => s.fluidBusy);
  const fluidBeta = useDevStore(s => s.fluidEraser && s.activeMethod === 'manifold-csg');
  const fluidScreenSize = useDevStore(s => s.fluidScreenSize);

  const fluidStatus = useDevStore(s => s.fluidStatus);

  const {
    isDirty,
    isSaving,
    saveSuccessFeedback,
    saveError,
    meshVersions,
    activeMeshId,
    recordSculptEdit,
    activeConceptId,
    conceptIterations,
    isHubOpen,
    openHub,
    closeHub,
    saveProject,
  } = useProjectStore();
  const regenerationSourceId = meshVersions.find(mesh => mesh.id === activeMeshId)?.sourceConceptId || activeConceptId;
  const generation = meshVersions.find(mesh => mesh.id === activeMeshId)?.generation;
  const semanticReport = (generation?.material_report as { semantic_materials?: { applied?: boolean; error?: string } } | undefined)?.semantic_materials;
  const materialFailure = !generation?.material_reconstruction && semanticReport?.applied === false
    ? semanticReport.error || 'Material reconstruction did not complete.' : '';
  const openMaterials = async () => {
    try {
      if (activeMeshId && sculptRef.current) {
        sculptRef.current.flushEdits();
        useProjectStore.getState().snapshotMesh(activeMeshId, await sculptRef.current.exportMesh('glb', true));
      }
      const current = useProjectStore.getState().meshVersions.find(mesh => mesh.id === activeMeshId);
      const source = current?.editedUrl || displayUrl;
      setSculpt('none'); setSelectionTool(null); setDisplayUrl(source); setMaterialSource(source);
    } catch (error) { setHistoryError(String(error)); }
  };
  const backendLabel = generation?.pipeline === 'fusion-evidence-v1' ? 'Genie Fusion (experimental)'
    : generation?.model_id === 'da3-base' ? 'Photo reconstruction (legacy metadata)'
    : generation?.model_version ? `Hunyuan3D ${String(generation.model_version)}` : '';
  const preserveCamera = () => {
    const controls = controlsRef.current;
    if (activeMeshId && controls) useProjectStore.getState().updateMeshCamera(activeMeshId, {
      position: controls.object.position.toArray(), target: controls.target.toArray(), zoom: controls.object.zoom,
    });
  };

  const openSurface = async () => {
    if (isGenerating || switchingRef.current || !sculptRef.current) return;
    try {
      sculptRef.current.flushEdits();
      const blob = await sculptRef.current.exportMesh('glb', true);
      if (activeMeshId) useProjectStore.getState().snapshotMesh(activeMeshId, blob);
      setSculpt('none'); setSelectionTool(null); setAutoRotate(false);
      const store = useProjectStore.getState(), current = store.meshVersions.find(mesh => mesh.id === activeMeshId);
      const original = store.meshVersions.find(mesh => mesh.id === current?.generation?.surface_original_mesh_id);
      setSurfaceSource({ model: URL.createObjectURL(blob), original: original?.glbUrl });
    } catch (error) { setHistoryError(String(error)); }
  };
  const closeSurface = () => { if (surfaceSource) URL.revokeObjectURL(surfaceSource.model); setSurfaceSource(null); };

  const preserveAndNavigate = async (targetId?: string) => {
    if (!targetId) { await useStageNavigation.getState().go(-1); return; }
    if (isGenerating || switchingRef.current || targetId === activeMeshId) return;
    setHistoryError(null);
    const success = await runProjectNavigation(() => {
      if (targetId) {
        const mesh = useProjectStore.getState().meshVersions.find(item => item.id === targetId);
        if (!mesh) throw new Error('This mesh version is no longer available.');
        useProjectStore.getState().setActiveMeshId(targetId);
        setDisplayUrl(mesh.editedUrl || mesh.glbUrl);
      }
    });
    if (!success) setHistoryError(useProjectExplorer.getState().error);
  };

  useEffect(() => companionWorkspace.setResultNavigation(async targetId => {
    if (isGenerating || switchingRef.current || !sculptRef.current) throw new Error('Wait for the desktop model operation or mesh loading.');
    await preserveAndNavigate(targetId);
    if (targetId && useProjectStore.getState().activeMeshId !== targetId) throw new Error('Desktop could not select that version.');
    if (useProjectExplorer.getState().error) throw new Error(useProjectExplorer.getState().error!);
  }));

  useProjectNavigationGuard(async () => {
    if (surfaceSource) throw new Error('Keep the surface version or close Surface before navigating.');
    if (materialSource) throw new Error('Keep the material version or close Materials before navigating.');
    if (isGenerating || switchingRef.current) throw new Error('Wait for the current model operation to finish.');
    switchingRef.current = true;
    setSwitchingMesh(true);
    try {
      if (activeMeshId) {
        if (!sculptRef.current) throw new Error('Wait for the mesh to finish loading.');
        sculptRef.current.flushEdits();
        useProjectStore.getState().snapshotMesh(activeMeshId, await sculptRef.current.exportMesh('glb'));
        preserveCamera();
      }
    } finally { switchingRef.current = false; setSwitchingMesh(false); }
  }, surfaceSource ? 'Keep the surface version or close Surface before navigating.'
    : materialSource ? 'Keep the material version or close Materials before navigating.'
    : isGenerating || switchingMesh ? 'Wait for the current model operation to finish.' : '');
  useEffect(() => {
    const project = useProjectStore.getState();
    const mesh = project.meshVersions.find(item => item.id === activeMeshId);
    if (mesh) setDisplayUrl(mesh.editedUrl || mesh.glbUrl);
  }, [activeMeshId, glbUrl]);

  const regenerate = async (sourceId: string) => {
    if (isGenerating || switchingRef.current || !onRegenerate) return;
    switchingRef.current = true;
    setSwitchingMesh(true);
    setSourcePickerOpen(false);
    setHistoryError(null);
    try {
      if (!sculptRef.current) throw new Error('Wait for the mesh to finish loading.');
      if (activeMeshId) useProjectStore.getState().snapshotMesh(activeMeshId, await sculptRef.current.exportMesh('glb'));
      preserveCamera();
      await onRegenerate(sourceId);
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : String(error));
    } finally { switchingRef.current = false; setSwitchingMesh(false); }
  };

  const [wireframe, setWireframe]   = useState(devWireframe);
  const previewStateRef = useRef<PreviewEditState>(DEFAULT_PREVIEW_EDIT_STATE);
  const buildCurrentEditState = useCallback((overrides?: Partial<PreviewEditState>): PreviewEditState => sanitizePreviewEditState({
    ...orientationRef.current,
    textures: showTex,
    wireframe,
    spin: autoRotate,
    lighting: lightingPreset,
    materialPreset,
    tintHex,
    ...overrides,
  }), [showTex, wireframe, autoRotate, lightingPreset, materialPreset, tintHex]);
  previewStateRef.current = buildCurrentEditState();
  const emitEditState = useCallback((overrides?: Partial<PreviewEditState>) => {
    const next = buildCurrentEditState(overrides);
    previewStateRef.current = next;
    onPreviewEditStateChange?.(next);
    return next;
  }, [buildCurrentEditState, onPreviewEditStateChange]);

  const prevActiveMeshIdRef = useRef(activeMeshId);
  useEffect(() => {
    if (prevActiveMeshIdRef.current === activeMeshId) return;
    prevActiveMeshIdRef.current = activeMeshId;
    orientationRef.current = {
      pitchDeg: DEFAULT_PREVIEW_EDIT_STATE.pitchDeg,
      yawDeg: DEFAULT_PREVIEW_EDIT_STATE.yawDeg,
      rollDeg: DEFAULT_PREVIEW_EDIT_STATE.rollDeg,
      autoLeveled: DEFAULT_PREVIEW_EDIT_STATE.autoLeveled,
    };
    setLightingPreset(DEFAULT_PREVIEW_EDIT_STATE.lighting);
    setMaterialPreset(DEFAULT_PREVIEW_EDIT_STATE.materialPreset);
    setTintHex(DEFAULT_PREVIEW_EDIT_STATE.tintHex ?? null);
    previewStateRef.current = sanitizePreviewEditState({
      ...DEFAULT_PREVIEW_EDIT_STATE,
      textures: showTex,
      wireframe,
      spin: autoRotate,
    });
  }, [activeMeshId, showTex, wireframe, autoRotate]);

  useEffect(() => {
    if (!onPreviewControllerReady) return;
    const controller: ViewportPreviewController = {
      getEditState: () => previewStateRef.current,
      exportPreviewGlb: async () => {
        if (!sculptRef.current) throw new Error('Wait for the desktop mesh to finish loading.');
        return sculptRef.current.exportMesh('glb', true);
      },
      applyPreviewEdit: async (payload: PreviewEditPayload) => {
        if (payload.op === 'rotate_x' || payload.op === 'rotate_y' || payload.op === 'rotate_z') {
          if (!sculptRef.current) throw new Error('Wait for the desktop mesh to finish loading.');
          if (surfaceAvailable) throw new Error('Orientation edits are unavailable on Surface documents.');
          const axis = payload.op === 'rotate_x' ? 'x' : payload.op === 'rotate_y' ? 'y' : 'z';
          sculptRef.current.rotateGeometry(axis, payload.degrees);
          const nextOrientation = { ...orientationRef.current };
          if (axis === 'x') nextOrientation.pitchDeg = clampOrientationDeg(nextOrientation.pitchDeg + payload.degrees);
          if (axis === 'y') nextOrientation.yawDeg = clampOrientationDeg(nextOrientation.yawDeg + payload.degrees);
          if (axis === 'z') nextOrientation.rollDeg = clampOrientationDeg(nextOrientation.rollDeg + payload.degrees);
          orientationRef.current = nextOrientation;
          const exportedGlb = await sculptRef.current.exportMesh('glb', true);
          if (activeMeshId) useProjectStore.getState().snapshotMesh(activeMeshId, exportedGlb);
          const editState = emitEditState(nextOrientation);
          return { editState, geometryChanged: true, exportedGlb };
        }
        if (payload.op === 'auto_level') {
          if (!sculptRef.current) throw new Error('Wait for the desktop mesh to finish loading.');
          if (surfaceAvailable) throw new Error('Orientation edits are unavailable on Surface documents.');
          sculptRef.current.autoLevel();
          orientationRef.current = { ...orientationRef.current, autoLeveled: true };
          const exportedGlb = await sculptRef.current.exportMesh('glb', true);
          if (activeMeshId) useProjectStore.getState().snapshotMesh(activeMeshId, exportedGlb);
          const editState = emitEditState({ autoLeveled: true });
          return { editState, geometryChanged: true, exportedGlb };
        }
        if (payload.op === 'reset_orientation') {
          if (!sculptRef.current) throw new Error('Wait for the desktop mesh to finish loading.');
          if (surfaceAvailable) throw new Error('Orientation edits are unavailable on Surface documents.');
          sculptRef.current.resetOrientation();
          orientationRef.current = { pitchDeg: 0, yawDeg: 0, rollDeg: 0, autoLeveled: false };
          const exportedGlb = await sculptRef.current.exportMesh('glb', true);
          if (activeMeshId) useProjectStore.getState().snapshotMesh(activeMeshId, exportedGlb);
          const editState = emitEditState(orientationRef.current);
          return { editState, geometryChanged: true, exportedGlb };
        }
        if (payload.op === 'toggle_textures') {
          const next = payload.enabled ?? !previewStateRef.current.textures;
          if (next && !textureAvailable) throw new Error('This model has no textures to enable.');
          setShowTex(next);
          const editState = emitEditState({ textures: next });
          return { editState, geometryChanged: false };
        }
        if (payload.op === 'toggle_wireframe') {
          const next = payload.enabled ?? !previewStateRef.current.wireframe;
          setWireframe(next);
          useDevStore.getState().setWireframe(next);
          const editState = emitEditState({ wireframe: next });
          return { editState, geometryChanged: false };
        }
        if (payload.op === 'toggle_spin') {
          const next = payload.enabled ?? !previewStateRef.current.spin;
          setAutoRotate(next);
          const editState = emitEditState({ spin: next });
          return { editState, geometryChanged: false };
        }
        if (payload.op === 'set_lighting') {
          setLightingPreset(payload.lighting);
          const editState = emitEditState({ lighting: payload.lighting });
          return { editState, geometryChanged: false };
        }
        if (payload.op === 'set_material') {
          const nextTint = payload.tintHex !== undefined ? payload.tintHex : previewStateRef.current.tintHex ?? null;
          setMaterialPreset(payload.materialPreset);
          setTintHex(nextTint);
          const editState = emitEditState({ materialPreset: payload.materialPreset, tintHex: nextTint });
          return { editState, geometryChanged: false };
        }
        throw new Error('Unsupported preview edit operation.');
      },
    };
    onPreviewControllerReady(controller);
    return () => onPreviewControllerReady(null);
  }, [onPreviewControllerReady, activeMeshId, surfaceAvailable, textureAvailable, emitEditState]);
  const [sculpt, setSculpt]         = useState<SculptTool>('none');
  useEffect(() => {
    if (surfaceAvailable && sculpt !== 'none') {
      setSculpt('none'); setHistoryError('Edit this model in Surface, or create a sculptable mesh copy there.');
    }
  }, [surfaceAvailable, sculpt]);
  const [selectionTool, setSelectionTool] = useState<SelectionTool | null>(null);
  const [selectionMode, setSelectionMode] = useState<SelectionMode>('replace');
  const [selectionRadius, setSelectionRadius] = useState(22);
  const [selectionState, setSelectionState] = useState<SelectionState>({ count: 0, busy: false, message: '' });

  const { activeToolId, activeToolModeId, toolOptions, registerTools, setActiveTool, toolSelectionTimestamp } = useToolStore();

  useEffect(() => {
    setActiveTool(null);
    return () => {
      setActiveTool(null);
    };
  }, [activeMeshId, setActiveTool]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeToolId) {
        setActiveTool(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeToolId, setActiveTool]);

  useEffect(() => {
    registerTools([
      { id: 'clay', label: <ClaySculptIcon size={18} />, tooltip: 'Sculpt Out', target: 'mesh', options: [{id: 'radius', label: 'Radius', type: 'slider', min: 0.02, max: 0.60, step: 0.01, defaultValue: devBrushRadius || 0.08}, {id: 'strength', label: 'Strength', type: 'slider', min: 0.1, max: 1.0, step: 0.05, defaultValue: 0.6}] },
      { id: 'smooth', label: <SmoothIcon size={18} />, tooltip: 'Smooth', target: 'mesh', options: [{id: 'radius', label: 'Radius', type: 'slider', min: 0.02, max: 0.60, step: 0.01, defaultValue: devBrushRadius || 0.08}, {id: 'strength', label: 'Strength', type: 'slider', min: 0.1, max: 1.0, step: 0.05, defaultValue: 0.6}] },
      { id: 'delete', label: <EraserIcon size={18} />, tooltip: 'Erase', target: 'mesh', options: [{id: 'radius', label: 'Radius', type: 'slider', min: 0.02, max: 0.60, step: 0.01, defaultValue: devBrushRadius || 0.08}, {id: 'strength', label: 'Strength', type: 'slider', min: 0.1, max: 1.0, step: 0.05, defaultValue: 0.6}] },
      { id: 'select', label: <BoxSelectIcon size={18} />, tooltip: 'Select Mesh', target: 'mesh', 
        modes: [
          { id: 'box', label: 'Box', icon: <BoxSelectIcon size={13} /> }, 
          { id: 'brush', label: 'Brush', icon: <BrushSelectIcon size={13} /> }, 
          { id: 'lasso', label: 'Lasso', icon: <LassoIcon size={13} /> }
        ],
        options: [{id: 'radius', label: 'Size', type: 'slider', min: 4, max: 100, step: 1, defaultValue: 22}]
      }
    ]);
    return () => registerTools([]);
  }, [registerTools, devBrushRadius]);

  // Sync store to local state
  useEffect(() => {
    if (activeToolId === 'clay' || activeToolId === 'smooth' || activeToolId === 'delete') {
      setSculpt(activeToolId as SculptTool);
      setSelectionTool(null);
    } else if (activeToolId === 'select') {
      setSculpt('none');
      setSelectionTool((activeToolModeId as SelectionTool) || 'box');
    } else {
      setSculpt('none');
      setSelectionTool(null);
    }
  }, [activeToolId, activeToolModeId]);

  // Brush controls in world coordinates
  const [brushRadius, setBrushRadius] = useState(devBrushRadius || 0.08);
  const [brushStrength, setBrushStrength] = useState(0.6);
  const [cursorPos, setCursorPos] = useState<{ x: number, y: number } | null>(null);

  // Sync options from store to local state
  useEffect(() => {
    if (activeToolId && activeToolId !== 'select') {
      const r = toolOptions[`${activeToolId}:radius`];
      if (r !== undefined) {
        setBrushRadius(r);
        useDevStore.getState().setBrushRadius(r);
      }
      const s = toolOptions[`${activeToolId}:strength`];
      if (s !== undefined) setBrushStrength(s);
    } else if (activeToolId === 'select') {
      const r = toolOptions[`select:radius`];
      if (r !== undefined) setSelectionRadius(r);
    }
  }, [toolOptions, activeToolId]);

  useEffect(() => {
    setWireframe(devWireframe);
  }, [devWireframe]);

  useEffect(() => {
    setBrushRadius(devBrushRadius);
  }, [devBrushRadius]);

  // Dynamic brush cursor color matching selected tool
  const brushColor = selectionTool ? '#38bdf8' : sculpt === 'clay' ? '#38BDF8' : sculpt === 'smooth' ? '#34D399' : '#EF4444';

  // Calculate projected 2D cursor circle diameter to match 3D ball radius at current camera distance
  const containerH = containerRef.current?.clientHeight || 800;
  const fovFactor = 2 * Math.tan((45 * Math.PI) / 360); // 0.828427
  const projectedDiameter = Math.round((brushRadius * 2 * containerH) / (camDistance * fovFactor));
  const isFluidCursor = sculpt === 'delete' && fluidBeta;
  const cursorDiameter = selectionTool === 'brush' ? selectionRadius * 2 : isFluidCursor && fluidScreenSize
    ? brushRadius * 400
    : Math.max(14, Math.min(500, projectedDiameter));

  useEffect(() => {
    const clearCursor = () => setCursorPos(null);
    window.addEventListener('blur', clearCursor);

    // Register active mesh blob supplier for Save & Export Hub
    const supplier = async () => {
      if (!sculptRef.current) throw new Error("Viewport mesh not loaded");
      return sculptRef.current.exportMesh('glb');
    };
    useProjectStore.getState().setActiveMeshBlobSupplier(supplier);

    return () => {
      window.removeEventListener('blur', clearCursor);
      useProjectStore.getState().setActiveMeshBlobSupplier(null);
    };
  }, [glbUrl]);

  // Legacy brush strength shortcuts. Radius and history also appear in Edit.
  useEffect(() => {
    if (sculpt === 'none' || surfaceSource || fluidBusy) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.matches('input, textarea, select'))) return;
      if (e.key === '{') setBrushStrength(s => Math.max(0.1, parseFloat((s - 0.05).toFixed(2))));
      if (e.key === '}') setBrushStrength(s => Math.min(1.0, parseFloat((s + 0.05).toFixed(2))));
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [sculpt, surfaceSource, fluidBusy]);

  const handleResetZoom = () => {
    if (controlsRef.current) {
      const camera = controlsRef.current.object;
      const target = controlsRef.current.target || new THREE.Vector3(0, 0, 0);
      if (camera) {
        const dir = new THREE.Vector3().subVectors(camera.position, target);
        if (dir.lengthSq() > 0.0001) {
          dir.normalize();
          camera.position.copy(target).addScaledVector(dir, defaultDistRef.current);
          controlsRef.current.update();
          setZoomPct(100);
        }
      }
    }
  };
  
  // Force re-render for Undo/Redo buttons
  const [, setHistoryTick] = useState(0);
  const updateHistory = useCallback(() => setHistoryTick(t => t + 1), []);

  // Canonical Modeling Session (shared by Single & Batch 3D edit viewports)
  // The bundled sample has no project mesh ID. Keep its tools and undo stack
  // in the session that launchTour resets, separate from a user's scratch scene.
  const isTutorial = jobId === TUTORIAL_SCENE_ID;
  const modelingSessionId = isTutorial
    ? TUTORIAL_SCENE_ID
    : batchGroup && batchActiveItemId
    ? batchActiveItemId
    : scratchScene
    ? SCRATCH_SCENE_ID
    : activeMeshId || SCRATCH_SCENE_ID;
  const modelingSession = useActiveModelingSession();
  const importedNode = modelingSession.nodes.find((n) => n.kind === 'imported_mesh') ?? null;

  useEffect(() => {
    useModelingStore.getState().setActiveSession(modelingSessionId);
  }, [modelingSessionId]);

  useEffect(() => {
    if (displayUrl && !scratchScene) {
      useModelingStore.getState().syncImportedMesh(modelingSessionId, {
        sourceUrl: displayUrl,
        sourceMeshId: activeMeshId ?? undefined,
        hasTexture: textureAvailable,
        name: _originalFileName || 'AI Model',
      });
    }
  }, [modelingSessionId, displayUrl, scratchScene, activeMeshId, textureAvailable, _originalFileName]);

  useEffect(() => {
    useModelingStore.getState().registerSculptBridge(modelingSessionId, {
      undo: () => sculptRef.current?.undo(),
      redo: () => sculptRef.current?.redo(),
      canUndo: () => Boolean(sculptRef.current?.canUndo),
      canRedo: () => Boolean(sculptRef.current?.canRedo),
    });
    return () => {
      useModelingStore.getState().registerSculptBridge(modelingSessionId, null);
    };
  }, [modelingSessionId]);

  useEffect(() => {
    if (modelingSession.activeTool !== 'select' && modelingSession.activeTool !== 'cut' && selectionTool !== null) {
      setSelectionTool(null);
    }
  }, [modelingSession.activeTool, selectionTool]);

  const unifiedCanUndo = modelingSession.history.index > 0 || Boolean(sculptRef.current?.canUndo);
  const unifiedCanRedo =
    modelingSession.history.index < modelingSession.history.entries.length - 1 ||
    Boolean(sculptRef.current?.canRedo);

  const extractNodeMeshBuffer = useCallback((node: SceneNode): MeshBufferData | null => {
    if (node.kind === 'primitive') {
      return node.sculptedMesh ?? primitiveToMeshBuffer(node.primitive, node.params, node.transform);
    }
    if (node.kind === 'sdf_blend' || node.kind === 'boolean_result') {
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(...node.transform.position),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(...node.transform.rotation)),
        new THREE.Vector3(...node.transform.scale)
      );
      if (m.equals(new THREE.Matrix4())) return node.mesh;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(node.mesh.positions), 3));
      if (node.mesh.normals.length === node.mesh.positions.length) {
        g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(node.mesh.normals), 3));
      }
      if (node.mesh.uvs) {
        g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(node.mesh.uvs), 2));
      }
      g.setIndex(new THREE.BufferAttribute(new Uint32Array(node.mesh.indices), 1));
      g.applyMatrix4(m);
      const out = bufferGeometryToMeshData(g);
      g.dispose();
      return out;
    }
    if (node.kind === 'imported_mesh' && importedGroupRef.current) {
      let found: MeshBufferData | null = null;
      importedGroupRef.current.updateMatrixWorld(true);
      importedGroupRef.current.traverse((obj) => {
        if (!found && obj instanceof THREE.Mesh && obj.geometry) {
          const cloned = obj.geometry.clone();
          cloned.applyMatrix4(obj.matrixWorld);
          found = bufferGeometryToMeshData(cloned);
          cloned.dispose();
        }
      });
      return found;
    }
    return null;
  }, []);

  const toSdfOperand = useCallback((node: SceneNode): SdfOperand | null => {
    if (node.kind === 'primitive') {
      return {
        id: node.id,
        kind: 'primitive',
        primitive: node.primitive,
        params: { ...node.params },
        transform: {
          position: [...node.transform.position] as [number, number, number],
          rotation: [...node.transform.rotation] as [number, number, number],
          scale: [...node.transform.scale] as [number, number, number],
        },
      };
    }
    if (node.kind === 'sdf_blend') {
      return {
        id: node.id,
        kind: 'sdf_blend',
        op: node.op,
        smoothness: node.smoothness,
        transform: {
          position: [...node.transform.position] as [number, number, number],
          rotation: [...node.transform.rotation] as [number, number, number],
          scale: [...node.transform.scale] as [number, number, number],
        },
        operands: structuredClone(node.operands),
      };
    }
    return null;
  }, []);

  const resolveCombineTargets = useCallback((): SceneNode[] => {
    const visibleNodes = modelingSession.nodes.filter((n) => n.visible);
    if (modelingSession.selectedNodeIds.length >= 2) {
      const sel = new Set(modelingSession.selectedNodeIds);
      return visibleNodes.filter((n) => sel.has(n.id));
    }
    return visibleNodes.slice(0, 2);
  }, [modelingSession.nodes, modelingSession.selectedNodeIds]);

  const runCombine = useCallback(async (quality: 'preview' | 'final', autoApply: boolean) => {
    const store = useModelingStore.getState();
    const targets = resolveCombineTargets();
    if (targets.length < 2) {
      store.setError('Select or add at least 2 objects to combine.');
      return;
    }
    const sdfOperands = targets.map(toSdfOperand);
    const allSdf = sdfOperands.every((o): o is SdfOperand => o !== null);
    const useSdf = allSdf && (modelingSession.combineOp === 'smooth_union' || modelingSession.combineOp === 'smooth_subtract' || targets.every((t) => t.kind === 'primitive' || t.kind === 'sdf_blend'));

    store.setBusy(true, quality === 'preview' ? 'Generating preview...' : 'Combining...');
    store.setError(null);
    try {
      if (useSdf) {
        const res = quality === 'preview'
          ? await geometryAdapter.previewSdfCombine(sdfOperands as SdfOperand[], modelingSession.combineOp, modelingSession.combineSmoothness)
          : await geometryAdapter.evaluateSdf(sdfOperands as SdfOperand[], modelingSession.combineOp, modelingSession.combineSmoothness, 'final');
        store.setPendingPreview({
          op: {
            kind: 'sdf_combine',
            op: modelingSession.combineOp,
            smoothness: modelingSession.combineSmoothness,
            targetIds: targets.map((t) => t.id),
          },
          mesh: res.mesh,
          uvsInvalidated: res.uvsInvalidated,
          uvInvalidationReason: res.uvInvalidationReason,
          engine: res.engine,
        });
      } else {
        const meshA = extractNodeMeshBuffer(targets[0]);
        const meshB = extractNodeMeshBuffer(targets[1]);
        if (!meshA || !meshB) throw new Error('Could not extract mesh geometry for Boolean operation.');
        const boolOp: BooleanOp =
          modelingSession.combineOp === 'smooth_subtract' || modelingSession.combineOp === 'subtract'
            ? 'subtract'
            : modelingSession.combineOp === 'intersect'
            ? 'intersect'
            : 'union';
        const res = await geometryAdapter.booleanOp(boolOp, meshA, meshB);
        store.setPendingPreview({
          op: {
            kind: 'boolean',
            op: boolOp,
            targetIds: targets.slice(0, 2).map((t) => t.id),
          },
          mesh: res.mesh,
          uvsInvalidated: res.uvsInvalidated,
          uvInvalidationReason: res.uvInvalidationReason,
          engine: res.engine,
        });
      }
      if (autoApply) {
        store.applyPreview();
      }
    } catch (err) {
      if (!isAbortError(err)) {
        store.setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      store.setBusy(false, null);
    }
  }, [resolveCombineTargets, toSdfOperand, extractNodeMeshBuffer, modelingSession.combineOp, modelingSession.combineSmoothness]);

  const handleCombinePreview = useCallback(() => {
    void runCombine('preview', false);
  }, [runCombine]);

  const handleCombineApply = useCallback(() => {
    const store = useModelingStore.getState();
    if (modelingSession.pendingPreview?.op.kind === 'sdf_combine' || modelingSession.pendingPreview?.op.kind === 'boolean') {
      store.applyPreview();
      return;
    }
    void runCombine('final', true);
  }, [modelingSession.pendingPreview, runCombine]);

  const handleCombineCancel = useCallback(() => {
    geometryAdapter.cancelChannel('sdf');
    geometryAdapter.cancelChannel('boolean');
    useModelingStore.getState().cancelPreview();
  }, []);

  const handleSelectionCut = useCallback(() => {
    setSelectionTool((prev) => (prev ? null : 'box'));
  }, []);

  const handleCutApply = useCallback(() => {
    void planeCutRef.current?.applyCut();
  }, []);

  const handleCutCancel = useCallback(() => {
    planeCutRef.current?.cancelCut();
  }, []);

  const handleRepairOp = useCallback(async (op: RepairOperation) => {
    const store = useModelingStore.getState();
    if (op === 'auto_level' && importedGroupRef.current && sculptRef.current && modelingSession.selectedNodeIds.length === 0) {
      handleAutoLevelClick();
      return;
    }
    const targetNode =
      modelingSession.nodes.find((n) => modelingSession.selectedNodeIds.includes(n.id) && n.visible) ??
      modelingSession.nodes.find((n) => n.visible) ??
      null;
    if (!targetNode) {
      store.setError('No mesh available in scene to check or repair.');
      return;
    }
    const mesh = extractNodeMeshBuffer(targetNode);
    if (!mesh) {
      store.setError('Target mesh has not finished loading.');
      return;
    }
    store.setBusy(true, op === 'check' ? 'Checking mesh...' : 'Repairing mesh...');
    store.setError(null);
    try {
      if (op === 'check') {
        const report = await geometryAdapter.validateMesh(mesh);
        store.setValidationReport(report);
      } else {
        const res = await geometryAdapter.repairMesh(mesh, op);
        store.setPendingPreview({
          op: { kind: 'repair', op, targetId: targetNode.id },
          mesh: res.mesh,
          uvsInvalidated: res.uvsInvalidated,
          uvInvalidationReason: res.uvInvalidationReason,
          engine: res.engine,
        });
        store.applyPreview();
        const report = await geometryAdapter.validateMesh(res.mesh);
        store.setValidationReport(report);
      }
    } catch (err) {
      if (!isAbortError(err)) {
        store.setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      store.setBusy(false, null);
    }
  }, [modelingSession.nodes, modelingSession.selectedNodeIds, extractNodeMeshBuffer, handleAutoLevelClick]);

  const meshSelectionProps: MeshSelectionControlsProps | undefined = displayUrl && !scratchScene
    ? {
        active: selectionTool !== null,
        mode: selectionMode,
        count: selectionState.count,
        busy: selectionState.busy,
        message: selectionState.message,
        onSetMode: (mode) => {
          setSelectionMode(mode);
          if (!selectionTool) setSelectionTool('box');
        },
        onAction: (action) => sculptRef.current?.selectionAction(action),
      }
    : undefined;

  // Contextual toast timer with hover-pause
  const [toastVisible, setToastVisible] = useState(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastRemainingRef = useRef(TOOL_HINT_MS);
  const toastStartTimeRef = useRef<number>(0);

  useEffect(() => {
    if (!activeToolId || (activeToolId === 'none' && sculpt === 'none' && !selectionTool)) {
      setToastVisible(false);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      return;
    }

    setToastVisible(true);
    toastRemainingRef.current = TOOL_HINT_MS;
    toastStartTimeRef.current = Date.now();

    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToastVisible(false);
    }, TOOL_HINT_MS);

    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, [activeToolId, sculpt, selectionTool, toolSelectionTimestamp]);

  const handleToastMouseEnter = useCallback(() => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    const elapsed = Date.now() - toastStartTimeRef.current;
    toastRemainingRef.current = Math.max(1500, toastRemainingRef.current - elapsed);
  }, []);

  const handleToastMouseLeave = useCallback(() => {
    toastStartTimeRef.current = Date.now();
    const duration = toastRemainingRef.current;
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToastVisible(false);
    }, duration);
  }, []);

  const activeBatchItem = batchGroup
    ? selectActiveBatchJob(batchGroup.items || [], batchActiveItemId)
    : null;
  const batchSlotReadyMesh = !batchGroup || Boolean(activeBatchItem?.status === 'SUCCEEDED' && displayUrl);
  // Sculpt captures pointer events before the material brush sees them.
  // Suspend it while editing materials and resume the selected tool on close.
  const sculptBrushActive = modelingSession.activeTool === 'sculpt' && !materialSource;
  const canEdit = batchSlotReadyMesh && !switchingMesh && !isGenerating && !fluidBusy &&
    !modelingSession.isBusy && modelingSession.sessionId === modelingSessionId && !materialSource && !surfaceSource;
  const canResize = canEdit && (sculptBrushActive || sculpt !== 'none');
  const radius = sculptBrushActive ? modelingSession.sculptRadius : brushRadius;
  const resizeBrush = (delta: number) => {
    const next = Math.max(0.02, Math.min(0.6, Number((radius + delta).toFixed(2))));
    if (sculptBrushActive) useModelingStore.getState().setSculptRadius(next);
    else useDevStore.getState().setBrushRadius(next);
  };
  const undo = useModelingStore(s => s.undo);
  const redo = useModelingStore(s => s.redo);
  useViewportEdits({
    undo: canEdit && unifiedCanUndo ? undo : undefined,
    redo: canEdit && unifiedCanRedo ? redo : undefined,
    smallerBrush: canResize && radius > 0.02 ? () => resizeBrush(-0.01) : undefined,
    largerBrush: canResize && radius < 0.6 ? () => resizeBrush(0.01) : undefined,
  }, !surfaceSource);
  const leftDragEdits = Boolean(sculpt !== 'none' || selectionTool || materialPaint || sculptBrushActive);
  const batchWaiting = batchGroup && activeBatchItem ? batchWaitingMessage(batchGroup, activeBatchItem) : '';
  const activeMeshPreviewUrl = meshVersions.find(mesh => mesh.id === activeMeshId)?.previewUrl;
  const batchRailArtifacts: HistoryPreview[] = batchGroup
    ? (batchGroup.items || []).map(item => {
        const running = item.status === 'RUNNING';
        const hasPreview = batchItemHasPreview(item);
        const remotePreview = hasPreview
          ? `${BATCH_API}/${batchGroup.id}/items/${item.id}/preview?attempt=${item.attempt}&status=${item.status}&stage=${encodeURIComponent(item.stage || '')}`
          : undefined;
        const previewUrl = item.id === activeBatchItem?.id && item.status === 'SUCCEEDED' && activeMeshPreviewUrl
          ? activeMeshPreviewUrl
          : remotePreview;
        const statusText = running || item.status === 'SUCCEEDED'
          ? undefined
          : item.status === 'CONCEPT_READY'
            ? '2D'
            : batchItemStatusLabel(item.status);
        const statusTone: HistoryPreview['statusTone'] = item.status === 'FAILED'
          ? 'error'
          : item.status === 'QUEUED'
            ? 'queued'
            : item.status === 'CANCELLED' || item.status === 'CONCEPT_READY'
              ? 'muted'
              : undefined;
        return {
          id: item.id,
          label: item.name,
          previewUrl,
          isLoading: running,
          progress: running ? Math.round(Math.min(100, Math.max(0, (item.progress || 0) * 100))) : undefined,
          statusText,
          statusTone,
        };
      })
    : [];

  return (
    <div className="history-workspace"
      data-tour-paused={isHubOpen ? 'export' : surfaceSource ? 'surface' : materialSource ? 'materials' : undefined}
      style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', overflow: 'visible', position: 'relative' }}>
      {surfaceSource && <React.Suspense fallback={<div role="status">Opening Surface…</div>}>
        <SurfaceEditor modelUrl={surfaceSource.model} originalUrl={surfaceSource.original} onClose={closeSurface} onKeep={(blob, editable) => {
          const store = useProjectStore.getState();
          const previous = store.meshVersions.find(mesh => mesh.id === store.activeMeshId);
          const url = URL.createObjectURL(blob);
          store.recordMeshVersion(url, blob, blob.size, undefined, undefined,
            { sourceConceptId: previous?.sourceConceptId, generation: { ...previous?.generation,
              surface_document: editable, surface_edited: true,
              surface_original_mesh_id: editable ? previous?.generation?.surface_original_mesh_id || previous?.id : undefined } });
          setDisplayUrl(url); setShowTex(false); closeSurface();
        }} />
      </React.Suspense>}

      {/* Top toolbar */}
      <div className="project-workflow-toolbar viewport-header viewport-model-header">
        {onOpenBatchReferences ? (
          <button
            type="button"
            className="btn btn-ghost project-explorer-toggle"
            data-project-explorer-toggle
            data-tooltip="Review batch references & settings"
            title="Review batch references & settings"
            aria-label="Review batch references and settings"
            onClick={onOpenBatchReferences}
          >
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="5" width="18" height="14" rx="2" /><path d="M7.5 5v14M16.5 5v14M3 9.5h4.5M3 14.5h4.5M16.5 9.5H21M16.5 14.5H21" />
            </svg><span>Batch</span>
          </button>
        ) : (
          <ProjectExplorerToggle />
        )}
        <div className="viewport-header-divider" aria-hidden="true" />

        {onRegenerate && conceptIterations.length > 0 && (
          <ViewportRegenerate
            pickerRef={sourcePickerRef}
            open={sourcePickerOpen}
            pickerLabel="Choose regeneration source"
            pickerTooltip="Choose source"
            disabled={switchingMesh || isGenerating}
            missingSource={!regenerationSourceId}
            busyLabel={isGenerating ? 'Generating' : undefined}
            onRegenerate={() => regenerationSourceId && void regenerate(regenerationSourceId)}
            onToggle={() => setSourcePickerOpen(open => !open)}
          >
            {sourcePickerOpen && (
              <div className="popup-glass-surface viewport-regenerate-panel">
                <div style={{ fontSize: 12, lineHeight: 1.5, marginBottom: 8 }}>
                  Choose a source image. Images without a mask open in the image editor.
                </div>
                <GenerationHistoryRail
                  label="Regeneration source"
                  selectedId={regenerationSourceId}
                  artifacts={conceptIterations.map((concept, index) => ({ id: concept.id, previewUrl: concept.url, label: `Concept ${index + 1}` }))}
                  onSelect={id => void regenerate(id)}
                />
              </div>
            )}
          </ViewportRegenerate>
        )}

        {/* UV Texture toggle */}
        <div data-guide-anchor="surface-materials" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <button className="btn-icon" disabled={isGenerating || switchingMesh || !batchSlotReadyMesh || Boolean(materialSource)} aria-label="Edit surface"
            onClick={() => void openSurface()} style={{ width: 'auto', padding: '6px 10px' }}>Surface</button>
          <button className="btn-icon" disabled={isGenerating || switchingMesh || !batchSlotReadyMesh} aria-label="Edit materials"
            onClick={() => void openMaterials()} style={{ width: 'auto', padding: '6px 10px' }}>Materials</button>
        </div>
        <label style={{ 
          display: 'flex', alignItems: 'center', gap: 8, height: 32,
          cursor: textureAvailable ? 'pointer' : 'not-allowed',
          userSelect: 'none',
          opacity: textureAvailable ? 1 : 0.5
        }}>
          <div
            onClick={() => {
              if (!textureAvailable) return;
              const next = !showTex;
              setShowTex(next);
              emitEditState({ textures: next });
            }}
            role="switch" aria-label="Textures" aria-checked={showTex} aria-disabled={!textureAvailable}
            tabIndex={textureAvailable ? 0 : -1}
            onKeyDown={event => {
              if (textureAvailable && (event.key === 'Enter' || event.key === ' ')) {
                event.preventDefault();
                const next = !showTex;
                setShowTex(next);
                emitEditState({ textures: next });
              }
            }}
            data-tooltip={textureAvailable ? "Toggle textures" : "No textures"}
            style={{
              width: 36, height: 20, borderRadius: 10,
              background: showTex ? 'var(--blue-500)' : 'var(--border)',
              position: 'relative', transition: 'background 0.2s', flexShrink: 0,
              boxShadow: showTex ? 'var(--glow-blue)' : 'none',
            }}
          >
            <div style={{
              position: 'absolute', top: 2, left: showTex ? 18 : 2,
              width: 16, height: 16, borderRadius: '50%',
              background: 'white', transition: 'left 0.2s',
            }} />
          </div>
          <span className="viewport-texture-label" style={{ fontSize: 13, color: showTex ? 'var(--blue-300)' : '#94a3b8', transition: 'color 0.2s' }}>
            Textures {showTex ? 'ON' : 'OFF'}
          </span>
        </label>

        <button
          className={`btn-icon ${wireframe ? 'active' : ''}`}
          onClick={() => {
            const next = !wireframe;
            setWireframe(next);
            useDevStore.getState().setWireframe(next);
            emitEditState({ wireframe: next });
          }}
          data-tooltip="Wireframe"
          aria-label="Wireframe"
          aria-pressed={wireframe}
          style={{ width: 32, height: 32, fontSize: 13, borderRadius: 7, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0 }}
        >
          <WireframeIcon size={18} />
        </button>

        {/* Spacer */}
        <div style={{ flex: 1 }} />

        {/* Segmented Save Project Button replacing Export button */}
        <div
          data-guide-anchor="save-export"
          style={{
            display: 'flex',
            alignItems: 'center',
            height: 32,
            borderRadius: 7,
            background: 'linear-gradient(135deg, #2563EB 0%, #4F46E5 100%)',
            boxShadow: isDirty ? '0 2px 14px rgba(37, 99, 235, 0.45)' : '0 2px 8px rgba(0,0,0,0.3)',
            border: '1px solid rgba(255, 255, 255, 0.2)',
            overflow: 'hidden',
            opacity: batchSlotReadyMesh ? 1 : 0.5,
            pointerEvents: batchSlotReadyMesh ? undefined : 'none',
          }}
        >
          <button
            type="button"
            onClick={() => {
              if (isDirty) {
                saveProject(false);
              } else {
                openHub('save_project');
              }
            }}
            data-tooltip={isDirty ? "Save (Ctrl+S)" : "Save & Export"}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              height: '100%',
              padding: '0 12px',
              background: 'transparent',
              border: 'none',
              color: '#FFFFFF',
              fontSize: 13,
              fontWeight: 600,
              cursor: 'pointer',
              transition: 'background 0.15s',
            }}
            onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(255, 255, 255, 0.12)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
          >
            {isSaving ? (
              <div style={{ width: 13, height: 13, border: '2px solid rgba(255,255,255,0.4)', borderTopColor: '#fff', borderRadius: '50%', animation: 'spin 1s linear infinite' }} />
            ) : saveSuccessFeedback ? (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="3">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" />
                <polyline points="17 21 17 13 7 13 7 21" />
                <polyline points="7 3 7 8 15 8" />
              </svg>
            )}
            <span>{isSaving ? 'Saving...' : saveSuccessFeedback ? 'Saved' : 'Save Project'}</span>
          </button>

          {/* Split divider */}
          <div style={{ width: 1, height: 18, background: 'rgba(255, 255, 255, 0.25)' }} />

          {/* Dropdown Chevron */}
          <button
            type="button"
            onClick={() => (isHubOpen ? closeHub() : openHub('save_project'))}
            data-tooltip="Export Hub"
            aria-label="Export Hub"
            data-guide-anchor="export-hub"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              height: '100%',
              padding: '0 9px',
              background: 'transparent',
              border: 'none',
              color: '#FFFFFF',
              cursor: 'pointer',
              transition: 'background 0.15s',
            }}
            onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(255, 255, 255, 0.12)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>
        </div>

      </div>

      {/* ── Main content area: Center Viewport Column (FloatingToolRail lives inside 3D canvas) ── */}
      <div style={{ flex: 1, width: '100%', display: 'flex', overflow: 'hidden', position: 'relative' }}>
        {/* Center Viewport Column */}
        <div style={{
          flex: 1,
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          position: 'relative',
        }}>
          {/* Full-viewport-width Contextual Modeling Bar */}
          <div data-guide-anchor="modeling-context" style={{ width: '100%', flexShrink: 0 }}>
            <ModelingContextBar
              canUndo={canEdit && unifiedCanUndo}
              canRedo={canEdit && unifiedCanRedo}
              onUndo={undo}
              onRedo={redo}
              onNewEmptyScene={onNewEmptyScene}
              meshSelection={meshSelectionProps}
              onCombinePreview={handleCombinePreview}
              onCombineApply={handleCombineApply}
              onCombineCancel={handleCombineCancel}
              onSelectionCut={handleSelectionCut}
              onCutApply={handleCutApply}
              onCutCancel={handleCutCancel}
              onRepairOp={handleRepairOp}
            />
          </div>

          {materialFailure && !materialSource && !isGenerating && <div role="alert" style={{ padding: '8px 16px', color: '#ffb4b4', background: '#351c24', fontSize: 12, flexShrink: 0 }}>
            Materials missing: {String(materialFailure)}{' '}
            <button className="btn-ghost" disabled={switchingMesh} onClick={() => void openMaterials()}>Retry materials</button>
          </div>}
          {materialSource && <MaterialEditor modelUrl={materialSource} onPreview={url => { setDisplayUrl(url); setShowTex(true); }}
            onSurfaceBrush={setMaterialBrush}
            onClose={() => setMaterialSource(null)} onKeep={(blob, url) => {
              const store = useProjectStore.getState();
              const previous = store.meshVersions.find(mesh => mesh.id === store.activeMeshId);
              store.recordMeshVersion(url, blob, blob.size, previous?.vertexCount, previous?.triangleCount,
                { sourceConceptId: previous?.sourceConceptId, generation: { ...previous?.generation, material_reconstruction: true } });
              setDisplayUrl(url); setShowTex(true);
            }} />}
          {historyError && <div role="alert" style={{ padding: '8px 16px', color: '#ffb4b4', fontSize: 12, flexShrink: 0 }}>{historyError}</div>}
          {saveError && <div role="alert" style={{ padding: '8px 16px', color: '#ffb4b4', background: '#351c24', fontSize: 12, flexShrink: 0 }}>{saveError}</div>}

          {/* Mesh selection tools sub-toolbar (chopped to viewport width) */}
          {selectionTool && (
            <div role="toolbar" aria-label="Mesh selection tools" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8,
              padding: '8px 16px', background: 'var(--bg-panel)', borderBottom: '1px solid var(--border)', fontSize: 12, flexShrink: 0 }}>
              <span style={{ fontSize: 12, color: 'var(--text-dim)', marginRight: 2 }}>Select:</span>
              {(['replace', 'add', 'subtract'] as const).map(mode => <button key={mode}
                className={`btn-icon ${selectionMode === mode ? 'active' : ''}`} aria-label={`${mode} selection`} aria-pressed={selectionMode === mode}
                disabled={selectionState.busy} style={{ width: 'auto', padding: '0 9px' }} onClick={() => setSelectionMode(mode)}>
                {mode === 'replace' ? 'New' : mode === 'add' ? '+ Add' : '− Subtract'}</button>)}
              <span style={{ color: 'var(--text-muted)' }}>Through mesh · sealed cuts</span>
              <button className="btn-ghost" disabled={!selectionState.count || selectionState.busy}
                onClick={() => sculptRef.current?.selectionAction('delete')}>Delete selection</button>
              <button className="btn-ghost" disabled={!selectionState.count || selectionState.busy}
                onClick={() => sculptRef.current?.selectionAction('split')}>Split selection</button>
              <button className="btn-ghost" onClick={() => sculptRef.current?.selectionAction('clear')}>Clear</button>
              <span role="status" style={{ flexBasis: '100%', color: 'var(--text-muted)' }}>{selectionState.message} · Shift adds · Alt/Ctrl subtracts · {EDIT_NAVIGATION_HINT}</span>
            </div>
          )}
      {/* 3D Canvas Container */}
      <div 
        ref={containerRef}
        onContextMenu={(e) => e.preventDefault()}
        onPointerMoveCapture={(e) => {
          // Capture runs before the eraser consumes native stroke events. Hit-test
          // the screen as pointer capture can keep targeting canvas over UI/outside.
          const surface = document.elementFromPoint(e.clientX, e.clientY);
          const canvas = e.currentTarget.querySelector('canvas');
          const rect = e.currentTarget.getBoundingClientRect();
          setCursorPos((sculpt !== 'none' || selectionTool === 'brush') && surface === canvas
            ? { x: e.clientX - rect.left, y: e.clientY - rect.top }
            : null);
        }}
        onPointerLeave={() => {
          setCursorPos(null);
        }}
        style={{ flex: 1, position: 'relative', cursor: 'default', overflow: 'hidden', userSelect: 'none', WebkitUserSelect: 'none', backgroundColor: '#050508', background: VIEWPORT_STUDIO_BACKGROUND }}
      >
        {/* Simple 2D Circular Tool Cursor following the pointer directly */}
        {(sculpt !== 'none' || selectionTool === 'brush') && cursorPos && (
          <div
            data-testid="sculpt-cursor"
            style={{
              position: 'absolute',
              left: cursorPos.x,
              top: cursorPos.y,
              width: cursorDiameter,
              height: cursorDiameter,
              borderRadius: '50%',
              border: `2px solid ${brushColor}`,
              backgroundColor: isFluidCursor ? 'rgba(239, 68, 68, 0.035)' : sculpt === 'delete' ? 'rgba(239, 68, 68, 0.18)' : sculpt === 'smooth' ? 'rgba(16, 185, 129, 0.18)' : 'rgba(56, 189, 248, 0.18)',
              boxShadow: `0 0 12px ${sculpt === 'delete' ? 'rgba(239, 68, 68, 0.45)' : sculpt === 'smooth' ? 'rgba(16, 185, 129, 0.45)' : 'rgba(56, 189, 248, 0.45)'}`,
              transform: 'translate(-50%, -50%)',
              pointerEvents: 'none',
              zIndex: 20,
            }}
          />
        )}

        <div data-guide-anchor="modeling-rail">
          <FloatingToolRail
            disabled={isGenerating}
            onNewEmptyScene={onNewEmptyScene}
            wireframe={wireframe}
            onToggleWireframe={() => setWireframe(w => !w)}
            onResetView={handleResetZoom}
          />
        </div>

        {batchSlotReadyMesh ? (
        <Canvas
          dpr={denseModel ? 1 : [1, 2]}
          frameloop={(autoRotate && !onLiquidReady) || sculpt !== 'none' || selectionTool || isHubOpen || modelingSession.activeTool !== null || Boolean(modelingSession.pendingPreview) ? 'always' : 'demand'}
          camera={{ position: [0, 1.5, 4], fov: 45 }}
          gl={{ antialias: true, toneMapping: THREE.ACESFilmicToneMapping, toneMappingExposure: 0.95 }}
          shadows={{ type: THREE.PCFShadowMap }}
          onCreated={({ gl }) => {
            gl.setClearColor(0x050508, 0);
          }}
          style={{ cursor: materialPaint ? 'crosshair' : sculpt !== 'none' || selectionTool === 'brush' || sculptBrushActive ? 'none' : selectionTool ? 'crosshair' : 'default', backgroundColor: '#050508', background: VIEWPORT_STUDIO_BACKGROUND }}
        >
          <ViewportRenderGuard
            denseModel={denseModel}
            frameloop={(autoRotate && !onLiquidReady) || sculpt !== 'none' || selectionTool || isHubOpen || modelingSession.activeTool !== null || Boolean(modelingSession.pendingPreview) ? 'always' : 'demand'}
          />

          {/* Lighting */}
          <StudioLightingErrorBoundary floorY={floorY} preset={lightingPreset}>
            <React.Suspense fallback={<StudioLightingFallback floorY={floorY} preset={lightingPreset} />}>
              <ViewportPresetLighting floorY={floorY} preset={lightingPreset} />
            </React.Suspense>
          </StudioLightingErrorBoundary>

          {/* Model */}
          <ModelSkoochGroup isShifted={isHubOpen} floorY={floorY}>
            {displayUrl && (
              <group ref={importedGroupRef} visible={importedNode?.visible !== false}
                position={importedNode?.transform.position}
                rotation={importedNode?.transform.rotation}
                scale={importedNode?.transform.scale}
                onClick={importedNode?.visible && !leftDragEdits &&
                  (modelingSession.activeTool === 'transform' || modelingSession.activeTool === 'select' || modelingSession.activeTool === 'combine')
                  ? event => {
                      if (event.delta > 3) return;
                      event.stopPropagation();
                      useModelingStore.getState().selectNode(importedNode.id, event.shiftKey || modelingSession.activeTool === 'combine');
                    }
                  : undefined}
              >
            <Center onCentered={({ height }) => {
              if (height > 0) setFloorY(-height / 2);
            }}>
              <Model 
                ref={sculptRef}
                key={activeMeshId || displayUrl}
                url={displayUrl}
                meshId={activeMeshId}
                showTexture={showTex} 
                onMaterialPaint={materialPaint}
                wireframe={wireframe} 
                materialPreset={materialPreset}
                tintHex={tintHex}
                sculptMode={surfaceAvailable || materialSource ? 'none' : sculpt}
                brushRadius={brushRadius}
                brushStrength={brushStrength}
                onHistoryChange={updateHistory}
                onProjectEdit={isTutorial ? undefined : recordSculptEdit}
                selectionTool={surfaceAvailable || materialSource ? null : selectionTool} selectionMode={selectionMode} selectionRadius={selectionRadius} onSelectionState={setSelectionState}
                autoRotate={autoRotate && !onLiquidReady}
                onLiquidReady={onLiquidReady}
                onFloorChange={setFloorY}
                onDensityChange={handleDensityChange}
                onAppearanceChange={handleAppearanceChange}
                onSurfaceChange={setSurfaceAvailable}
              />
            </Center>
              </group>
            )}
            <ModelingSceneLayer
              sceneRootRef={modelingRootRef}
              importedObject={importedGroupRef.current}
              onOrbitLockChange={setOrbitLocked}
              wireframe={wireframe}
            />
          </ModelSkoochGroup>

          <SculptBrushController
            modelingRootRef={modelingRootRef}
            importedObject={importedGroupRef.current}
            // The controller records one undo entry after this geometry snapshot.
            onImportedMeshStrokeCommit={() => sculptRef.current?.flushEdits()}
            onOrbitLockChange={setOrbitLocked}
            enabled={sculptBrushActive}
          />

          <PlaneCutController
            ref={planeCutRef}
            modelingRootRef={modelingRootRef}
            importedObject={importedGroupRef.current}
            onOrbitLockChange={setOrbitLocked}
            enabled={!materialSource && modelingSession.activeTool === 'cut'}
          />

          {/* Floor grid */}
          <Grid
            position={[0, floorY - 0.002, 0]}
            args={[20, 20]}
            cellSize={0.3}
            cellThickness={0.4}
            cellColor="#1E293B"
            sectionSize={1.5}
            sectionThickness={0.8}
            sectionColor="#3B82F6"
            fadeDistance={12}
            fadeStrength={1.2}
            infiniteGrid
          />

          {/* Zoom tracker */}
          <ZoomTracker onZoomChange={setZoomPct} onDistanceChange={setCamDistance} />

          {/* Controls */}
          <OrbitControls
            ref={controlsRef}
            enabled={!orbitLocked}
            onEnd={preserveCamera}
            enableDamping dampingFactor={0.07}
            minDistance={0.5} maxDistance={20}
            mouseButtons={{
              LEFT: leftDragEdits ? undefined : THREE.MOUSE.PAN,
              MIDDLE: THREE.MOUSE.ROTATE,
              RIGHT: THREE.MOUSE.PAN,
            }}
            makeDefault
          />
        </Canvas>
        ) : (
          <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', backgroundColor: '#050508', background: VIEWPORT_STUDIO_BACKGROUND }}>
            {activeBatchItem && (activeBatchItem.status === 'RUNNING' || (activeBatchItem.status === 'SUCCEEDED' && !displayUrl)) ? (
              <ReferenceGenerationVisualizer
                model="hunyuan3d-v2.1"
                progress={activeBatchItem.status === 'RUNNING'
                  ? { percent: Math.round(Math.min(100, Math.max(0, (activeBatchItem.progress || 0) * 100))), stage: activeBatchItem.stage || 'Generating 3D' }
                  : { percent: null, stage: 'Opening 3D model' }}
              />
            ) : activeBatchItem?.status === 'FAILED' ? (
              <div className="br-stage-state">
                <span className="reference-progress-pill br-state-pill is-error">Failed</span>
                {activeBatchItem.error && <p role="alert" className="br-error">{activeBatchItem.error}</p>}
              </div>
            ) : (
              <div className="br-stage-state">
                <span className="reference-progress-pill br-state-pill" role="status">
                  {batchWaiting || (activeBatchItem ? batchItemStatusLabel(activeBatchItem.status) : '') || 'Queued'}
                </span>
              </div>
            )}
          </div>
        )}

        {batchGroup ? (
          <div data-guide-anchor="batch-filmstrip">
            <GenerationHistoryRail
              label="Batch 3D models"
              selectedId={activeBatchItem?.id ?? null}
              artifacts={batchRailArtifacts}
              onSelect={id => onSelectBatchItem?.(id)}
              style={{
                position: 'absolute', bottom: 12, left: '50%', transform: 'translateX(-50%)',
                zIndex: 55, maxWidth: 'calc(100% - 240px)',
                pointerEvents: (switchingMesh || isHubOpen) ? 'none' : undefined,
                opacity: isHubOpen ? 0 : 1, transition: 'opacity 0.2s ease-out',
              }}
            />
          </div>
        ) : (
          <GenerationHistoryRail label="Mesh generation history" selectedId={activeMeshId}
            artifacts={meshVersions.map(mesh => ({ id: mesh.id, previewUrl: mesh.previewUrl, label: mesh.label }))}
            onSelect={id => void preserveAndNavigate(id)}
            style={{ position: 'absolute', bottom: 12, left: '50%', transform: 'translateX(-50%)',
              zIndex: 35, maxWidth: 'calc(100% - 240px)', pointerEvents: (switchingMesh || isHubOpen) ? 'none' : undefined, opacity: isHubOpen ? 0 : 1, transition: 'opacity 0.2s ease-out' }} />
        )}

        <ViewportHint
          ready={batchSlotReadyMesh && !isGenerating && !isHubOpen && !materialPaint && !selectionTool && sculpt === 'none'}
          tool={modelingSession.activeTool}
          mode={modelingSession.transformMode}
          hasFilmstrip={Boolean(batchGroup ? batchRailArtifacts.length : meshVersions.length)}
        />

        {/* Zoom indicator (matches Select Subject menu) */}
        {batchSlotReadyMesh && zoomPct !== 100 && (
          <div
            onClick={handleResetZoom}
            style={{
              position: 'absolute',
              bottom: 12,
              left: 12,
              background: 'rgba(0,0,0,0.55)',
              color: '#fff',
              fontSize: 12,
              padding: '4px 10px',
              borderRadius: 8,
              backdropFilter: 'blur(6px)',
              border: '1px solid rgba(255,255,255,0.12)',
              zIndex: 30,
              cursor: 'pointer',
              userSelect: 'none',
              transition: 'background 0.2s',
            }}
          >
            {zoomPct}%
          </div>
        )}

        {/* Corner watermark */}
        <div style={{
          position: 'absolute', bottom: 14, right: 16,
          fontSize: 11, color: 'var(--text-dim)',
          fontWeight: 500, letterSpacing: '0.4px',
        }}>
          Genie 3D{backendLabel ? ` · ${backendLabel}` : ''}
        </div>

        {/* Floating Viewport Quick Controls (Spin & Orientation) */}
        {batchSlotReadyMesh && <div data-guide-anchor="viewport-quick-controls" className="viewport-quick-controls">
          <button
            type="button"
            aria-label="Spin"
            aria-pressed={autoRotate}
            onClick={() => {
              const next = !autoRotate;
              setAutoRotate(next);
              emitEditState({ spin: next });
            }}
            data-tooltip={autoRotate ? "Stop spin" : "Auto spin"}
          >
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <path d="M8 7c-3.5.8-6 2.7-6 5 0 3 4.5 5.5 10 5.5S22 15 22 12c0-2.8-4-5.2-9-5.5M16 3l-3.5 3.5L16 10" />
            </svg>
            Spin
            <span className="viewport-spin-switch" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={handleAutoLevelClick}
            disabled={surfaceAvailable}
            data-tooltip="Snap model base flat to print bed"
          >
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2 20h20M4 16l8-12 8 12Z" />
            </svg>
            <span>{levelFeedback || 'Auto-Level Bed'}</span>
          </button>

          <div ref={orientMenuRef} style={{ position: 'relative' }}>
            <button
              type="button"
              onClick={() => setOrientMenuOpen(v => !v)}
              disabled={surfaceAvailable}
              aria-label="Orient"
              aria-expanded={orientMenuOpen}
              data-tooltip="Rotate & Orient model"
              className="viewport-orient"
            >
              <span>Orient</span>
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" style={{ transform: orientMenuOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s' }}>
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>

            {/* Dropdown Menu */}
            {orientMenuOpen && (
              <div
                style={{
                  position: 'absolute',
                  top: 'calc(100% + 6px)',
                  left: 0,
                  width: 204,
                  background: 'rgba(15, 23, 42, 0.95)',
                  backdropFilter: 'blur(12px)',
                  border: '1px solid rgba(51, 65, 85, 0.9)',
                  borderRadius: 10,
                  padding: '7px',
                  boxShadow: '0 12px 32px rgba(0, 0, 0, 0.7)',
                  zIndex: 100,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.6px', color: '#64748B', textTransform: 'uppercase', padding: '3px 6px 1px' }}>
                  Pitch (Tilt Forward/Back)
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
                  <button
                    type="button"
                    onClick={() => {
                      sculptRef.current?.rotateGeometry('x', -15);
                      orientationRef.current = { ...orientationRef.current, pitchDeg: clampOrientationDeg(orientationRef.current.pitchDeg - 15) };
                      emitEditState(orientationRef.current);
                    }}
                    style={{
                      background: 'rgba(30, 41, 59, 0.85)',
                      border: '1px solid rgba(51, 65, 85, 0.7)',
                      color: '#F1F5F9',
                      borderRadius: 6,
                      padding: '5px 6px',
                      fontSize: 11,
                      fontWeight: 500,
                      cursor: 'pointer',
                    }}
                  >
                    Tilt Fwd 15°
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      sculptRef.current?.rotateGeometry('x', 15);
                      orientationRef.current = { ...orientationRef.current, pitchDeg: clampOrientationDeg(orientationRef.current.pitchDeg + 15) };
                      emitEditState(orientationRef.current);
                    }}
                    style={{
                      background: 'rgba(30, 41, 59, 0.85)',
                      border: '1px solid rgba(51, 65, 85, 0.7)',
                      color: '#F1F5F9',
                      borderRadius: 6,
                      padding: '5px 6px',
                      fontSize: 11,
                      fontWeight: 500,
                      cursor: 'pointer',
                    }}
                  >
                    Tilt Back 15°
                  </button>
                </div>

                <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.6px', color: '#64748B', textTransform: 'uppercase', padding: '5px 6px 1px' }}>
                  Turn (Yaw)
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
                  <button
                    type="button"
                    onClick={() => {
                      sculptRef.current?.rotateGeometry('y', -90);
                      orientationRef.current = { ...orientationRef.current, yawDeg: clampOrientationDeg(orientationRef.current.yawDeg - 90) };
                      emitEditState(orientationRef.current);
                    }}
                    style={{
                      background: 'rgba(30, 41, 59, 0.85)',
                      border: '1px solid rgba(51, 65, 85, 0.7)',
                      color: '#F1F5F9',
                      borderRadius: 6,
                      padding: '5px 6px',
                      fontSize: 11,
                      fontWeight: 500,
                      cursor: 'pointer',
                    }}
                  >
                    ↺ 90° Left
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      sculptRef.current?.rotateGeometry('y', 90);
                      orientationRef.current = { ...orientationRef.current, yawDeg: clampOrientationDeg(orientationRef.current.yawDeg + 90) };
                      emitEditState(orientationRef.current);
                    }}
                    style={{
                      background: 'rgba(30, 41, 59, 0.85)',
                      border: '1px solid rgba(51, 65, 85, 0.7)',
                      color: '#F1F5F9',
                      borderRadius: 6,
                      padding: '5px 6px',
                      fontSize: 11,
                      fontWeight: 500,
                      cursor: 'pointer',
                    }}
                  >
                    ↻ 90° Right
                  </button>
                </div>

                <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.6px', color: '#64748B', textTransform: 'uppercase', padding: '5px 6px 1px' }}>
                  Roll (Side Tilt)
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
                  <button
                    type="button"
                    onClick={() => {
                      sculptRef.current?.rotateGeometry('z', -90);
                      orientationRef.current = { ...orientationRef.current, rollDeg: clampOrientationDeg(orientationRef.current.rollDeg - 90) };
                      emitEditState(orientationRef.current);
                    }}
                    style={{
                      background: 'rgba(30, 41, 59, 0.85)',
                      border: '1px solid rgba(51, 65, 85, 0.7)',
                      color: '#F1F5F9',
                      borderRadius: 6,
                      padding: '5px 6px',
                      fontSize: 11,
                      fontWeight: 500,
                      cursor: 'pointer',
                    }}
                  >
                    Roll 90°
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      sculptRef.current?.rotateGeometry('x', 90);
                      orientationRef.current = { ...orientationRef.current, pitchDeg: clampOrientationDeg(orientationRef.current.pitchDeg + 90) };
                      emitEditState(orientationRef.current);
                    }}
                    style={{
                      background: 'rgba(30, 41, 59, 0.85)',
                      border: '1px solid rgba(51, 65, 85, 0.7)',
                      color: '#F1F5F9',
                      borderRadius: 6,
                      padding: '5px 6px',
                      fontSize: 11,
                      fontWeight: 500,
                      cursor: 'pointer',
                    }}
                  >
                    Pitch 90°
                  </button>
                </div>

                <div aria-hidden="true" style={{ height: 8 }} />

                <button
                  type="button"
                  onClick={() => {
                    sculptRef.current?.resetOrientation();
                    orientationRef.current = { pitchDeg: 0, yawDeg: 0, rollDeg: 0, autoLeveled: false };
                    emitEditState(orientationRef.current);
                    setOrientMenuOpen(false);
                  }}
                  style={{
                    background: 'rgba(30, 41, 59, 0.85)',
                    border: '1px solid rgba(51, 65, 85, 0.7)',
                    color: '#94A3B8',
                    borderRadius: 6,
                    padding: '5px',
                    fontSize: 11,
                    fontWeight: 500,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  Reset Orientation
                </button>
              </div>
            )}
          </div>
        </div>}

        {/* Contextual tool explanation toast (guaranteed centered horizontally, auto-fading, pause on hover) */}
        <div style={{
          position: 'absolute',
          top: 14,
          left: 0,
          right: 0,
          display: 'flex',
          justifyContent: 'center',
          pointerEvents: 'none',
          zIndex: 40,
        }}>
          <AnimatePresence>
            {toastVisible && (sculpt !== 'none' || selectionTool) && (
              <motion.div
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={{ duration: 0.2 }}
                onMouseEnter={handleToastMouseEnter}
                onMouseLeave={handleToastMouseLeave}
                style={{
                  background: 'rgba(15, 23, 42, 0.92)',
                  backdropFilter: 'blur(8px)',
                  border: '1px solid rgba(56, 189, 248, 0.5)',
                  borderRadius: 8,
                  padding: '6px 18px',
                  fontSize: 12,
                  color: '#38BDF8',
                  boxShadow: '0 4px 20px rgba(0,0,0,0.4)',
                  pointerEvents: 'auto',
                  cursor: 'default',
                  maxWidth: 'calc(100% - 32px)',
                  userSelect: 'none',
                }}
              >
                {sculpt === 'clay' && (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <ClaySculptIcon size={14} color="#38BDF8" />
                    <span>Left-drag to carve · [ ] to resize · {EDIT_NAVIGATION_HINT}</span>
                  </span>
                )}
                {sculpt === 'smooth' && (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <SmoothIcon size={14} color="#38BDF8" />
                    <span>Left-drag to smooth · [ ] to resize · {EDIT_NAVIGATION_HINT}</span>
                  </span>
                )}
                {sculpt === 'delete' && (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <EraserIcon size={14} color="#38BDF8" />
                    <span>{fluidBeta ? `Fluid beta — ${fluidStatus} · [ ] size · Esc cancel` : 'Left-drag to erase · [ ] to resize'} · {EDIT_NAVIGATION_HINT}</span>
                  </span>
                )}
                {selectionTool && (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <BoxSelectIcon size={14} color="#38BDF8" />
                    <span>Left-drag to select · Shift adds · Alt subtracts · {EDIT_NAVIGATION_HINT}</span>
                  </span>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
        </div>
      </div>
    </div>
  </div>
);
};
