import React from 'react';
import { projectActions, SaveExportMenu } from './SaveExportMenu';
import { useProjectStore, type HubNav } from '../../store/useProjectStore';
import { SaveProjectPane } from './panes/SaveProjectPane';
import { ExportConfigPane } from './panes/ExportConfigPane';
import { ExportProgressPane } from './panes/ExportProgressPane';
import { ExportSuccessPane } from './panes/ExportSuccessPane';
import { SendToSlicerPane } from './panes/SendToSlicerPane';
import { SendFbxPane } from './panes/SendFbxPane';
import { SendToPrinterPane } from './panes/SendToPrinterPane';
import { useDevStore } from '../../store/useDevStore';

export const SaveExportHub: React.FC<{
  meshBlobSupplier?: () => Promise<Blob>;
}> = ({ meshBlobSupplier }) => {
  const experimentalTools = useDevStore(state => state.experimentalTools);
  const {
    isHubOpen,
    closeHub,
    hubNav,
    setHubNav,
    isExporting,
    exportResult,
    exportError,
    runExport,
    cancelExport,
    launchSlicerWithExport,
    saveProject,
  } = useProjectStore();

  const handleStartExport = async () => {
    await runExport(hubNav, meshBlobSupplier);
  };

  const handleLaunchSlicer = async () => {
    // Export the actual format supported by the selected slicer.
    const state = useProjectStore.getState();
    const slicer = state.slicers.find(item => item.id === state.selectedSlicerId);
    if (!slicer?.installed || !slicer.path || state.isExporting) return;
    await runExport(slicer.preferred_format, meshBlobSupplier, state.slicerUnits);
    if (!useProjectStore.getState().exportResult) return;
    // 2. Launch external slicer
    await launchSlicerWithExport();
  };

  if (!isHubOpen) return null;

  const is3DExportNav = ['glb', 'stl', 'obj', '3mf', 'fbx', 'ply'].includes(hubNav);
  const isCreative = hubNav === 'send_fbx' || hubNav === 'send_saved_fbx';

  return (
    <SaveExportMenu<Exclude<HubNav, 'send_saved_fbx'>>
      active={hubNav === 'send_saved_fbx' ? 'send_fbx' : hubNav}
      save={projectActions}
      files={['glb', 'stl', 'obj', '3mf', 'fbx', 'ply']}
      send={experimentalTools ? ['send_to_slicer', 'send_fbx', 'send_to_printer'] : ['send_to_slicer', 'send_fbx']}
      onClose={closeHub}
      onSelect={id => {
        setHubNav(id);
        if (id === 'save_project_as') void saveProject(true);
      }}
    >
      {exportError && !isCreative && <div role="alert" style={{ position: 'absolute', top: 8, left: 16, right: 16, zIndex: 10, padding: 12, borderRadius: 8, background: '#38171e', color: '#fca5a5', border: '1px solid #7f3345' }}>{exportError}</div>}
      {hubNav === 'save_project' || hubNav === 'save_project_as' ? (
        <SaveProjectPane onClose={closeHub} />
      ) : is3DExportNav ? (
        exportResult?.format.toLowerCase() === hubNav ? (
          <ExportSuccessPane onDone={closeHub} />
        ) : isExporting ? (
          <ExportProgressPane format={hubNav} onCancel={cancelExport} />
        ) : (
          <ExportConfigPane format={hubNav} onClose={closeHub} onStartExport={handleStartExport} />
        )
      ) : isCreative ? (
        <SendFbxPane key={hubNav} meshBlobSupplier={meshBlobSupplier} saved={hubNav === 'send_saved_fbx' ? exportResult : null} />
      ) : hubNav === 'send_to_slicer' ? (
        <SendToSlicerPane onClose={closeHub} onLaunchSlicer={handleLaunchSlicer} />
      ) : hubNav === 'send_to_printer' ? (
        <SendToPrinterPane onClose={closeHub} />
      ) : null}
    </SaveExportMenu>
  );
};
