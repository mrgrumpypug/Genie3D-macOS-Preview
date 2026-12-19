import { createProjectStore, useProjectStore } from '../../store/useProjectStore';

export const printerRoutes = [
  { id: 'bambu_studio', label: 'Bambu Lab', format: '3mf' },
  { id: 'creality_print', label: 'Creality', format: 'stl' },
  { id: 'orca_slicer', label: 'Other', format: '3mf' },
  { id: 'prusa_slicer', label: 'Other', format: '3mf' },
] as const;

export type PrinterRoute = typeof printerRoutes[number];

// Keep print copies, format, destination and launch results separate from Save As.
export async function preparePrinterCopy(route: PrinterRoute, signal: AbortSignal) {
  const source = useProjectStore.getState();
  const slicer = source.slicers.find(item => item.id === route.id);
  if (!slicer?.installed || !slicer.path) throw new Error('Locate the selected slicer first.');
  if (source.isExporting) throw new Error('Wait for the current export to finish.');
  if (signal.aborted) return;
  const job = createProjectStore();
  job.setState({
    activeMeshId: source.activeMeshId, meshVersions: source.meshVersions,
    activeMeshBlobSupplier: source.activeMeshBlobSupplier,
    slicers: [slicer], selectedSlicerId: route.id,
    exportLocation: source.exportLocation,
    exportFilename: `Genie-print-${crypto.randomUUID()}.${route.format}`,
    repairMesh: source.repairMesh, applyTransforms: true, autoLevelMesh: true,
  });
  const cancel = job.getState().cancelExport;
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await job.getState().runExport(route.format, undefined, 'mm');
  } finally {
    signal.removeEventListener('abort', cancel);
  }
  if (signal.aborted) return;
  const now = useProjectStore.getState();
  if (source.documentSessionId !== now.documentSessionId || source.activeMeshId !== now.activeMeshId
    || source.currentRevision !== now.currentRevision) throw new Error('The active model changed. Prepare it again.');
  const { exportError, exportResult, launchSlicerWithExport } = job.getState();
  if (!exportResult?.path || exportError) throw new Error(exportError || 'No print copy was written.');
  await launchSlicerWithExport();
  const failure = job.getState().exportError;
  if (failure) throw new Error(failure);
  return exportResult.path;
}
