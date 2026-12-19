import React from 'react';

export interface HardwareStats {
  cpuUsagePercent: number;
  ramUsedBytes: number;
  ramTotalBytes: number;
  gpuUsagePercent: number | null;
  vramUsedBytes: number | null;
  vramTotalBytes: number | null;
  gpuAvailable: boolean;
  gpuName?: string;
}

interface HardwareMeterProps {
  label: string;
  text: string;
  percent: number;
  isMemory?: boolean;
  tooltip?: string;
}

export const HardwareMeter: React.FC<HardwareMeterProps> = ({
  label,
  text,
  percent,
  tooltip,
}) => {
  const clampedPercent = Math.max(0, Math.min(100, isNaN(percent) ? 0 : percent));

  // Traffic light colors:
  // < 60%: Green (healthy / nominal)
  // 60% – 85%: Yellow / Amber (elevated usage)
  // >= 85%: Red (high load / near capacity)
  let barColor = '#10B981';
  let glowColor = 'rgba(16, 185, 129, 0.35)';

  if (clampedPercent >= 85) {
    barColor = '#EF4444';
    glowColor = 'rgba(239, 68, 68, 0.45)';
  } else if (clampedPercent >= 60) {
    barColor = '#F59E0B';
    glowColor = 'rgba(245, 158, 11, 0.35)';
  }

  return (
    <div
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        fontSize: 11,
        fontFamily: 'inherit',
        fontWeight: 400,
        color: 'var(--text-secondary)',
        userSelect: 'none',
        cursor: tooltip ? 'help' : 'default',
      }}
      title={tooltip}
    >
      <span style={{ fontWeight: 400, color: 'var(--text-dim)', letterSpacing: '0.2px', fontSize: 11 }}>
        {label}
      </span>
      <span style={{ fontWeight: 400, color: 'var(--text-primary)', fontVariantNumeric: 'tabular-nums', fontSize: 11 }}>
        {text}
      </span>
      {/* Traffic light meter: 22px wide (half width), 10px high (same height as text), vertically aligned */}
      <div
        style={{
          width: 22,
          height: 10,
          borderRadius: 2,
          background: 'rgba(255, 255, 255, 0.08)',
          overflow: 'hidden',
          display: 'flex',
          alignItems: 'center',
          flexShrink: 0,
        }}
      >
        <div
          style={{
            height: '100%',
            width: `${clampedPercent}%`,
            background: barColor,
            borderRadius: 2,
            transition: 'width 0.5s ease, background-color 0.3s ease',
            boxShadow: `0 0 4px ${glowColor}`,
          }}
        />
      </div>
    </div>
  );
};
