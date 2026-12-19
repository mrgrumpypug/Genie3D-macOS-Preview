import { useRef, useState } from 'react';
import type { AxisConstraint, NodeTransform, SceneNode } from '../../features/modeling/types';
import { useModelingStore } from '../../features/modeling/useModelingStore';

type Scale = NodeTransform['scale'];

interface ScaleControlProps {
  node?: SceneNode;
  axis: AxisConstraint;
  disabled: boolean;
  snap: boolean;
}

export function ScaleControl({ node, axis, disabled, snap }: ScaleControlProps) {
  const update = useModelingStore(s => s.updateNodeTransform);
  const [draft, setDraft] = useState<string | null>(null);
  // Keep the slider's range stable while dragging down from a large typed value.
  const [sliderMax, setSliderMax] = useState<number | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const discard = useRef(false);
  const dragStart = useRef<Scale | null>(null);
  const index = axis === 'free' ? -1 : 'xyz'.indexOf(axis);
  const scale = node?.transform.scale;
  // Free scales proportionally, even after an individual axis has been stretched or mirrored.
  const magnitude = (values: Scale) => index < 0
    ? Math.max(...values.map(Math.abs))
    : Math.abs(values[index]);
  const percent = scale ? magnitude(scale) * 100 : 100;
  const label = axis === 'free' ? 'Proportional scale (largest axis)' : axis.toUpperCase() + ' scale';
  const unavailable = disabled || !node;
  const text = String(Number(percent.toPrecision(6)));
  const input = draft?.trim().replace(',', '.') ?? '';
  const parsed = Number(input);
  const valid = /^\d*\.?\d+$/.test(input) && Number.isFinite(parsed) && parsed / 100 > 0;
  const step = snap ? 10 : 1;

  function apply(value: number, commit: boolean) {
    if (!node || !scale || unavailable) return;
    const base = dragStart.current ?? scale;
    const current = magnitude(base);
    const target = value / 100;
    const next = target === current ? base : base.map((v, i) => {
      if (index >= 0 && index !== i) return v;
      if (index < 0 && current > 0) return (v / current) * target;
      return v < 0 ? -target : target;
    }) as Scale;
    const changed = next.some((v, i) => v !== base[i]);
    if (changed || dragStart.current) update(node.id, { scale: next }, commit && changed);
  }

  function finishDrag(cancel = false) {
    const start = dragStart.current;
    if (!start || !node) return;
    if (cancel) update(node.id, { scale: start });
    else if (scale && scale.some((v, i) => v !== start[i])) {
      update(node.id, { scale }, true);
    }
    dragStart.current = null;
  }

  return (
    <div className="ctx-scale"
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setSliderMax(null);
      }}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          finishDrag(true);
          setSliderMax(null);
          trigger.current?.focus();
        }
      }}
    >
      <input type="text" inputMode="decimal" aria-label={label + ' in percent'}
        title={label + ' in percent'} disabled={unavailable}
        value={node ? draft ?? text : ''} placeholder="—"
        aria-invalid={draft !== null && !valid}
        onFocus={event => {
          setSliderMax(null);
          event.currentTarget.select();
        }}
        onChange={event => setDraft(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            discard.current = true;
            event.currentTarget.blur();
          } else if (event.key === 'Enter') {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
        onBlur={event => {
          if (!discard.current && draft !== null && valid && event.currentTarget.value !== text) apply(parsed, true);
          discard.current = false;
          setDraft(null);
        }}
      />
      <span>%</span>
      <button type="button" ref={trigger} aria-label="Scale slider" aria-expanded={sliderMax !== null}
        disabled={unavailable} onClick={() => setSliderMax(sliderMax ? null : Math.max(300, Math.ceil(percent / 100) * 100))}>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
      {sliderMax && !unavailable && (
        <div className="ctx-scale-popup" onPointerDown={event => {
          if (event.target === event.currentTarget) event.preventDefault();
        }}>
          <input type="range" autoFocus aria-label={label} aria-valuetext={text + '%'}
            min={step} max={sliderMax} step={step} value={percent}
            style={{ '--progress': `${100 * Math.max(0, percent - step) / (sliderMax - step)}%` } as React.CSSProperties}
            onPointerDown={event => {
              if (event.button !== 0 || !scale) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              dragStart.current = scale;
            }}
            onChange={event => apply(event.target.valueAsNumber, !dragStart.current)}
            onLostPointerCapture={() => finishDrag()}
            onPointerCancel={() => finishDrag(true)}
          />
        </div>
      )}
    </div>
  );
}
