import { useEffect, useRef, type CSSProperties, type KeyboardEvent } from 'react';
import type { MenuAction, MenuSnapshot } from './modelMenuProtocol';
import { rectOf } from './modelMenuProtocol';

import './modelMenu.css';

export const menuPanelStyle: CSSProperties = {
  borderRadius: 16, padding: 8, display: 'flex', flexDirection: 'column', gap: 2, boxSizing: 'border-box',
};
export function menuKeys(event: KeyboardEvent<HTMLElement>, back: () => void) {
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled), .omnibox-popup-action:not(:disabled)')];
  const current = items.indexOf(document.activeElement as HTMLElement);
  let index: number | undefined;
  if (event.key === 'ArrowDown') index = (current + 1) % items.length;
  if (event.key === 'ArrowUp') index = (current - 1 + items.length) % items.length;
  if (event.key === 'Home') index = 0;
  if (event.key === 'End') index = items.length - 1;
  if (index !== undefined) { event.preventDefault(); items[index]?.focus(); }
  if (event.key === 'Escape' || event.key === 'ArrowLeft' || event.key === 'Tab') { event.preventDefault(); event.stopPropagation(); back(); }
}

type PanelProps = { snapshot: MenuSnapshot; onAction: (action: MenuAction) => void };

const paths = {
  check: 'M5 12l4 4L19 6',
  next: 'M9 6l6 6-6 6',
  back: 'M15 6l-6 6 6 6',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  edit: 'M15 5l4 4m-16 12 5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0L4 16z',
  warning: 'M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3zM12 9v4m0 4h.01',
};

function Icon({ name }: { name: keyof typeof paths }) {
  return <svg className={'model-icon-' + name} aria-hidden="true" width="16" height="16" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>;
}

function ModelRow({ model, snapshot, onAction }: PanelProps & { model: MenuSnapshot['models'][number] }) {
  const download = !model.is_installed;
  const selected = !download && model.id === snapshot.selectedModelId;
  const unavailable = model.adapter_available === false;
  const constrained = model.status === 'Tight' || model.status === 'Offloaded';
  const warning = unavailable || model.status === 'Unsupported'
    ? model.status_message || 'Unsupported GPU capacity or model adapter.'
    : constrained ? `Near VRAM limit (~${(model.tested_vram_mb / 1024).toFixed(1)} GB required, ${snapshot.totalVramGb} GB detected). Offloading may be active.` : undefined;

  return <button type="button" className="omnibox-popup-row model-option" data-download={download || undefined} disabled={!download && unavailable}
    role={download ? 'menuitem' : 'menuitemradio'} aria-checked={download ? undefined : selected}
    aria-label={download ? (unavailable ? 'Compatibility for ' : 'Install ') + model.name : model.name} title={warning}
    onMouseEnter={() => onAction({ type: 'trim', panel: 'model' })}
    onClick={() => onAction({ type: download ? 'download' : 'model', panel: 'model', id: model.id })}>
    <span>{model.name}</span>
    {warning && <span className="model-warning" data-tooltip={warning} data-tooltip-align="right"><Icon name="warning" /></span>}
    {download ? <Icon name={unavailable ? 'next' : 'download'} /> : selected && <Icon name="check" />}
  </button>;
}

function SubmenuTrigger({ panel, snapshot, onAction }: PanelProps & { panel: 'instructions' | 'view' }) {
  const instructions = panel === 'instructions';
  const label = instructions ? 'Instructions' : 'View';
  const expanded = instructions ? snapshot.instructionsOpen : snapshot.viewOpen;
  const view = snapshot.options.find(option => option.id === snapshot.viewMode)?.label;
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelHover = () => { clearTimeout(hover.current); hover.current = undefined; };
  useEffect(() => cancelHover, []);
  const open = (element: HTMLElement, keyboard = false) => {
    cancelHover();
    const rect = rectOf(element);
    const parent = element.closest('[role="menu"]')?.getBoundingClientRect();
    if (parent) { rect.left = parent.left; rect.right = parent.right; }
    onAction({ type: 'open', panel, anchor: rect, keyboard });
  };
  return <button type="button" className="omnibox-popup-row model-option" role="menuitem" data-menu-trigger={panel}
    aria-label={label} aria-description={view} aria-haspopup="menu" aria-expanded={expanded}
    onMouseEnter={() => onAction({ type: 'enter', panel: instructions ? 'model' : 'instructions' })}
    onMouseLeave={cancelHover}
    onMouseMove={event => {
      // Wait for pointer intent, without restarting the delay on every pixel.
      const element = event.currentTarget;
      if (!expanded && !hover.current && !element.closest('[data-menu-layout="compact"]')) {
        hover.current = setTimeout(() => open(element), 180);
      }
    }}
    onClick={event => { if (!expanded || !event.detail) open(event.currentTarget, event.detail === 0); }}
    onKeyDown={event => {
      if (event.key === 'ArrowRight') { event.preventDefault(); event.stopPropagation(); open(event.currentTarget, true); }
    }}>
    <span>{label}</span><small>{view}</small><Icon name="next" />
  </button>;
}

export function ModelPanel(props: PanelProps) {
  const { snapshot, onAction } = props;
  const installed = snapshot.models.filter(model => model.is_installed);
  const downloads = snapshot.models.filter(model => !model.is_installed);
  return <>
    {snapshot.singlePhotoStaged && <div className="model-photo-note">Photo to 3D · Hunyuan3D 2.1</div>}
    <div className="model-caption">
      {snapshot.intakeMode === 'single' ? 'Reference model' : 'Model'}
      <button type="button" className="omnibox-popup-action" aria-label="Manage models" data-tooltip="Manage models" data-tooltip-align="right"
        onClick={() => onAction({ type: 'manager', panel: 'model' })}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      </button>
    </div>
    {installed.map(model => <ModelRow key={model.id} {...props} model={model} />)}
    {downloads.map(model => <ModelRow key={model.id} {...props} model={model} />)}
    {snapshot.intakeMode === 'single' && <SubmenuTrigger {...props} panel="instructions" />}
  </>;
}

function Back({ panel, onAction }: Pick<PanelProps, 'onAction'> & { panel: 'view' | 'instructions' }) {
  return <button className="model-caption model-back" type="button" aria-label="Back" onClick={() => onAction({ type: 'back', panel })}>
    <Icon name="back" />Back
  </button>;
}

export function InstructionsPanel(props: PanelProps) {
  const { snapshot, onAction } = props;
  return <>
    <Back panel="instructions" onAction={onAction} />
    <SubmenuTrigger {...props} panel="view" />
    <button type="button" className="omnibox-popup-row model-option" role="menuitem" aria-haspopup="dialog"
      aria-label="Custom Instructions" aria-description={snapshot.guidance}
      onClick={() => onAction({ type: 'open', panel: 'view', dialog: 'custom-instructions' })}>
      <span>Custom instructions</span><small>{snapshot.guidance}</small><Icon name="edit" />
    </button>
  </>;
}

export function ViewPanel({ snapshot, onAction }: PanelProps) {
  return <>
    <Back panel="view" onAction={onAction} />
    {snapshot.options.map(option => <button key={option.id} type="button" className="omnibox-popup-row model-option"
      role="menuitemradio" aria-checked={snapshot.viewMode === option.id} title={option.desc}
      onClick={() => onAction({ type: 'view', panel: 'view', id: option.id })}>
      <span>{option.label}</span>{snapshot.viewMode === option.id && <Icon name="check" />}
    </button>)}
  </>;
}

export const menuPanels = { model: ModelPanel, instructions: InstructionsPanel, view: ViewPanel };
