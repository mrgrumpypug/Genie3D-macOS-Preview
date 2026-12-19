import React from 'react';
import { useProjectStore } from '../../../store/useProjectStore';

export const SaveProjectPane: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const {
    projectName,
    projectPath,
    setProjectName,
    browseProjectFolder,
    sourceAsset,
    conceptIterations,
    meshVersions,
    sculptEditsCount,
    sculptHistoryBytes,
    includeSourcePrompt,
    includeConceptIterations,
    includeMeshVersions,
    includeSculptHistory,
    setHistoryToggle,
    collisionWarning,
    isSaving,
    saveProject,
  } = useProjectStore();

  const conceptsCount = conceptIterations.length;
  const meshesCount = meshVersions.length;

  // Deterministic and heuristic sizing
  const estimatedSizeMb = React.useMemo(() => {
    let totalBytes = 50 * 1024; // ~50KB base metadata & container manifest

    // 1. Source image & prompt
    if (includeSourcePrompt && (sourceAsset || projectName)) {
      const sourceBytes = sourceAsset?.byteSize || sourceAsset?.file?.size || sourceAsset?.blob?.size || (sourceAsset ? 1.5 * 1024 * 1024 : 0);
      totalBytes += Math.round(sourceBytes * 0.95);
    }

    // 2. Concept iterations
    if (includeConceptIterations && conceptsCount > 0) {
      const conceptsBytes = conceptIterations.reduce((sum, c) => sum + (c.byteSize || c.blob?.size || 1.2 * 1024 * 1024), 0);
      totalBytes += Math.round(conceptsBytes * 0.95);
    }

    // 3. Mesh versions
    if (includeMeshVersions && meshesCount > 0) {
      const meshesBytes = meshVersions.reduce((sum, m) => sum + (m.byteSize || m.blob?.size || 12 * 1024 * 1024), 0);
      totalBytes += Math.round(meshesBytes * 0.85);
    }

    // 4. Sculpt history
    if (includeSculptHistory && (sculptEditsCount > 0 || sculptHistoryBytes > 0)) {
      const sculptBytes = sculptHistoryBytes > 0 ? sculptHistoryBytes : sculptEditsCount * 150 * 1024;
      totalBytes += Math.round(sculptBytes * 0.35);
    }

    const mb = totalBytes / (1024 * 1024);
    return mb < 0.1 ? '< 0.1' : mb.toFixed(1);
  }, [
    includeSourcePrompt,
    includeConceptIterations,
    includeMeshVersions,
    includeSculptHistory,
    sourceAsset,
    conceptIterations,
    conceptsCount,
    meshVersions,
    meshesCount,
    sculptEditsCount,
    sculptHistoryBytes,
    projectName,
  ]);

  const handleSave = async () => {
    const success = await saveProject(false);
    if (success) {
      onClose();
    }
  };

  return (
    <div className="save-export-form">
      <header>
        <h2>Save Project</h2>
        <p>Keep every generation step, concept iteration, mesh version, and sculpt edit so you can continue later.</p>
      </header>

      {/* Inputs Form */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {/* Filename */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 20 }}>
          <label style={{ width: 110, fontSize: 13, color: '#94A3B8', fontWeight: 500, flexShrink: 0 }}>
            Filename
          </label>
          <div style={{ flex: 1, minWidth: 0 }}>
            <input
              type="text"
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
              placeholder="Project Name"
              style={{
                width: '100%',
                padding: '9px 14px',
                borderRadius: 8,
                background: 'rgba(15, 23, 42, 0.65)',
                border: '1px solid rgba(51, 65, 85, 0.8)',
                color: '#F8FAFC',
                fontSize: 13,
                outline: 'none',
                transition: 'border-color 0.2s',
              }}
              onFocus={(e) => (e.currentTarget.style.borderColor = '#3B82F6')}
              onBlur={(e) => (e.currentTarget.style.borderColor = 'rgba(51, 65, 85, 0.8)')}
            />
          </div>
        </div>

        {/* Path with Browse button */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 20 }}>
          <label style={{ width: 110, fontSize: 13, color: '#94A3B8', fontWeight: 500, flexShrink: 0 }}>
            Path
          </label>
          <div
            onClick={browseProjectFolder}
            style={{
              flex: 1,
              minWidth: 0,
              gap: 8,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '8px 14px',
              borderRadius: 8,
              background: 'rgba(15, 23, 42, 0.65)',
              border: '1px solid rgba(51, 65, 85, 0.8)',
              color: '#CBD5E1',
              fontSize: 13,
              cursor: 'pointer',
              userSelect: 'none',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, whiteSpace: 'nowrap' }}>
              <svg style={{ flexShrink: 0 }} width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#60A5FA" strokeWidth="2">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
              </svg>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }} title={projectPath}>{projectPath}</span>
            </div>
            <button
              type="button"
              aria-label="Browse Folder"
              data-tooltip="Browse Folder"
              data-tooltip-align="right"
              style={{
                background: 'transparent',
                border: 'none',
                color: '#94A3B8',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                padding: '2px 4px',
              }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-6l-2-2H5a2 2 0 0 0-2 2z" />
              </svg>
            </button>
          </div>
        </div>
      </div>

      {/* INCLUDE IN PROJECT FILE Section */}
      <div>
        <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.8px', color: '#94A3B8', textTransform: 'uppercase', marginBottom: 4 }}>
          Include In Project File
        </div>
        <p style={{ fontSize: 12, color: '#64748B', margin: '0 0 14px 0' }}>
          Choose what to save with this project.
        </p>

        <div className="save-project-options">
          {/* Option 1: Source & prompt */}
          <label style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={includeSourcePrompt}
              onChange={(e) => setHistoryToggle('source', e.target.checked)}
              style={{ width: 16, height: 16, accentColor: '#3B82F6', cursor: 'pointer' }}
            />
            <span style={{ fontSize: 13, fontWeight: 500, color: '#F1F5F9' }}>
              Source & prompt
            </span>
            <span style={{ fontSize: 12, color: '#64748B' }}>
              {sourceAsset ? 'Original source image and settings' : 'Current prompt and scene parameters'}
            </span>
          </label>

          {/* Option 2: Concept iterations */}
          <label
            style={{
              cursor: conceptsCount > 0 ? 'pointer' : 'default',
              opacity: conceptsCount > 0 ? 1 : 0.55,
            }}
          >
            <input
              type="checkbox"
              disabled={conceptsCount === 0}
              checked={conceptsCount > 0 && includeConceptIterations}
              onChange={(e) => setHistoryToggle('concepts', e.target.checked)}
              style={{ width: 16, height: 16, accentColor: '#3B82F6', cursor: conceptsCount > 0 ? 'pointer' : 'default' }}
            />
            <span style={{ fontSize: 13, fontWeight: 500, color: '#F1F5F9' }}>
              {conceptsCount === 0
                ? '0 concept iterations'
                : conceptsCount === 1
                ? '1 concept iteration'
                : `${conceptsCount} concept iterations`}
            </span>
            <span style={{ fontSize: 12, color: '#64748B' }}>
              {conceptsCount === 0
                ? 'No concept iterations generated'
                : conceptsCount === 1
                ? 'Generated concept variation'
                : 'All generated concept variations'}
            </span>
          </label>

          {/* Option 3: Mesh versions */}
          <label
            style={{
              cursor: meshesCount > 0 ? 'pointer' : 'default',
              opacity: meshesCount > 0 ? 1 : 0.55,
            }}
          >
            <input
              type="checkbox"
              disabled={meshesCount === 0}
              checked={meshesCount > 0 && includeMeshVersions}
              onChange={(e) => setHistoryToggle('meshes', e.target.checked)}
              style={{ width: 16, height: 16, accentColor: '#3B82F6', cursor: meshesCount > 0 ? 'pointer' : 'default' }}
            />
            <span style={{ fontSize: 13, fontWeight: 500, color: '#F1F5F9' }}>
              {meshesCount === 0
                ? '0 mesh versions'
                : meshesCount === 1
                ? '1 mesh version'
                : `${meshesCount} mesh versions`}
            </span>
            <span style={{ fontSize: 12, color: '#64748B' }}>
              {meshesCount === 0
                ? 'No 3D mesh generated yet'
                : meshesCount === 1
                ? 'Active synthesized 3D mesh'
                : 'Mesh revisions and refinements'}
            </span>
          </label>

          {/* Option 4: Sculpt history */}
          <label
            style={{
              cursor: sculptEditsCount > 0 ? 'pointer' : 'default',
              opacity: sculptEditsCount > 0 ? 1 : 0.55,
            }}
          >
            <input
              type="checkbox"
              disabled={sculptEditsCount === 0}
              checked={sculptEditsCount > 0 && includeSculptHistory}
              onChange={(e) => setHistoryToggle('sculpt', e.target.checked)}
              style={{ width: 16, height: 16, accentColor: '#3B82F6', cursor: sculptEditsCount > 0 ? 'pointer' : 'default' }}
            />
            <span style={{ fontSize: 13, fontWeight: 500, color: '#F1F5F9' }}>
              {sculptEditsCount === 0
                ? 'Sculpt history (none)'
                : sculptEditsCount === 1
                ? 'Sculpt history (1 edit)'
                : `Sculpt history (${sculptEditsCount} edits)`}
            </span>
            <span style={{ fontSize: 12, color: '#64748B' }}>
              {sculptEditsCount === 0
                ? 'No sculpting edits recorded'
                : 'Full sculpting timeline and edit history'}
            </span>
          </label>
        </div>
      </div>

      {/* Estimated size callout */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '12px 18px',
          background: 'rgba(15, 23, 42, 0.5)',
          borderRadius: 10,
          border: '1px solid rgba(51, 65, 85, 0.4)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div
            style={{
              width: 28,
              height: 28,
              borderRadius: 7,
              background: 'rgba(59, 130, 246, 0.12)',
              border: '1px solid rgba(59, 130, 246, 0.25)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#60A5FA',
            }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <ellipse cx="12" cy="5" rx="9" ry="3" />
              <path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3" />
              <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
            </svg>
          </div>
          <span style={{ fontSize: 13, color: '#94A3B8', fontWeight: 500 }}>Estimated size</span>
        </div>
        <div
          style={{
            fontSize: 13,
            fontWeight: 700,
            color: '#60A5FA',
            background: 'rgba(37, 99, 235, 0.12)',
            padding: '4px 12px',
            borderRadius: 6,
            border: '1px solid rgba(59, 130, 246, 0.28)',
            letterSpacing: '0.2px',
          }}
        >
          {estimatedSizeMb} MB
        </div>
      </div>

      {/* Collision warning if applicable */}
      {collisionWarning && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '12px 18px',
            background: 'rgba(245, 158, 11, 0.08)',
            borderRadius: 10,
            border: '1px solid rgba(245, 158, 11, 0.3)',
            flexWrap: 'wrap',
            overflowWrap: 'anywhere',
          }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#F59E0B" strokeWidth="2">
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <span style={{ fontSize: 13, fontWeight: 600, color: '#F59E0B' }}>Name already exists</span>
          <span style={{ fontSize: 13, color: '#FCD34D' }}>{collisionWarning.split('Will save as')[1] ? `Will save as ${collisionWarning.split('Will save as')[1]}` : collisionWarning}</span>
        </div>
      )}

      <footer>
        <button
          type="button"
          onClick={onClose}
          style={{
            padding: '10px 22px',
            borderRadius: 9,
            background: 'rgba(30, 41, 59, 0.6)',
            border: '1px solid rgba(51, 65, 85, 0.8)',
            color: '#CBD5E1',
            fontSize: 13,
            fontWeight: 500,
            cursor: 'pointer',
            transition: 'all 0.2s',
          }}
          onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(51, 65, 85, 0.7)')}
          onMouseLeave={(e) => (e.currentTarget.style.background = 'rgba(30, 41, 59, 0.6)')}
        >
          Cancel
        </button>

        <button
          type="button"
          disabled={isSaving}
          onClick={handleSave}
          style={{
            padding: '10px 28px',
            borderRadius: 9,
            background: 'linear-gradient(135deg, #2563EB 0%, #4F46E5 100%)',
            border: 'none',
            color: '#FFFFFF',
            fontSize: 13,
            fontWeight: 600,
            cursor: isSaving ? 'wait' : 'pointer',
            boxShadow: '0 4px 16px rgba(37, 99, 235, 0.45)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            transition: 'all 0.2s',
          }}
          onMouseEnter={(e) => {
            if (!isSaving) e.currentTarget.style.boxShadow = '0 6px 22px rgba(37, 99, 235, 0.65)';
          }}
          onMouseLeave={(e) => {
            if (!isSaving) e.currentTarget.style.boxShadow = '0 4px 16px rgba(37, 99, 235, 0.45)';
          }}
        >
          {isSaving ? (
            <>
              <div style={{ width: 14, height: 14, border: '2px solid rgba(255,255,255,0.3)', borderTopColor: '#fff', borderRadius: '50%', animation: 'spin 1s linear infinite' }} />
              <span>Saving...</span>
            </>
          ) : (
            'Save Project'
          )}
        </button>
      </footer>
    </div>
  );
};
