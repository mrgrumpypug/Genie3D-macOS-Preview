import { create } from 'zustand';
import {
  createDefaultMaterial,
  createDefaultTransform,
  defaultPrimitiveParams,
  SCRATCH_SCENE_ID,
} from './types';
import type {
  AxisConstraint,
  BooleanResultNode,
  CutAxis,
  MeshBufferData,
  MeshValidationReport,
  ModelingSessionState,
  ModelingToolFamily,
  NodeMaterial,
  NodeTransform,
  PendingPreview,
  PrimitiveKind,
  PrimitiveNode,
  PrimitiveParams,
  SceneNode,
  SculptBrushKind,
  SculptHistoryBridge,
  SdfBlendNode,
  SdfBlendOp,
  SdfOperand,
  TransformMode,
  UndoEntry,
} from './types';
import { cloneMeshBufferData, cloneSceneNode, saveSessionSnapshot } from './scenePersistence';

const MAX_UNDO_ENTRIES = 40;

let nodeCounter = 0;
function nextNodeId(prefix: string): string {
  nodeCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${nodeCounter}`;
}

function createInitialSession(sessionId: string): ModelingSessionState {
  const initialEntry: UndoEntry = {
    kind: 'modeling',
    label: 'Initial scene',
    nodes: [],
    selectedNodeIds: [],
  };
  return {
    sessionId,
    nodes: [],
    selectedNodeIds: [],
    activeTool: null,
    transformMode: 'translate',
    axisConstraint: 'free',
    snapEnabled: false,
    sculptBrush: 'draw',
    sculptRadius: 0.12,
    sculptStrength: 0.5,
    combineOp: 'smooth_union',
    combineSmoothness: 0.15,
    cutAxis: 'y',
    cutOffset: 0,
    cutFlip: false,
    pendingPreview: null,
    validationReport: null,
    isBusy: false,
    busyLabel: null,
    lastError: null,
    history: {
      entries: [initialEntry],
      index: 0,
    },
  };
}

function releaseUndoEntryBuffers(entry: UndoEntry): void {
  if (entry.kind !== 'modeling') return;
  for (const node of entry.nodes) {
    if (node.kind === 'primitive' && node.sculptedMesh) {
      node.sculptedMesh.positions = new Float32Array(0);
      node.sculptedMesh.normals = new Float32Array(0);
      node.sculptedMesh.indices = new Uint32Array(0);
      node.sculptedMesh.uvs = undefined;
    } else if (node.kind === 'sdf_blend' || node.kind === 'boolean_result') {
      node.mesh.positions = new Float32Array(0);
      node.mesh.normals = new Float32Array(0);
      node.mesh.indices = new Uint32Array(0);
      node.mesh.uvs = undefined;
    }
  }
}

function pushModelingHistory(
  session: ModelingSessionState,
  label: string,
  nextNodes: SceneNode[],
  nextSelectedIds: string[]
): ModelingSessionState['history'] {
  const trimmed = session.history.entries.slice(0, session.history.index + 1);
  const dropped = session.history.entries.slice(session.history.index + 1);
  dropped.forEach(releaseUndoEntryBuffers);

  const entry: UndoEntry = {
    kind: 'modeling',
    label,
    nodes: nextNodes.map(cloneSceneNode),
    selectedNodeIds: [...nextSelectedIds],
  };
  trimmed.push(entry);

  while (trimmed.length > MAX_UNDO_ENTRIES) {
    const evicted = trimmed.splice(1, 1)[0];
    if (evicted) releaseUndoEntryBuffers(evicted);
  }

  return {
    entries: trimmed,
    index: trimmed.length - 1,
  };
}

const sculptBridges = new Map<string, SculptHistoryBridge>();

interface ModelingStoreState {
  sessions: Record<string, ModelingSessionState>;
  activeSessionId: string;

  // Session lifecycle
  ensureSession: (sessionId: string) => ModelingSessionState;
  setActiveSession: (sessionId: string) => void;
  resetSession: (sessionId: string) => void;
  syncImportedMesh: (
    sessionId: string,
    opts: { sourceUrl: string; sourceMeshId?: string; hasTexture: boolean; name?: string }
  ) => void;

  // Tool & options
  setActiveTool: (tool: ModelingToolFamily) => void;
  setTransformMode: (mode: TransformMode) => void;
  setAxisConstraint: (axis: AxisConstraint) => void;
  setSnapEnabled: (enabled: boolean) => void;
  setSculptBrush: (brush: SculptBrushKind) => void;
  setSculptRadius: (radius: number) => void;
  setSculptStrength: (strength: number) => void;
  setCombineOp: (op: SdfBlendOp) => void;
  setCombineSmoothness: (smoothness: number) => void;
  setCutAxis: (axis: CutAxis) => void;
  setCutOffset: (offset: number) => void;
  setCutFlip: (flip: boolean) => void;

  // Scene nodes
  addPrimitive: (kind: PrimitiveKind, params?: Partial<PrimitiveParams>) => string;
  selectNode: (id: string | null, additive?: boolean) => void;
  setSelectedNodes: (ids: string[]) => void;
  updateNodeTransform: (
    id: string,
    transform: Partial<NodeTransform>,
    recordUndo?: boolean
  ) => void;
  updateNodeMaterial: (id: string, material: Partial<NodeMaterial>) => void;
  updateNodeMesh: (id: string, mesh: MeshBufferData, label?: string) => void;
  resetSelectedTransform: () => void;
  deleteSelectedNodes: () => void;

  // Preview / Apply / Cancel
  setPendingPreview: (preview: PendingPreview | null) => void;
  applyPreview: () => void;
  cancelPreview: () => void;

  // Validation & busy state
  setValidationReport: (report: MeshValidationReport | null) => void;
  setBusy: (isBusy: boolean, busyLabel?: string | null) => void;
  setError: (error: string | null) => void;

  // Unified Undo / Redo
  registerSculptBridge: (sessionId: string, bridge: SculptHistoryBridge | null) => void;
  recordSculptRefStroke: (label?: string) => void;
  undo: () => void;
  redo: () => void;
}

function getOrCreate(
  sessions: Record<string, ModelingSessionState>,
  sessionId: string
): ModelingSessionState {
  return sessions[sessionId] ?? createInitialSession(sessionId);
}

function updateActive(
  state: ModelingStoreState,
  updater: (session: ModelingSessionState) => ModelingSessionState
): Partial<ModelingStoreState> {
  const current = getOrCreate(state.sessions, state.activeSessionId);
  const next = updater(current);
  saveSessionSnapshot(next);
  return {
    sessions: {
      ...state.sessions,
      [state.activeSessionId]: next,
    },
  };
}

function nodeToSdfOperands(node: SceneNode): SdfOperand[] {
  if (node.kind === 'primitive') {
    return [
      {
        id: node.id,
        kind: 'primitive',
        primitive: node.primitive,
        params: { ...node.params },
        transform: {
          position: [...node.transform.position] as [number, number, number],
          rotation: [...node.transform.rotation] as [number, number, number],
          scale: [...node.transform.scale] as [number, number, number],
        },
      },
    ];
  }
  if (node.kind === 'sdf_blend') {
    return [
      {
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
      },
    ];
  }
  return [];
}

export const useModelingStore = create<ModelingStoreState>((set, get) => ({
  sessions: {
    [SCRATCH_SCENE_ID]: createInitialSession(SCRATCH_SCENE_ID),
  },
  activeSessionId: SCRATCH_SCENE_ID,

  ensureSession: (sessionId) => {
    const existing = get().sessions[sessionId];
    if (existing) return existing;
    const created = createInitialSession(sessionId);
    set((state) => ({
      sessions: { ...state.sessions, [sessionId]: created },
    }));
    return created;
  },

  setActiveSession: (sessionId) => {
    set((state) => {
      const existing = state.sessions[sessionId] ?? createInitialSession(sessionId);
      return {
        activeSessionId: sessionId,
        sessions: state.sessions[sessionId]
          ? state.sessions
          : { ...state.sessions, [sessionId]: existing },
      };
    });
  },

  resetSession: (sessionId) => {
    set((state) => {
      const prev = state.sessions[sessionId];
      prev?.history.entries.forEach(releaseUndoEntryBuffers);
      return {
        sessions: {
          ...state.sessions,
          [sessionId]: createInitialSession(sessionId),
        },
      };
    });
  },

  syncImportedMesh: (sessionId, opts) => {
    set((state) => {
      const session = getOrCreate(state.sessions, sessionId);
      const existingIdx = session.nodes.findIndex((n) => n.kind === 'imported_mesh');
      const existing = existingIdx >= 0 ? session.nodes[existingIdx] : null;
      if (
        existing &&
        existing.kind === 'imported_mesh' &&
        existing.sourceUrl === opts.sourceUrl &&
        existing.hasTexture === opts.hasTexture
      ) {
        return state;
      }

      const importedNode: SceneNode = {
        id: existing?.id ?? `imported-${sessionId}`,
        kind: 'imported_mesh',
        name: opts.name ?? 'AI Model',
        visible: existing?.visible ?? true,
        locked: false,
        transform: existing?.transform ?? createDefaultTransform(),
        material: existing?.material ?? createDefaultMaterial(),
        sourceUrl: opts.sourceUrl,
        sourceMeshId: opts.sourceMeshId,
        hasTexture: opts.hasTexture,
        uvsInvalidated: false,
      };

      const nextNodes =
        existingIdx >= 0
          ? session.nodes.map((n, i) => (i === existingIdx ? importedNode : n))
          : [importedNode, ...session.nodes];

      // Update initial history entry if still at baseline
      const nextHistory = { ...session.history };
      if (nextHistory.entries.length === 1 && nextHistory.index === 0) {
        nextHistory.entries = [
          {
            kind: 'modeling',
            label: 'Initial scene',
            nodes: nextNodes.map(cloneSceneNode),
            selectedNodeIds: session.selectedNodeIds,
          },
        ];
      }

      return {
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...session,
            nodes: nextNodes,
            history: nextHistory,
          },
        },
      };
    });
  },

  setActiveTool: (tool) =>
    set((state) =>
      updateActive(state, (s) => ({
        ...s,
        activeTool: tool,
        pendingPreview: null,
        lastError: null,
      }))
    ),

  setTransformMode: (mode) =>
    set((state) => updateActive(state, (s) => ({ ...s, transformMode: mode }))),

  setAxisConstraint: (axis) =>
    set((state) => updateActive(state, (s) => ({ ...s, axisConstraint: axis }))),

  setSnapEnabled: (enabled) =>
    set((state) => updateActive(state, (s) => ({ ...s, snapEnabled: enabled }))),

  setSculptBrush: (brush) =>
    set((state) => updateActive(state, (s) => ({ ...s, sculptBrush: brush }))),

  setSculptRadius: (radius) =>
    set((state) =>
      updateActive(state, (s) => ({
        ...s,
        sculptRadius: Math.max(0.02, Math.min(1.0, radius)),
      }))
    ),

  setSculptStrength: (strength) =>
    set((state) =>
      updateActive(state, (s) => ({
        ...s,
        sculptStrength: Math.max(0.05, Math.min(1.0, strength)),
      }))
    ),

  setCombineOp: (op) =>
    set((state) =>
      updateActive(state, (s) => ({ ...s, combineOp: op, pendingPreview: null }))
    ),

  setCombineSmoothness: (smoothness) =>
    set((state) =>
      updateActive(state, (s) => ({
        ...s,
        combineSmoothness: Math.max(0, Math.min(0.6, smoothness)),
      }))
    ),

  setCutAxis: (axis) =>
    set((state) => updateActive(state, (s) => ({ ...s, cutAxis: axis }))),

  setCutOffset: (offset) =>
    set((state) => updateActive(state, (s) => ({ ...s, cutOffset: offset }))),

  setCutFlip: (flip) =>
    set((state) => updateActive(state, (s) => ({ ...s, cutFlip: flip }))),

  addPrimitive: (kind, paramsOverride) => {
    const id = nextNodeId(kind);
    set((state) =>
      updateActive(state, (s) => {
        const count = s.nodes.filter((n) => n.kind === 'primitive').length;
        const offsetX = count === 0 ? 0 : ((count % 4) - 1.5) * 0.35;
        const params = {
          ...defaultPrimitiveParams(kind),
          ...paramsOverride,
        } as PrimitiveParams;
        const node: PrimitiveNode = {
          id,
          kind: 'primitive',
          name: `${kind.charAt(0).toUpperCase() + kind.slice(1)} ${count + 1}`,
          visible: true,
          transform: {
            ...createDefaultTransform(),
            position: [offsetX, 0, 0],
          },
          material: createDefaultMaterial(),
          primitive: kind,
          params,
        };
        const nextNodes = [...s.nodes, node];
        const nextSelected = [id];
        return {
          ...s,
          nodes: nextNodes,
          selectedNodeIds: nextSelected,
          activeTool: s.activeTool === 'add_shape' ? 'transform' : s.activeTool,
          history: pushModelingHistory(s, `Add ${kind}`, nextNodes, nextSelected),
        };
      })
    );
    return id;
  },

  selectNode: (id, additive = false) =>
    set((state) =>
      updateActive(state, (s) => {
        if (!id) {
          return { ...s, selectedNodeIds: [] };
        }
        if (!additive) {
          return { ...s, selectedNodeIds: [id] };
        }
        const exists = s.selectedNodeIds.includes(id);
        return {
          ...s,
          selectedNodeIds: exists
            ? s.selectedNodeIds.filter((x) => x !== id)
            : [...s.selectedNodeIds, id],
        };
      })
    ),

  setSelectedNodes: (ids) =>
    set((state) => updateActive(state, (s) => ({ ...s, selectedNodeIds: ids }))),

  updateNodeTransform: (id, transform, recordUndo = false) =>
    set((state) =>
      updateActive(state, (s) => {
        const nextNodes = s.nodes.map((node) =>
          node.id === id
            ? {
                ...node,
                transform: {
                  position: transform.position ?? node.transform.position,
                  rotation: transform.rotation ?? node.transform.rotation,
                  scale: transform.scale ?? node.transform.scale,
                },
              }
            : node
        );
        return {
          ...s,
          nodes: nextNodes,
          history: recordUndo
            ? pushModelingHistory(s, 'Transform object', nextNodes, s.selectedNodeIds)
            : s.history,
        };
      })
    ),

  updateNodeMaterial: (id, material) =>
    set((state) =>
      updateActive(state, (s) => ({
        ...s,
        nodes: s.nodes.map((node) =>
          node.id === id ? { ...node, material: { ...node.material, ...material } } : node
        ),
      }))
    ),

  updateNodeMesh: (id, mesh, label = 'Sculpt stroke') =>
    set((state) =>
      updateActive(state, (s) => {
        const cloned = cloneMeshBufferData(mesh);
        const nextNodes = s.nodes.map((node) => {
          if (node.id !== id) return node;
          if (node.kind === 'primitive') {
            return { ...node, sculptedMesh: cloned };
          }
          if (node.kind === 'sdf_blend' || node.kind === 'boolean_result') {
            return { ...node, mesh: cloned };
          }
          return node;
        });
        return {
          ...s,
          nodes: nextNodes,
          history: pushModelingHistory(s, label, nextNodes, s.selectedNodeIds),
        };
      })
    ),

  resetSelectedTransform: () =>
    set((state) =>
      updateActive(state, (s) => {
        if (s.selectedNodeIds.length === 0) return s;
        const selected = new Set(s.selectedNodeIds);
        const nextNodes = s.nodes.map((n) =>
          selected.has(n.id) ? { ...n, transform: createDefaultTransform() } : n
        );
        return {
          ...s,
          nodes: nextNodes,
          history: pushModelingHistory(s, 'Reset transform', nextNodes, s.selectedNodeIds),
        };
      })
    ),

  deleteSelectedNodes: () =>
    set((state) =>
      updateActive(state, (s) => {
        if (s.selectedNodeIds.length === 0) return s;
        const selected = new Set(s.selectedNodeIds);
        // Never delete imported AI mesh destructively; hide it instead if selected
        const nextNodes = s.nodes
          .map((n) =>
            n.kind === 'imported_mesh' && selected.has(n.id)
              ? { ...n, visible: false }
              : n
          )
          .filter((n) => n.kind === 'imported_mesh' || !selected.has(n.id));
        const nextSelected: string[] = [];
        return {
          ...s,
          nodes: nextNodes,
          selectedNodeIds: nextSelected,
          pendingPreview: null,
          history: pushModelingHistory(s, 'Delete object', nextNodes, nextSelected),
        };
      })
    ),

  setPendingPreview: (preview) =>
    set((state) => updateActive(state, (s) => ({ ...s, pendingPreview: preview }))),

  applyPreview: () =>
    set((state) =>
      updateActive(state, (s) => {
        const preview = s.pendingPreview;
        if (!preview) return s;

        let nextNodes = [...s.nodes];
        let nextSelected = [...s.selectedNodeIds];
        let label = 'Apply operation';

        if (preview.op.kind === 'sdf_combine') {
          const targetSet = new Set(preview.op.targetIds);
          const sources = nextNodes.filter((n) => targetSet.has(n.id));
          const operands = sources.flatMap(nodeToSdfOperands);
          const resultNode: SdfBlendNode = {
            id: nextNodeId('sdf'),
            kind: 'sdf_blend',
            name: `Blend (${preview.op.op.replace('_', ' ')})`,
            visible: true,
            transform: createDefaultTransform(),
            material: sources[0]?.material ?? createDefaultMaterial(),
            op: preview.op.op,
            smoothness: preview.op.smoothness,
            operands,
            mesh: cloneMeshBufferData(preview.mesh),
            uvsInvalidated: true,
            uvInvalidationReason: preview.uvInvalidationReason,
          };
          nextNodes = nextNodes
            .map((n) =>
              n.kind === 'imported_mesh' && targetSet.has(n.id) ? { ...n, visible: false } : n
            )
            .filter((n) => n.kind === 'imported_mesh' || !targetSet.has(n.id));
          nextNodes.push(resultNode);
          nextSelected = [resultNode.id];
          label = 'Combine (SDF)';
        } else if (preview.op.kind === 'boolean') {
          const targetSet = new Set(preview.op.targetIds);
          const sources = nextNodes.filter((n) => targetSet.has(n.id));
          const resultNode: BooleanResultNode = {
            id: nextNodeId('bool'),
            kind: 'boolean_result',
            name: `Boolean (${preview.op.op})`,
            visible: true,
            transform: createDefaultTransform(),
            material: sources[0]?.material ?? createDefaultMaterial(),
            op: preview.op.op,
            sourceNames: sources.map((src) => src.name),
            mesh: cloneMeshBufferData(preview.mesh),
            uvsInvalidated: preview.uvsInvalidated,
            uvInvalidationReason: preview.uvInvalidationReason,
          };
          nextNodes = nextNodes
            .map((n) =>
              n.kind === 'imported_mesh' && targetSet.has(n.id) ? { ...n, visible: false } : n
            )
            .filter((n) => n.kind === 'imported_mesh' || !targetSet.has(n.id));
          nextNodes.push(resultNode);
          nextSelected = [resultNode.id];
          label = `Boolean ${preview.op.op}`;
        } else if (preview.op.kind === 'plane_cut' || preview.op.kind === 'repair') {
          const targetId = preview.op.targetId;
          const targetNode = nextNodes.find((n) => n.id === targetId);
          if (targetNode?.kind === 'imported_mesh') {
            // Preserve original imported_mesh non-destructively (hidden) and emit new boolean_result node
            const resultNode: BooleanResultNode = {
              id: nextNodeId(preview.op.kind === 'plane_cut' ? 'cut' : 'repair'),
              kind: 'boolean_result',
              name:
                preview.op.kind === 'plane_cut'
                  ? `${targetNode.name} (Cut)`
                  : `${targetNode.name} (Repaired)`,
              visible: true,
              transform: { ...targetNode.transform },
              material: { ...targetNode.material },
              op: 'intersect',
              sourceNames: [targetNode.name],
              mesh: cloneMeshBufferData(preview.mesh),
              uvsInvalidated: preview.uvsInvalidated,
              uvInvalidationReason: preview.uvInvalidationReason,
            };
            nextNodes = nextNodes.map((n) =>
              n.id === targetId ? { ...n, visible: false } : n
            );
            nextNodes.push(resultNode);
            nextSelected = [resultNode.id];
          } else {
            nextNodes = nextNodes.map((n) => {
              if (n.id !== targetId) return n;
              if (n.kind === 'primitive') {
                return { ...n, sculptedMesh: cloneMeshBufferData(preview.mesh) };
              }
              if (n.kind === 'sdf_blend') {
                return {
                  ...n,
                  mesh: cloneMeshBufferData(preview.mesh),
                  uvsInvalidated: true as const,
                  uvInvalidationReason:
                    preview.uvInvalidationReason ?? n.uvInvalidationReason,
                };
              }
              if (n.kind === 'boolean_result') {
                return {
                  ...n,
                  mesh: cloneMeshBufferData(preview.mesh),
                  uvsInvalidated: preview.uvsInvalidated || n.uvsInvalidated,
                  uvInvalidationReason:
                    preview.uvInvalidationReason ?? n.uvInvalidationReason,
                };
              }
              return n;
            });
          }
          label = preview.op.kind === 'plane_cut' ? 'Plane cut' : `Repair (${preview.op.op})`;
        }

        return {
          ...s,
          nodes: nextNodes,
          selectedNodeIds: nextSelected,
          pendingPreview: null,
          history: pushModelingHistory(s, label, nextNodes, nextSelected),
        };
      })
    ),

  cancelPreview: () =>
    set((state) => updateActive(state, (s) => ({ ...s, pendingPreview: null }))),

  setValidationReport: (report) =>
    set((state) => updateActive(state, (s) => ({ ...s, validationReport: report }))),

  setBusy: (isBusy, busyLabel = null) =>
    set((state) => updateActive(state, (s) => ({ ...s, isBusy, busyLabel }))),

  setError: (error) =>
    set((state) => updateActive(state, (s) => ({ ...s, lastError: error }))),

  registerSculptBridge: (sessionId, bridge) => {
    if (bridge) {
      sculptBridges.set(sessionId, bridge);
    } else {
      sculptBridges.delete(sessionId);
    }
  },

  recordSculptRefStroke: (label = 'Sculpt stroke') =>
    set((state) =>
      updateActive(state, (s) => {
        const trimmed = s.history.entries.slice(0, s.history.index + 1);
        const dropped = s.history.entries.slice(s.history.index + 1);
        dropped.forEach(releaseUndoEntryBuffers);
        trimmed.push({ kind: 'sculpt_ref', label });
        while (trimmed.length > MAX_UNDO_ENTRIES) {
          const evicted = trimmed.splice(1, 1)[0];
          if (evicted) releaseUndoEntryBuffers(evicted);
        }
        return {
          ...s,
          history: {
            entries: trimmed,
            index: trimmed.length - 1,
          },
        };
      })
    ),

  undo: () => {
    const state = get();
    const session = getOrCreate(state.sessions, state.activeSessionId);
    const bridge = sculptBridges.get(session.sessionId);

    if (session.history.index <= 0) {
      if (bridge?.canUndo()) {
        bridge.undo();
      }
      return;
    }

    const currentEntry = session.history.entries[session.history.index];
    if (currentEntry.kind === 'sculpt_ref') {
      bridge?.undo();
      set((st) =>
        updateActive(st, (s) => ({
          ...s,
          pendingPreview: null,
          history: { ...s.history, index: Math.max(0, s.history.index - 1) },
        }))
      );
      return;
    }

    // Find previous modeling entry (or step back one)
    const nextIndex = session.history.index - 1;
    let targetModelingEntry: Extract<UndoEntry, { kind: 'modeling' }> | null = null;
    for (let i = nextIndex; i >= 0; i--) {
      const candidate = session.history.entries[i];
      if (candidate.kind === 'modeling') {
        targetModelingEntry = candidate;
        break;
      }
    }

    set((st) =>
      updateActive(st, (s) => ({
        ...s,
        pendingPreview: null,
        nodes: targetModelingEntry ? targetModelingEntry.nodes.map(cloneSceneNode) : s.nodes,
        selectedNodeIds: targetModelingEntry
          ? [...targetModelingEntry.selectedNodeIds]
          : s.selectedNodeIds,
        history: { ...s.history, index: nextIndex },
      }))
    );
  },

  redo: () => {
    const state = get();
    const session = getOrCreate(state.sessions, state.activeSessionId);
    const bridge = sculptBridges.get(session.sessionId);

    if (session.history.index >= session.history.entries.length - 1) {
      if (bridge?.canRedo()) {
        bridge.redo();
      }
      return;
    }

    const nextIndex = session.history.index + 1;
    const targetEntry = session.history.entries[nextIndex];
    if (targetEntry.kind === 'sculpt_ref') {
      bridge?.redo();
      set((st) =>
        updateActive(st, (s) => ({
          ...s,
          pendingPreview: null,
          history: { ...s.history, index: nextIndex },
        }))
      );
      return;
    }

    set((st) =>
      updateActive(st, (s) => ({
        ...s,
        pendingPreview: null,
        nodes: targetEntry.nodes.map(cloneSceneNode),
        selectedNodeIds: [...targetEntry.selectedNodeIds],
        history: { ...s.history, index: nextIndex },
      }))
    );
  },
}));

export function useActiveModelingSession(): ModelingSessionState {
  return useModelingStore(
    (state) => state.sessions[state.activeSessionId] ?? createInitialSession(state.activeSessionId)
  );
}
