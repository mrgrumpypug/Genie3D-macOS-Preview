import type { Point } from './model';

/**
 * Parse an in-progress numeric input string without producing NaN or
 * mid-typing out-of-range values. Returns null while empty or intermediate.
 */
export function parseLiveNumericDraft(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

/**
 * Commit a numeric input string on blur/Enter: empty or non-finite input
 * reverts to the last valid fallback; otherwise clamps to [min, max].
 */
export function commitNumericDraft(raw: string, fallback: number, min: number, max: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * Resolve the point array to simplify: prefer stored raw trace points,
 * falling back to the current outline when >= 3 points exist (e.g. after
 * loading a .json design or preparing details).
 */
export function resolveSimplificationSource(raw: Point[] | null, points: Point[]): Point[] | null {
  if (raw && raw.length >= 3) return raw;
  return points.length >= 3 ? points : null;
}
