import { useId } from 'react';

const stroke = { x: .75, y: .75, rx: 21.25, ry: 21.25, fill: 'none', strokeWidth: 1.5,
  style: { width: 'calc(100% - 1.5px)', height: 'calc(100% - 1.5px)' } };

// The neutral line, gradient and halo use the exact same stroke geometry.
// Unlike nested CSS box masks, this has one continuous inner/outer curve.
export function OmniboxBorder() {
  const id = useId();
  return <>
    {[true, false].map(halo => {
      const mask = `${id}-${halo ? 'halo' : 'line'}`;
      return <svg key={mask} className={halo ? 'omnibox-border-halo' : 'omnibox-border'} aria-hidden="true" focusable="false">
        <defs>
          <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="100%" height="100%" style={{ maskType: 'alpha' }}>
            <rect {...stroke} stroke="white" />
          </mask>
        </defs>
        {!halo && <rect {...stroke} className="omnibox-border-neutral" />}
        <foreignObject x="0" y="0" width="100%" height="100%" mask={`url(#${mask})`}>
          {!halo && <div className="omnibox-border-ambient" />}
          <div className="omnibox-border-sweep" />
        </foreignObject>
      </svg>;
    })}
  </>;
}
