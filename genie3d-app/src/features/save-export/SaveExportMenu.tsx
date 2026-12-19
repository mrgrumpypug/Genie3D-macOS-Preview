import { useId, type ReactNode } from 'react';
import { SaveExportDialog } from './SaveExportDialog';
import { SlicerIcon } from './SlicerIcon';
import { saveExportNavItemStyle } from './saveExportStyles';

const formats = {
  glb: 'Recommended', stl: '3D Print', obj: 'Universal', '3mf': 'Print package',
  fbx: 'DCC / game engines', ply: 'Scan / color', svg: 'Outline', json: 'Editable design',
};

const actions = {
  save_project: { label: 'Save Project', icon: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" />
      <polyline points="17 21 17 13 7 13 7 21" />
      <polyline points="7 3 7 8 15 8" />
    </svg>
  ) },
  save_project_as: { label: 'Save Project As...', icon: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  ) },
  send_to_slicer: { label: 'Send to Slicer', icon: <SlicerIcon /> },
  send_fbx: { label: 'Send to 3D App', icon: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5M14 3h7v7M21 3 10 14" />
    </svg>
  ) },
  send_to_printer: { label: 'Send to Printer', icon: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <polyline points="6 9 6 2 18 2 18 9" />
      <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
      <rect x="6" y="14" width="12" height="8" />
    </svg>
  ) },
  cricut: { label: 'Send to Cricut', icon: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 17H2V8a3 3 0 0 1 3-3h14a3 3 0 0 1 3 3v9h-3M2 10h20M9 10v3h3v-3M7 15h10l1 5H6z" />
    </svg>
  ) },
};

export const projectActions = ['save_project', 'save_project_as'] as const;
type Action = keyof typeof actions;
type Format = keyof typeof formats;

/** Each workspace supplies only the actions it can perform on the current document. */
export function SaveExportMenu<T extends Action | Format>({ active, save, files, send, onSelect, onClose, children, compact = false }: {
  active: T;
  save?: readonly (T & Action)[];
  files: readonly (T & Format)[];
  send: readonly (T & Action)[];
  onSelect: (id: T) => void;
  onClose: () => void;
  children: ReactNode;
  compact?: boolean;
}) {
  const formatLabel = useId();
  const links = compact ? 'save-export-links save-export-compact' : 'save-export-links';
  const props = (id: T) => ({
    type: 'button' as const,
    onClick: () => onSelect(id),
    'aria-current': active === id ? 'page' as const : undefined,
    style: saveExportNavItemStyle(active === id),
  });
  const action = (id: T & Action) => (
    <button key={id} {...props(id)}>
      {actions[id].icon}
      <span>{actions[id].label}</span>
    </button>
  );
  return <SaveExportDialog onClose={onClose} navigation={<>
    {save && <div className={links} role="group" aria-label="Save">{save.map(action)}</div>}
    <div className={links} role="group" aria-labelledby={formatLabel}>
      <span className="save-export-eyebrow" id={formatLabel}>EXPORT AS</span>
      {files.map(id => {
        const isActive = active === id;
        return <button key={id} {...props(id)} aria-label={id === 'svg' ? 'SVG outline' : id === 'json' ? 'Design JSON' : id.toUpperCase()}>
          <span
            style={{
              fontSize: 10.5,
              fontWeight: 700,
              letterSpacing: '0.4px',
              color: isActive ? '#FFFFFF' : '#94A3B8',
              background: isActive ? 'rgba(59, 130, 246, 0.22)' : 'rgba(148, 163, 184, 0.1)',
              border: isActive ? '1px solid rgba(96, 165, 250, 0.4)' : '1px solid rgba(148, 163, 184, 0.2)',
              padding: '1.5px 5px',
              borderRadius: 4,
              lineHeight: '13px',
              display: 'inline-flex',
              alignItems: 'center',
            }}
          >
            .{id.toUpperCase()}
          </span>
          <span className="save-export-caption" style={{ fontSize: 11, color: isActive ? '#93C5FD' : '#64748B', marginLeft: 'auto' }}>
            • {formats[id]}
          </span>
        </button>;
      })}
    </div>
    <div className={links} role="group" aria-label="Send">{send.map(action)}</div>
  </>}>{children}</SaveExportDialog>;
}
