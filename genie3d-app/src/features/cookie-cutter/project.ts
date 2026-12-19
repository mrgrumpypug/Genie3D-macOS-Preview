import type { CutterDesign, Point } from './model';
import { decodeCutterImage } from './image';
import type { CutterImage } from './image';
import type { TraceMode } from './trace';

export const CUTTER_IMAGE_ROLES = ['original', 'image', 'drawing'] as const;
export type CutterImageRole = typeof CUTTER_IMAGE_ROLES[number];
export interface CutterProject {
  schema_version: 1;
  design: CutterDesign;
  sourceName: string;
  prompt: string;
  editor: { mode: TraceMode; threshold: number; tolerance: number; detailThreshold: number; minimumLength: number; editDetails: boolean; preview: boolean; raw: Point[] | null };
  images: Partial<Record<CutterImageRole, CutterImage>>;
}

// Separate document saving from print validation: an unfinished or crossing
// outline must remain recoverable even when it cannot produce a solid yet.
export function cutterProjectMetadata(project: CutterProject) {
  const { images, ...document } = project;
  return { ...document, images: CUTTER_IMAGE_ROLES.filter(role => images[role]).map(role => ({ role, path: `cutter/${role}.png` })) };
}

export async function restoreCutterProject(value: unknown, asset: (path: string) => Promise<Blob>): Promise<CutterProject> {
  const document = value as ReturnType<typeof cutterProjectMetadata>;
  if (!document || document.schema_version !== 1 || document.design?.version !== 1 || !Array.isArray(document.design.points)
    || document.design.points.length > 512 || !document.design.settings || typeof document.design.name !== 'string'
    || typeof document.sourceName !== 'string' || typeof document.prompt !== 'string' || !document.editor || !Array.isArray(document.images)) {
    throw new Error('This cookie cutter project is incomplete or unsupported.');
  }
  const images: CutterProject['images'] = {};
  for (const entry of document.images) {
    if (!CUTTER_IMAGE_ROLES.includes(entry.role) || entry.path !== `cutter/${entry.role}.png` || images[entry.role]) throw new Error('Invalid cutter image reference.');
    images[entry.role] = await decodeCutterImage(await asset(entry.path));
  }
  const design = structuredClone(document.design);
  for (const key of ['size', 'height', 'wall', 'edge', 'rim'] as const) {
    if (design.settings[key] === null) design.settings[key] = Number.NaN;
  }
  return { ...document, design, images };
}
