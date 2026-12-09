// ============================================================================
// sound.js — four small WebAudio blips, created lazily.
//
// Nothing is built until a gesture has happened: browsers refuse to start an
// AudioContext before one, so unlock() is called from the first pointer or key
// event (main.js wires that), and play() quietly does nothing until then. The
// muted flag lives in localStorage under `handcricket.muted` ('0' / '1') and is
// read on load, so a muted player stays muted.
// ============================================================================

const KEY = 'handcricket.muted';

let ctx = null;
let muted = false;
try { muted = localStorage.getItem(KEY) === '1'; } catch (_) { /* storage off: not muted */ }

export function isMuted() { return muted; }

export function setMuted(on) {
  muted = !!on;
  try { localStorage.setItem(KEY, muted ? '1' : '0'); } catch (_) { /* ignore */ }
  return muted;
}

export function toggleMuted() { return setMuted(!muted); }

/** Create / resume the context. Safe to call from every gesture. */
export function unlock() {
  try {
    if (!ctx) {
      const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AC) return false;
      ctx = new AC();
    }
    if (ctx.state === 'suspended') ctx.resume();
    return true;
  } catch (_) { return false; }
}

/** One note: frequency (optionally gliding to `to`), start offset, length, level. */
function blip(freq, at, len, { type = 'sine', gain = 0.08, to = null } = {}) {
  const t0 = ctx.currentTime + at;
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  if (to != null) osc.frequency.exponentialRampToValueAtTime(to, t0 + len);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(gain, t0 + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + len);
  osc.connect(g);
  g.connect(ctx.destination);
  osc.start(t0);
  osc.stop(t0 + len + 0.02);
}

/** name: 'pick' | 'reveal' | 'six' | 'out' */
export function play(name) {
  if (muted || !ctx || ctx.state !== 'running') return;
  try {
    switch (name) {
      case 'pick': blip(880, 0, 0.05, { type: 'square', gain: 0.03 }); break;
      case 'reveal': blip(520, 0, 0.09, { type: 'triangle', gain: 0.07 }); blip(780, 0.07, 0.12, { type: 'triangle', gain: 0.06 }); break;
      case 'six': [660, 880, 1320].forEach((f, i) => blip(f, i * 0.08, 0.22, { type: 'sine', gain: 0.07 })); break;
      case 'out': blip(150, 0, 0.32, { type: 'sine', gain: 0.16, to: 55 }); blip(90, 0.02, 0.28, { type: 'triangle', gain: 0.09, to: 45 }); break;
      default: break;
    }
  } catch (_) { /* a failed blip is not worth a banner */ }
}
