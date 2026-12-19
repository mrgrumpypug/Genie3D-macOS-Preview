import './ThumbnailProgressPill.css';

/** Shared percentage-only loading indicator for filmstrip thumbnails. Progress is 0–100. */
export function ThumbnailProgressPill({ progress = 0, label = 'Loading progress' }: {
  progress?: number; label?: string;
}) {
  const percent = Number.isFinite(progress) ? Math.round(Math.min(100, Math.max(0, progress))) : 0;
  return <span className="reference-progress-pill thumbnail-progress-pill" role="progressbar"
    aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
    {percent}%
  </span>;
}
