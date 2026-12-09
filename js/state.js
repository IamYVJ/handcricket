// ============================================================================
// state.js — GameEngine: the one authoritative Hand Cricket table.
//
// No DOM, no timers, no storage. Time is always a `now` parameter (ms, the
// HOST's clock). Randomness comes from rules.js (crypto at call time).
//
// PHASES
//   lobby -> toss (teams + hand toss) -> choose -> ball ... -> break -> ball ...
//   -> (super over innings) -> over.   `rematch` returns over -> lobby.
//   Ladder skips toss and choose: lobby -> ball.
//
// SECRETS. The only secrets are a PENDING ball pick (this.pending) and a pending
// toss number (this.tossPicks). They are host-memory only: never in
// publicState(), never in another seat's privateStateFor(), never in the log
// until the ball is resolved. snapshot() contains them (host's own device).
//
// SHAPES (everything the UI renders comes from these two; see
// _notes/contract.md for the full field-by-field description and examples).
//
//   publicState(now) -> {
//     phase, hostId, hostNow, gamesPlayed, config, preset, numbers[], blocker,
//     players[{id,name,side,isBot,isHost,online,isCaptain}],        // no clientId
//     sides: null | {A,B:{name,label,captainId,captainName,memberIds[],size}},
//     ladder: null | {order[], standings[{id,name,rank,runs,balls,outs,state}]},
//     toss: null | {mode,stage,callerId,captains,call,picked,revealed,chooserId,choice},
//     current: null | innings summary (see _inningsSummary),
//     innings[ summary + {log[], batting[], bowling[]} ],
//     picked:{bat,bowl}, lastBall: null | {seq,...}, freeHit,
//     deadline: ms|null, windowMs, upcoming: null | {...},
//     superOverCount, maxSuperOvers, stats{id:{bat,bowl}}, result: null | {...},
//     log[string]
//   }
//   privateStateFor(id) -> null (no such seat) | {
//     playerId, name, side, isHost, isCaptain, role: 'bat'|'bowl'|null,
//     action: 'pick'|'tossCall'|'tossPick'|'choose'|null,
//     isMyTurnToPick, mustCallToss, mustTossPick, mustChoose,
//     pendingPick: n|null, legalNumbers[], blockedNumber: n|null
//   }
// ============================================================================

import {
  MAX_PLAYERS, BALLS_PER_OVER, BREAK_MS, REVEAL_GRACE_MS,
  OFFLINE_AUTOPICK_MS, MAX_SUPER_OVERS, SUPER_OVER_BALLS, LOG_LIMIT, INNINGS_LOG_LIMIT,
  MAX_INNINGS, SIDES, CALLS, CHOICES, PRESETS,
  normalizeConfig, rangeNumbers, legalNumbers, resolveBall, configBlocker,
  presetMatching, cleanName, oversString, plural, ballToken, randPick, shuffle,
} from './rules.js';
import { validPlayerId, PHASE_NAMES } from './guards.js';

export const PHASES = Object.freeze({
  LOBBY: 'lobby', TOSS: 'toss', CHOOSE: 'choose', BALL: 'ball', BREAK: 'break', OVER: 'over',
});

const other = (side) => (side === 'A' ? 'B' : 'A');
const isPlain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const nullOr = (v, test) => v === null || v === undefined || test(v);
const sideName = (s) => `Side ${s}`;

function blankCard() { return { runs: 0, balls: 0, outs: 0, sixes: 0, deliveries: 0 }; }
function blankBowl() { return { balls: 0, runs: 0, wickets: 0 }; }
function blankStats() { return { bat: { runs: 0, balls: 0, outs: 0, sixes: 0 }, bowl: { balls: 0, runs: 0, wickets: 0 } }; }

