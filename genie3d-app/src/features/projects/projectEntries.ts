import type { ProjectItem } from '../../store/useProjectLibraryStore';
import type { ProjectSession } from './projectSessions';

export type ProjectEntry = ProjectItem & { session?: ProjectSession };
const key = (path: string) => path.replace(/\\/g, '/').toLowerCase();
export function sessionGroupId(session: ProjectSession): string | undefined {
  return session.workspace.batchGroupId || /\/groups\/([^/]+)\//i.exec(key(session.project.getState().projectFilePath))?.[1];
}
/** Identity comes from paths/group IDs, never from similar project names. */
export function projectEntries(projects: ProjectItem[], sessions: ProjectSession[]): ProjectEntry[] {
  const entries: ProjectEntry[] = projects.map(project => {
    const groupId = project.groupId || project.group_id || /\/groups\/([^/]+)\//i.exec(key(project.path))?.[1];
    const opened = sessions.filter(session => key(session.project.getState().projectFilePath) === key(project.path)
      || Boolean(groupId && sessionGroupId(session)?.toLowerCase() === groupId.toLowerCase()));
    const lastOpened = Math.max(project.lastOpenedAt || 0, ...opened.map(session => session.lastOpenedAt || 0));
    return { ...project, modifiedAt: lastOpened || project.modifiedAt };
  });
  for (const session of sessions) {
    const doc = session.project.getState();
    if (doc.projectFilePath) continue;
    const groupId = sessionGroupId(session);
    if (groupId && projects.some(project => (project.groupId || project.group_id || /\/groups\/([^/]+)\//i.exec(key(project.path))?.[1])?.toLowerCase() === groupId.toLowerCase())) continue;
    if (session.status === 'idle' && !doc.isDirty && !doc.sourceAsset && !doc.multiFiles?.length && !doc.conceptIterationsCount
      && !doc.meshVersionsCount && !doc.cutterProject && !session.workspace.composerPrompt?.trim()) continue;
    entries.push({ id: session.id, path: '', name: doc.projectName || 'Untitled project',
      modifiedAt: session.lastOpenedAt || 0, createdAt: session.createdAt || 0, session });
  }
  return entries;
}
