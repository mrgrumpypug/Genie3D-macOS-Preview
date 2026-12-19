import { beginShutdown } from '../../appLifecycle';
import React, { useState, useEffect, useRef } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { motion } from 'framer-motion';
import { useDevStore } from '../../store/useDevStore';
import { useProjectStore } from '../../store/useProjectStore';
import { useEditMenu } from '../../store/useViewportEdits';
import { useProjectLibraryStore } from '../../store/useProjectLibraryStore';
import { TitleBarMenu, type MenuItem } from './TitleBarMenu';
import { AboutDialog } from './AboutDialog';
import { SidePanelIcon } from '../Shell/SidePanelIcon';
import { NavigationHistoryControls } from '../../features/documents/NavigationHistoryControls';
import { DocumentDockToggle } from '../../features/documents/DocumentDockToggle';
import { BrandMark } from '../BrandMark';
import { AppSettingsModal } from './AppSettingsModal';
import { FeedbackDialog } from '../../features/feedback/FeedbackDialog';
import { useGuidanceStore } from '../../features/guidance/useGuidanceStore';

export interface TitleBarProps {
  onStartNew: () => void;
  onOpenProject?: () => void;
  isIntro?: boolean;
  navigationOpen?: boolean;
  onToggleNavigation?: () => void;
  onHoverNavigationEnter?: () => void;
  onHoverNavigationLeave?: () => void;
}

