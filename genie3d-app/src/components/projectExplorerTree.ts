import type { ProjectStoreState } from '../store/useProjectStore';
import type { ExplorerTarget } from '../store/useProjectExplorer';

export interface ExplorerNode {
  id: string;
  label: string;
  target?: ExplorerTarget;
  preview?: string;
  blob?: Blob;
  edited?: boolean;
  inlineText?: string;
  children?: ExplorerNode[];
  empty?: string;
}

export function projectSources(project: Pick<ProjectStoreState, 'multiFiles' | 'sourceAsset'>) {
  if (project.multiFiles?.length) return project.multiFiles.map(file => ({ label: file.name, blob: file, url: undefined as string | undefined }));
  const source = project.sourceAsset;
  return source && (source.file || source.blob || source.url)
    ? [{ label: source.file?.name || 'Original image', blob: source.file || source.blob, url: source.url }] : [];
}

export function projectPrompt(project: Pick<ProjectStoreState, 'sourceAsset' | 'conceptIterations'> & Partial<Pick<ProjectStoreState, 'cutterProject'>>) {
  return project.cutterProject?.prompt || project.sourceAsset?.prompt || project.conceptIterations.find(concept => concept.prompt)?.prompt;
}

export function buildProjectTree(project: ProjectStoreState): ExplorerNode[] {
  if (project.cutterProject) {
    const cutter = project.cutterProject;
    const labels = { original: 'Original image', image: 'Prepared image', drawing: 'Detail drawing' };
    const sources: ExplorerNode[] = (['original', 'image', 'drawing'] as const).flatMap(role => {
      const image = cutter.images[role];
      return image ? [{ id: `cutter-source-${role}`, label: labels[role], blob: image.blob, target: { kind: 'cutter-source' as const, role } }] : [];
    });
    if (cutter.prompt) sources.push({ id: 'prompt', label: 'Source prompt', inlineText: cutter.prompt, target: { kind: 'prompt' } });
    return [
      { id: 'sources', label: 'Sources', children: sources, empty: 'No source images or prompt saved.' },
      { id: 'cutter', label: 'Cookie cutter', children: [
        { id: 'cutter-outline', label: 'Outline', target: { kind: 'cutter-view', mode: 'outline' } },
        { id: 'cutter-details', label: 'Detail strokes', target: { kind: 'cutter-view', mode: 'details' } },
        { id: 'cutter-preview', label: '3D preview', target: { kind: 'cutter-view', mode: 'preview' } },
      ] },
      { id: 'settings', label: 'Cutter settings', target: { kind: 'settings' } },
      { id: 'export', label: 'Save & Export', target: { kind: 'export' } },
    ];
  }
  const sources: ExplorerNode[] = projectSources(project).map((source, index) => ({
    id: `source-${index}`, label: source.label, preview: source.url, blob: source.blob, target: { kind: 'source', index },
  }));
  if (projectPrompt(project)) sources.push({ id: 'prompt', label: 'Source prompt', target: { kind: 'prompt' }, inlineText: projectPrompt(project) });
  return [
    { id: 'sources', label: 'Sources', children: sources, empty: 'No source images or prompt saved.' },
    { id: 'concepts', label: 'Image versions', empty: 'No image versions saved.', children: project.conceptIterations.map((concept, index) => ({
      id: `concept-${concept.id}`, label: `${concept.sourceKind === 'imported' ? 'Imported image' : 'Image version'} ${index + 1}`,
      preview: concept.url, blob: concept.blob, target: { kind: 'concept', id: concept.id },
      children: concept.maskUrl || concept.maskBlob ? [{ id: `mask-${concept.id}`, label: 'Saved mask', preview: concept.maskUrl,
        blob: concept.maskBlob, target: { kind: 'mask', id: concept.id } as ExplorerTarget }] : undefined,
    })) },
    { id: 'meshes', label: '3D models', empty: 'No 3D models generated yet.', children: project.meshVersions.map(mesh => ({
      id: `mesh-${mesh.id}`, label: mesh.label, preview: mesh.previewUrl || project.conceptIterations.find(c => c.id === mesh.sourceConceptId)?.url,
      edited: Boolean(mesh.editedBlob || mesh.editedUrl), target: { kind: 'mesh', id: mesh.id },
    })) },
    { id: 'settings', label: 'Generation settings', target: { kind: 'settings' } },
    { id: 'export', label: 'Save & Export', target: { kind: 'export' } },
  ];
}

export function filterProjectTree(nodes: ExplorerNode[], query: string): ExplorerNode[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return nodes;
  return nodes.flatMap(node => {
    if (node.label.toLocaleLowerCase().includes(needle)) return [node];
    const children = node.children ? filterProjectTree(node.children, query) : [];
    return children.length ? [{ ...node, children }] : [];
  });
}

export function targetKey(target: ExplorerTarget | null): string {
  if (!target) return '';
  return target.kind === 'source' ? `source-${target.index}`
    : target.kind === 'cutter-source' ? `cutter-source-${target.role}`
      : target.kind === 'cutter-view' ? `cutter-${target.mode}`
    : 'id' in target ? `${target.kind === 'mask' ? 'mask' : target.kind}-${target.id}` : target.kind;
}
