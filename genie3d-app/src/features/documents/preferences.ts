// Match existing guarded localStorage preferences; persist only flags and layout.
const key = 'genie3d:document_preferences:v1';
export function readDocumentPreferences(): { dock: boolean; width: number } {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '{}');
    return { dock: value.dock === true,
      width: Number.isFinite(value.width) ? Math.max(280, Math.min(4096, value.width)) : 380 };
  } catch { return { dock: false, width: 380 }; }
}
export function saveDocumentPreferences(value: Partial<ReturnType<typeof readDocumentPreferences>>) {
  try { localStorage.setItem(key, JSON.stringify({ ...readDocumentPreferences(), ...value })); } catch { /* optional storage */ }
}
