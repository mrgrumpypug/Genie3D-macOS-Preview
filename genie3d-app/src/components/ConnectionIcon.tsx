interface ConnectionIconProps {
  variant: 'batch' | 'axes' | 'layers' | 'image' | 'images' | 'folder' | 'phone' | 'cutter';
  size?: number;
}

export function ConnectionIcon({ variant, size = 18 }: ConnectionIconProps) {
  const isSpec24 = variant === 'batch' || variant === 'folder' || variant === 'images';
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox={isSpec24 ? '0 0 24 24' : '0 0 32 32'} fill="none"
      stroke="currentColor" strokeWidth={isSpec24 ? 1.6 : 2.2} strokeLinecap="round" strokeLinejoin="round"
      style={{ flexShrink: 0 }}>
      {variant === 'cutter' ? <>
        <path d="M16 5c3-5 9-1 8 3 6 0 8 7 3 10 3 5-2 10-7 7-3 5-10 3-10-2-6 1-9-5-5-9-3-4 1-10 6-8 1-2 3-2 5-1Z" />
        <circle cx="12" cy="12" r="1" /><circle cx="21" cy="17" r="1" /><circle cx="13" cy="21" r="1" />
      </> : variant === 'image' ? <>
        <rect x="4" y="5" width="24" height="22" rx="3" />
        <circle cx="11" cy="12" r="2" />
        <path d="m5 23 7-7 5 5 4-4 6 6" />
      </> : variant === 'images' ? <>
        <rect x="3" y="4" width="15" height="15" rx="2" />
        <circle cx="7.5" cy="8.5" r="1.2" />
        <path d="m18 15-3.5-3.5L7 19" />
        <path d="M19 3v5M16.5 5.5h5" />
      </> : variant === 'folder' ? <>
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
      </> : variant === 'phone' ? <>
        <rect x="8" y="3" width="16" height="26" rx="3" />
        <path d="M13 7h6 M15 25h2" />
      </> : variant === 'batch' ? <>
        <rect x="3" y="3" width="7.5" height="7.5" rx="1.5" />
        <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5" />
        <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5" />
        <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5" />
      </> : variant === 'axes' ? <>
        <path stroke="#65ADFF" fill="#65ADFF" d="M16 17V8 M16 2l-3 6h6Z" />
        <path stroke="#FF697C" fill="#FF697C" transform="rotate(120 16 17)" d="M16 17V8 M16 2l-3 6h6Z" />
        <path stroke="#92D960" fill="#92D960" transform="rotate(-120 16 17)" d="M16 17V8 M16 2l-3 6h6Z" />
        <circle cx="16" cy="17" r="2.6" fill="currentColor" stroke="none" />
      </> : <>
        <path d="m4 10 12-6 12 6-12 6-12-6Z M4 16l12 6 12-6 M4 22l12 6 12-6" />
      </>}
    </svg>
  );
}
