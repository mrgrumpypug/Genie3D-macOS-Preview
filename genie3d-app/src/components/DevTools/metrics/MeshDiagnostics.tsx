import React from 'react';
import type { DiagnosticsMetrics } from '../../../store/useDevStore';

interface MeshDiagnosticsProps {
  metrics: DiagnosticsMetrics;
}

export const MeshDiagnostics: React.FC<MeshDiagnosticsProps> = ({ metrics }) => {
  const checked = metrics.validation === 'checked';
  const passed = checked && metrics.isManifold;
  const label = metrics.validation === 'empty' ? 'EMPTY' : metrics.validation === 'inconclusive' ? 'INCONCLUSIVE' : metrics.validation === 'checking' ? 'CHECKING' : !checked ? 'NOT CHECKED' : passed ? 'EDGES CLOSED' : 'CHECK FAILED';
  return (
    <div style={{
      background: 'rgba(5, 7, 15, 0.75)',
      padding: '10px 12px',
      borderRadius: '8px',
      border: '1px solid rgba(255, 255, 255, 0.08)',
      fontSize: '11px',
      lineHeight: '1.6',
    }}>
      <div style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginBottom: '6px',
        borderBottom: '1px solid rgba(255, 255, 255, 0.06)',
        paddingBottom: '4px',
      }}>
        <span style={{ color: '#94A3B8', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
          Diagnostics
        </span>
        <span style={{
          fontSize: '9px',
          padding: '2px 6px',
          borderRadius: '4px',
          background: 'rgba(148, 163, 184, 0.1)',
          color: !checked ? '#94A3B8' : passed ? '#34D399' : '#F87171',
          border: '1px solid rgba(148, 163, 184, 0.3)',
        }}>
          {label}
        </span>
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', color: '#CBD5E1' }}>
        <span style={{ color: '#64748B' }}>Last compute:</span>
        <span style={{
          color: metrics.lastOpTimeMs > 30 ? '#FBBF24' : '#34D399',
          fontFamily: 'monospace',
          fontWeight: 600,
        }}>
          {metrics.lastOpTimeMs.toFixed(1)} ms
        </span>
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', color: '#CBD5E1' }}>
        <span style={{ color: '#64748B' }}>Triangles:</span>
        <span style={{ fontFamily: 'monospace' }}>
          {metrics.triangleCount.toLocaleString()}
        </span>
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', color: '#CBD5E1' }}>
        <span style={{ color: '#64748B' }}>Vertices:</span>
        <span style={{ fontFamily: 'monospace' }}>
          {metrics.vertexCount.toLocaleString()}
        </span>
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '2px' }}>
        <span style={{ color: '#64748B' }}>Edge check:</span>
        <span style={{
          color: !checked ? '#94A3B8' : passed ? '#34D399' : '#F87171',
          fontWeight: 600,
        }}>
          {label}
        </span>
      </div>

      <div style={{ color: '#94A3B8', fontSize: 10, marginTop: 6 }}>Edge checks do not certify self-intersections or every vertex connection.</div>
      {!!metrics.collapsedFacesCount && <div style={{ color: '#fbbf24', fontSize: 10 }}>Faces below the seam tolerance: {metrics.collapsedFacesCount}. Edge test is inconclusive.</div>}
      {checked && !metrics.isManifold && (
        <div style={{
          marginTop: '6px',
          paddingTop: '6px',
          borderTop: '1px dashed rgba(239, 68, 68, 0.2)',
          fontSize: '10px',
          color: '#F87171',
        }}>
          <div>Open boundary edges: {metrics.openEdgesCount ?? 0}</div>
          <div>Duplicate pinch edges: {metrics.duplicateEdgesCount ?? 0}</div>
        </div>
      )}
    </div>
  );
};
