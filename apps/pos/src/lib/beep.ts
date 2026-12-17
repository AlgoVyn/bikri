let count = 0;
let ctx: AudioContext | null = null;

function getContext(): AudioContext | null {
  if (typeof AudioContext === 'undefined') return null;
  if (ctx !== null && ctx.state === 'closed') ctx = null;
  try {
    ctx ??= new AudioContext();
    return ctx;
  } catch {
    return null;
  }
}

function resume(context: AudioContext): void {
  if (context.state !== 'suspended' || typeof context.resume !== 'function')
    return;
  try {
    void Promise.resolve(context.resume()).catch(() => undefined);
  } catch {
    // Playback may be denied or the context may be unavailable.
  }
}

/**
 * Prepare WebAudio during an earlier user gesture (pointer/key press) so the first
 * scanner beep does not construct an AudioContext on the cart path. Never throws.
 */
export function primeBeep(): void {
  const context = getContext();
  if (context !== null) resume(context);
}

function playBeep(): void {
  const context = getContext();
  if (context === null) return;
  resume(context);
  const osc = context.createOscillator();
  const gain = context.createGain();
  osc.frequency.value = 1800;
  gain.gain.value = 0.08;
  osc.connect(gain).connect(context.destination);
  osc.start();
  osc.stop(context.currentTime + 0.06);
}

/** Scanner beep: 60 ms tone through WebAudio (screens/05). Never throws. */
export function beep(): void {
  count += 1;
  // If audio was not primed earlier, construct/play after the scan handler yields so
  // the cart line still appears immediately (first AudioContext setup is expensive).
  if (ctx !== null && ctx.state !== 'closed') {
    try {
      playBeep();
    } catch {
      // No audio device or playback denied: the count still records the beep.
    }
    return;
  }
  setTimeout(() => {
    try {
      playBeep();
    } catch {
      // No audio device or playback denied.
    }
  }, 0);
}

/** Beeps since load (e2e checks screens/05 AC 1). */
export function beepCount(): number {
  return count;
}

/** Soft two-tone confirmation when a sale is saved (optional per device). */
export function saleChime(): void {
  try {
    const context = getContext();
    if (context === null) return;
    resume(context);
    const at = context.currentTime;
    for (const [frequency, delay] of [
      [880, 0],
      [1320, 0.08],
    ] as const) {
      const osc = context.createOscillator();
      const gain = context.createGain();
      osc.frequency.value = frequency;
      gain.gain.setValueAtTime(0.055, at + delay);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + delay + 0.18);
      osc.connect(gain).connect(context.destination);
      osc.start(at + delay);
      osc.stop(at + delay + 0.18);
    }
  } catch {
    // No audio device.
  }
}
