export function SlicerIcon({ size = 16 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M7 3h10v5l-4 4h-2L7 8zM7 7h10" />
      <path d="M12 15H6a1.5 1.5 0 0 0 0 3h12a1.5 1.5 0 0 1 0 3H4" />
    </svg>
  );
}
