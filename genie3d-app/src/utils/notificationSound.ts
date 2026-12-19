export type DingSeverity = 'info' | 'success' | 'warning' | 'error';

const MUTE_STORAGE_KEY = 'genie3d.notifications.soundMuted';
const DESKTOP_ENABLED_STORAGE_KEY = 'genie3d.notifications.desktopEnabled';

let sharedAudioContext: AudioContext | null = null;

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

function getAudioContext(): AudioContext | null {
  const Ctor = getAudioContextCtor();
  if (!Ctor) return null;
  if (!sharedAudioContext || sharedAudioContext.state === 'closed') {
    sharedAudioContext = new Ctor();
  }
  return sharedAudioContext;
}

export function isNotificationSoundMuted(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    return localStorage.getItem(MUTE_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setNotificationSoundMuted(muted: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(MUTE_STORAGE_KEY, muted ? 'true' : 'false');
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export function isDesktopNotificationsEnabled(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    return localStorage.getItem(DESKTOP_ENABLED_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function setDesktopNotificationsEnabled(enabled: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(DESKTOP_ENABLED_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function scheduleTone(
  ctx: AudioContext,
  master: GainNode,
  freq: number,
  startOffsetSec: number,
  durationSec: number,
  peakGain: number,
) {
  const start = ctx.currentTime + startOffsetSec;
  const end = start + durationSec;

  // Fundamental sine for warm bell/marimba body
  const fundamental = ctx.createOscillator();
  fundamental.type = 'sine';
  fundamental.frequency.setValueAtTime(freq, start);

  // Subtle octave overtone for gentle harmonic shimmer
  const harmonic = ctx.createOscillator();
  harmonic.type = 'triangle';
  harmonic.frequency.setValueAtTime(freq * 2, start);

  const fundamentalGain = ctx.createGain();
  fundamentalGain.gain.setValueAtTime(0.0001, start);
  fundamentalGain.gain.linearRampToValueAtTime(peakGain, start + 0.012);
  fundamentalGain.gain.exponentialRampToValueAtTime(0.0001, end);

  const harmonicGain = ctx.createGain();
  harmonicGain.gain.setValueAtTime(0.0001, start);
  harmonicGain.gain.linearRampToValueAtTime(peakGain * 0.16, start + 0.008);
  harmonicGain.gain.exponentialRampToValueAtTime(0.0001, start + durationSec * 0.55);

  fundamental.connect(fundamentalGain);
  harmonic.connect(harmonicGain);
  fundamentalGain.connect(master);
  harmonicGain.connect(master);

  fundamental.start(start);
  harmonic.start(start);
  fundamental.stop(end + 0.02);
  harmonic.stop(end + 0.02);
}

/**
 * Plays a warm, subtle harmonic completion chime using the Web Audio API.
 * Respects the persisted mute preference unless `options.force` is true.
 */
export async function playCompletionDing(options?: {
  force?: boolean;
  severity?: DingSeverity;
}): Promise<boolean> {
  if (!options?.force && isNotificationSoundMuted()) {
    return false;
  }

  const ctx = getAudioContext();
  if (!ctx) return false;

  try {
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    const master = ctx.createGain();
    master.gain.setValueAtTime(0.45, ctx.currentTime);
    master.connect(ctx.destination);

    if (options?.severity === 'error') {
      // Gentle two-note descending chime for errors
      scheduleTone(ctx, master, 440.0, 0.0, 0.36, 0.14); // A4
      scheduleTone(ctx, master, 329.63, 0.09, 0.48, 0.12); // E4
    } else {
      // Warm C-major triad arpeggio (C5 -> E5 -> G5)
      scheduleTone(ctx, master, 523.25, 0.0, 0.45, 0.13); // C5
      scheduleTone(ctx, master, 659.25, 0.065, 0.52, 0.12); // E5
      scheduleTone(ctx, master, 783.99, 0.13, 0.68, 0.14); // G5
    }
    return true;
  } catch {
    return false;
  }
}
