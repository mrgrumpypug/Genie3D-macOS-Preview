import React from 'react';
import { useProjectStore } from '../../../store/useProjectStore';
import { getSlicerBranding } from '../slicerBranding';

interface ExportSuccessPaneProps {
  onDone: () => void;
}

export const ExportSuccessPane: React.FC<ExportSuccessPaneProps> = ({ onDone }) => {
  const {
    exportResult,
    openExportedFolder,
    setHubNav,
    launchSlicerWithExport,
    selectedSlicerId,
    slicers,
  } = useProjectStore();

  const slicer = slicers.find((s) => s.id === selectedSlicerId) || slicers[0];
  const slicerBranding = slicer ? getSlicerBranding(slicer.id) : null;
  const formatName = exportResult?.format || 'STL';

  return (
    <div className="save-export-form">
      {/* Glowing Checkmark Orb & Sparkles */}
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', position: 'relative' }}>
        {/* Background glow */}
        <div
          style={{
            position: 'absolute',
            width: 120,
            height: 120,
            borderRadius: '50%',
            background: 'radial-gradient(circle, rgba(59, 130, 246, 0.4) 0%, rgba(99, 102, 241, 0) 70%)',
            filter: 'blur(20px)',
            pointerEvents: 'none',
          }}
        />

        {/* Outer ambient decorative dots */}
        <div style={{ position: 'relative', width: 72, height: 72, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div
            style={{
              width: 64,
              height: 64,
              borderRadius: '50%',
              background: 'linear-gradient(135deg, #3B82F6 0%, #2563EB 100%)',
              border: '2px solid rgba(255, 255, 255, 0.25)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              boxShadow: '0 0 28px rgba(59, 130, 246, 0.75)',
            }}
          >
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          </div>

          {/* Sparkle particles */}
          <div style={{ position: 'absolute', top: -2, right: -6, width: 4, height: 4, borderRadius: '50%', background: '#60A5FA', boxShadow: '0 0 8px #60A5FA' }} />
          <div style={{ position: 'absolute', bottom: 4, left: -8, width: 5, height: 5, borderRadius: '50%', background: '#93C5FD', boxShadow: '0 0 8px #93C5FD' }} />
          <div style={{ position: 'absolute', top: 12, left: -14, width: 3, height: 3, borderRadius: '50%', background: '#38BDF8' }} />
          <div style={{ position: 'absolute', bottom: 10, right: -12, width: 3, height: 3, borderRadius: '50%', background: '#818CF8' }} />
        </div>

        <h2 style={{ fontSize: 24, fontWeight: 700, color: '#F8FAFC', margin: '18px 0 4px 0', letterSpacing: '-0.3px', textAlign: 'center' }}>
          {formatName} exported successfully
        </h2>
        <p style={{ fontSize: 13, color: '#94A3B8', margin: 0, textAlign: 'center' }}>
          Your 3D model has been exported and is ready to use.
        </p>
      </div>

      {/* Details Card */}
      <div
        style={{
          background: 'rgba(15, 23, 42, 0.65)',
          borderRadius: 14,
          border: '1px solid rgba(51, 65, 85, 0.6)',
          padding: '20px 22px',
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
        }}
      >
        {/* Top File Title Row with Completed Badge */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ minWidth: 0 }}>
            <div title={exportResult?.filename} style={{ fontSize: 15, fontWeight: 600, color: '#F8FAFC', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {exportResult?.filename || 'export.stl'}
            </div>
            <div style={{ fontSize: 12, color: '#64748B', marginTop: 2 }}>{formatName} File</div>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '4px 10px',
              borderRadius: 20,
              background: 'rgba(16, 185, 129, 0.12)',
              border: '1px solid rgba(16, 185, 129, 0.4)',
              color: '#34D399',
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
              <polyline points="20 6 9 17 4 12" />
            </svg>
            <span>Completed</span>
          </div>
        </div>

        {/* Saved to row */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, paddingTop: 4 }}>
          <span style={{ fontSize: 12, color: '#64748B', width: 60 }}>Saved to</span>
          <div
            onClick={openExportedFolder}
            style={{
              flex: 1,
              minWidth: 0,
              gap: 8,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '7px 12px',
              borderRadius: 8,
              background: 'rgba(10, 15, 30, 0.7)',
              border: '1px solid rgba(51, 65, 85, 0.5)',
              fontSize: 12,
              color: '#CBD5E1',
              cursor: 'pointer',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, whiteSpace: 'nowrap' }}>
              <svg style={{ flexShrink: 0 }} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#60A5FA" strokeWidth="2">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
              </svg>
              <span title={exportResult?.path} style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{exportResult?.path || 'C:\\Users\\You\\Projects\\Genie 3D'}</span>
            </div>
            <svg style={{ flexShrink: 0 }} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#94A3B8" strokeWidth="2">
              <path d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-6l-2-2H5a2 2 0 0 0-2 2z" />
            </svg>
          </div>
        </div>

        {/* File size & Export time metric boxes */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, paddingTop: 6 }}>
          {/* File Size Box */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 14px', borderRadius: 10, background: 'rgba(10, 15, 30, 0.5)', border: '1px solid rgba(51, 65, 85, 0.4)' }}>
            <div style={{ color: '#60A5FA' }}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
              </svg>
            </div>
            <div>
              <div style={{ fontSize: 11, color: '#64748B' }}>File size</div>
              <div style={{ fontSize: 15, fontWeight: 700, color: '#F8FAFC' }}>
                {exportResult?.sizeMb || 24.8} MB
              </div>
            </div>
          </div>

          {/* Export Time Box */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 14px', borderRadius: 10, background: 'rgba(10, 15, 30, 0.5)', border: '1px solid rgba(51, 65, 85, 0.4)' }}>
            <div style={{ color: '#60A5FA' }}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
              </svg>
            </div>
            <div>
              <div style={{ fontSize: 11, color: '#64748B' }}>Export time</div>
              <div style={{ fontSize: 15, fontWeight: 700, color: '#F8FAFC' }}>
                {exportResult?.durationSec || 12.4} seconds
              </div>
            </div>
          </div>
        </div>
      </div>

      <footer style={{ justifyContent: 'space-between' }}>
        <button
          type="button"
          onClick={openExportedFolder}
          style={{
            padding: '10px 18px',
            borderRadius: 9,
            background: 'rgba(30, 41, 59, 0.6)',
            border: '1px solid rgba(51, 65, 85, 0.8)',
            color: '#CBD5E1',
            fontSize: 13,
            fontWeight: 500,
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}
          onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(51, 65, 85, 0.7)')}
          onMouseLeave={(e) => (e.currentTarget.style.background = 'rgba(30, 41, 59, 0.6)')}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
          <span>Open Folder</span>
        </button>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
          {formatName.toLowerCase() === 'fbx' && (
            <button type="button" className="creative-send" onClick={() => setHubNav('send_saved_fbx')}>
              Send to 3D App
            </button>
          )}
          {slicer?.installed && ['stl', '3mf', 'obj'].includes((exportResult?.format || '').toLowerCase()) && slicerBranding && (
            <button
              type="button"
              onClick={launchSlicerWithExport}
              style={{
                padding: '10px 18px',
                borderRadius: 9,
                background: `${slicerBranding.brandColor}18`,
                border: `1px solid ${slicerBranding.brandColor}66`,
                color: '#FFFFFF',
                fontSize: 13,
                fontWeight: 600,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                boxShadow: `0 2px 12px ${slicerBranding.brandColor}25`,
                transition: 'all 0.2s ease',
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = `${slicerBranding.brandColor}2D`;
                e.currentTarget.style.borderColor = slicerBranding.brandColor;
                e.currentTarget.style.boxShadow = `0 4px 16px ${slicerBranding.brandColor}40`;
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = `${slicerBranding.brandColor}18`;
                e.currentTarget.style.borderColor = `${slicerBranding.brandColor}66`;
                e.currentTarget.style.boxShadow = `0 2px 12px ${slicerBranding.brandColor}25`;
              }}
            >
              {slicerBranding.renderLogo(18)}
              <span>Open in {slicer.name}</span>
            </button>
          )}

          <button
            type="button"
            onClick={onDone}
            style={{
              padding: '10px 28px',
              borderRadius: 9,
              background: 'linear-gradient(135deg, #2563EB 0%, #4F46E5 100%)',
              border: 'none',
              color: '#FFFFFF',
              fontSize: 13,
              fontWeight: 600,
              cursor: 'pointer',
              boxShadow: '0 4px 16px rgba(37, 99, 235, 0.45)',
            }}
          >
            Done
          </button>
        </div>
      </footer>
    </div>
  );
};
