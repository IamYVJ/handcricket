// ============================================================================
// rules.js — Hand Cricket's vocabulary: constants, presets, the config
// normaliser, and the ONE pure function that decides what a ball means.
//
// Imports nothing, so every other module (and `node` on its own) can load it.
//
// THE GAME IN TWO LINES
//   Every ball, the batter and the bowler secretly pick a number. Different
//   numbers: the batter scores. The same number: OUT.
//
// WHY resolveBall() LIVES HERE AND NOT IN THE ENGINE
//   It is the whole rulebook, and a rulebook that needs a GameEngine to be
//   exercised is a rulebook nobody tests exhaustively. It takes the config, a
//   two-field context and the two numbers, and returns a verdict. The engine
//   only does bookkeeping around it.
//
// RANDOMNESS reads globalThis.crypto at CALL time, so a test harness can swap a
// seeded stream in before constructing anything and still be obeyed.
// ============================================================================

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 8;
export const MAX_NAME_LEN = 18;
export const BALLS_PER_OVER = 6;

// An innings of a break between innings, and the grace added to a ball timer
// so a human can read the reveal of the ball before.
export const BREAK_MS = 5000;
export const REVEAL_GRACE_MS = 1400;
// An offline human is auto-picked for after this long (even with the timer off).
export const OFFLINE_AUTOPICK_MS = 8000;
export const MAX_SUPER_OVERS = 3;
export const SUPER_OVER_BALLS = 6;
// Safety valves on memory, not rules.
export const LOG_LIMIT = 120;
export const INNINGS_LOG_LIMIT = 1200;
export const MAX_INNINGS = 32;

export const FORMATS = Object.freeze(['teams', 'ladder']);
export const RANGES = Object.freeze(['1-6', '0-6', '1-10']);
export const OVERS = Object.freeze([0, 1, 2, 3, 5, 10]);
export const LIVES = Object.freeze([1, 2, 3]);
export const SCORINGS = Object.freeze(['bat', 'bowl']);
export const TOSS_MODES = Object.freeze(['hand', 'random']);
export const TIMERS = Object.freeze([0, 5, 10, 15]);
export const REPEAT_CAPS = Object.freeze([0, 2, 3]);
export const BOT_LEVELS = Object.freeze(['easy', 'sharp']);
export const SIDES = Object.freeze(['A', 'B']);
export const CALLS = Object.freeze(['odd', 'even']);
export const CHOICES = Object.freeze(['bat', 'bowl']);

/** The largest list of numbers any range can produce (1-10). */
export const MAX_NUMBERS = 11;

export const DEFAULT_CONFIG = Object.freeze({
  format: 'teams',
  range: '1-6',
  overs: 0,
  lives: 1,
  scoring: 'bat',
  zeroDefend: false,
  noBall: false,
  repeatCap: 0,
  toss: 'hand',
  superOver: true,
  timer: 10,
  botLevel: 'sharp',
  shufflePad: false,
});

export const CONFIG_KEYS = Object.freeze(Object.keys(DEFAULT_CONFIG));

// ---------------------------------------------------------------------------
// Randomness
// ---------------------------------------------------------------------------
export function rand01() {
  const arr = new Uint32Array(1);
  (globalThis.crypto || window.crypto).getRandomValues(arr);
  return arr[0] / 4294967296;
}
export function randInt(n) { return Math.min(n - 1, Math.floor(rand01() * n)); }
export function randPick(list) { return list[randInt(list.length)]; }
export function shuffle(list) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------------------------------------------------------------------------
// Names and small formatters
// ---------------------------------------------------------------------------
export function cleanName(raw) {
  return String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LEN);
}

export function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }

