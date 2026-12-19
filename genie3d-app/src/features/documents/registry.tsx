import { lazy, Suspense, useEffect, type ComponentType } from 'react';
import { useProjectStore } from '../../store/useProjectStore';
import { useDevStore } from '../../store/useDevStore';
import { projectSources, targetKey, type ExplorerNode } from '../../components/projectExplorerTree';
import { ImageDocument } from './ImageDocument';
import type { DocumentRef } from './core';
import { useDocumentDock } from './store';
import { useStageNavigation } from '../navigation/store';

export interface ResolvedDocument { url?: string; blob?: Blob }
export interface DocumentProvider {
  resolve: (document: DocumentRef) => ResolvedDocument;
  Viewer: ComponentType<{ document: DocumentRef; asset: ResolvedDocument }>;
  /** Future editors must preserve their own edits and approve closing explicitly. */
  canClose?: (document: DocumentRef) => boolean | Promise<boolean>;
}
const providers = new Map<string, DocumentProvider>();
// Keep references to opened image bytes, not decoded pixels or 3D scenes.
// Closed previews remain available only while present in the bounded closed stack.
const imageSnapshots = new Map<string, ResolvedDocument>();
const imageSnapshotVersions = new Map<string, number>();
function pruneImageSnapshots() {
  const state = useDocumentDock.getState();
  const kept = new Set([...state.tabs, ...state.closed].map(tab => tab.id));
  for (const id of imageSnapshots.keys()) if (!kept.has(id)) { imageSnapshots.delete(id); imageSnapshotVersions.delete(id); }
  for (const id of imageSnapshotVersions.keys()) if (!kept.has(id)) imageSnapshotVersions.delete(id);
}
function rememberImage(id: string, asset: ResolvedDocument) {
  const version = (imageSnapshotVersions.get(id) || 0) + 1;
  imageSnapshotVersions.set(id, version);
  if (asset.blob) { imageSnapshots.set(id, { blob: asset.blob }); return; }
  if (!asset.url) return;
  if (!asset.url.startsWith('blob:')) imageSnapshots.set(id, { url: asset.url });
  void fetch(asset.url).then(response => { if (!response.ok) throw new Error('Image unavailable'); return response.blob(); }).then(blob => {
    const state = useDocumentDock.getState();
    if (imageSnapshotVersions.get(id) === version && [...state.tabs, ...state.closed].some(tab => tab.id === id)) {
      imageSnapshots.set(id, { blob });
      if (state.active === id) useDocumentDock.setState({});
    }
  }).catch(() => {});
}
export function registerDocumentProvider(id: string, provider: DocumentProvider) {
  if (providers.has(id)) throw new Error(`Document provider already registered: ${id}`);
  providers.set(id, provider);
  return () => { if (providers.get(id) === provider) providers.delete(id); };
}
export function documentProvider(document: DocumentRef) { return providers.get(document.source.provider); }
export function rememberOpenProjectImages() {
  const state = useDocumentDock.getState();
  for (const document of [...state.tabs, ...state.closed]) {
    if (document.source.provider !== 'project' || document.type !== 'image') continue;
    try { rememberImage(document.id, documentProvider(document)!.resolve(document)); } catch { /* Unavailable views remain recoverable through their source project. */ }
  }
  pruneImageSnapshots();
}
let openProject: ((path: string) => Promise<void>) | null = null;
export function registerDocumentProjectOpener(opener: (path: string) => Promise<void>) {
  openProject = opener;
  return () => { if (openProject === opener) openProject = null; };
}
export async function openDocument(document: DocumentRef) {
  if (!useDevStore.getState().experimentalDocumentDock) return;
  if (document.source.provider === 'project' && document.type === 'image') {
    useDocumentDock.getState().open(document);
    try { rememberImage(document.id, documentProvider(document)!.resolve(document)); } catch { /* Existing snapshots can still be shown. */ }
    pruneImageSnapshots();
    return;
  }
  const project = document.source.provider === 'project' ? document.source.project : undefined;
  try {
    if (project && project !== useProjectStore.getState().projectFilePath && openProject) await openProject(project);
    if (useDevStore.getState().experimentalDocumentDock) useDocumentDock.getState().open(document);
  } catch (error) {
    if (useDevStore.getState().experimentalDocumentDock) useDocumentDock.getState().open(document);
    useStageNavigation.setState({ error: error instanceof Error ? error.message : String(error) });
  }
}
export async function closeDocuments(ids: string[]) {
  const tabs = useDocumentDock.getState().tabs.filter(tab => ids.includes(tab.id));
  for (const tab of tabs) {
    const guard = documentProvider(tab)?.canClose;
    if (guard && !await guard(tab)) return;
    if (tab.dirty && !guard) {
      useStageNavigation.setState({ error: 'Save the document changes before closing this view.' });
      return; // Never discard an unpreserved future editor buffer.
    }
  }
  useDocumentDock.getState().close(ids);
  pruneImageSnapshots();
}
export function reopenDocument() {
  const document = useDocumentDock.getState().closed.at(-1);
  if (document) void openDocument(document); // Resolve lazily: missing sources render an accessible error.
}

