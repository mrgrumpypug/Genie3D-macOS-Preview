import React from 'react';
import { ScaleControl } from './ScaleControl';
import {
  useActiveModelingSession,
  useModelingStore,
} from '../../features/modeling/useModelingStore';
import type {
  AxisConstraint,
  CutAxis,
  ModelingToolFamily,
  PrimitiveKind,
  RepairOperation,
  SculptBrushKind,
  SdfBlendOp,
  TransformMode,
} from '../../features/modeling/types';
import {
  BoxShapeIcon,
  CapsuleShapeIcon,
  ConeShapeIcon,
  CylinderShapeIcon,
  DrawBrushIcon,
  FlattenBrushIcon,
  GrabBrushIcon,
  InflateBrushIcon,
  MoveModeIcon,
  RotateModeIcon,
  ScaleModeIcon,
  SphereShapeIcon,
  TorusShapeIcon,
  TrashIcon,
} from '../icons/ModelingIcons';
import { SmoothIcon } from '../icons/ToolIcons';
import { ViewportHistory } from './ViewportControls';

export type MeshSelectionMode = 'replace' | 'add' | 'subtract';

export interface MeshSelectionControlsProps {
  active?: boolean;
  mode: MeshSelectionMode;
  count: number;
  busy?: boolean;
  message?: string;
  onSetMode: (mode: MeshSelectionMode) => void;
  onAction: (action: 'delete' | 'split' | 'clear') => void;
}

export interface ModelingContextBarProps {
  /** Optional unified undo/redo overrides (e.g. when Viewport3D bridges sculptRef). */
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  /** Optional controlled override for activeTool. */
  activeTool?: ModelingToolFamily;
  /** Optional quick entry to open/reset a blank scratch scene. */
  onNewEmptyScene?: () => void;
  /** Optional override when adding primitives. */
  onAddPrimitive?: (kind: PrimitiveKind) => void;
  /** Existing mesh face-selection tools (used in Select mode when an imported mesh is active). */
  meshSelection?: MeshSelectionControlsProps;
  /** Combine actions */
  onCombinePreview?: () => void;
  onCombineApply?: () => void;
  onCombineCancel?: () => void;
  /** Cut actions */
  onSelectionCut?: () => void;
  onCutApply?: () => void;
  onCutCancel?: () => void;
  /** Repair actions */
  onRepairOp?: (op: RepairOperation) => void;
  /** Extra trailing controls if needed by host viewport. */
  children?: React.ReactNode;
}

const PRIMITIVE_ITEMS: Array<{
  kind: PrimitiveKind;
  label: string;
  icon: React.ReactNode;
}> = [
  { kind: 'sphere', label: 'Sphere', icon: <SphereShapeIcon size={14} /> },
  { kind: 'box', label: 'Box', icon: <BoxShapeIcon size={14} /> },
  { kind: 'cylinder', label: 'Cylinder', icon: <CylinderShapeIcon size={14} /> },
  { kind: 'capsule', label: 'Capsule', icon: <CapsuleShapeIcon size={14} /> },
  { kind: 'cone', label: 'Cone', icon: <ConeShapeIcon size={14} /> },
  { kind: 'torus', label: 'Torus', icon: <TorusShapeIcon size={14} /> },
];

const COMBINE_OPS: Array<{ op: SdfBlendOp; label: string }> = [
  { op: 'union', label: 'Union' },
  { op: 'smooth_union', label: 'Smooth Blend' },
  { op: 'subtract', label: 'Subtract' },
  { op: 'intersect', label: 'Intersect' },
];

const SCULPT_BRUSHES: Array<{ brush: SculptBrushKind; label: string; icon: React.ReactNode }> = [
  { brush: 'draw', label: 'Draw', icon: <DrawBrushIcon /> },
  { brush: 'inflate', label: 'Inflate', icon: <InflateBrushIcon /> },
  { brush: 'smooth', label: 'Smooth', icon: <SmoothIcon size={17} /> },
  { brush: 'grab', label: 'Grab', icon: <GrabBrushIcon /> },
  { brush: 'flatten', label: 'Flatten', icon: <FlattenBrushIcon /> },
];

