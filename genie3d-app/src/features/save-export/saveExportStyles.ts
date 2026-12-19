import type { CSSProperties } from 'react';

export function saveExportNavItemStyle(isActive: boolean): CSSProperties {
  return {
    display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderRadius: 8,
    background: isActive ? 'linear-gradient(90deg, rgba(37, 99, 235, 0.35) 0%, rgba(99, 102, 241, 0.4) 100%)' : 'transparent',
    border: isActive ? '1px solid rgba(96, 165, 250, 0.4)' : '1px solid transparent',
    color: isActive ? '#FFFFFF' : '#94A3B8', fontSize: 12, fontWeight: isActive ? 600 : 500,
    cursor: 'pointer', textAlign: 'left', transition: 'all 0.15s ease-out',
    boxShadow: isActive ? '0 2px 10px rgba(37, 99, 235, 0.3)' : 'none',
  };
}
