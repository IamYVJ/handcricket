// ============================================================================
// guards.js — Bounds on anything that arrived from another device.
//
// WHY A BROWSER HOST NEEDS THESE AT ALL
//   A peer-to-peer host is not only reachable from the same Wi-Fi: PeerJS
//   signalling goes through a broker on the public internet and the data
//   channel falls back to a relay, so a browser host is reachable from anywhere
//   by anyone who has, or guesses, a four-character room code. The host is
//   somebody's phone.
//
// WHAT THESE ARE FOR, AND WHAT THEY ARE NOT
//   Not rule enforcement: the engine refuses an illegal number, a wrong turn, a
//   hostile config key. These bound WORK AND MEMORY and turn junk into a clean
//   refusal. They are not authentication either; that is the clientId rule in
//   state.js.
//
// Imports rules.js only (which imports nothing), so `node` alone loads it.
// ============================================================================

import {
  MAX_PLAYERS, MAX_NUMBERS, MAX_INNINGS, SIDES, CALLS, CHOICES, PRESET_NAMES,
  rangeNumbers, cleanName, configBlocker,
} from './rules.js';

// configBlocker lives with the vocabulary in rules.js; re-exported here because
// the guards are where callers look for "why can this not start".
export { configBlocker };

export const PHASE_NAMES = Object.freeze(['lobby', 'toss', 'choose', 'ball', 'break', 'over']);

// A type is a short verb like 'playCards'. Anything longer is not a type,
// whatever else it might be.
export const MAX_TYPE_LEN = 40;

/**
 * The shape every wire message must have, checked after parsing and before any
 * dispatch.
 *
 * An ARRAY parses fine as JSON and would sail past a `typeof === 'object'`
 * check while having no `.type`, so it is excluded by name.
 */
export function validEnvelope(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  if (typeof msg.type !== 'string' || msg.type.length > MAX_TYPE_LEN) return null;
  return msg;
}

// ---------------------------------------------------------------------------
// Per-connection message rate limit.
//
// The point is not to stop one client being annoying to itself — it is that
// every accepted message fans out into a broadcast to the whole room. Without
// a limit, one socket sending in a loop multiplies its own flood by the number
// of players before it leaves the box. So the bucket sits in front of the
// dispatch, not behind it.
//
// A refill rate rather than a fixed window, because real play is bursty. In
// this game specifically: a host tapping the setup chips sends one message
// per tap, and the batter and bowler genuinely pick in the same instant. A burst has to be cheap or the rate limit becomes
// a way to lose a pick you pressed in time.
// ---------------------------------------------------------------------------
export class TokenBucket {
  constructor({ capacity = 40, refillPerSec = 15, now = Date.now() } = {}) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.tokens = capacity;
    this.stamp = now;
  }

  /** True if this message may proceed. Costs one token. */
  take(now = Date.now()) {
    const elapsed = Math.max(0, now - this.stamp) / 1000;
    this.stamp = now;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSec);
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/**
 * How many data connections the host will hold open at once.
 *
 * Comfortably above MAX_PLAYERS (8) rather than equal to it, because the count
 * includes connections that are not seats: a device browsing the lobby before
 * it joins, and the dead half of a reconnect whose old connection the browser
 * has not reaped yet. Set it to 8 and a player whose phone slept would be
 * locked out of their own seat by their own ghost.
 *
 * Enforced in net.js, defined here so the ceiling is with the other bounds.
 */
export const MAX_CONNECTIONS = 24;

/**
 * How many seatless watchers (a TV, a second screen) one room admits. A
 * watcher's connection has joined, and joined connections are never evicted,
 * so eight seats plus eight watchers still leaves MAX_CONNECTIONS room for the
 * ghosts of reconnecting phones.
 */
export const MAX_WATCHERS = 8;

// ---------------------------------------------------------------------------
// Input validation. Every one of these returns a value or null — never throws,
// and never hands back something half-cleaned.
// ---------------------------------------------------------------------------

// Long enough that collisions across a friend group are impossible, short
// enough to be obviously not a payload. The character class rules out anything
// that could confuse a log line or a JSON key.
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function validClientId(raw) {
  return typeof raw === 'string' && CLIENT_ID_RE.test(raw) ? raw : null;
}

export function validPlayerId(raw) {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 64 ? raw : null;
}

// cleanName() runs a regex over the whole string before it truncates, so the
// length cap has to come first or a one-megabyte "name" is a one-megabyte
// regex. Generous against the 18-character limit on purpose: this is a bound
// on work, not a second opinion about names.
export const MAX_NAME_BYTES = 200;

export function validName(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_NAME_BYTES) return null;
  return cleanName(raw) || null;
}

// ---------------------------------------------------------------------------
// Payload validators. Each returns the value or null; none throws.
// ---------------------------------------------------------------------------

/**
 * A number a hand may show. `config` supplies the CURRENT range, so a "9" is
 * refused in a 1-6 game by shape here and again (by name) in the engine. A
 * numeric string is not a number: the wire is JSON and a client that sends "4"
 * is not ours.
 */
export function validPick(raw, config) {
  if (!Number.isInteger(raw)) return null;
  const nums = rangeNumbers(config && config.range);
  return nums.includes(raw) ? raw : null;
}

export function validCall(raw) { return CALLS.includes(raw) ? raw : null; }
export function validChoice(raw) { return CHOICES.includes(raw) ? raw : null; }
export function validSide(raw) { return SIDES.includes(raw) ? raw : null; }
export function validDir(raw) { return raw === -1 || raw === 1 ? raw : null; }
export function validPresetName(raw) {
  return typeof raw === 'string' && PRESET_NAMES.includes(raw) ? raw : null;
}

