import type { CutterAdjustments } from './geometry';
import type { Point } from './model';

export function PrintAdjustments({ adjustments }: { adjustments?: CutterAdjustments }) {
  if (!adjustments) return null;
  const path = (points: Point[]) => `M${points.map(point => point.join(',')).join('L')}Z`;
  return <g className="cutter-print-adjustments" aria-label="Automatic print fitting" pointerEvents="none">
    {adjustments.wallRegions.map((region, i) => <path key={`wall-${i}`} d={path(region)}><title>Wall gap joined for printing</title></path>)}
    {adjustments.detailRegions.map((region, i) => <path key={`detail-${i}`} d={path(region)} className="cutter-detail-trim"><title>Detail outside the printable boundary omitted</title></path>)}
  </g>;
}