const REPAIR_OPS: Array<{ op: RepairOperation; label: string }> = [
  { op: 'check', label: 'Check Mesh' },
  { op: 'weld_normals', label: 'Weld & Fix Normals' },
  { op: 'make_watertight', label: 'Make Watertight' },
  { op: 'auto_level', label: 'Auto-Level' },
];

const TRANSFORM_MODES: Array<{
  mode: TransformMode;
  label: string;
  icon: React.ReactNode;
}> = [
  { mode: 'translate', label: 'Move', icon: <MoveModeIcon size={13} /> },
  { mode: 'rotate', label: 'Rotate', icon: <RotateModeIcon size={13} /> },
  { mode: 'scale', label: 'Scale', icon: <ScaleModeIcon size={13} /> },
];

const AXES: Array<{ axis: AxisConstraint; label: string }> = [
  { axis: 'free', label: 'Free' },
  { axis: 'x', label: 'X' },
  { axis: 'y', label: 'Y' },
  { axis: 'z', label: 'Z' },
];

const CUT_AXES: CutAxis[] = ['x', 'y', 'z'];

export const ModelingContextBar: React.FC<ModelingContextBarProps> = ({
  canUndo: canUndoOverride,
  canRedo: canRedoOverride,
  onUndo,
  onRedo,
  activeTool: activeToolOverride,
  onNewEmptyScene,
  onAddPrimitive,
  meshSelection,
  onCombinePreview,
  onCombineApply,
  onCombineCancel,
  onSelectionCut,
  onCutApply,
  onCutCancel,
  onRepairOp,
  children,
}) => {
  const session = useActiveModelingSession();
  const store = useModelingStore();

  const activeTool =
    activeToolOverride !== undefined ? activeToolOverride : session.activeTool;

  const canUndo =
    canUndoOverride !== undefined
      ? canUndoOverride
      : session.history.index > 0;
  const canRedo =
    canRedoOverride !== undefined
      ? canRedoOverride
      : session.history.index < session.history.entries.length - 1;

  const handleUndo = onUndo ?? store.undo;
  const handleRedo = onRedo ?? store.redo;

  const selectedNodes = session.nodes.filter((n) =>
    session.selectedNodeIds.includes(n.id)
  );
  const hasSelection = selectedNodes.length > 0;
  const primary = selectedNodes.find(n => n.id === session.selectedNodeIds[0] && n.visible);
  const hasTexturedMeshInCombine =
    Boolean(session.pendingPreview?.uvsInvalidated) ||
    selectedNodes.some((n) => n.kind === 'imported_mesh' && n.hasTexture) ||
    (selectedNodes.length < 2 &&
      session.nodes.some((n) => n.kind === 'imported_mesh' && n.hasTexture));

  const combineTargetCount =
    selectedNodes.length >= 2 ? selectedNodes.length : session.nodes.length;
  const canCombine = combineTargetCount >= 2;
  const isSmoothCombine =
    session.combineOp === 'smooth_union' ||
    session.combineOp === 'smooth_subtract';

  const report = session.validationReport;
  const validationOk =
    Boolean(report) &&
    report!.watertight &&
    report!.manifold &&
    report!.issues.length === 0;

  return (
    <div
      role="toolbar"
      aria-label="Modeling context controls"
      className="modeling-context-bar"
    >
      <ViewportHistory canUndo={canUndo && !session.isBusy} canRedo={canRedo && !session.isBusy}
        onUndo={handleUndo} onRedo={handleRedo} />

      {/* ── Neutral / No Active Tool ────────────────────────────── */}
      {activeTool === null && (
        <div className="ctx-group" style={{ flex: 1 }}>
          <span className="ctx-empty-hint">
            No tool selected · Orbit &amp; inspect model safely
          </span>
          <span className="ctx-pill">
            {session.nodes.length === 0
              ? 'Empty scene'
              : `${session.nodes.length} ${
                  session.nodes.length === 1 ? 'object' : 'objects'
                }`}
          </span>
          {onNewEmptyScene && (
            <button
              type="button"
              className="ctx-btn"
              onClick={onNewEmptyScene}
              disabled={session.isBusy}
            >
              New Empty Scene
            </button>
          )}
        </div>
      )}

      {/* ── Select Tool ─────────────────────────────────────────── */}
      {activeTool === 'select' && (
        <div className="ctx-group" style={{ flex: 1 }}>
          <span className="ctx-label">Objects:</span>
          {session.nodes.length === 0 ? (
            <span className="ctx-empty-hint">No objects in scene</span>
          ) : (
            session.nodes.map((node) => {
              const isSelected = session.selectedNodeIds.includes(node.id);
              return (
                <button
                  key={node.id}
                  type="button"
                  className={`ctx-pill ctx-pill--selectable${
                    isSelected ? ' active' : ''
                  }`}
                  aria-pressed={isSelected}
                  onClick={(e) =>
                    store.selectNode(
                      node.id,
                      e.shiftKey || e.ctrlKey || e.metaKey
                    )
                  }
                >
                  {node.name}
                </button>
              );
            })
          )}

          <button
            type="button"
            className="ctx-btn ctx-btn--danger"
            disabled={!hasSelection || session.isBusy}
            onClick={() => store.deleteSelectedNodes()}
            data-tooltip="Delete selected object"
          >
            <TrashIcon size={13} />
            <span>Delete</span>
          </button>

          {meshSelection && (
            <>
              <div className="ctx-divider" />
              <span className="ctx-label">Mesh Select:</span>
              {(['replace', 'add', 'subtract'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`ctx-btn${
                    meshSelection.mode === mode ? ' active' : ''
                  }`}
                  aria-pressed={meshSelection.mode === mode}
                  disabled={meshSelection.busy}
                  onClick={() => meshSelection.onSetMode(mode)}
                >
                  {mode === 'replace'
                    ? 'New'
                    : mode === 'add'
                      ? '+ Add'
                      : '− Subtract'}
                </button>
              ))}
              <button
                type="button"
                className="ctx-btn"
                disabled={!meshSelection.count || meshSelection.busy}
                onClick={() => meshSelection.onAction('delete')}
              >
                Delete Sel
              </button>
              <button
                type="button"
                className="ctx-btn"
                disabled={!meshSelection.count || meshSelection.busy}
                onClick={() => meshSelection.onAction('split')}
              >
                Split Sel
              </button>
              <button
                type="button"
                className="ctx-btn"
                disabled={!meshSelection.count || meshSelection.busy}
                onClick={() => meshSelection.onAction('clear')}
              >
                Clear
              </button>
            </>
          )}
        </div>
      )}

      {/* ── Transform Tool ──────────────────────────────────────── */}
      {activeTool === 'transform' && (
        <div className="ctx-group" style={{ flex: 1 }}>
          {TRANSFORM_MODES.map((item) => (
            <button
              key={item.mode}
              type="button"
              className={`ctx-btn${
                session.transformMode === item.mode ? ' active' : ''
              }`}
              aria-pressed={session.transformMode === item.mode}
              onClick={() => store.setTransformMode(item.mode)}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}

          <div className="ctx-divider" />
          <span className="ctx-label">Axis:</span>
          {AXES.map((item) => (
            <button
              key={item.axis}
              type="button"
              className={`ctx-btn${
                session.axisConstraint === item.axis ? ' active' : ''
              }`}
              aria-pressed={session.axisConstraint === item.axis}
              onClick={() => store.setAxisConstraint(item.axis)}
            >
              {item.label}
            </button>
          ))}

          {session.transformMode === 'scale' && (
            <ScaleControl
              key={`${session.sessionId}:${primary?.id}:${session.axisConstraint}`}
              node={primary}
              axis={session.axisConstraint}
              disabled={session.isBusy || !!session.pendingPreview || !!primary?.locked}
              snap={session.snapEnabled}
            />
          )}
          <div className="ctx-divider" />
          <button
            type="button"
            className={`ctx-btn${session.snapEnabled ? ' active' : ''}`}
            aria-pressed={session.snapEnabled}
            onClick={() => store.setSnapEnabled(!session.snapEnabled)}
          >
            Snap
          </button>
          <button
            type="button"
            className="ctx-btn"
            disabled={!hasSelection || session.isBusy}
            onClick={() => store.resetSelectedTransform()}
          >
            Reset
          </button>
          {!hasSelection && (
            <span className="ctx-empty-hint">
              Click an object to transform
            </span>
          )}
        </div>
      )}

      {/* ── Add Shape Tool ──────────────────────────────────────── */}
      {activeTool === 'add_shape' && (
        <div className="ctx-group" style={{ flex: 1 }}>
          <span className="ctx-label">Primitive:</span>
          {PRIMITIVE_ITEMS.map((item) => (
            <button
              key={item.kind}
              type="button"
              className="ctx-btn"
              disabled={session.isBusy}
              onClick={() =>
                onAddPrimitive
                  ? onAddPrimitive(item.kind)
                  : store.addPrimitive(item.kind)
              }
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      )}

      {/* ── Combine Tool ────────────────────────────────────────── */}
      {activeTool === 'combine' && (
        <div className="ctx-group" style={{ flex: 1 }}>
          {COMBINE_OPS.map((item) => (
            <button
              key={item.op}
              type="button"
              className={`ctx-btn${
                session.combineOp === item.op ? ' active' : ''
              }`}
              aria-pressed={session.combineOp === item.op}
              disabled={session.isBusy}
              onClick={() => store.setCombineOp(item.op)}
            >
              {item.label}
            </button>
          ))}

          {isSmoothCombine && (
            <label className="ctx-slider-group">
              <span>Blend</span>
              <input
                type="range"
                aria-label="Blend Strength"
                min={0.01}
                max={0.6}
                step={0.01}
                value={session.combineSmoothness}
                onChange={(e) =>
                  store.setCombineSmoothness(Number(e.target.value))
                }
              />
              <span className="ctx-slider-value">
                {session.combineSmoothness.toFixed(2)}
              </span>
            </label>
          )}

          <div className="ctx-divider" />

          <button
            type="button"
            className="ctx-btn"
            disabled={!canCombine || session.isBusy}
            onClick={() => onCombinePreview?.()}
          >
            Preview
          </button>
          <button
            type="button"
            className="ctx-btn ctx-btn--primary"
            disabled={!canCombine || session.isBusy}
            onClick={() =>
              onCombineApply ? onCombineApply() : store.applyPreview()
            }
          >
            Apply
          </button>
          <button
            type="button"
            className="ctx-btn"
            disabled={!session.pendingPreview && !session.isBusy}
            onClick={() =>
              onCombineCancel ? onCombineCancel() : store.cancelPreview()
            }
          >
            Cancel
          </button>

          {!canCombine && (
            <span className="ctx-badge ctx-badge--warn">
              Select or add 2+ objects to combine
            </span>
          )}
          {canCombine && hasTexturedMeshInCombine && (
            <span className="ctx-badge ctx-badge--warn">
              Merging textured meshes resets UVs
            </span>
          )}
        </div>
      )}

      {/* ── Sculpt Tool (ONLY implemented brushes) ──────────────── */}
      {activeTool === 'sculpt' && (
        <div className="ctx-group ctx-brush-controls">
          <div className="ctx-group ctx-brushes" role="group" aria-label="Sculpt brushes">
            {SCULPT_BRUSHES.map((item) => (
              <button
                key={item.brush}
                type="button"
                className={`ctx-btn${session.sculptBrush === item.brush ? ' active' : ''}`}
                aria-pressed={session.sculptBrush === item.brush}
                onClick={() => store.setSculptBrush(item.brush)}
              >
                {item.icon}
                {item.label}
              </button>
            ))}
          </div>
          <div className="ctx-group ctx-brush-settings">
            <label className="ctx-slider-group">
              <span>Radius</span>
              <input
                type="range"
                aria-label="Radius"
                min={0.02}
                max={0.6}
                step={0.01}
                value={session.sculptRadius}
                onChange={(e) => store.setSculptRadius(Number(e.target.value))}
              />
              <span className="ctx-slider-value">
                {session.sculptRadius.toFixed(2)}
              </span>
            </label>

            <label className="ctx-slider-group">
              <span>Strength</span>
              <input
                type="range"
                aria-label="Strength"
                min={0.05}
                max={1}
                step={0.05}
                value={session.sculptStrength}
                onChange={(e) => store.setSculptStrength(Number(e.target.value))}
              />
              <span className="ctx-slider-value">
                {session.sculptStrength.toFixed(2)}
              </span>
            </label>
          </div>
        </div>
      )}

      {/* ── Cut Tool ────────────────────────────────────────────── */}
      {activeTool === 'cut' && (
        <div className="ctx-group" style={{ flex: 1 }}>
          <span className="ctx-label">Plane:</span>
          {CUT_AXES.map((axis) => (
            <button
              key={axis}
              type="button"
              className={`ctx-btn${session.cutAxis === axis ? ' active' : ''}`}
              aria-pressed={session.cutAxis === axis}
              onClick={() => store.setCutAxis(axis)}
            >
              {axis.toUpperCase()}
            </button>
          ))}

          <button
            type="button"
            className={`ctx-btn${session.cutFlip ? ' active' : ''}`}
            aria-pressed={session.cutFlip}
            onClick={() => store.setCutFlip(!session.cutFlip)}
          >
            Flip
          </button>

          <label className="ctx-slider-group">
            <span>Offset</span>
            <input
              type="range"
              aria-label="Cut Offset"
              min={-1.5}
              max={1.5}
              step={0.02}
              value={session.cutOffset}
              onChange={(e) => store.setCutOffset(Number(e.target.value))}
            />
            <span className="ctx-slider-value">
              {session.cutOffset.toFixed(2)}
            </span>
          </label>

          <div className="ctx-divider" />

          {onSelectionCut && (
            <button
              type="button"
              className="ctx-btn"
              disabled={session.isBusy}
              onClick={onSelectionCut}
            >
              Selection Cut
            </button>
          )}
          <button
            type="button"
            className="ctx-btn ctx-btn--primary"
            disabled={session.isBusy || session.nodes.length === 0}
            onClick={() => (onCutApply ? onCutApply() : store.applyPreview())}
          >
            Apply
          </button>
          <button
            type="button"
            className="ctx-btn"
            disabled={!session.pendingPreview && !session.isBusy}
            onClick={() =>
              onCutCancel ? onCutCancel() : store.cancelPreview()
            }
          >
            Cancel
          </button>
        </div>
      )}

      {/* ── Repair Tool ─────────────────────────────────────────── */}
      {activeTool === 'repair' && (
        <div className="ctx-group" style={{ flex: 1 }}>
          {REPAIR_OPS.map((item) => (
            <button
              key={item.op}
              type="button"
              className="ctx-btn"
              disabled={session.isBusy || session.nodes.length === 0}
              onClick={() => onRepairOp?.(item.op)}
            >
              {item.label}
            </button>
          ))}

          <div className="ctx-divider" />

          {!report ? (
            <span className="ctx-badge">Not checked</span>
          ) : validationOk ? (
            <span className="ctx-badge ctx-badge--ok">
              Watertight · {report.triangleCount.toLocaleString()} tris
            </span>
          ) : (
            <span className="ctx-badge ctx-badge--warn">
              {Math.max(1, report.issues.length)} issue
              {report.issues.length === 1 ? '' : 's'} ·{' '}
              {report.boundaryEdges > 0
                ? `${report.boundaryEdges} open edges`
                : `${report.nonManifoldEdges} non-manifold`}
            </span>
          )}
        </div>
      )}

      {/* ── Busy / Error / Extra Trailing Controls ──────────────── */}
      {session.isBusy && (
        <span className="ctx-badge" role="status">
          {session.busyLabel ?? 'Working…'}
        </span>
      )}
      {session.lastError && !session.isBusy && (
        <span className="ctx-badge ctx-badge--error" role="alert">
          {session.lastError}
        </span>
      )}
      {children}
    </div>
  );
};
