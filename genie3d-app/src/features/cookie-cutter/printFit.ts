import type { CutterAdjustments } from './geometry';

export function adjustmentSummary(adjustments: CutterAdjustments | undefined): string {
  if (!adjustments) return '';
  const parts: string[] = [];
  const strokes = (indices: number[]) => `${indices.slice(0, 5).map(i => i + 1).join(', ')}${indices.length > 5 ? ` +${indices.length - 5} more` : ''}`;
  if (adjustments.wallRegions.length) parts.push(`joined ${adjustments.wallRegions.length} narrow wall area${adjustments.wallRegions.length === 1 ? '' : 's'}`);
  if (adjustments.joinedStrokes.length) parts.push(`joined strokes ${strokes(adjustments.joinedStrokes)} to the wall`);
  if (adjustments.trimmedStrokes.length) parts.push(`trimmed strokes ${strokes(adjustments.trimmedStrokes)} at the boundary`);
  if (adjustments.removedStrokes.length) parts.push(`omitted outside strokes ${strokes(adjustments.removedStrokes)}`);
  if (adjustments.omittedStampSlivers) parts.push(`omitted ${adjustments.omittedStampSlivers} tiny detached stamp sliver${adjustments.omittedStampSlivers === 1 ? '' : 's'}`);
  return parts.join('; ');
}
