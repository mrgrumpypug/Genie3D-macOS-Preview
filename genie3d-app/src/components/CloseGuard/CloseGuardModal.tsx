import React from 'react';
import { motion } from 'framer-motion';
import { useProjectStore } from '../../store/useProjectStore';
import './CloseGuard.css';

export const CloseGuardModal: React.FC = () => {
  const {
    isCloseGuardOpen,
    closeGuardReason,
    closeGuardMode,
    closeCloseGuard,
    pendingCloseAction,
    saveProject,
    projectName,
    isSaving,
    saveError,
  } = useProjectStore();

  if (!isCloseGuardOpen) return null;

  const handleSaveAndClose = async () => {
    const success = await saveProject(false);
    if (success && useProjectStore.getState().isDirty) {
      useProjectStore.setState({ saveError: 'New changes were made while saving. Save again before closing.' });
      return;
    }
    if (success && !useProjectStore.getState().isDirty) {
      const action = pendingCloseAction;
      closeCloseGuard(true);
      if (action) action();
    }
  };

  const handleDontSave = () => {
    const action = pendingCloseAction;
    closeCloseGuard(true);
    if (action) action();
  };

  return (
    <div className="close-guard-overlay">
      {/* Backdrop */}
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        onClick={() => { if (!isSaving) closeCloseGuard(); }}
        className="close-guard-backdrop"
      />

      {/* Modal Dialog */}
      <motion.div
        initial={{ opacity: 0, scale: 0.94, y: 10 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.94, y: 10 }}
        transition={{ duration: 0.2 }}
        className="close-guard-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="close-guard-title"
        aria-describedby="close-guard-description"
      >
        <div className="close-guard-heading">
          <div className="close-guard-warning" aria-hidden="true">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
              <path d="M12 9v4" />
              <circle cx="12" cy="17" r=".9" fill="currentColor" stroke="none" />
            </svg>
          </div>
          <div>
            <h3 id="close-guard-title" style={{ margin: 0, fontSize: 17, fontWeight: 700, color: '#F8FAFC' }}>
              {closeGuardMode === 'stop-work' ? 'Stop generation and close?' : 'Save changes before closing?'}
            </h3>
            <p id="close-guard-description" style={{ margin: '6px 0 0 0', fontSize: 13, color: '#94A3B8', lineHeight: 1.5 }}>
              {closeGuardReason || `You have unsaved changes in "${projectName}".`}
            </p>
          </div>
        </div>

        {/* Buttons */}
        {saveError && <p role="alert" style={{ color: '#ffb4b4' }}>{saveError}</p>}
        <div className="close-guard-actions">
          <button
            type="button"
            disabled={isSaving}
            onClick={() => closeCloseGuard()}
            className="close-guard-cancel"
          >
            {closeGuardMode === 'stop-work' ? 'Keep app open' : 'Cancel'}
          </button>

          <button
            type="button"
            onClick={handleDontSave}
            disabled={isSaving}
            className="close-guard-discard"
          >
            {closeGuardMode === 'stop-work' ? 'Close and stop' : "Don't Save"}
          </button>

          {closeGuardMode !== 'stop-work' && <button
            type="button"
            onClick={handleSaveAndClose}
            disabled={isSaving}
            className="close-guard-save"
          >
            Save & Close
          </button>}
        </div>
      </motion.div>
    </div>
  );
};
