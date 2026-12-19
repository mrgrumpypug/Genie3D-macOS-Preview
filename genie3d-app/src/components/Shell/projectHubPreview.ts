import type { ProjectStoreState } from '../../store/useProjectStore';
import type { ProjectWorkspace } from '../../features/projects/projectSessions';
import type { ProjectItem } from '../../store/useProjectLibraryStore';
import type { BatchGroup, BatchItem } from '../../features/batch/batchApi';

export interface LiveProjectPreviewSource {
  url?: string;
  blob?: Blob;
}

export interface SidebarBatchGroup extends BatchGroup {
  directory?: string;
}

export interface OpenGroupItemDetail {
  groupId: string;
  itemId: string;
  projectPath?: string;
  status: string;
  phase?: string;
}

export function resolveLiveProjectPreview(
  document: Pick<
    ProjectStoreState,
    'activeConceptId' | 'conceptIterations' | 'activeMeshId' | 'meshVersions' | 'sourceAsset' | 'multiFiles' | 'cutterProject'
  >,
  workspace?: Pick<ProjectWorkspace, 'cutoutUrl' | 'imageUrl' | 'imageFile' | 'multiFiles'>,
): LiveProjectPreviewSource {
  if (document.cutterProject) {
    const { images } = document.cutterProject;
    const cutterBlob = images.drawing?.blob || images.image?.blob || images.original?.blob;
    if (cutterBlob) return { blob: cutterBlob };
  }
  if (workspace?.cutoutUrl) return { url: workspace.cutoutUrl };

  const activeConcept = document.conceptIterations.find(c => c.id === document.activeConceptId && (c.url || c.blob))
    || [...document.conceptIterations].reverse().find(c => c.url || c.blob);
  if (activeConcept?.url || activeConcept?.blob) {
    return { url: activeConcept.url, blob: activeConcept.blob };
  }

  const activeMesh = document.meshVersions.find(m => m.id === document.activeMeshId && m.previewUrl)
    || [...document.meshVersions].reverse().find(m => m.previewUrl);
  if (activeMesh?.previewUrl) return { url: activeMesh.previewUrl };

  if (workspace?.imageUrl) return { url: workspace.imageUrl };
  if (document.sourceAsset?.url || document.sourceAsset?.file || document.sourceAsset?.blob) {
    return { url: document.sourceAsset.url, blob: document.sourceAsset.file || document.sourceAsset.blob };
  }
  const fallbackFile = workspace?.imageFile || document.multiFiles?.[0] || workspace?.multiFiles?.[0];
  if (fallbackFile) return { blob: fallbackFile };
  return {};
}

export function resolveGroupId(
  project: Pick<ProjectItem, 'path' | 'kind' | 'groupId' | 'group_id'>,
): string | null {
  if (project.groupId) return project.groupId;
  if (project.group_id) return project.group_id;
  const match = /[\\/]Groups[\\/]([^\\/]+)[\\/]group\.genie3d-group\.json$/i.exec(project.path);
  return match?.[1] ?? null;
}

export function resolveGroupItemCount(
  project: Pick<ProjectItem, 'itemCount' | 'item_count'>,
  loadedGroup?: Pick<SidebarBatchGroup, 'total' | 'items'> | null,
): number | null {
  if (typeof loadedGroup?.total === 'number') return loadedGroup.total;
  if (Array.isArray(loadedGroup?.items)) return loadedGroup.items.length;
  if (typeof project.itemCount === 'number') return project.itemCount;
  if (typeof project.item_count === 'number') return project.item_count;
  return null;
}

export function resolveGroupChildProjectPath(
  group: Pick<SidebarBatchGroup, 'path' | 'directory'> | undefined,
  item: Pick<BatchItem, 'result'>,
): string | undefined {
  if (!group || !item.result?.project) return undefined;
  const baseDir = (group.directory || group.path.replace(/[\\/][^\\/]+$/, '')).replace(/[\\/]+$/, '');
  return `${baseDir}/${item.result.project}`;
}

export function groupItemPreviewUrl(
  groupId: string,
  item: Pick<BatchItem, 'id' | 'attempt' | 'status' | 'stage' | 'phase'>,
): string {
  const revision = `${item.attempt}-${item.status}-${item.phase || ''}-${item.stage || ''}`;
  return `http://127.0.0.1:8765/batches/${encodeURIComponent(groupId)}/items/${encodeURIComponent(item.id)}/preview?v=${encodeURIComponent(revision)}`;
}

export function groupItemHasPreview(
  item: Pick<BatchItem, 'status' | 'stage' | 'phase' | 'progress' | 'result'>,
): boolean {
  if (item.result?.preview || item.result?.concept) return true;
  const status = (item.status || '').toUpperCase();
  if (status === 'SUCCEEDED' || status === 'CONCEPT_READY') return true;
  if (item.phase === 'mesh') return true;
  if (status === 'RUNNING' && (item.progress >= 0.1 || /concept image ready|isolat|mesh|saving|hunyuan/i.test(item.stage || ''))) {
    return true;
  }
  return false;
}

export function isGroupActiveStatus(status?: string): boolean {
  return ['RUNNING', 'WAITING', 'PAUSING', 'CANCELLING'].includes((status || '').toUpperCase());
}

export function formatGroupChildLabel(item: Pick<BatchItem, 'name'>, index: number): string {
  const clean = (item.name || '').replace(/\.genie3d$/i, '').replace(/_/g, ' ').trim();
  return clean || `Item ${index + 1}`;
}

export function normalizePathForCompare(path?: string | null): string {
  return (path || '').replace(/\\/g, '/').toLowerCase();
}