/** Legal balls -> "3.4". */
export function oversString(legalBalls) {
  const b = Number.isFinite(legalBalls) && legalBalls > 0 ? Math.floor(legalBalls) : 0;
  return `${Math.floor(b / BALLS_PER_OVER)}.${b % BALLS_PER_OVER}`;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
function oneOf(list, v, dflt) {
  if (list.includes(v)) return v;
  // Numbers sent as strings ("5") are accepted; they are the same intent.
  if (typeof v === 'string' && v.trim() !== '' && list.includes(Number(v))) return Number(v);
  return dflt;
}

/**
 * Rebuild a config from a KNOWN key list. Unknown keys are dropped, bad values
 * fall back to the default for that key, and the one interdependent rule
 * (zeroDefend needs the 0-6 range) is applied last, in the same call, so no
 * sequence of single-key patches can leave an inconsistent config.
 */
export function normalizeConfig(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const d = DEFAULT_CONFIG;
  const cfg = {
    format: oneOf(FORMATS, r.format, d.format),
    range: oneOf(RANGES, r.range, d.range),
    overs: oneOf(OVERS, r.overs, d.overs),
    lives: oneOf(LIVES, r.lives, d.lives),
    scoring: oneOf(SCORINGS, r.scoring, d.scoring),
    zeroDefend: r.zeroDefend === true,
    noBall: r.noBall === true,
    repeatCap: oneOf(REPEAT_CAPS, r.repeatCap, d.repeatCap),
    toss: oneOf(TOSS_MODES, r.toss, d.toss),
    superOver: r.superOver === undefined ? d.superOver : r.superOver === true,
    timer: oneOf(TIMERS, r.timer, d.timer),
    botLevel: oneOf(BOT_LEVELS, r.botLevel, d.botLevel),
    shufflePad: r.shufflePad === true,
  };
  if (cfg.range !== '0-6') cfg.zeroDefend = false;
  return cfg;
}

const RANGE_TABLE = Object.freeze(Object.fromEntries(RANGES.map((key) => {
  const [lo, hi] = key.split('-').map(Number);
  const out = [];
  for (let n = lo; n <= hi; n++) out.push(n);
  return [key, Object.freeze(out)];
})));

/** The numbers a hand can show under this range, ascending (a fresh array). */
export function rangeNumbers(range) {
  return RANGE_TABLE[RANGES.includes(range) ? range : DEFAULT_CONFIG.range].slice();
}

/** [lo, hi] of a range string. */
export function rangeBounds(range) {
  const nums = rangeNumbers(range);
  return [nums[0], nums[nums.length - 1]];
}

/**
 * The numbers a seat may show right now.
 *   ctx = { role: 'bat' | 'bowl' | 'toss', streakNum, streakLen }
 * With repeatCap N, a BATTER who has shown streakNum for streakLen balls in a
 * row (streakLen >= N) may not show it again. Bowlers and toss picks are only
 * bounded by the range. The result is never empty (every range has >= 6 numbers
 * and the cap removes at most one).
 */
export function legalNumbers(config, ctx = {}) {
  const all = rangeNumbers(config && config.range);
  const cap = config && Number.isInteger(config.repeatCap) ? config.repeatCap : 0;
  if (ctx.role === 'bat' && cap > 0
    && Number.isInteger(ctx.streakNum) && Number.isInteger(ctx.streakLen) && ctx.streakLen >= cap) {
    const rest = all.filter((n) => n !== ctx.streakNum);
    if (rest.length > 0) return rest;
  }
  return all;
}

// ---------------------------------------------------------------------------
// Presets. Each is a patch over the "rule" keys; format, timer and botLevel are
// the host's own taste and only Classic (reset-everything) and Blitz (timer 5)
// touch them.
// ---------------------------------------------------------------------------
const RULE_BASE = Object.freeze({
  range: '1-6', overs: 0, lives: 1, scoring: 'bat', zeroDefend: false,
  noBall: false, repeatCap: 0, toss: 'hand', superOver: true,
});

export const PRESETS = Object.freeze({
  classic: Object.freeze({
    label: 'Classic',
    blurb: 'Teams, 1-6, unlimited overs, one life, hand toss, super over.',
    patch: Object.freeze({ ...RULE_BASE, format: 'teams', timer: 10 }),
  }),
  gully: Object.freeze({
    label: 'Gully',
    blurb: '0-6, zero defends, no-balls and free hits, no more than three repeats, 2 overs, two lives.',
    patch: Object.freeze({
      ...RULE_BASE, range: '0-6', zeroDefend: true, noBall: true, repeatCap: 3, overs: 2, lives: 2,
    }),
  }),
  blitz: Object.freeze({
    label: 'Blitz',
    blurb: '1-10, a single over, one life, five seconds a ball.',
    patch: Object.freeze({ ...RULE_BASE, range: '1-10', overs: 1, lives: 1, timer: 5 }),
  }),
  reverse: Object.freeze({
    label: 'Reverse',
    blurb: 'The bowler\'s number is the runs. 2 overs.',
    patch: Object.freeze({ ...RULE_BASE, scoring: 'bowl', overs: 2 }),
  }),
});
export const PRESET_NAMES = Object.freeze(Object.keys(PRESETS));

/** The preset whose every key equals the config's, or null (a custom setup). */
export function presetMatching(config) {
  for (const name of PRESET_NAMES) {
    const patch = PRESETS[name].patch;
    if (Object.keys(patch).every((k) => config[k] === patch[k])) return name;
  }
  return null;
}

/**
 * Why this setup cannot start, or null. A sentence for a human, shown live in
 * the lobby under the Start button.
 */
export function configBlocker(config, players) {
  const list = Array.isArray(players) ? players : [];
  if (list.length < MIN_PLAYERS) {
    const need = MIN_PLAYERS - list.length;
    return `Needs ${MIN_PLAYERS} seats. ${plural(need, 'more seat')} to go. Add a bot or invite someone.`;
  }
  if (list.length > MAX_PLAYERS) return `At most ${MAX_PLAYERS} seats.`;
  if (config && config.format === 'teams') {
    for (const s of SIDES) {
      if (!list.some((p) => p.side === s)) return `Side ${s} has nobody on it. Move someone over or add a bot.`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// resolveBall — the rulebook.
//
//   ctx = { freeHit: bool, prevBowlByBowler: number | null }
//
// Order of rules:
//   1. noBall on and the bowler repeats their own previous delivery (this
//      innings): NO BALL. +1 extra, plus whatever the batter would score. Cannot
//      be out, does not count as a legal ball, and the next ball is a free hit.
//   2. A match (bat === bowl): OUT, unless it is a free hit (then 0 runs).
//   3. zeroDefend and the batter showed 0: the batter scores the bowler's number.
//   4. Otherwise runs = the batter's number (scoring 'bat') or the bowler's
//      ('bowl').
//
// Returns:
//   { runs        total added to the innings (batRuns + extras)
//     batRuns     credited to the batter
//     extras      1 on a no-ball, else 0
//     out, noBall, legal (counts toward the over), freeHit (this ball WAS one),
//     nextFreeHit, six (batRuns === 6), dot (legal, not out, 0 runs) }
// ---------------------------------------------------------------------------
export function resolveBall(config, ctx, bat, bowl) {
  const cfg = config || DEFAULT_CONFIG;
  const c = ctx || {};
  const freeHit = !!c.freeHit;

  // What the batter would score if nobody is out.
  let scoreRuns;
  if (bat === bowl) scoreRuns = 0;
  else if (cfg.zeroDefend && bat === 0) scoreRuns = bowl;
  else scoreRuns = cfg.scoring === 'bowl' ? bowl : bat;

  if (cfg.noBall && c.prevBowlByBowler != null && bowl === c.prevBowlByBowler) {
    return {
      runs: 1 + scoreRuns, batRuns: scoreRuns, extras: 1, out: false, noBall: true,
      legal: false, freeHit, nextFreeHit: true, six: scoreRuns === 6, dot: false,
    };
  }
  if (bat === bowl) {
    const out = !freeHit;
    return {
      runs: 0, batRuns: 0, extras: 0, out, noBall: false, legal: true, freeHit,
      nextFreeHit: false, six: false, dot: !out,
    };
  }
  return {
    runs: scoreRuns, batRuns: scoreRuns, extras: 0, out: false, noBall: false, legal: true,
    freeHit, nextFreeHit: false, six: scoreRuns === 6, dot: scoreRuns === 0,
  };
}

/** The over-strip token for a ball entry: W, nb, a dot, or the runs. */
export function ballToken(b) {
  if (!b) return '';
  if (b.out) return 'W';
  if (b.noBall) return 'nb';
  if (b.runs === 0) return '•';
  return String(b.runs);
}