export const TitleBar: React.FC<TitleBarProps> = ({
  onStartNew,
  onOpenProject,
  isIntro = false,
  navigationOpen = false,
  onToggleNavigation,
  onHoverNavigationEnter,
  onHoverNavigationLeave,
}) => {
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const editMenuItems = useEditMenu(openMenu === 'Edit');
  const closeMenu = React.useCallback(() => setOpenMenu(null), []);
  const [aboutOpen, setAboutOpen] = useState(false);
  const closeAbout = React.useCallback(() => setAboutOpen(false), []);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [isMaxHovered, setIsMaxHovered] = useState(false);

  const { isDevModalOpen, setDevModalOpen, showWireframe, setWireframe } = useDevStore();
  const {
    guidedUseEnabled,
    setGuidedUseEnabled,
    resetDismissedTips,
    setPreferencesOpen,
    setShowcaseOpen,
  } = useGuidanceStore();
  const {
    projectName,
    isDirty,
    isCustomName,
    projectFilePath,
    meshVersionsCount,
    activeConceptId,
    cutterProject,
    openHub,
    saveProject,
    setProjectName,
  } = useProjectStore();

  const [isEditing, setIsEditing] = useState(false);
  const [editingValue, setEditingValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const isNewThread =
    !projectFilePath &&
    !isCustomName &&
    (!projectName || projectName === 'Untitled project') &&
    !isDirty &&
    meshVersionsCount === 0 &&
    !activeConceptId;

  const handleStartEditing = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isNewThread) return;
    setEditingValue(projectName);
    setIsEditing(true);
  };

  useEffect(() => {
    if (isEditing) {
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [isEditing]);

  const handleCommitRename = async () => {
    if (!isEditing) return;
    setIsEditing(false);
    const cleaned = editingValue.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').slice(0, 60).replace(/[ .]+$/, '');
    if (!cleaned) {
      return;
    }
    if (cleaned === projectName) return;

    if (projectFilePath) {
      try {
        const libStore = useProjectLibraryStore.getState();
        const existing = libStore.projects.find(p => p.path.toLowerCase() === projectFilePath.toLowerCase()) || {
          id: projectFilePath.toLowerCase(),
          path: projectFilePath,
          name: projectName,
          modifiedAt: Date.now(),
          createdAt: Date.now(),
        };
        const updated = await libStore.renameProject(existing, cleaned);
        useProjectStore.setState({ projectFilePath: updated.path, projectName: updated.name, isCustomName: true });
        return;
      } catch (err) {
        console.warn('Failed to rename project on disk:', err);
      }
    }

    setProjectName(cleaned, true);
  };

  const handleCancelRename = () => {
    setIsEditing(false);
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      void handleCommitRename();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      handleCancelRename();
    }
  };

  // Listen to native Windows 11 snap layout overlay hover events
  useEffect(() => {
    if (!isTauri()) return;
    let unlistenEnter: (() => void) | undefined;
    let unlistenLeave: (() => void) | undefined;

    listen('tauri-snap://snap/mouseenter', () => {
      setIsMaxHovered(true);
    }).then(u => { unlistenEnter = u; }).catch(() => {});

    listen('tauri-snap://snap/mouseleave', () => {
      setIsMaxHovered(false);
    }).then(u => { unlistenLeave = u; }).catch(() => {});

    return () => {
      if (unlistenEnter) unlistenEnter();
      if (unlistenLeave) unlistenLeave();
    };
  }, []);

  // Keyboard shortcuts: Ctrl+S (Save), Ctrl+Shift+S (Save As), Ctrl+Shift+D (Dev Tools)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (e.shiftKey) {
          openHub('save_project_as');
          saveProject(true);
        } else {
          saveProject(false);
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        onOpenProject?.();
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        setDevModalOpen(!useDevStore.getState().isDevModalOpen);
      } else if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault();
        setSettingsOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [setDevModalOpen, saveProject, openHub, onOpenProject]);

  const handleDrag = (e: React.MouseEvent) => {
    if (e.button === 0) {
      try {
        getCurrentWindow().startDragging();
      } catch (err) {
        console.error('Drag error:', err);
      }
    }
  };

  const handleDoubleClick = () => {
    try {
      getCurrentWindow().toggleMaximize();
    } catch (err) {
      console.error('Toggle maximize error:', err);
    }
  };

  const handleMinimize = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      await getCurrentWindow().minimize();
    } catch (err) {
      console.error('Minimize error:', err);
    }
  };

  const handleMaximize = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      await getCurrentWindow().toggleMaximize();
    } catch (err) {
      console.error('Maximize error:', err);
    }
  };

  const handleClose = async (e?: React.MouseEvent) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }

    const doExit = async () => {
      beginShutdown();
      try {
        await invoke('exit_app');
      } catch (err) {
        console.warn('exit_app invoke error, closing window directly:', err);
        try {
          await getCurrentWindow().close();
        } catch (closeErr) {
          console.error('Close error:', closeErr);
        }
      }
    };

    await useProjectStore.getState().requestAction(undefined, doExit);
  };

  const fileMenuItems: MenuItem[] = [
    { label: 'Open Project…', shortcut: 'Ctrl+O', action: () => onOpenProject?.() },
    {
      label: 'New Project',
      shortcut: 'Ctrl+N',
      action: onStartNew,
    },
    {
      label: 'New Empty 3D Scene',
      action: () => window.dispatchEvent(new CustomEvent('genie:new-empty-scene')),
    },
    {
      label: 'Save Project',
      shortcut: 'Ctrl+S',
      action: () => saveProject(false),
    },
    {
      label: 'Save Project As...',
      shortcut: 'Ctrl+Shift+S',
      action: () => {
        openHub('save_project_as');
        saveProject(true);
      },
    },
    {
      label: 'Export 3D Model...',
      action: () => openHub('stl'),
    },
    {
      label: 'Send to Slicer...',
      action: () => openHub('send_to_slicer'),
    },
    ...(!cutterProject ? [{
      label: 'Send to 3D App...',
      action: () => openHub('send_fbx'),
    }] : []),
    {
      label: 'Settings…',
      shortcut: 'Ctrl+,',
      action: () => setSettingsOpen(true),
    },
    {
      label: 'Exit',
      shortcut: 'Alt+F4',
      action: () => handleClose(),
    },
  ];

  const viewMenuItems: MenuItem[] = [
    {
      label: 'Developer Tools',
      shortcut: 'Ctrl+Shift+D',
      action: () => setDevModalOpen(true),
      checked: isDevModalOpen,
    },
    {
      label: 'Display Wireframe',
      action: () => setWireframe(!showWireframe),
      checked: showWireframe,
    },
  ];

  const helpMenuItems: MenuItem[] = [
    { label: 'Guided Use', checked: guidedUseEnabled, action: () => setGuidedUseEnabled(!guidedUseEnabled) },
    { label: 'Try Interactive 3D Tutorial', action: () => window.dispatchEvent(new CustomEvent('genie:open-tutorial-model')) },
    { label: 'Restart Guided Tour', action: () => window.dispatchEvent(new CustomEvent('genie:restart-tour')) },
    { label: 'Guided Use Preferences…', action: () => setPreferencesOpen(true) },
    { label: 'Reset Dismissed Tips', action: resetDismissedTips },
    { label: 'Guidance Card Gallery', action: () => setShowcaseOpen(true) },
    { label: 'Feedback…', separatorBefore: true, action: () => setFeedbackOpen(true) },
    { label: 'About Genie3D…', action: () => setAboutOpen(true) },
  ];

  const menus = [
    { label: 'File', items: fileMenuItems },
    { label: 'Edit', items: editMenuItems },
    { label: 'View', items: viewMenuItems },
    { label: 'Help', items: helpMenuItems },
  ];

  return (
    <motion.div
      className="titlebar-container"
      initial={isIntro ? { borderBottomColor: 'rgba(255, 255, 255, 0)' } : {}}
      animate={{ borderBottomColor: 'var(--border)' }}
      transition={{ duration: 0.35, delay: isIntro ? 1.1 : 0 }}
      style={{
        background: 'var(--bg-smoked-glass)',
      }}
    >
      {/* A click dismissing a menu over the canvas must not start a stroke. */}
      {openMenu && <div aria-hidden="true" style={{ position: 'fixed', inset: '32px 0 0' }} />}
      <div style={{ display: 'flex', alignItems: 'center', height: '100%', zIndex: 10 }}>
        {/* Sidebar / Project Hub Toggle Button (Replaces static window icon) */}
        <motion.div
          initial={isIntro ? { opacity: 0, scale: 0.8 } : { opacity: 1, scale: 1 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.25, delay: isIntro ? 1.15 : 0 }}
          style={{ padding: '0 4px 0 8px', display: 'flex', alignItems: 'center', height: '100%' }}
        >
          <button
            type="button"
            onClick={onToggleNavigation}
            onMouseEnter={onHoverNavigationEnter}
            onMouseLeave={onHoverNavigationLeave}
            className={`titlebar-underlay-toggle ${navigationOpen ? 'active' : ''}`}
            aria-label={navigationOpen ? 'Close project hub (Ctrl+B)' : 'Open project hub (Ctrl+B)'}
            data-tooltip={navigationOpen ? 'Close project hub (Ctrl+B)' : 'Open project hub (Ctrl+B)'}
            title={navigationOpen ? 'Close project hub (Ctrl+B)' : 'Open project hub (Ctrl+B)'}
          >
            <SidePanelIcon isOpen={navigationOpen} size={17} />
          </button>
        </motion.div>

        <NavigationHistoryControls />

        {/* Menu Bar with left-to-right cascade */}
        <div style={{ display: 'flex', alignItems: 'center', height: '100%', fontSize: 13, color: 'var(--titlebar-fg)' }}>
          {menus.map(({ label, items }, index) => (
            <motion.div key={label} style={{ height: '100%' }}
              initial={isIntro ? { opacity: 0, x: -8 } : false}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.22, delay: isIntro ? 1.25 + index * 0.1 : 0, ease: 'easeOut' }}>
              <TitleBarMenu label={label} items={items} isOpen={openMenu === label}
                onToggle={() => setOpenMenu(current => current === label ? null : label)}
                onClose={closeMenu} />
            </motion.div>
          ))}
        </div>
      </div>

      {/* DRAG REGION - handles native drag and double-click maximize */}
      <div
        data-tauri-drag-region
        className="titlebar-drag-region"
        onMouseDown={handleDrag}
        onDoubleClick={handleDoubleClick}
      >
        <div
          className="titlebar-center-title"
          data-tauri-drag-region={isNewThread ? undefined : false}
          style={{
            WebkitAppRegion: isNewThread ? 'drag' : 'no-drag',
            pointerEvents: isNewThread ? 'none' : 'auto',
          } as React.CSSProperties}
          onMouseDown={(e) => {
            if (!isNewThread) e.stopPropagation();
          }}
          onDoubleClick={(e) => {
            if (!isNewThread) e.stopPropagation();
          }}
        >
          {isEditing && !isNewThread ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input
                ref={inputRef}
                type="text"
                className="titlebar-document-input"
                value={editingValue}
                placeholder={projectName}
                onChange={(e) => setEditingValue(e.target.value)}
                onKeyDown={handleInputKeyDown}
                onBlur={handleCommitRename}
                aria-label="Project name"
              />
              <span className="titlebar-app-name">– Genie3D Preview Alpha</span>
            </div>
          ) : isNewThread ? (
            <span className="titlebar-app-name" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--titlebar-fg)', fontWeight: 500 }}>
              <BrandMark variant="shaded" size={16} />
              <span>Genie3D Preview Alpha</span>
            </span>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <BrandMark variant="shaded" size={16} />
              <button
                type="button"
                className="titlebar-document-title"
                onClick={handleStartEditing}
                title="Rename project"
              >
                <span className="titlebar-document-name">{projectName}</span>
                <span className="titlebar-document-pencil" aria-hidden="true">
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
                  </svg>
                </span>
              </button>
              <span className="titlebar-app-name">– Genie3D Preview Alpha</span>
            </div>
          )}
        </div>
      </div>

      {/* Window Controls */}
      <motion.div
        initial={isIntro ? { opacity: 0, x: 10 } : { opacity: 1, x: 0 }}
        animate={{ opacity: 1, x: 0 }}
        transition={{ duration: 0.28, delay: isIntro ? 1.62 : 0, ease: 'easeOut' }}
        style={{ display: 'flex', alignItems: 'center', height: '100%', color: 'var(--titlebar-fg)', zIndex: 25, WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        <DocumentDockToggle />
        <div
          className="window-control"
          title="Minimize"
          onClick={handleMinimize}
          onMouseDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
          }}
        >
          <svg width="10" height="10" viewBox="0 0 10 10">
            <rect x="1" y="5" width="8" height="1" fill="currentColor" />
          </svg>
        </div>
        <div
          id="titlebar-maximize-btn"
          className={`window-control ${isMaxHovered ? 'is-hovered' : ''}`}
          title="Maximize"
          onClick={handleMaximize}
          onMouseEnter={() => setIsMaxHovered(true)}
          onMouseLeave={() => setIsMaxHovered(false)}
          onMouseDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
          }}
        >
          <svg width="10" height="10" viewBox="0 0 10 10">
            <rect x="1" y="1" width="8" height="8" fill="none" stroke="currentColor" strokeWidth="1" />
          </svg>
        </div>
        <div
          className="window-control close"
          title="Close"
          onClick={handleClose}
          onMouseDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
          }}
        >
          <svg width="10" height="10" viewBox="0 0 10 10">
            <path d="M1,1 L9,9 M9,1 L1,9" stroke="currentColor" strokeWidth="1" fill="none" />
          </svg>
        </div>
      </motion.div>
      <AppSettingsModal isOpen={settingsOpen} onClose={() => setSettingsOpen(false)} />
      {aboutOpen && <AboutDialog onClose={closeAbout} />}
      {feedbackOpen && <FeedbackDialog onClose={() => setFeedbackOpen(false)} />}
    </motion.div>
  );
};
