import React from 'react';

export interface SlicerBranding {
  brandColor: string;
  gradient: string;
  idleBackground: string;
  hoverBackground: string;
  selectedBackground: string;
  idleBorder: string;
  hoverBorder: string;
  selectedBorder: string;
  glowShadow: string;
  buttonGlow: string;
  renderLogo: (size?: number) => React.ReactNode;
}

export const BambuStudioLogo: React.FC<{ size?: number }> = ({ size = 32 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
    <path
      d="M12.662 24V8.959l8.535 3.369V24zm-9.859-.003v-7.521l8.534-3.371-.001 10.892zM2.803 0h8.533l.001 11.672-8.534 3.369zm9.859 0h8.535v10.892l-8.535-3.371z"
      fill="#00AE42"
    />
  </svg>
);

export const PrusaSlicerLogo: React.FC<{ size?: number }> = ({ size = 32 }) => (
  <svg width={size} height={size} viewBox="0 0 800 800" fill="none">
    <circle cx="400" cy="400" r="400" fill="#FFFFFF" />
    <path
      d="M599.3,186.8c-93.9-93.9-246.1-93.9-340,0s-93.9,246.1,0,340Z"
      fill="#363636"
    />
    <path
      d="M202.7,612.5c93.9,93.9,246.1,93.9,340,0s93.9-246.1,0-340"
      fill="#ED6B21"
    />
  </svg>
);

export const CrealityPrintLogo: React.FC<{ size?: number }> = ({ size = 32 }) => {
  const height = Math.round((size * 20) / 25);
  const gradId0 = `creality_grad_0_${size}`;
  const gradId1 = `creality_grad_1_${size}`;
  const gradId2 = `creality_grad_2_${size}`;
  return (
    <svg width={size} height={height} viewBox="0 0 25 20" fill="none">
      <defs>
        <linearGradient id={gradId0} x1="0%" x2="0%" y1="100%" y2="0%">
          <stop offset="59%" stopColor="#8AB033" />
          <stop offset="100%" stopColor="#145731" />
        </linearGradient>
        <linearGradient id={gradId1} x1="0%" x2="0%" y1="100%" y2="0%">
          <stop offset="0%" stopColor="#135B31" />
          <stop offset="100%" stopColor="#329740" />
        </linearGradient>
        <linearGradient id={gradId2} x1="0%" x2="0%" y1="100%" y2="0%">
          <stop offset="25%" stopColor="#8AB033" />
          <stop offset="100%" stopColor="#145731" />
        </linearGradient>
      </defs>
      <path
        fillRule="evenodd"
        fill={`url(#${gradId0})`}
        d="M24.739,19.682 C24.564,19.878 24.316,20.000 24.040,20.000 C23.909,20.000 23.784,19.972 23.670,19.922 L23.663,19.919 L15.738,16.594 C15.203,16.370 14.616,16.246 14.005,16.246 L14.000,16.246 L14.000,16.246 L13.995,16.246 C13.384,16.246 12.797,16.370 12.262,16.594 L4.337,19.919 L4.330,19.922 C4.216,19.972 4.091,20.000 3.960,20.000 C3.375,20.000 3.000,19.489 3.000,18.991 C3.000,18.814 3.044,18.646 3.121,18.501 L12.434,0.964 C12.435,0.964 12.436,0.963 12.436,0.963 C12.745,0.389 13.329,0.001 14.000,0.000 L14.000,-0.000 C14.000,-0.000 14.000,0.000 14.000,0.000 C14.000,0.000 14.000,-0.000 14.000,-0.000 L14.000,0.000 C14.671,0.001 15.255,0.389 15.564,0.963 C15.564,0.963 15.566,0.964 15.566,0.964 L24.879,18.501 C24.956,18.646 25.000,18.814 25.000,18.991 C25.000,19.259 24.901,19.502 24.739,19.682 ZM18.442,13.366 L14.625,5.337 C14.508,5.098 14.273,4.933 14.000,4.933 C13.727,4.933 13.492,5.098 13.375,5.337 L9.558,13.366 C9.530,13.424 9.515,13.490 9.515,13.559 C9.515,13.800 9.700,13.995 9.929,13.995 C10.003,13.995 10.072,13.975 10.132,13.940 C10.132,13.940 12.437,12.597 12.590,12.508 C12.595,12.505 13.205,12.121 14.000,12.121 C14.801,12.121 15.410,12.508 15.425,12.516 C15.674,12.662 17.868,13.940 17.868,13.940 C17.928,13.975 17.997,13.995 18.071,13.995 C18.300,13.995 18.485,13.800 18.485,13.559 C18.485,13.490 18.470,13.424 18.442,13.366 Z"
      />
      <path
        fillRule="evenodd"
        fill={`url(#${gradId1})`}
        d="M18.069,14.189 C17.945,14.189 17.830,14.149 17.735,14.081 L15.626,12.643 C15.556,12.594 15.483,12.550 15.409,12.508 C15.411,12.509 15.425,12.516 15.425,12.516 C15.674,12.662 17.868,13.940 17.868,13.940 C17.928,13.975 17.997,13.995 18.071,13.995 C18.300,13.995 18.485,13.800 18.485,13.559 C18.485,13.490 18.470,13.424 18.442,13.366 L14.625,5.337 C14.508,5.098 14.273,4.933 14.000,4.933 C13.727,4.933 13.492,5.098 13.375,5.337 L9.558,13.366 C9.530,13.424 9.515,13.490 9.515,13.559 C9.515,13.800 9.700,13.995 9.929,13.995 C10.003,13.995 10.072,13.975 10.132,13.940 C10.132,13.940 12.437,12.597 12.590,12.508 C12.590,12.508 12.595,12.505 12.595,12.505 C12.519,12.548 12.445,12.593 12.374,12.643 L10.265,14.081 C10.170,14.149 10.055,14.189 9.931,14.189 C9.600,14.189 9.331,13.906 9.331,13.558 C9.331,13.482 9.344,13.410 9.367,13.343 C9.383,13.294 9.401,13.244 9.421,13.192 L13.447,1.877 C13.507,1.698 13.655,1.584 13.825,1.523 C13.884,1.502 13.935,1.463 14.000,1.463 C14.000,1.463 14.000,1.463 14.000,1.463 C14.000,1.463 14.000,1.463 14.000,1.463 C14.072,1.463 14.129,1.504 14.193,1.529 C14.242,1.548 14.300,1.548 14.342,1.580 C14.438,1.653 14.512,1.756 14.553,1.877 L18.579,13.192 C18.656,13.410 18.669,13.482 18.669,13.558 C18.669,13.906 18.400,14.189 18.069,14.189 Z M12.599,12.502 C12.599,12.503 12.595,12.505 12.595,12.505 C12.596,12.504 12.597,12.504 12.598,12.503 C12.598,12.503 12.599,12.503 12.599,12.502 Z M14.687,12.220 C14.468,12.164 14.240,12.129 14.004,12.129 L14.000,12.129 L13.996,12.129 C13.760,12.129 13.533,12.164 13.314,12.220 C13.518,12.166 13.743,12.121 14.000,12.121 C14.258,12.121 14.483,12.166 14.687,12.220 Z M15.409,12.508 C15.408,12.507 15.401,12.503 15.399,12.502 C15.400,12.502 15.401,12.502 15.402,12.503 C15.405,12.504 15.407,12.506 15.409,12.508 Z M14.807,12.256 C15.135,12.358 15.354,12.475 15.399,12.502 C15.214,12.396 15.013,12.318 14.807,12.256 Z M14.687,12.220 C14.728,12.230 14.767,12.244 14.807,12.256 C14.767,12.243 14.730,12.231 14.687,12.220 Z M13.194,12.256 C13.234,12.243 13.273,12.230 13.314,12.220 C13.271,12.231 13.233,12.243 13.194,12.256 Z M12.599,12.502 C12.617,12.491 12.849,12.363 13.194,12.256 C12.986,12.318 12.785,12.396 12.599,12.502 Z"
      />
      <path
        fillRule="evenodd"
        fill={`url(#${gradId2})`}
        d="M24.041,20.000 C23.910,20.000 23.785,19.972 23.672,19.922 L23.665,19.919 L15.738,16.597 C15.203,16.373 14.616,16.248 14.005,16.248 L14.000,16.248 L14.000,16.248 L13.995,16.248 C13.384,16.248 12.797,16.373 12.262,16.597 L4.335,19.919 L4.328,19.922 C4.215,19.972 4.090,20.000 3.959,20.000 C3.683,20.000 3.434,19.879 3.259,19.683 L4.856,18.638 L13.046,13.290 L13.049,13.289 C13.324,13.105 13.650,12.997 14.000,12.996 C14.000,12.996 14.000,12.996 14.000,12.996 C14.000,12.996 14.000,12.996 14.000,12.996 C14.350,12.997 14.676,13.105 14.951,13.289 L14.954,13.290 L23.144,18.638 L24.741,19.683 C24.566,19.879 24.317,20.000 24.041,20.000 Z"
      />
    </svg>
  );
};

export const OrcaSlicerLogo: React.FC<{ size?: number }> = ({ size = 32 }) => (
  <svg width={size} height={size} viewBox="0 0 64 64" fill="none">
    <rect width="64" height="64" rx="14" fill="#FFFFFF" />
    <path
      d="M13.84 50.354a19.7 19.7 0 0 0 13.883 5.79A19.944 19.944 0 0 0 41.858 22.182Z"
      fill="#292826"
    />
    <path
      d="M41.858 22.181 13.84 50.354l.061.059A220.548 220.548 0 0 0 46.378 29.277a19.964 19.964 0 0 0-4.52-7.1"
      fill="#009789"
    />
    <path
      d="M36.381 7.856A19.943 19.943 0 0 0 22.327 41.818L50.345 13.646a19.693 19.693 0 0 0-13.964-5.79"
      fill="#292826"
    />
    <path
      d="M36.381 7.856A19.636 19.636 0 0 0 26.04 10.782a22.742 22.742 0 0 0-5.91-.745 23.084 23.084 0 0 0-9.477 2.124.632.632 0 0 0 .129 1.191 13.52 13.52 0 0 1 8.069 5.137A20.06 20.06 0 0 0 17.41 33.534a19.873 19.873 0 0 1 2-3.488c1.819-2.5 3.743-3.8 6.585-5.723 2.093-1.416 5-3.077 13.359-6.512a28.421 28.421 0 0 0 6.12-2.821c1.4-.831 2.461-1.615 2.8-2.842.024-.086.045-.172.065-.256A19.655 19.655 0 0 0 36.381 7.856"
      fill="#262523"
    />
    <path
      d="M39.69 14.551c.727 1.285-.728 3.495-3.249 4.937s-5.154 1.569-5.88.284.727-3.495 3.248-4.937 5.154-1.569 5.881-.284"
      fill="#FFFFFF"
    />
  </svg>
);

export function getSlicerBranding(id: string): SlicerBranding {
  switch (id) {
    case 'bambu_studio':
      return {
        brandColor: '#00AE42',
        gradient: 'linear-gradient(135deg, #00AE42 0%, #008733 100%)',
        idleBackground: 'linear-gradient(180deg, rgba(0, 174, 66, 0.05) 0%, rgba(15, 23, 42, 0.55) 100%)',
        hoverBackground: 'linear-gradient(180deg, rgba(0, 174, 66, 0.12) 0%, rgba(15, 23, 42, 0.75) 100%)',
        selectedBackground: 'linear-gradient(180deg, rgba(0, 174, 66, 0.22) 0%, rgba(15, 23, 42, 0.92) 100%)',
        idleBorder: 'rgba(0, 174, 66, 0.25)',
        hoverBorder: 'rgba(0, 174, 66, 0.65)',
        selectedBorder: '#00AE42',
        glowShadow: '0 0 20px rgba(0, 174, 66, 0.35)',
        buttonGlow: '0 4px 18px rgba(0, 174, 66, 0.45)',
        renderLogo: (size = 32) => <BambuStudioLogo size={size} />,
      };
    case 'prusa_slicer':
      return {
        brandColor: '#FA6831',
        gradient: 'linear-gradient(135deg, #FA6831 0%, #C2410C 100%)',
        idleBackground: 'linear-gradient(180deg, rgba(250, 104, 49, 0.05) 0%, rgba(15, 23, 42, 0.55) 100%)',
        hoverBackground: 'linear-gradient(180deg, rgba(250, 104, 49, 0.12) 0%, rgba(15, 23, 42, 0.75) 100%)',
        selectedBackground: 'linear-gradient(180deg, rgba(250, 104, 49, 0.22) 0%, rgba(15, 23, 42, 0.92) 100%)',
        idleBorder: 'rgba(250, 104, 49, 0.25)',
        hoverBorder: 'rgba(250, 104, 49, 0.65)',
        selectedBorder: '#FA6831',
        glowShadow: '0 0 20px rgba(250, 104, 49, 0.35)',
        buttonGlow: '0 4px 18px rgba(250, 104, 49, 0.45)',
        renderLogo: (size = 32) => <PrusaSlicerLogo size={size} />,
      };
    case 'creality_print':
      return {
        brandColor: '#8AB033',
        gradient: 'linear-gradient(135deg, #8AB033 0%, #228B22 100%)',
        idleBackground: 'linear-gradient(180deg, rgba(138, 176, 51, 0.05) 0%, rgba(15, 23, 42, 0.55) 100%)',
        hoverBackground: 'linear-gradient(180deg, rgba(138, 176, 51, 0.12) 0%, rgba(15, 23, 42, 0.75) 100%)',
        selectedBackground: 'linear-gradient(180deg, rgba(138, 176, 51, 0.22) 0%, rgba(15, 23, 42, 0.92) 100%)',
        idleBorder: 'rgba(138, 176, 51, 0.25)',
        hoverBorder: 'rgba(138, 176, 51, 0.65)',
        selectedBorder: '#8AB033',
        glowShadow: '0 0 20px rgba(138, 176, 51, 0.35)',
        buttonGlow: '0 4px 18px rgba(138, 176, 51, 0.45)',
        renderLogo: (size = 32) => <CrealityPrintLogo size={size} />,
      };
    case 'orca_slicer':
      return {
        brandColor: '#009789',
        gradient: 'linear-gradient(135deg, #009789 0%, #00695C 100%)',
        idleBackground: 'linear-gradient(180deg, rgba(0, 151, 137, 0.05) 0%, rgba(15, 23, 42, 0.55) 100%)',
        hoverBackground: 'linear-gradient(180deg, rgba(0, 151, 137, 0.12) 0%, rgba(15, 23, 42, 0.75) 100%)',
        selectedBackground: 'linear-gradient(180deg, rgba(0, 151, 137, 0.22) 0%, rgba(15, 23, 42, 0.92) 100%)',
        idleBorder: 'rgba(0, 151, 137, 0.25)',
        hoverBorder: 'rgba(0, 151, 137, 0.65)',
        selectedBorder: '#009789',
        glowShadow: '0 0 20px rgba(0, 151, 137, 0.35)',
        buttonGlow: '0 4px 18px rgba(0, 151, 137, 0.45)',
        renderLogo: (size = 32) => <OrcaSlicerLogo size={size} />,
      };
    default:
      return {
        brandColor: '#3B82F6',
        gradient: 'linear-gradient(135deg, #2563EB 0%, #4F46E5 100%)',
        idleBackground: 'rgba(15, 23, 42, 0.45)',
        hoverBackground: 'rgba(15, 23, 42, 0.65)',
        selectedBackground: 'rgba(15, 23, 42, 0.85)',
        idleBorder: 'rgba(51, 65, 85, 0.5)',
        hoverBorder: 'rgba(99, 102, 241, 0.5)',
        selectedBorder: '#3B82F6',
        glowShadow: '0 0 16px rgba(59, 130, 246, 0.3)',
        buttonGlow: '0 4px 16px rgba(37, 99, 235, 0.45)',
        renderLogo: (size = 32) => (
          <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="#3B82F6" strokeWidth="2">
            <polygon points="12 2 2 7 12 12 22 7 12 2" />
            <polyline points="2 17 12 22 22 17" />
            <polyline points="2 12 12 17 22 12" />
          </svg>
        ),
      };
  }
}
