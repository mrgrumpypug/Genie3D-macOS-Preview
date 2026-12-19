import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { simplifyOpen } from './model';
import { curvePath, insertCornerIndex, nearestCurveSegment } from './curves';
import type { Point, DetailPath } from './model';
import { PrintAdjustments } from './PrintAdjustments';
import type { CutterAdjustments } from './geometry';

export function DetailEditor({ outline, paths, width, onChange, onCheckpoint, disabled, toolbarTarget, curvature = 0, cornerPoints = [], adjustments }: {
  outline: Point[]; paths: DetailPath[]; width: number; onChange: (paths: DetailPath[]) => void; onCheckpoint: () => void; disabled: boolean;
  toolbarTarget: HTMLDivElement | null;
  curvature?: number; cornerPoints?: number[];
  adjustments?: CutterAdjustments;
}) {
  const svg = useRef<SVGSVGElement>(null), drag = useRef<number | null>(null), pending = useRef<Point[] | null>(null);
  const [selected, setSelected] = useState<number | null>(null), [drawing, setDrawing] = useState(false), [draft, setDraft] = useState<Point[]>([]);
  const [selectedPoint, setSelectedPoint] = useState<number | null>(null);
  const coordinate = (x: number, y: number): Point => {
    const matrix = svg.current?.getScreenCTM(); if (!matrix) return [500, 500];
    const p = new DOMPoint(x, y).matrixTransform(matrix.inverse());
    return [Math.max(0, Math.min(1000, p.x)), Math.max(0, Math.min(1000, p.y))];
  };
  const change = (index: number, point: Point) => { if (selected === null) return; onChange(paths.map((path, i) => i !== selected ? path : { ...path, points: path.points.map((p, j) => j === index ? point : p) })); };
  const remove = () => { if (selected === null || disabled) return; onCheckpoint(); onChange(paths.filter((_, i) => i !== selected)); setSelected(null); };
  const finish = () => {
    drag.current = null;
    const points = pending.current; pending.current = null; setDraft([]);
    if (!points || disabled || paths.length >= 160) return;
    const simplified = simplifyOpen(points, 2);
    if (simplified.length < 2 || Math.hypot(simplified.at(-1)![0] - simplified[0][0], simplified.at(-1)![1] - simplified[0][1]) < 1 && simplified.length < 3) return;
    onCheckpoint(); onChange([...paths, { points: simplified, closed: false }]); setSelected(paths.length);
  };
  const poly = (points: Point[]) => points.map(p => p.join(',')).join(' ');
  return <>
    <div className="cutter-outline"><svg ref={svg} viewBox="0 0 1000 1000" aria-label="Editable cookie impression lines"
      onPointerDown={event => { if (disabled || !drawing || paths.length >= 160) return; event.preventDefault(); pending.current = [coordinate(event.clientX, event.clientY)]; setDraft(pending.current); event.currentTarget.setPointerCapture(event.pointerId); }}
      onPointerMove={event => {
        const p = coordinate(event.clientX, event.clientY);
        if (pending.current) { const last = pending.current.at(-1)!; if (Math.hypot(last[0] - p[0], last[1] - p[1]) > 3 && pending.current.length < 1000) { pending.current.push(p); setDraft([...pending.current]); } }
        else if (drag.current !== null && !disabled) change(drag.current, p);
      }} onPointerUp={finish} onPointerCancel={() => { drag.current = null; pending.current = null; setDraft([]); }}>
      <defs><pattern id="cookie-detail-grid" width="50" height="50" patternUnits="userSpaceOnUse"><path d="M50 0H0V50" fill="none" stroke="currentColor" strokeWidth="1" /></pattern></defs>
      <rect width="1000" height="1000" fill="url(#cookie-detail-grid)" className="cutter-grid" />
      <PrintAdjustments adjustments={adjustments} />
      <path d={curvePath(outline, true, curvature, cornerPoints)} className="cutter-path" style={{ pointerEvents: 'none' }} />
      {paths.map((path, i) => <g key={i}>
        <path d={curvePath(path.points, path.closed, curvature, path.corners)} fill="none" stroke={selected === i ? '#b4f1ff' : adjustments && [...adjustments.joinedStrokes, ...adjustments.trimmedStrokes, ...adjustments.removedStrokes].includes(i) ? '#f5bc73' : '#64c8e8'} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" pointerEvents="none" />
        <path d={curvePath(path.points, path.closed, curvature, path.corners)} fill="none" stroke="transparent" strokeWidth="24" role="button" tabIndex={disabled || drawing ? -1 : 0} aria-label={`Detail stroke ${i + 1}`}
          style={{ pointerEvents: drawing ? 'none' : 'stroke' }} onFocus={() => { if (selected !== i) setSelectedPoint(null); setSelected(i); }} onPointerDown={event => { if (disabled || drawing) return; event.stopPropagation(); if (selected !== i) setSelectedPoint(null); setSelected(i); }}
          onDoubleClick={event => {
            if (disabled || drawing || paths.reduce((n, p) => n + p.points.length, 0) >= 3000) return;
            const hit = nearestCurveSegment(coordinate(event.clientX, event.clientY), path.points, path.closed, curvature, path.corners);
            if (hit.distance > 30) return;
            onCheckpoint(); onChange(paths.map((p, j) => j !== i ? p : { ...p, points: [...p.points.slice(0, hit.index + 1), hit.point, ...p.points.slice(hit.index + 1)], corners: insertCornerIndex(p.corners || [], hit.index) })); setSelected(i); setSelectedPoint(hit.index + 1);
          }}
          onKeyDown={event => { if ((event.key === 'Delete' || event.key === 'Backspace') && !disabled) { event.preventDefault(); onCheckpoint(); onChange(paths.filter((_, j) => j !== i)); setSelected(null); } }} />
      </g>)}
      {!drawing && selected !== null && paths[selected]?.points.map(([x, y], i) => <circle key={i} cx={x} cy={y} r="7" className="cutter-handle" tabIndex={disabled ? -1 : 0} role="button" aria-label={`Detail point ${i + 1}`}
        onFocus={() => setSelectedPoint(i)}
        onPointerDown={event => { if (disabled) return; event.preventDefault(); event.stopPropagation(); setSelectedPoint(i); onCheckpoint(); drag.current = i; event.currentTarget.setPointerCapture(event.pointerId); }}
        onKeyDown={event => { const delta: Record<string, Point> = { ArrowLeft: [-2, 0], ArrowRight: [2, 0], ArrowUp: [0, -2], ArrowDown: [0, 2] }; const d = delta[event.key]; if (!d || disabled) return; event.preventDefault(); onCheckpoint(); change(i, [Math.max(0, Math.min(1000, x + d[0])), Math.max(0, Math.min(1000, y + d[1]))]); }} />)}
      <polyline points={poly(draft)} fill="none" stroke="#fff" strokeWidth={width} />
    </svg></div>
    {toolbarTarget && createPortal(<div className="cutter-editor-actions">
      <button type="button" className="btn btn-ghost" disabled={disabled || paths.length >= 160} aria-pressed={drawing} onClick={() => setDrawing(!drawing)}>{drawing ? 'Finish drawing' : 'Draw detail'}</button>
      <button type="button" className="btn btn-ghost" disabled={disabled || selected === null || !paths[selected]} onClick={remove}>Remove stroke</button>
      <button type="button" className="btn btn-ghost" disabled={disabled || !curvature || drawing || selected === null || selectedPoint === null || !paths[selected]?.points[selectedPoint]} aria-pressed={selected !== null && selectedPoint !== null && !!paths[selected]?.corners?.includes(selectedPoint)}
        onClick={() => { if (selected === null || selectedPoint === null) return; onCheckpoint(); onChange(paths.map((p, i) => { if (i !== selected) return p; const corners = p.corners || []; return { ...p, corners: corners.includes(selectedPoint) ? corners.filter(j => j !== selectedPoint) : [...corners, selectedPoint] }; })); }}>Sharp detail corner</button>
    </div>, toolbarTarget)}
    <div className="cutter-message cutter-tutorial" role="note"><span className="cutter-message-label">Tip</span><span>{drawing ? 'Drag to draw a detail stroke' : 'Select a line · Drag points · Double-click to add · Delete stroke'}</span></div>
  </>;
}
