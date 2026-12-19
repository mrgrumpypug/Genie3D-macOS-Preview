export type Vec3 = [number, number, number];
export interface SurfaceOptions { version: 1; strength: number; detail: number }
export const DEFAULT_SURFACE_OPTIONS: SurfaceOptions = { version: 1, strength: .3, detail: .75 };
export interface SurfacePatch { id: string; controls: number[][]; weights: number[][]; knots_u: number[]; knots_v: number[]; orientation?: 1 | -1 }
export interface SurfaceFeature {
  id: string; kind: 'sphere' | 'cylinder' | 'plane'; point_ids: number[]; center: Vec3;
  radius?: number; axis?: Vec3; low?: number; high?: number; edited?: boolean;
}
export interface SurfaceDocument {
  version: 1; id: string; revision: number; points: Vec3[]; patches: SurfacePatch[]; pins: number[];
  features: SurfaceFeature[]; calibration: { unit: 'model' | 'mm' | 'cm' | 'm' | 'in'; scale: number };
  settings?: SurfaceOptions; appearance_stale?: boolean; source_sha256?: string;
}
export interface SurfaceReport {
  requested: boolean; accepted: boolean; executed: boolean; status: string; reason?: string;
  patch_count?: number; control_count?: number; reconstructed_fraction?: number;
}
export type SurfaceOperation = { kind: string; ids?: number[]; value?: Vec3; symmetry?: string; [key: string]: unknown };
