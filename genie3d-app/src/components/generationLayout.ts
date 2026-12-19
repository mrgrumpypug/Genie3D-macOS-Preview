import type { CSSProperties } from 'react';

// Fusion's existing editor layout. Both workspaces consume the same values.
export const generationLayout = {
  toolbar: { display: 'flex', alignItems: 'center', gap: 8, height: 48, padding: '0 16px', boxSizing: 'border-box', background: 'var(--bg-panel)', borderBottom: '1px solid var(--border)', flexShrink: 0, zIndex: 150, userSelect: 'none' },
  toolbarButton: { height: 32, borderRadius: 6, padding: '0 12px', fontSize: 12 },
  sidebar: { width: 320, flexShrink: 0, height: '100%', overflow: 'hidden', background: 'var(--bg-panel)', borderLeft: '1px solid var(--border)', display: 'flex', flexDirection: 'column', zIndex: 25 },
  body: { flex: 1, padding: '16px 14px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 16 },
  fieldset: { display: 'flex', flexDirection: 'column', gap: 14, border: 0, padding: 0, margin: 0, minWidth: 0 },
  footer: { padding: '14px 16px', borderTop: '1px solid var(--border)', flexShrink: 0 },
  generateButton: { width: '100%', height: 46, borderRadius: 8, fontSize: 14, fontWeight: 650, justifyContent: 'center', textAlign: 'center' },
} satisfies Record<string, CSSProperties>;