// A config patch as the lobby UI sends it: one or two keys per tap.
const MAX_PATCH_KEYS = 16;
const MAX_PATCH_STRING = 16;

/**
 * Plain object, 1..16 keys, every value a boolean, finite number or short
 * string. A nested object or array is refused outright (normalizeConfig only
 * reads primitives, so none is ever legitimate). Unknown KEYS are fine here:
 * normalizeConfig drops them. What this bounds is the size and shape of what we
 * agree to spread.
 */
export function validConfigPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length === 0 || keys.length > MAX_PATCH_KEYS) return null;
  for (const k of keys) {
    const v = raw[k];
    if (typeof v === 'boolean') continue;
    if (typeof v === 'number' && Number.isFinite(v)) continue;
    if (typeof v === 'string' && v.length <= MAX_PATCH_STRING) continue;
    return null;
  }
  return raw;
}

// ---------------------------------------------------------------------------
// THE OTHER DIRECTION: what a CLIENT will accept from its host.
//
// A room code is four characters on a public broker, so a code typed one
// character wrong resolves to a stranger, and ui.js renders whatever that
// stranger sends. render() does no checking and cannot: it maps over
// pub.players, pub.innings, pub.numbers and priv.legalNumbers unconditionally,
// because on the host's device they always exist. A throw inside it leaves a
// dead tab showing the last good frame. These are SHAPE checks and only shape
// checks: the fields the renderer walks without looking, bounded so that a
// hostile `numbers` of a million entries is a dropped frame rather than a
// frozen tab.
// ---------------------------------------------------------------------------
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isNumList = (v, max) => Array.isArray(v) && v.length <= max && v.every(Number.isInteger);

export function validPublicState(raw) {
  if (!isObj(raw)) return null;
  if (typeof raw.phase !== 'string' || !PHASE_NAMES.includes(raw.phase)) return null;
  if (!isObj(raw.config)) return null;
  if (!Array.isArray(raw.players) || raw.players.length > MAX_PLAYERS) return null;
  for (const p of raw.players) {
    if (!isObj(p) || typeof p.id !== 'string' || typeof p.name !== 'string') return null;
  }
  if (!isNumList(raw.numbers, MAX_NUMBERS)) return null;
  if (!Array.isArray(raw.innings) || raw.innings.length > MAX_INNINGS) return null;
  for (const inn of raw.innings) {
    if (!isObj(inn) || !Array.isArray(inn.log) || !Array.isArray(inn.batting) || !Array.isArray(inn.bowling)) {
      return null;
    }
  }
  if (!Array.isArray(raw.log)) return null;
  if (!isObj(raw.picked)) return null;
  if (!isObj(raw.stats)) return null;
  if (raw.current !== null && !isObj(raw.current)) return null;
  if (raw.lastBall !== null && !isObj(raw.lastBall)) return null;
  if (raw.sides !== null && !isObj(raw.sides)) return null;
  if (raw.sides && (!isObj(raw.sides.A) || !isObj(raw.sides.B))) return null;
  if (raw.ladder !== null && (!isObj(raw.ladder) || !Array.isArray(raw.ladder.standings))) return null;
  if (raw.toss !== null && !isObj(raw.toss)) return null;
  if (raw.result !== null && !isObj(raw.result)) return null;
  if (raw.deadline !== null && !Number.isFinite(raw.deadline)) return null;
  if (!Number.isInteger(raw.superOverCount) || raw.superOverCount < 0 || raw.superOverCount > 99) return null;
  return raw;
}

/**
 * One device's own slice. Null is legitimate (connected, not seated), so the
 * caller checks for null before asking this (see readStateFrame in net.js).
 * `legalNumbers` is the upper bound of the number-pad loop: a hostile
 * 1e9-entry array is a frozen tab, so it is bounded.
 */
export function validPrivateState(raw) {
  if (!isObj(raw)) return null;
  if (validPlayerId(raw.playerId) === null) return null;
  if (!isNumList(raw.legalNumbers, MAX_NUMBERS)) return null;
  if (raw.pendingPick !== null && !Number.isInteger(raw.pendingPick)) return null;
  if (typeof raw.isMyTurnToPick !== 'boolean') return null;
  return raw;
}

// ---------------------------------------------------------------------------
// Frame decoding for the PeerJS transport.
//
// A DataConnection hands back whatever the sender's serializer produced: this
// app sends JSON.stringify()'d text, so a string is the normal case, but
// PeerJS's own BinaryPack serializer would deliver an already-decoded object
// and a custom client could send binary.
//
// The size cap can only be applied to the text case, and that is not a gap
// worth pretending away: by the time an object arrives, PeerJS has already
// allocated it, so the cap would be closing the door on an empty room. The cap
// that matters for the object path is MAX_CONNECTIONS above, which stops the
// flood rather than each frame in it.
// ---------------------------------------------------------------------------
export const MAX_FRAME_BYTES = 65536;

export function decodePeerFrame(raw, { maxBytes = MAX_FRAME_BYTES } = {}) {
  if (typeof raw === 'string') {
    // Compared against the character count rather than the encoded byte
    // length: multi-byte characters make this stricter than the stated cap,
    // never looser, and it avoids allocating a TextEncoder for every frame of
    // every game.
    if (raw.length > maxBytes) return null;
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return null; }
    return validEnvelope(msg);
  }
  // ArrayBuffer, Blob, TypedArray: something no version of this client sends.
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) return null;
  return validEnvelope(raw);
}