/** Deep copy of plain JSON only; drops anything else (functions, __proto__ keys). */
function plainCopy(v, depth = 0) {
  if (depth > 8) return null;
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (Array.isArray(v)) return v.slice(0, 5000).map((x) => plainCopy(x, depth + 1));
  if (isPlain(v)) {
    const out = {};
    for (const k of Object.keys(v)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = plainCopy(v[k], depth + 1);
    }
    return out;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Snapshot validation. The blob lives in localStorage, which any script on the
// shared origin can write, so it is UNTRUSTED. Returns a reason or null.
// ---------------------------------------------------------------------------
export function snapshotProblem(s) {
  if (!isPlain(s)) return 'not an object';
  if (!PHASE_NAMES.includes(s.phase)) return 'unknown phase';
  if (!Array.isArray(s.players) || s.players.length < 1 || s.players.length > MAX_PLAYERS) {
    return 'bad player count';
  }
  const ids = new Set();
  for (const p of s.players) {
    if (!isPlain(p)) return 'a player is not an object';
    if (!validPlayerId(p.id) || p.id === '__proto__') return 'bad player id';
    if (ids.has(p.id)) return 'duplicate player id';
    ids.add(p.id);
    if (typeof p.name !== 'string' || !cleanName(p.name)) return 'bad player name';
    if (!nullOr(p.clientId, (x) => typeof x === 'string')) return 'bad clientId';
    if (!nullOr(p.side, (x) => SIDES.includes(x))) return 'bad side';
  }
  if (!nullOr(s.hostId, (x) => typeof x === 'string')) return 'bad hostId';
  if (!isPlain(s.config)) return 'bad config';
  const cfg = normalizeConfig(s.config);
  for (const k of ['deadline', 'windowMs', 'openedAt', 'lastBallAt']) {
    if (!nullOr(s[k], (x) => typeof x === 'number' && Number.isFinite(x))) return `bad ${k}`;
  }
  if (!isInt(s.superOverCount, 0, MAX_SUPER_OVERS)) return 'bad superOverCount';
  if (!isInt(s.ballSeq, 0, 1e9)) return 'bad ballSeq';
  if (s.gamesPlayed != null && !isInt(s.gamesPlayed, 0, 1e9)) return 'bad gamesPlayed';
  if (!isPlain(s.pending)) return 'bad pending';
  const range = rangeNumbers(cfg.range);
  for (const k of ['bat', 'bowl']) {
    if (s.pending[k] != null && !range.includes(s.pending[k])) return 'pending pick out of range';
  }
  if (!Array.isArray(s.banned) || s.banned.length > 64 || !s.banned.every((x) => typeof x === 'string')) {
    return 'bad banned list';
  }

  if (!Array.isArray(s.innings) || s.innings.length > MAX_INNINGS) return 'bad innings list';
  for (const inn of s.innings) {
    if (!isPlain(inn)) return 'an innings is not an object';
    if (inn.kind !== 'main' && inn.kind !== 'super') return 'bad innings kind';
    if (!nullOr(inn.battingSide, (x) => SIDES.includes(x))) return 'bad batting side';
    if (!Array.isArray(inn.order) || inn.order.length < 1 || inn.order.length > MAX_PLAYERS
      || !inn.order.every((x) => ids.has(x))) return 'bad batting order';
    if (!Array.isArray(inn.bowlers) || inn.bowlers.length < 1 || inn.bowlers.length > MAX_PLAYERS
      || !inn.bowlers.every((x) => ids.has(x))) return 'bad bowlers';
    if (!isPlain(inn.lives) || !inn.order.every((x) => isInt(inn.lives[x], 0, 3))) return 'bad lives';
    for (const k of ['runs', 'wickets', 'balls', 'extras']) {
      if (!isInt(inn[k], 0, 1e7)) return `bad innings ${k}`;
    }
    if (!isInt(inn.wicketLimit, 1, 24)) return 'bad wicket limit';
    if (!nullOr(inn.maxBalls, (x) => isInt(x, 1, 600))) return 'bad maxBalls';
    if (!nullOr(inn.target, (x) => isInt(x, 0, 1e7))) return 'bad target';
    if (!isInt(inn.bowlerOffset, 0, 99)) return 'bad bowler offset';
    if (!isInt(inn.superIndex, 0, MAX_SUPER_OVERS)) return 'bad super index';
    if (!Array.isArray(inn.log) || inn.log.length > INNINGS_LOG_LIMIT) return 'bad innings log';
    if (!inn.log.every(isPlain)) return 'bad innings log entry';
    if (!isPlain(inn.bat) || !isPlain(inn.bowl) || !isPlain(inn.lastBowl)) return 'bad innings cards';
    if (!isPlain(inn.streak)) return 'bad streak';
  }
  const phase = s.phase;
  if (phase === 'ball' || phase === 'break' || phase === 'over') {
    if (s.innings.length === 0 && phase !== 'over') return 'a match with no innings';
  }
  if (phase === 'ball') {
    const last = s.innings[s.innings.length - 1];
    if (last.done) return 'playing a finished innings';
  }
  if (phase === 'break') {
    if (!isPlain(s.upcoming)) return 'a break with nothing coming';
  }
  if (s.upcoming != null) {
    const u = s.upcoming;
    if (!isPlain(u)) return 'bad upcoming';
    if (u.kind !== 'main' && u.kind !== 'super') return 'bad upcoming kind';
    if (!nullOr(u.battingSide, (x) => SIDES.includes(x))) return 'bad upcoming side';
    if (!nullOr(u.batterId, (x) => ids.has(x))) return 'bad upcoming batter';
    if (!nullOr(u.target, (x) => isInt(x, 0, 1e7))) return 'bad upcoming target';
  }
  if (phase === 'toss' || phase === 'choose') {
    const t = s.toss;
    if (!isPlain(t) || !isPlain(t.captains) || !ids.has(t.captains.A) || !ids.has(t.captains.B)) {
      return 'bad toss';
    }
    if (!nullOr(t.chooserId, (x) => ids.has(x))) return 'bad chooser';
    if (phase === 'choose' && !ids.has(t.chooserId)) return 'choosing with no chooser';
  }
  if (!nullOr(s.toss, isPlain)) return 'bad toss';
  if (!nullOr(s.tossPicks, isPlain)) return 'bad toss picks';
  if (!nullOr(s.result, isPlain)) return 'bad result';
  if (!nullOr(s.lastBall, isPlain)) return 'bad lastBall';
  if (!nullOr(s.stats, isPlain)) return 'bad stats';
  if (!Array.isArray(s.log)) return 'bad log';
  if (!nullOr(s.ladderOrder, (x) => Array.isArray(x) && x.length <= MAX_PLAYERS && x.every((y) => ids.has(y)))) {
    return 'bad ladder order';
  }
  return null;
}

export class GameEngine {
  constructor() { this.reset(); }

  reset() {
    this.phase = PHASES.LOBBY;
    this.hostId = null;
    this.players = [];
    this.config = normalizeConfig({});
    this.banned = [];        // clientIds the host kicked (host-only)
    this.gamesPlayed = 0;
    this.ballSeq = 0;        // never reset by rematch: lastBall.seq stays monotonic
    this._clearMatch();
  }

  _clearMatch() {
    this.deadline = null;
    this.windowMs = 0;
    this.openedAt = 0;
    this.toss = null;
    this.tossPicks = { A: null, B: null };   // SECRET until both are in
    this.innings = [];
    this.upcoming = null;
    this.superOverCount = 0;
    this.pending = { bat: null, bowl: null };   // SECRET until both are in
    this.lastBall = null;
    this.lastBallAt = 0;
    this.result = null;
    this.stats = {};
    this.log = [];
    this.ladderOrder = null;
  }

  // -------------------------------------------------------------------------
  // Lookups
  // -------------------------------------------------------------------------
  getPlayer(id) { return this.players.find((p) => p.id === id) || null; }
  seatOf(id) { return this.players.findIndex((p) => p.id === id); }
  _name(id) { const p = this.getPlayer(id); return p ? p.name : '?'; }
  isTeams() { return this.config.format === 'teams'; }
  _members(side) { return this.players.filter((p) => p.side === side); }
  _captain(side) { const m = this._members(side); return m.length ? m[0].id : null; }
  _sideSize(side) { return this._members(side).length; }
  _cur() { return this.innings.length ? this.innings[this.innings.length - 1] : null; }

  _log(text) {
    this.log.push(text);
    while (this.log.length > LOG_LIMIT) this.log.shift();
  }

  // -------------------------------------------------------------------------
  // Seats
  // -------------------------------------------------------------------------

  /**
   * Seat a device. `clientId` is the device's seat ticket: reclaim matches on
   * it ONLY (never name, never peer id), in any phase. Stored host-side, never
   * published. A truthy check, not `===`: null === null would match every
   * ticketless seat and every bot.
   */
  addPlayer(id, name, { isHost = false, clientId = null } = {}) {
    const clean = cleanName(name);
    if (!clean) return { ok: false, error: 'Pick a name first.' };

    if (clientId) {
      const seat = this.players.find((p) => p.clientId === clientId);
      if (seat) {
        this._remapPlayerId(seat.id, id);
        seat.online = true;
        seat.offlineSince = null;
        // A returning device may rename itself, but never into a name another
        // ONLINE player holds. Refusing would strand the seat, so it keeps the
        // name the table knows it by.
        const taken = this.players.some((p) => p !== seat && p.online
          && p.name.toLowerCase() === clean.toLowerCase());
        if (!taken) seat.name = clean;
        if (isHost) { seat.isHost = true; this.hostId = id; }
        return { ok: true, reconnected: true, playerId: id };
      }
      if (this.banned.includes(clientId)) {
        return { ok: false, error: 'The host removed you from this room.' };
      }
    }

    if (this.phase !== PHASES.LOBBY) {
      return { ok: false, error: 'That game has already started.' };
    }
    if (this.players.length >= MAX_PLAYERS) {
      return { ok: false, error: `This room is full (${MAX_PLAYERS} seats).` };
    }
    if (this.players.some((p) => p.online && p.name.toLowerCase() === clean.toLowerCase())) {
      return { ok: false, error: 'Someone in this room is already using that name.' };
    }
    this.players.push({
      id, name: clean, side: this._smallerSide(), isHost: !!isHost, isBot: false,
      online: true, clientId: clientId || null, offlineSince: null,
    });
    if (isHost) this.hostId = id;
    return { ok: true, reconnected: false, playerId: id };
  }

  _smallerSide() {
    return this._sideSize('A') <= this._sideSize('B') ? 'A' : 'B';
  }

  /** Carry every reference to a seat from one id to another (a reclaim). */
  _remapPlayerId(oldId, newId) {
    if (oldId === newId) return;
    const m = (x) => (x === oldId ? newId : x);
    const rekey = (obj) => {
      if (isPlain(obj) && Object.prototype.hasOwnProperty.call(obj, oldId)) {
        obj[newId] = obj[oldId];
        delete obj[oldId];
      }
    };
    const player = this.getPlayer(oldId);
    if (player) player.id = newId;
    this.hostId = m(this.hostId);
    if (this.toss) {
      this.toss.callerId = m(this.toss.callerId);
      this.toss.chooserId = m(this.toss.chooserId);
      if (this.toss.captains) {
        this.toss.captains.A = m(this.toss.captains.A);
        this.toss.captains.B = m(this.toss.captains.B);
      }
      if (this.toss.revealed) this.toss.revealed.winnerId = m(this.toss.revealed.winnerId);
    }
    if (this.upcoming) this.upcoming.batterId = m(this.upcoming.batterId);
    for (const inn of this.innings) {
      inn.order = inn.order.map(m);
      inn.bowlers = inn.bowlers.map(m);
      rekey(inn.lives); rekey(inn.lastBowl); rekey(inn.bat); rekey(inn.bowl);
      if (inn.streak) inn.streak.id = m(inn.streak.id);
      for (const b of inn.log) { b.batterId = m(b.batterId); b.bowlerId = m(b.bowlerId); }
    }
    if (this.lastBall) {
      this.lastBall.batterId = m(this.lastBall.batterId);
      this.lastBall.bowlerId = m(this.lastBall.bowlerId);
    }
    rekey(this.stats);
    if (this.ladderOrder) this.ladderOrder = this.ladderOrder.map(m);
    if (this.result) {
      if (Array.isArray(this.result.ranking)) for (const r of this.result.ranking) r.id = m(r.id);
      if (Array.isArray(this.result.winnerIds)) this.result.winnerIds = this.result.winnerIds.map(m);
    }
  }

  addBot() {
    if (this.phase !== PHASES.LOBBY) return { ok: false, error: 'The match has already started.' };
    if (this.players.length >= MAX_PLAYERS) {
      return { ok: false, error: `This room is full (${MAX_PLAYERS} seats).` };
    }
    const name = this._freeBotName();
    if (!name) return { ok: false, error: 'Could not name the bot.' };
    let id;
    do { id = `bot:${Math.random().toString(36).slice(2, 10)}`; }
    while (this.players.some((p) => p.id === id));
    this.players.push({
      id, name, side: this._smallerSide(), isHost: false, isBot: true,
      online: true, clientId: null, offlineSince: null,
    });
    return { ok: true, id, name };
  }

  _freeBotName() {
    const taken = new Set(this.players.map((p) => p.name.toLowerCase()));
    for (let n = 1; n <= MAX_PLAYERS + 1; n++) {
      const name = `Bot ${n}`;
      if (!taken.has(name.toLowerCase())) return name;
    }
    return null;
  }

  /** Must really be a bot: this is the fence that stops "remove" ejecting a human. */
  removeBot(id) {
    if (this.phase !== PHASES.LOBBY) return { ok: false, error: 'The match has already started.' };
    const bot = this.getPlayer(id);
    if (!bot || !bot.isBot) return { ok: false, error: 'That is not a bot.' };
    this.players = this.players.filter((p) => p.id !== id);
    return { ok: true };
  }

  /** Remove a seat (lobby only). Never the host. The kicked device's ticket is
   *  remembered so it cannot simply sit back down. */
  kick(id) {
    if (this.phase !== PHASES.LOBBY) return { ok: false, error: 'You can only remove people in the lobby.' };
    const p = this.getPlayer(id);
    if (!p) return { ok: false, error: 'No such player.' };
    if (p.id === this.hostId || p.isHost) return { ok: false, error: 'The host cannot be removed.' };
    if (p.clientId && !this.banned.includes(p.clientId)) {
      this.banned.push(p.clientId);
      if (this.banned.length > 64) this.banned.shift();
    }
    this.players = this.players.filter((q) => q.id !== id);
    return { ok: true, id, wasBot: p.isBot };
  }

  setSide(id, side) {
    if (this.phase !== PHASES.LOBBY) return { ok: false, error: 'The match has already started.' };
    if (!SIDES.includes(side)) return { ok: false, error: 'No such side.' };
    if (!this.isTeams()) return { ok: false, error: 'Sides only matter in a teams match.' };
    const p = this.getPlayer(id);
    if (!p) return { ok: false, error: 'No such player.' };
    p.side = side;
    return { ok: true };
  }

  /** Move one place earlier (-1) or later (+1) in the batting order (within the
   *  side in a teams match, in the whole line-up in a ladder). */
  movePlayer(id, dir) {
    if (this.phase !== PHASES.LOBBY) return { ok: false, error: 'The match has already started.' };
    const from = this.seatOf(id);
    if (from < 0) return { ok: false, error: 'No such player.' };
    if (dir !== -1 && dir !== 1) return { ok: false, error: 'No such move.' };
    const me = this.players[from];
    let to = from + dir;
    while (to >= 0 && to < this.players.length
      && this.isTeams() && this.players[to].side !== me.side) to += dir;
    if (to < 0 || to >= this.players.length) return { ok: false, error: 'Already at the end.' };
    [this.players[from], this.players[to]] = [this.players[to], this.players[from]];
    return { ok: true };
  }

  /** Shuffle the batting order; in a teams match, also deal the sides afresh
   *  (balanced, A gets the extra seat). */
  shuffle() {
    if (this.phase !== PHASES.LOBBY) return { ok: false, error: 'The match has already started.' };
    this.players = shuffle(this.players);
    if (this.isTeams()) {
      const half = Math.ceil(this.players.length / 2);
      this.players.forEach((p, i) => { p.side = i < half ? 'A' : 'B'; });
    }
    return { ok: true };
  }
  randomizeOrder() { return this.shuffle(); }

  /**
   * A connection dropped. In the lobby the seat is released. In a match it is
   * HELD (online=false) so the seat can be reclaimed by ticket; picks for an
   * absent seat are made by expire() after OFFLINE_AUTOPICK_MS.
   */
  markOffline(id, now = Date.now()) {
    const p = this.getPlayer(id);
    if (!p) return;
    if (this.phase === PHASES.LOBBY) {
      this.players = this.players.filter((q) => q.id !== id);
      return;
    }
    if (p.online) { p.online = false; p.offlineSince = now; }
  }

  /**
   * Take ownership of a restored snapshot after the host's tab reloaded. The
   * host's seat is remapped onto the live host id (found by clientId, falling
   * back to isHost); every other human is marked offline (their peer ids died
   * with the old tab) and gets a fresh grace period; wall-clock deadlines are
   * RE-ARMED, never expired.
   */
  resumeAsHost(hostId, clientId = null, now = Date.now()) {
    const seat = (clientId && this.players.find((p) => p.clientId === clientId))
      || this.players.find((p) => p.isHost) || null;
    if (seat) this._remapPlayerId(seat.id, hostId);
    for (const p of this.players) {
      p.online = !!p.isBot || p.id === hostId;
      p.offlineSince = p.online ? null : now;
      if (p.id === hostId) p.isHost = true;
    }
    this.hostId = hostId;
    this.openedAt = now;
    if (this.phase === PHASES.BREAK) { this.deadline = now + BREAK_MS; this.windowMs = BREAK_MS; }
    else if (this.phase === PHASES.TOSS || this.phase === PHASES.CHOOSE || this.phase === PHASES.BALL) {
      const t = this.config.timer;
      this.windowMs = t > 0 ? t * 1000 : 0;
      this.deadline = t > 0 ? now + this.windowMs : null;
    }
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Setup
  // -------------------------------------------------------------------------
  setConfig(patch) {
    if (this.phase !== PHASES.LOBBY) return { ok: false, error: 'The match has already started.' };
    this.config = normalizeConfig({ ...this.config, ...patch });
    return { ok: true };
  }

  applyPreset(name) {
    if (this.phase !== PHASES.LOBBY) return { ok: false, error: 'The match has already started.' };
    if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(PRESETS, name)) {
      return { ok: false, error: 'Unknown preset.' };
    }
    return this.setConfig(PRESETS[name].patch);
  }

  startBlocker() { return configBlocker(this.config, this.players); }

  start(actorId, now = Date.now()) {
    if (actorId !== this.hostId) return { ok: false, error: 'Only the host can start the match.' };
    if (this.phase !== PHASES.LOBBY) return { ok: false, error: 'The match has already started.' };
    const blocker = this.startBlocker();
    if (blocker) return { ok: false, error: blocker };

    this._clearMatch();
    this.config = normalizeConfig(this.config);
    for (const p of this.players) this.stats[p.id] = blankStats();
    this._log(this.isTeams() ? 'Match on. Teams.' : 'Match on. Ladder: everyone bats once.');

    if (!this.isTeams()) {
      this.ladderOrder = this.players.map((p) => p.id);
      this._startInnings({ kind: 'main', battingSide: null, batterId: this.ladderOrder[0], target: null, superIndex: 0 }, now);
      return { ok: true };
    }
    const captains = { A: this._captain('A'), B: this._captain('B') };
    if (this.config.toss === 'random') {
      const winnerSide = randPick(SIDES);
      this.toss = {
        mode: 'random', stage: 'choose', callerId: captains.A, captains, call: null,
        revealed: { coin: true, nums: null, sum: null, parity: null, callerWon: winnerSide === 'A', winnerSide, winnerId: captains[winnerSide] },
        chooserId: captains[winnerSide], choice: null,
      };
      this._log(`Coin toss: ${sideName(winnerSide)} win it.`);
      this.phase = PHASES.CHOOSE;
    } else {
      this.toss = {
        mode: 'hand', stage: 'call', callerId: captains.A, captains, call: null,
        revealed: null, chooserId: null, choice: null,
      };
      this.phase = PHASES.TOSS;
    }
    this._openWindow(now, false);
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Toss and choice
  // -------------------------------------------------------------------------
  tossCall(actorId, call, now = Date.now()) {
    if (this.phase !== PHASES.TOSS || this.toss.stage !== 'call') return { ok: false, error: 'There is no toss call to make.' };
    if (actorId !== this.toss.callerId) return { ok: false, error: `Only ${this._name(this.toss.callerId)} calls the toss.` };
    if (!CALLS.includes(call)) return { ok: false, error: 'Call odd or even.' };
    this._doTossCall(call, now);
    return { ok: true };
  }

  _doTossCall(call, now) {
    this.toss.call = call;
    this.toss.stage = 'pick';
    this._log(`${this._name(this.toss.callerId)} calls ${call}.`);
    this._openWindow(now, false);
  }

  tossPick(actorId, n, now = Date.now()) {
    if (this.phase !== PHASES.TOSS || this.toss.stage !== 'pick') return { ok: false, error: 'There is no toss number to pick.' };
    const side = this._tossSideOf(actorId);
    if (!side) return { ok: false, error: 'Only the two captains pick a number for the toss.' };
    if (this.tossPicks[side] != null) return { ok: false, error: 'You already picked.' };
    const legal = rangeNumbers(this.config.range);
    if (!legal.includes(n)) return { ok: false, error: this._rangeSentence() };
    this._doTossPick(side, n, now);
    return { ok: true };
  }

  _tossSideOf(id) {
    if (!this.toss) return null;
    if (this.toss.captains.A === id) return 'A';
    if (this.toss.captains.B === id) return 'B';
    return null;
  }

  _doTossPick(side, n, now) {
    this.tossPicks[side] = n;
    if (this.tossPicks.A == null || this.tossPicks.B == null) return;
    const a = this.tossPicks.A, b = this.tossPicks.B;
    const sum = a + b;
    const parity = sum % 2 === 1 ? 'odd' : 'even';
    const callerWon = parity === this.toss.call;
    const winnerSide = callerWon ? 'A' : 'B';
    this.toss.revealed = {
      coin: false, nums: { A: a, B: b }, sum, parity, callerWon, winnerSide,
      winnerId: this.toss.captains[winnerSide],
    };
    this.toss.chooserId = this.toss.captains[winnerSide];
    this.toss.stage = 'choose';
    this.tossPicks = { A: null, B: null };
    this._log(`Toss: ${a} + ${b} = ${sum}, ${parity}. ${sideName(winnerSide)} win it.`);
    this.phase = PHASES.CHOOSE;
    this._openWindow(now, false);
  }

  choose(actorId, choice, now = Date.now()) {
    if (this.phase !== PHASES.CHOOSE) return { ok: false, error: 'There is nothing to choose right now.' };
    if (actorId !== this.toss.chooserId) return { ok: false, error: `Only ${this._name(this.toss.chooserId)} chooses.` };
    if (!CHOICES.includes(choice)) return { ok: false, error: 'Choose to bat or to bowl.' };
    this._doChoose(choice, now);
    return { ok: true };
  }

  _doChoose(choice, now) {
    const winner = this.toss.revealed.winnerSide;
    this.toss.choice = choice;
    this.toss.stage = 'done';
    const batting = choice === 'bat' ? winner : other(winner);
    this._log(`${sideName(winner)} choose to ${choice}.`);
    this._startInnings({ kind: 'main', battingSide: batting, batterId: null, target: null, superIndex: 0 }, now);
  }

  // -------------------------------------------------------------------------
  // Innings
  // -------------------------------------------------------------------------
  _openWindow(now, afterBall) {
    this.openedAt = now;
    const t = this.config.timer;
    if (t > 0) {
      this.windowMs = t * 1000 + (afterBall ? REVEAL_GRACE_MS : 0);
      this.deadline = now + this.windowMs;
    } else { this.windowMs = 0; this.deadline = null; }
  }

  _startInnings(spec, now) {
    const teams = this.isTeams();
    let order, bowlers;
    if (teams) {
      order = this._members(spec.battingSide).map((p) => p.id);
      bowlers = this._members(other(spec.battingSide)).map((p) => p.id);
    } else {
      const ids = this.ladderOrder;
      const at = ids.indexOf(spec.batterId);
      order = [spec.batterId];
      bowlers = [];
      for (let i = 1; i < ids.length; i++) bowlers.push(ids[(at + i) % ids.length]);
    }
    const isSuper = spec.kind === 'super';
    const livesEach = isSuper ? 1 : this.config.lives;
    const lives = {};
    for (const id of order) lives[id] = livesEach;
    const overs = this.config.overs;
    const inn = {
      index: this.innings.length, kind: spec.kind, superIndex: spec.superIndex || 0,
      battingSide: teams ? spec.battingSide : null,
      order, bowlers, bowlerOffset: isSuper ? (spec.superIndex % Math.max(1, bowlers.length)) : 0,
      lives, wicketLimit: order.length * livesEach,
      maxBalls: isSuper ? SUPER_OVER_BALLS : (overs > 0 ? overs * BALLS_PER_OVER : null),
      target: spec.target == null ? null : spec.target,
      runs: 0, wickets: 0, balls: 0, extras: 0,
      freeHit: false, lastBowl: {}, streak: { id: null, n: null, len: 0 },
      bat: {}, bowl: {}, log: [], logDropped: 0, done: false, endReason: null,
    };
    this.innings.push(inn);
    this.upcoming = null;
    this.phase = PHASES.BALL;
    const who = teams ? sideName(inn.battingSide) : this._name(spec.batterId);
    const lead = isSuper ? `Super over ${inn.superIndex}: ` : '';
    this._log(`${lead}${who} to bat${inn.target != null ? `, target ${inn.target}` : ''}.`);
    this._openBall(now, false);
  }

  _strikerOf(inn) {
    if (!inn || inn.done) return null;
    for (const id of inn.order) if (inn.lives[id] > 0) return id;
    return null;
  }

  _bowlerOf(inn) {
    if (!inn || inn.done || !inn.bowlers.length) return null;
    const over = Math.floor(inn.balls / BALLS_PER_OVER);
    return inn.bowlers[(over + inn.bowlerOffset) % inn.bowlers.length];
  }

  _openBall(now, afterBall) {
    this.pending = { bat: null, bowl: null };
    this._openWindow(now, afterBall);
  }

  _streakOf(inn, strikerId) {
    const s = inn.streak;
    return s && s.id === strikerId ? { streakNum: s.n, streakLen: s.len } : { streakNum: null, streakLen: 0 };
  }

  _legalFor(inn, role) {
    if (role === 'bat') return legalNumbers(this.config, { role: 'bat', ...this._streakOf(inn, this._strikerOf(inn)) });
    return legalNumbers(this.config, { role: 'bowl' });
  }

  _rangeSentence() {
    const nums = rangeNumbers(this.config.range);
    return `Pick a number from ${nums[0]} to ${nums[nums.length - 1]}.`;
  }

  /** Submit a ball pick. The batter and the bowler each pick once; the second
   *  pick resolves the ball. */
  pick(actorId, n, now = Date.now()) {
    if (this.phase !== PHASES.BALL) return { ok: false, error: 'There is no ball to play right now.' };
    const inn = this._cur();
    const role = this._roleOf(inn, actorId);
    if (!role) return { ok: false, error: 'You are fielding this ball. Only the batter and the bowler pick.' };
    if (this.pending[role] != null) return { ok: false, error: 'You already picked.' };
    if (!Number.isInteger(n) || !rangeNumbers(this.config.range).includes(n)) {
      return { ok: false, error: this._rangeSentence() };
    }
    if (!this._legalFor(inn, role).includes(n)) {
      return { ok: false, error: `You cannot show ${n} again: no more than ${this.config.repeatCap} in a row.` };
    }
    this._doPick(role, n, now);
    return { ok: true };
  }

  _roleOf(inn, id) {
    if (!inn || inn.done) return null;
    if (id === this._strikerOf(inn)) return 'bat';
    if (id === this._bowlerOf(inn)) return 'bowl';
    return null;
  }

  _doPick(role, n, now) {
    this.pending[role] = n;
    if (this.pending.bat != null && this.pending.bowl != null) this._resolve(now);
  }

  _resolve(now) {
    const inn = this._cur();
    const bat = this.pending.bat, bowl = this.pending.bowl;
    const strikerId = this._strikerOf(inn);
    const bowlerId = this._bowlerOf(inn);
    this.pending = { bat: null, bowl: null };

    const prev = Object.prototype.hasOwnProperty.call(inn.lastBowl, bowlerId) ? inn.lastBowl[bowlerId] : null;
    const r = resolveBall(this.config, { freeHit: inn.freeHit, prevBowlByBowler: prev }, bat, bowl);

    const card = inn.bat[strikerId] || (inn.bat[strikerId] = blankCard());
    const bcard = inn.bowl[bowlerId] || (inn.bowl[bowlerId] = blankBowl());
    const sb = this.stats[strikerId] || (this.stats[strikerId] = blankStats());
    const sw = this.stats[bowlerId] || (this.stats[bowlerId] = blankStats());

    inn.runs += r.runs;
    inn.extras += r.extras;
    inn.lastBowl[bowlerId] = bowl;
    inn.freeHit = r.nextFreeHit;
    const st = inn.streak;
    if (st.id === strikerId && st.n === bat) st.len += 1;
    else { st.id = strikerId; st.n = bat; st.len = 1; }

    card.deliveries += 1;
    card.runs += r.batRuns; sb.bat.runs += r.batRuns;
    if (r.six) { card.sixes += 1; sb.bat.sixes += 1; }
    bcard.runs += r.runs; sw.bowl.runs += r.runs;
    if (r.legal) {
      inn.balls += 1;
      card.balls += 1; sb.bat.balls += 1;
      bcard.balls += 1; sw.bowl.balls += 1;
    }
    if (r.out) {
      inn.wickets += 1;
      inn.lives[strikerId] -= 1;
      card.outs += 1; sb.bat.outs += 1;
      bcard.wickets += 1; sw.bowl.wickets += 1;
    }

    this.ballSeq += 1;
    const entry = {
      seq: this.ballSeq, n: inn.log.length + inn.logDropped + 1, over: oversString(inn.balls),
      batterId: strikerId, bowlerId, bat, bowl, runs: r.runs, extras: r.extras,
      out: r.out, noBall: r.noBall, freeHit: r.freeHit, legal: r.legal, six: r.six, dot: r.dot,
      token: '', runsAfter: inn.runs, wicketsAfter: inn.wickets,
    };
    entry.token = ballToken(entry);
    inn.log.push(entry);
    while (inn.log.length > INNINGS_LOG_LIMIT) { inn.log.shift(); inn.logDropped += 1; }

    const text = this._ballText(entry);
    this.lastBall = {
      seq: entry.seq, inningsIndex: inn.index, over: entry.over,
      batterId: strikerId, bowlerId, bat, bowl, runs: r.runs, batRuns: r.batRuns, extras: r.extras,
      out: r.out, noBall: r.noBall, freeHit: r.freeHit, legal: r.legal, six: r.six, dot: r.dot,
      nextFreeHit: r.nextFreeHit, token: entry.token, text,
    };
    this.lastBallAt = now;
    this._log(text);

    const reason = this._endReason(inn);
    if (reason) this._endInnings(inn, reason, now);
    else this._openBall(now, true);
  }

  _ballText(e) {
    const a = this._name(e.batterId), b = this._name(e.bowlerId);
    const head = `${a} ${e.bat}, ${b} ${e.bowl}: `;
    if (e.noBall) return `${head}NO BALL! +${e.runs}. Free hit next.`;
    if (e.out) return `${head}OUT!`;
    if (e.six) return `${head}SIX!${e.freeHit ? ' (free hit)' : ''}`;
    if (e.runs === 0) return `${head}dot ball.${e.freeHit ? ' (free hit)' : ''}`;
    return `${head}${plural(e.runs, 'run')}.${e.freeHit ? ' (free hit)' : ''}`;
  }

  _endReason(inn) {
    if (inn.target != null && inn.runs >= inn.target) return 'target';
    if (inn.wickets >= inn.wicketLimit) return 'allOut';
    if (inn.maxBalls != null && inn.balls >= inn.maxBalls) return 'overs';
    return null;
  }

  _toBreak(now) {
    this.phase = PHASES.BREAK;
    this.deadline = now + BREAK_MS;
    this.windowMs = BREAK_MS;
    this.openedAt = now;
  }

  _endInnings(inn, reason, now) {
    inn.done = true;
    inn.endReason = reason;
    const who = this.isTeams() ? sideName(inn.battingSide) : this._name(inn.order[0]);
    this._log(`Innings over: ${who} ${inn.runs}/${inn.wickets} (${oversString(inn.balls)} ov).`);

    if (!this.isTeams()) {
      const done = this.innings.length;
      if (done < this.ladderOrder.length) {
        this.upcoming = { kind: 'main', battingSide: null, batterId: this.ladderOrder[done], target: null, superIndex: 0 };
        this._toBreak(now);
      } else this._finishLadder(now);
      return;
    }

    if (inn.target == null) {
      // First innings of a main match or of a super over: the other side chases.
      this.upcoming = {
        kind: inn.kind, battingSide: other(inn.battingSide), batterId: null,
        target: inn.runs + 1, superIndex: inn.superIndex,
      };
      this._toBreak(now);
      return;
    }

    // A chase has finished.
    if (inn.runs >= inn.target) {
      this._finishTeams(now, inn.battingSide, 'wickets', inn.wicketLimit - inn.wickets, inn.superIndex);
    } else if (inn.runs === inn.target - 1) {
      this._tieOrSuper(inn, now);
    } else {
      this._finishTeams(now, other(inn.battingSide), 'runs', inn.target - 1 - inn.runs, inn.superIndex);
    }
  }

  _tieOrSuper(inn, now) {
    if (this.config.superOver && this.superOverCount < MAX_SUPER_OVERS) {
      this.superOverCount += 1;
      this._log(`Scores level. Super over ${this.superOverCount}!`);
      this.upcoming = {
        kind: 'super', battingSide: inn.battingSide, batterId: null, target: null,
        superIndex: this.superOverCount,
      };
      this._toBreak(now);
      return;
    }
    this.result = {
      kind: 'tie', winnerSide: null, loserSide: null, by: null, amount: 0, superOver: this.superOverCount,
      margin: 'Match tied', text: 'Match tied.',
    };
    this._finishAll(now);
  }

  _finishTeams(now, winnerSide, by, amount, superOver) {
    const unit = by === 'runs' ? plural(amount, 'run') : plural(amount, 'wicket');
    const margin = `${superOver ? 'in the super over ' : ''}by ${unit}`;
    this.result = {
      kind: 'win', winnerSide, loserSide: other(winnerSide), by, amount, superOver,
      margin, text: `${sideName(winnerSide)} won ${margin}.`,
    };
    this._finishAll(now);
  }

  _ladderRows() {
    const order = this.ladderOrder || [];
    const rows = order.map((id) => {
      const inn = this.innings.find((i) => i.order[0] === id);
      if (!inn) return { id, runs: 0, balls: 0, outs: 0, state: 'waiting', rank: null };
      return { id, runs: inn.runs, balls: inn.balls, outs: inn.wickets, state: inn.done ? 'done' : 'batting', rank: null };
    });
    const started = rows.filter((r) => r.state !== 'waiting')
      .sort((x, y) => (y.runs - x.runs) || (x.balls - y.balls));
    started.forEach((r, i) => {
      const prev = started[i - 1];
      r.rank = prev && prev.runs === r.runs && prev.balls === r.balls ? prev.rank : i + 1;
    });
    const waiting = rows.filter((r) => r.state === 'waiting');
    return [...started, ...waiting];
  }

  _finishLadder(now) {
    const ranking = this._ladderRows().map((r) => ({ id: r.id, rank: r.rank, runs: r.runs, balls: r.balls, outs: r.outs }));
    const winners = ranking.filter((r) => r.rank === 1);
    const top = winners[0];
    const names = winners.map((w) => this._name(w.id));
    const margin = `with ${plural(top.runs, 'run')}`;
    const text = winners.length === 1
      ? `${names[0]} won ${margin}.`
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} share first place on ${plural(top.runs, 'run')}.`;
    this.result = {
      kind: 'ladder', winnerSide: null, winnerIds: winners.map((w) => w.id), ranking,
      shared: winners.length > 1, margin, text,
    };
    this._finishAll(now);
  }

  _finishAll(now) {
    this.phase = PHASES.OVER;
    this.deadline = null;
    this.windowMs = 0;
    this.upcoming = null;
    this.pending = { bat: null, bowl: null };
    this._log(this.result.text);
  }

  /** Host: skip the rest of the break. */
  proceed(actorId, now = Date.now()) {
    if (actorId !== this.hostId) return { ok: false, error: 'Only the host can continue.' };
    if (this.phase !== PHASES.BREAK) return { ok: false, error: 'There is no break to skip.' };
    this._advance(now);
    return { ok: true };
  }

  _advance(now) {
    const u = this.upcoming;
    if (!u) { this._finishAll(now); return; }
    this._startInnings(u, now);
  }

  /** Over -> lobby with the same seats and setup; scores cleared. */
  rematch(actorId, now = Date.now()) {
    if (actorId !== this.hostId) return { ok: false, error: 'Only the host can start a rematch.' };
    if (this.phase !== PHASES.OVER) return { ok: false, error: 'The match is not over yet.' };
    this.players = this.players.filter((p) => p.online || p.isBot);
    for (const p of this.players) p.offlineSince = null;
    this._clearMatch();
    this.phase = PHASES.LOBBY;
    this.gamesPlayed += 1;
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // The clock
  // -------------------------------------------------------------------------

  /** Who still owes an action right now. */
  _outstanding() {
    const out = [];
    if (this.phase === PHASES.TOSS && this.toss) {
      if (this.toss.stage === 'call') out.push({ id: this.toss.callerId, kind: 'tossCall' });
      else if (this.toss.stage === 'pick') {
        for (const s of SIDES) if (this.tossPicks[s] == null) out.push({ id: this.toss.captains[s], kind: 'tossPick', side: s });
      }
    } else if (this.phase === PHASES.CHOOSE && this.toss) {
      out.push({ id: this.toss.chooserId, kind: 'choose' });
    } else if (this.phase === PHASES.BALL) {
      const inn = this._cur();
      const s = this._strikerOf(inn), b = this._bowlerOf(inn);
      if (s && this.pending.bat == null) out.push({ id: s, kind: 'bat' });
      if (b && this.pending.bowl == null) out.push({ id: b, kind: 'bowl' });
    }
    return out;
  }

  _isDue(o, now) {
    if (this.deadline != null && now >= this.deadline) return true;
    const p = this.getPlayer(o.id);
    if (p && !p.online && !p.isBot) {
      const since = Math.max(Number.isFinite(p.offlineSince) ? p.offlineSince : 0, this.openedAt || 0);
      return now >= since + OFFLINE_AUTOPICK_MS;
    }
    return false;
  }

  _auto(o, now) {
    const name = this._name(o.id);
    if (o.kind === 'tossCall') this._doTossCall('odd', now);
    else if (o.kind === 'tossPick') this._doTossPick(o.side, randPick(rangeNumbers(this.config.range)), now);
    else if (o.kind === 'choose') this._doChoose('bat', now);
    else {
      const inn = this._cur();
      this._doPick(o.kind, randPick(this._legalFor(inn, o.kind)), now);
    }
    return name;
  }

  /**
   * Advance anything the clock owes: a break that has run out, a pick window
   * that has closed (random legal pick for whoever has not picked), an absent
   * human past OFFLINE_AUTOPICK_MS. Returns true if anything changed.
   */
  expire(now = Date.now()) {
    if (this.phase === PHASES.BREAK) {
      if (this.deadline != null && now >= this.deadline) { this._advance(now); return true; }
      return false;
    }
    if (this.phase !== PHASES.TOSS && this.phase !== PHASES.CHOOSE && this.phase !== PHASES.BALL) return false;
    let changed = false;
    for (let guard = 0; guard < 6; guard++) {
      const due = this._outstanding().find((o) => this._isDue(o, now));
      if (!due) break;
      this._auto(due, now);
      changed = true;
    }
    return changed;
  }

  // -------------------------------------------------------------------------
  // Snapshot — host reload only, never sent anywhere
  // -------------------------------------------------------------------------
  snapshot() {
    return plainCopy({
      v: 1,
      phase: this.phase, hostId: this.hostId, players: this.players, config: this.config,
      banned: this.banned, deadline: this.deadline, windowMs: this.windowMs, openedAt: this.openedAt,
      toss: this.toss, tossPicks: this.tossPicks, innings: this.innings, upcoming: this.upcoming,
      superOverCount: this.superOverCount, pending: this.pending, lastBall: this.lastBall,
      lastBallAt: this.lastBallAt, ballSeq: this.ballSeq, result: this.result, stats: this.stats,
      log: this.log, gamesPlayed: this.gamesPlayed, ladderOrder: this.ladderOrder,
    });
  }

  /** Load a snapshot or refuse it and leave a fresh lobby. Returns a boolean. */
  restore(s) {
    this.reset();
    if (snapshotProblem(s)) return false;
    try {
      this.phase = s.phase;
      this.hostId = s.hostId == null ? null : s.hostId;
      this.config = normalizeConfig(s.config);
      this.players = s.players.map((p) => ({
        id: p.id, name: cleanName(p.name), side: SIDES.includes(p.side) ? p.side : 'A',
        isHost: !!p.isHost, isBot: !!p.isBot, online: !!p.online,
        clientId: typeof p.clientId === 'string' ? p.clientId : null,
        offlineSince: Number.isFinite(p.offlineSince) ? p.offlineSince : null,
      }));
      this.banned = s.banned.slice(0, 64);
      this.deadline = s.deadline == null ? null : s.deadline;
      this.windowMs = s.windowMs == null ? 0 : s.windowMs;
      this.openedAt = s.openedAt == null ? 0 : s.openedAt;
      this.toss = s.toss ? plainCopy(s.toss) : null;
      this.tossPicks = {
        A: Number.isInteger(s.tossPicks && s.tossPicks.A) ? s.tossPicks.A : null,
        B: Number.isInteger(s.tossPicks && s.tossPicks.B) ? s.tossPicks.B : null,
      };
      this.innings = s.innings.map((i) => plainCopy(i));
      this.upcoming = s.upcoming ? plainCopy(s.upcoming) : null;
      this.superOverCount = s.superOverCount;
      this.pending = {
        bat: Number.isInteger(s.pending.bat) ? s.pending.bat : null,
        bowl: Number.isInteger(s.pending.bowl) ? s.pending.bowl : null,
      };
      this.lastBall = s.lastBall ? plainCopy(s.lastBall) : null;
      this.lastBallAt = s.lastBallAt == null ? 0 : s.lastBallAt;
      this.ballSeq = s.ballSeq;
      this.result = s.result ? plainCopy(s.result) : null;
      this.stats = s.stats ? plainCopy(s.stats) : {};
      this.log = s.log.filter((l) => typeof l === 'string').slice(-LOG_LIMIT);
      this.gamesPlayed = s.gamesPlayed == null ? 0 : s.gamesPlayed;
      this.ladderOrder = s.ladderOrder ? s.ladderOrder.slice() : null;
      // Smoke test: if anything the UI walks would throw, refuse the blob.
      this.publicState(0);
      for (const p of this.players) this.privateStateFor(p.id);
      return true;
    } catch (_) {
      this.reset();
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Views
  // -------------------------------------------------------------------------
  _statsView() {
    const out = {};
    for (const id of Object.keys(this.stats)) {
      const s = this.stats[id];
      out[id] = { bat: { ...s.bat }, bowl: { ...s.bowl } };
    }
    return out;
  }

  _teamsOf() {
    if (!this.isTeams()) return null;
    const mk = (s) => {
      const members = this._members(s);
      const cap = members[0] || null;
      const label = members.length === 1 ? cap.name : cap ? `${cap.name}'s XI` : sideName(s);
      return {
        name: sideName(s), label, captainId: cap ? cap.id : null, captainName: cap ? cap.name : null,
        memberIds: members.map((p) => p.id), size: members.length,
      };
    };
    return { A: mk('A'), B: mk('B') };
  }

  _inningsSummary(inn) {
    const teams = this.isTeams();
    const striker = this._strikerOf(inn);
    const bowler = this._bowlerOf(inn);
    const runsNeeded = inn.target != null ? Math.max(0, inn.target - inn.runs) : null;
    const ballsLeft = inn.maxBalls != null ? Math.max(0, inn.maxBalls - inn.balls) : null;
    let needText = null;
    if (runsNeeded != null) needText = ballsLeft != null ? `Need ${runsNeeded} off ${ballsLeft}` : `Need ${runsNeeded}`;
    const stk = this._streakOf(inn, striker);
    return {
      index: inn.index, kind: inn.kind, isSuper: inn.kind === 'super', superIndex: inn.superIndex,
      battingSide: inn.battingSide,
      battingName: teams ? sideName(inn.battingSide) : this._name(inn.order[0]),
      batterId: striker || inn.order[0], strikerId: striker, bowlerId: bowler,
      runs: inn.runs, wickets: inn.wickets, wicketLimit: inn.wicketLimit,
      balls: inn.balls, overs: oversString(inn.balls), extras: inn.extras,
      maxBalls: inn.maxBalls, oversLimit: inn.maxBalls == null ? null : inn.maxBalls / BALLS_PER_OVER,
      target: inn.target, runsNeeded, ballsLeft, needText,
      freeHit: inn.freeHit, strikerLives: striker ? inn.lives[striker] : 0,
      batStreak: stk.streakNum == null ? null : { num: stk.streakNum, len: stk.streakLen },
      done: inn.done, endReason: inn.endReason,
    };
  }

  _inningsView(inn) {
    const batting = inn.order.map((id) => {
      const c = inn.bat[id] || blankCard();
      const left = inn.lives[id];
      const isStriker = !inn.done && id === this._strikerOf(inn);
      let status;
      if (left === 0) status = 'out';
      else if (isStriker) status = 'batting';
      else if (c.deliveries > 0 || left < (inn.kind === 'super' ? 1 : this.config.lives)) status = 'not out';
      else status = inn.done ? 'did not bat' : 'yet to bat';
      return {
        id, name: this._name(id), runs: c.runs, balls: c.balls, outs: c.outs, sixes: c.sixes,
        livesLeft: left, status,
      };
    });
    const bowling = inn.bowlers.filter((id) => inn.bowl[id]).map((id) => {
      const c = inn.bowl[id];
      return { id, name: this._name(id), balls: c.balls, overs: oversString(c.balls), runs: c.runs, wickets: c.wickets };
    });
    return {
      ...this._inningsSummary(inn), log: inn.log.map((e) => ({ ...e })), logDropped: inn.logDropped,
      batting, bowling,
    };
  }

  _tossView() {
    const t = this.toss;
    if (!t) return null;
    return {
      mode: t.mode, stage: t.stage, callerId: t.callerId, captains: { ...t.captains }, call: t.call,
      picked: { A: this.tossPicks.A != null, B: this.tossPicks.B != null },
      revealed: t.revealed ? { ...t.revealed, nums: t.revealed.nums ? { ...t.revealed.nums } : null } : null,
      chooserId: t.chooserId, choice: t.choice,
    };
  }

  _ladderView() {
    if (this.isTeams() || !this.ladderOrder) return null;
    return {
      order: this.ladderOrder.slice(),
      standings: this._ladderRows().map((r) => ({ ...r, name: this._name(r.id) })),
    };
  }

  _upcomingView() {
    const u = this.upcoming;
    if (!u) return null;
    const teams = this.isTeams();
    return {
      kind: u.kind, isSuper: u.kind === 'super', superIndex: u.superIndex || 0,
      battingSide: u.battingSide, batterId: u.batterId,
      battingName: teams ? sideName(u.battingSide) : this._name(u.batterId),
      target: u.target,
    };
  }

  _resultView() {
    const r = this.result;
    if (!r) return null;
    const out = plainCopy(r);
    if (Array.isArray(out.ranking)) for (const x of out.ranking) x.name = this._name(x.id);
    if (Array.isArray(out.winnerIds)) out.winnerNames = out.winnerIds.map((id) => this._name(id));
    if (out.winnerSide) {
      const t = this._teamsOf();
      out.winnerName = sideName(out.winnerSide);
      out.winnerLabel = t ? t[out.winnerSide].label : out.winnerName;
    }
    return out;
  }

  /**
   * Everything every device may see. No clientId, no pending pick, no toss
   * number until both are in.
   */
  publicState(now = Date.now()) {
    const inn = this._cur();
    const showCurrent = inn && (this.phase === PHASES.BALL || this.phase === PHASES.BREAK || this.phase === PHASES.OVER);
    const captainIds = new Set();
    if (this.isTeams()) for (const s of SIDES) { const c = this._captain(s); if (c) captainIds.add(c); }
    const teams = this.isTeams();
    return {
      phase: this.phase, hostId: this.hostId, hostNow: now, gamesPlayed: this.gamesPlayed,
      config: { ...this.config }, preset: presetMatching(this.config),
      numbers: rangeNumbers(this.config.range),
      blocker: this.phase === PHASES.LOBBY ? this.startBlocker() : null,
      players: this.players.map((p) => ({
        id: p.id, name: p.name, side: teams ? p.side : null, isBot: p.isBot, isHost: p.isHost,
        online: p.online, isCaptain: captainIds.has(p.id),
      })),
      sides: this._teamsOf(),
      ladder: this._ladderView(),
      toss: this._tossView(),
      current: showCurrent ? this._inningsSummary(inn) : null,
      innings: this.innings.map((i) => this._inningsView(i)),
      picked: this.phase === PHASES.BALL
        ? { bat: this.pending.bat != null, bowl: this.pending.bowl != null }
        : { bat: false, bowl: false },
      lastBall: this.lastBall ? { ...this.lastBall } : null,
      freeHit: !!(showCurrent && inn && !inn.done && inn.freeHit),
      deadline: this.deadline, windowMs: this.windowMs,
      upcoming: this._upcomingView(),
      superOverCount: this.superOverCount, maxSuperOvers: MAX_SUPER_OVERS,
      stats: this._statsView(),
      result: this._resultView(),
      log: this.log.slice(),
    };
  }

  /** One seat's own slice. Null when the id holds no seat. */
  privateStateFor(id) {
    const p = this.getPlayer(id);
    if (!p) return null;
    const out = {
      playerId: id, name: p.name, side: this.isTeams() ? p.side : null,
      isHost: !!p.isHost, isCaptain: this.isTeams() && this._captain(p.side) === id,
      role: null, action: null,
      isMyTurnToPick: false, mustCallToss: false, mustTossPick: false, mustChoose: false,
      pendingPick: null, legalNumbers: [], blockedNumber: null,
    };
    if (this.phase === PHASES.TOSS && this.toss) {
      if (this.toss.stage === 'call' && id === this.toss.callerId) {
        out.action = 'tossCall'; out.mustCallToss = true;
      } else if (this.toss.stage === 'pick') {
        const s = this._tossSideOf(id);
        if (s) {
          if (this.tossPicks[s] == null) {
            out.action = 'tossPick'; out.mustTossPick = true; out.isMyTurnToPick = true;
            out.legalNumbers = rangeNumbers(this.config.range);
          } else out.pendingPick = this.tossPicks[s];
        }
      }
    } else if (this.phase === PHASES.CHOOSE && this.toss && id === this.toss.chooserId) {
      out.action = 'choose'; out.mustChoose = true;
    } else if (this.phase === PHASES.BALL) {
      const inn = this._cur();
      const role = this._roleOf(inn, id);
      if (role) {
        out.role = role;
        if (role === 'bat') {
          const all = rangeNumbers(this.config.range);
          const legal = this._legalFor(inn, 'bat');
          out.blockedNumber = all.find((n) => !legal.includes(n)) ?? null;
        }
        if (this.pending[role] == null) {
          out.action = 'pick'; out.isMyTurnToPick = true;
          out.legalNumbers = this._legalFor(inn, role);
        } else out.pendingPick = this.pending[role];
      }
    }
    return out;
  }

  /** A bit of host-facing info for the lobby listing (kept from bluff). */
  lobbyInfo(hostName) {
    return {
      hostName: hostName || '', playerCount: this.players.length, phase: this.phase,
      joinable: this.phase === PHASES.LOBBY && this.players.length < MAX_PLAYERS,
    };
  }
}
