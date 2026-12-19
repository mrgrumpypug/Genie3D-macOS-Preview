import { LassoIcon, SparklesIcon, XIcon } from './icons/ToolIcons';

export function SubjectReviewTools({ reselecting, selecting, disabled, canReselect, canRemove, onReselect, onAutoSelect, onRemove }: {
  reselecting: boolean; selecting: boolean; disabled?: boolean; canReselect: boolean; canRemove: boolean;
  onReselect: () => void; onAutoSelect: () => void; onRemove: () => void;
}) {
  return <nav aria-label="Subject selection tools" style={{ width: 48, flexShrink: 0, padding: '12px 7px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, background: 'var(--bg-panel)', borderRight: '1px solid var(--border)', zIndex: 25 }}>
    <button type="button" className="btn-icon" aria-label="Circle to select" data-tooltip="Circle to select" aria-pressed={reselecting} disabled={disabled || !canReselect} onClick={onReselect} style={{ width: 34, height: 34, borderRadius: 7, color: reselecting ? '#38BDF8' : 'var(--text-muted)', borderColor: reselecting ? 'rgba(56,189,248,.55)' : undefined }}><LassoIcon size={17} /></button>
    <button type="button" className="btn-icon" aria-label="Auto Select subject" data-tooltip="Auto Select" disabled={disabled || selecting} onClick={onAutoSelect} style={{ width: 34, height: 34, borderRadius: 7 }}><SparklesIcon size={16} /></button>
    <button type="button" className="btn-icon" aria-label="Remove image" data-tooltip="Remove image" disabled={disabled || !canRemove} onClick={onRemove} style={{ width: 34, height: 34, borderRadius: 7, color: 'var(--red-400)' }}><XIcon size={14} /></button>
  </nav>;
}

export function SubjectReviewStatus({ message, error = false }: { message: string; error?: boolean }) {
  return <div style={{ height: 44, flexShrink: 0, display: 'flex', alignItems: 'center', gap: 4, padding: '0 12px', boxSizing: 'border-box', background: 'var(--bg-panel)', borderBottom: '1px solid var(--border)' }}>
    <button type="button" className="btn-icon" disabled style={{ width: 28, height: 28, borderRadius: 6, opacity: .35 }}>←</button>
    <button type="button" className="btn-icon" disabled style={{ width: 28, height: 28, borderRadius: 6, opacity: .35 }}>→</button>
    <div style={{ width: 1, height: 18, background: 'var(--border)', margin: '0 8px 0 4px' }} />
    <span role="status" style={{ color: error ? 'var(--red-400)' : 'var(--text-dim)', fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{message}</span>
  </div>;
}
