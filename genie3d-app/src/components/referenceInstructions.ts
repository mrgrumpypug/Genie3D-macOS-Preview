const key = 'genie3d:reference_instructions';

export interface ReferenceInstructions {
  text: string;
  enabled: boolean;
}

export function readInstructions(): ReferenceInstructions {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null');
    if (typeof saved?.text === 'string') return { text: saved.text, enabled: saved.enabled === true };
  } catch { /* Missing or inaccessible storage must not block generation. */ }
  return { text: '', enabled: false };
}

export function saveInstructions({ text, enabled }: ReferenceInstructions) {
  if (!text.trim()) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify({ text: text.trim(), enabled }));
}

// Only decorate the outgoing reference request. Project history and subsequent
// edits retain the user's subject, so a re-roll never accumulates instructions.
export function referencePrompt(prompt: string) {
  const { text, enabled } = readInstructions();
  return enabled && text.trim() ? `${prompt}\n${text.trim()}` : prompt;
}