export function projectDocument(node: ExplorerNode): DocumentRef | null {
  const target = node.target;
  if (!target || !['source', 'concept', 'mask', 'mesh'].includes(target.kind)) return null;
  const project = useProjectStore.getState(), key = targetKey(target);
  const scope = project.projectFilePath || project.documentSessionId;
  const existing = [...useDocumentDock.getState().tabs, ...useDocumentDock.getState().closed].find(tab => tab.source.provider === 'project' && tab.source.key === key &&
    (tab.source.session === project.documentSessionId || Boolean(project.projectFilePath && tab.source.project === project.projectFilePath)));
  return { id: existing?.id || `project:${scope}:${key}`, type: target.kind === 'mesh' ? 'model' : 'image', label: node.label,
    view: existing?.view,
    thumbnail: node.preview, source: { provider: 'project', project: project.projectFilePath, session: project.documentSessionId, key },
    metadata: { target } };
}
export function mediaDocument(item: { id: string; name: string; url: string }): DocumentRef {
  return { id: `media:${item.id}`, type: 'image', label: item.name, source: { provider: 'media', key: item.url } };
}

export async function documentImageFile(id: string): Promise<File> {
  const document = useDocumentDock.getState().tabs.find(tab => tab.id === id);
  if (!document || document.type !== 'image') throw new Error('This image view is no longer available.');
  const provider = documentProvider(document);
  if (!provider) throw new Error('This image provider is unavailable.');
  const asset = provider.resolve(document);
  let blob = asset.blob;
  if (!blob && asset.url) {
    const response = await fetch(asset.url);
    if (!response.ok) throw new Error('The source image is missing or cannot be read.');
    blob = await response.blob();
  }
  if (!blob?.size || !blob.type.startsWith('image/')) throw new Error('This source is not a readable image.');
  const extension = blob.type === 'image/jpeg' ? 'jpg' : blob.type === 'image/webp' ? 'webp' : blob.type === 'image/svg+xml' ? 'svg' : 'png';
  const name = /\.[a-z0-9]+$/i.test(document.label) ? document.label : `${document.label}.${extension}`;
  return new File([blob], name, { type: blob.type, lastModified: 0 });
}
const ModelDocument = lazy(() => import('./ModelDocument'));
function ProjectViewer(props: { document: DocumentRef; asset: ResolvedDocument }) {
  return props.document.type === 'model' ? <Suspense fallback={<p role="status">Loading model preview…</p>}><ModelDocument {...props} /></Suspense> : <ImageDocument {...props} />;
}
registerDocumentProvider('media', { resolve: document => ({ url: document.source.key }), Viewer: ImageDocument });
registerDocumentProvider('project', {
  resolve: document => {
    const project = useProjectStore.getState(), source = document.source;
    if (source.project ? source.project !== project.projectFilePath : source.session !== project.documentSessionId) {
      const snapshot = document.type === 'image' && imageSnapshots.get(document.id);
      if (snapshot) return snapshot;
      if (document.type === 'image') throw new Error('This preview is no longer available. Open the image in its project to preview it again.');
      throw new Error('Open the source project to view this document.');
    }
    const key = source.key;
    if (key.startsWith('source-')) {
      const asset = projectSources(project)[Number(key.slice(7))];
      if (asset) return asset;
    } else if (key.startsWith('mesh-')) {
      const mesh = project.meshVersions.find(mesh => mesh.id === key.slice(5));
      if (mesh) return { blob: mesh.editedBlob || mesh.blob, url: mesh.editedUrl || mesh.glbUrl };
    } else {
      const mask = key.startsWith('mask-');
      const concept = project.conceptIterations.find(concept => concept.id === key.slice(mask ? 5 : 8));
      if (concept) return { blob: mask ? concept.maskBlob : concept.blob, url: mask ? concept.maskUrl : concept.url };
    }
    throw new Error('This document is missing or was removed. Its stored files have not been changed.');
  }, Viewer: ProjectViewer,
});

export function DocumentView({ document }: { document: DocumentRef }) {
  // Re-resolve current project references; no duplicate asset store or retained GLTF cache.
  useProjectStore(state => state.documentSessionId);
  useProjectStore(state => state.meshVersions);
  useProjectStore(state => state.conceptIterations);
  let asset: ResolvedDocument | undefined, provider: DocumentProvider | undefined, error = '';
  try {
    const found = documentProvider(document);
    if (!found) throw new Error('This document provider is unavailable.');
    provider = found; asset = provider.resolve(document);
    if (!asset.blob && !asset.url && ['project', 'media'].includes(document.source.provider)) throw new Error('This document source is unavailable.');
  } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
  useEffect(() => {
    if (document.source.provider === 'project' && document.type === 'image' && asset) rememberImage(document.id, asset);
  }, [document.id, document.source.provider, document.type, asset?.blob, asset?.url]);
  if (error || !asset || !provider) return <p className="document-message" role="alert">{error}</p>;
  return <provider.Viewer document={document} asset={asset} />;
}
