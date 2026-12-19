export const service = import.meta.env.VITE_GENIE_PAIRING_URL || '';
export const companion = import.meta.env.VITE_GENIE_COMPANION_URL || 'https://mrgrumpypug.github.io/Genie3D-Companion-Pages/';
export const remotePairingConfigured = Boolean(companion);
