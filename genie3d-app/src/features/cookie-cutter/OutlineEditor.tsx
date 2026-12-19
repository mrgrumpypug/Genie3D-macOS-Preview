import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { curvePath, insertCornerIndex, nearestCurveSegment, removeCornerIndex } from './curves';
import type { Point } from './model';
import { PrintAdjustments } from './PrintAdjustments';
import type { CutterAdjustments } from './geometry';
export function OutlineEditor({ points, onChange, onCheckpoint, disabled, toolbarTarget, curvature = 0, cornerPoints = [], adjustments }: {
  points: Point[]; onChange: (points: Point[], corners?: number[]) => void; onCheckpoint: () => void; disabled: boolean;
  curvature?: number; cornerPoints?: number[];
  toolbarTarget: HTMLDivElement | null;
  adjustments?: CutterAdjustments;
}) {
  const svg = useRef<SVGSVGElement>(null), dragging = useRef<number | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const coordinate = (clientX: number, clientY: number): Point => {
    const element = svg.current!, matrix = element.getScreenCTM();
    if (!matrix) return [500, 500];
    const p = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse());
    return [Math.max(0, Math.min(1000, p.x)), Math.max(0, Math.min(1000, p.y))];
  };
  const move = (index: number, p: Point) => onChange(points.map((current, i) => i === index ? p : current));
  const remove = (index: number) => { if (points.length <= 3 || disabled) return; onCheckpoint(); onChange(points.filter((_, i) => i !== index), removeCornerIndex(cornerPoints, index)); setSelected(null); };
  return <>
    <div className="cutter-outline">
      <svg ref={svg} viewBox="0 0 1000 1000" aria-label="Editable cookie cutter outline"
        onPointerMove={event => { if (dragging.current !== null && !disabled) move(dragging.current, coordinate(event.clientX, event.clientY)); }}
        onPointerUp={() => { dragging.current = null; }} onPointerCancel={() => { dragging.current = null; }}>
        <defs><pattern id="cookie-grid" width="50" height="50" patternUnits="userSpaceOnUse"><path d="M 50 0 L 0 0 0 50" fill="none" stroke="currentColor" strokeWidth="1" /></pattern></defs>
        <rect width="1000" height="1000" fill="url(#cookie-grid)" className="cutter-grid" />
        <PrintAdjustments adjustments={adjustments} />
        {points.length > 2 && <path d={curvePath(points, true, curvature, cornerPoints)} className="cutter-path"
          onDoubleClick={event => {
            if (disabled || points.length >= 512) return;
            const hit = nearestCurveSegment(coordinate(event.clientX, event.clientY), points, true, curvature, cornerPoints);
            if (hit.distance > 30) return;
            const index = hit.index;
            onCheckpoint(); onChange([...points.slice(0, index + 1), hit.point, ...points.slice(index + 1)], insertCornerIndex(cornerPoints, index)); setSelected(index + 1);
          }} />}
        {points.map(([x, y], index) => <circle key={index} cx={x} cy={y} r={selected === index ? 9 : 6}
          className={`cutter-handle${selected === index ? ' is-selected' : ''}`} tabIndex={disabled ? -1 : 0} role="button"
          aria-label={`Outline point ${index + 1}`} aria-disabled={disabled}
          onFocus={() => setSelected(index)}
          onPointerDown={event => {
            if (disabled) return; event.preventDefault(); event.currentTarget.focus();
            onCheckpoint(); dragging.current = index; setSelected(index); event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onKeyDown={event => {
            if (disabled) return;
            if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); remove(index); return; }
            const delta: Record<string, Point> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
            if (!delta[event.key]) return; event.preventDefault(); onCheckpoint();
            const [dx, dy] = delta[event.key], step = event.shiftKey ? 10 : 2;
            move(index, [Math.max(0, Math.min(1000, x + dx * step)), Math.max(0, Math.min(1000, y + dy * step))]);
          }} />)}
        {!points.length && <text x="500" y="500" textAnchor="middle" className="cutter-empty-text">Choose an image or try a shape</text>}
      </svg>
    </div>
    {toolbarTarget && createPortal(<div className="cutter-editor-actions">
      <button type="button" className="btn btn-ghost" disabled={disabled || selected === null || selected >= points.length || points.length <= 3}
        onClick={() => selected !== null && remove(selected)}>Remove point</button>
      <button type="button" className="btn btn-ghost" disabled={disabled || !curvature || selected === null || selected >= points.length} aria-pressed={selected !== null && cornerPoints.includes(selected)}
        onClick={() => { if (selected === null) return; onCheckpoint(); onChange(points, cornerPoints.includes(selected) ? cornerPoints.filter(i => i !== selected) : [...cornerPoints, selected]); }}>Sharp corner</button>
    </div>, toolbarTarget)}
    <div className="cutter-message cutter-tutorial" role="note"><span className="cutter-message-label">Tip</span><span>Drag points · Double-click an edge to add · Arrow keys to nudge</span></div>
  </>;
}
