import React from 'react';

export type BrandMarkVariant = 'shaded' | 'one-ink' | 'small-one-ink' | 'master';

export interface BrandMarkProps {
  variant?: BrandMarkVariant;
  size?: number;
  className?: string;
  alt?: string;
  style?: React.CSSProperties;
}

const VARIANT_SRC: Record<BrandMarkVariant, string> = {
  shaded: '/favicon.svg',
  'one-ink': '/brand/reflector-one-ink.svg',
  'small-one-ink': '/brand/reflector-small-one-ink.svg',
  master: '/brand/reflector-master.png',
};

/**
 * Renders the Genie3D Reflector brand mark using the verified Media Kit assets.
 */
export const BrandMark: React.FC<BrandMarkProps> = ({
  variant = 'shaded',
  size = 20,
  className,
  alt = '',
  style,
}) => {
  const isDecorative = alt === '';
  return (
    <img
      src={VARIANT_SRC[variant]}
      alt={alt}
      aria-hidden={isDecorative ? true : undefined}
      width={size}
      height={size}
      draggable={false}
      className={className}
      style={{
        display: 'block',
        width: size,
        height: size,
        objectFit: 'contain',
        flexShrink: 0,
        ...style,
      }}
    />
  );
};
