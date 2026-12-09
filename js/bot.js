// ============================================================================
// bot.js — Bots for empty seats.
//
// decide(pub, priv) is a PURE function of the public table plus the bot's OWN
// private slice, and returns a wire message ({type:'pick', n} ...) or null. A bot
// therefore sees no more than a remote player and cannot make an illegal move:
// it can only choose among priv.legalNumbers. It never reads a pending pick of
// anyone else, because none is in pub.
//
//   easy   uniform random legal number.
//   sharp  BOWLER predicts the batter: 55% of the time shows the number the
//          batter has shown most over their last 8 balls (ties random), else a
//          random one; never repeats its own previous number when no-balls are
//          on (that would gift the batter a free hit); under Reverse scoring its
//          random picks lean low (the bowler's number is the batter's runs).
//          BATTER avoids the bowler's last two numbers 60% of the time, takes
//          the biggest number on a free hit (it cannot be out), and respects the
//          repeat cap through priv.legalNumbers.
//   Toss: random call and number; bat-or-bowl: 50/50 in unlimited-overs games,
//   otherwise bats 60% of the time.
//
// createBotDriver() is ticked from the host loop with (engine, now) and acts via
// applyGameIntent. A think delay (600-1500 ms) plus a post-reveal pause (>= 1200
// ms after a ball) is stored per plan, keyed by a fingerprint of the position,
// so a stale plan is never replayed into a new one.
// ============================================================================

import { applyGameIntent } from './intents.js';
import { rand01 } from './rules.js';

export const BOT_THINK_MIN_MS = 600;
export const BOT_THINK_MAX_MS = 1500;
export const BOT_POST_REVEAL_MS = 1200;
const HISTORY = 8;

const pickOf = (list, rnd) => list[Math.min(list.length - 1, Math.floor(rnd() * list.length))];

function mostFrequent(nums, rnd) {
  const counts = new Map();
  for (const n of nums) counts.set(n, (counts.get(n) || 0) + 1);
  let best = 0;
  for (const c of counts.values()) best = Math.max(best, c);
  if (best === 0) return null;
  return pickOf([...counts.entries()].filter(([, c]) => c === best).map(([n]) => n), rnd);
}

function inningsLog(pub) {
  const cur = pub.current;
  if (!cur) return [];
  const inn = pub.innings.find((i) => i.index === cur.index);
  return inn ? inn.log : [];
}

/**
 * Choose a number for a ball. `priv.role` is 'bat' or 'bowl'.
 */
function chooseBallNumber(pub, priv, rnd) {
  const legal = priv.legalNumbers;
  const level = pub.config.botLevel === 'easy' ? 'easy' : 'sharp';
  if (level === 'easy') return pickOf(legal, rnd);

  const cur = pub.current;
  const log = inningsLog(pub);
  const cfg = pub.config;

  if (priv.role === 'bowl') {
    const mine = log.filter((b) => b.bowlerId === priv.playerId);
    const lastMine = mine.length ? mine[mine.length - 1].bowl : null;
    let options = legal;
    if (cfg.noBall && lastMine != null && legal.length > 1) {
      options = legal.filter((n) => n !== lastMine);
    }
    const theirs = log.filter((b) => b.batterId === cur.strikerId).slice(-HISTORY).map((b) => b.bat);
    const guess = mostFrequent(theirs, rnd);
    if (guess != null && options.includes(guess) && rnd() < 0.55) return guess;
    if (cfg.scoring === 'bowl') {
      const sorted = options.slice().sort((a, b) => a - b);
      return pickOf(sorted.slice(0, Math.max(1, Math.ceil(sorted.length / 2))), rnd);
    }
    return pickOf(options, rnd);
  }

  // Batter.
  if (cur && cur.freeHit && cfg.scoring === 'bat') return Math.max(...legal);
  const bowls = log.filter((b) => b.bowlerId === cur.bowlerId).slice(-2).map((b) => b.bowl);
  if (bowls.length && rnd() < 0.6) {
    const options = legal.filter((n) => !bowls.includes(n));
    if (options.length) return pickOf(options, rnd);
  }
  return pickOf(legal, rnd);
}

/**
 * The move this bot would make now, or null if nothing is owed.
 * @param pub  engine.publicState()
 * @param priv engine.privateStateFor(botId)
 */
export function decide(pub, priv, rnd = rand01) {
  if (!pub || !priv || !priv.action) return null;
  switch (priv.action) {
    case 'tossCall':
      return { type: 'tossCall', call: rnd() < 0.5 ? 'odd' : 'even' };
    case 'tossPick':
      return priv.legalNumbers.length ? { type: 'tossPick', n: pickOf(priv.legalNumbers, rnd) } : null;
    case 'choose': {
      const unlimited = pub.config.overs === 0;
      const bat = unlimited ? rnd() < 0.5 : rnd() < 0.6;
      return { type: 'choose', choice: bat ? 'bat' : 'bowl' };
    }
    case 'pick':
      return priv.legalNumbers.length ? { type: 'pick', n: chooseBallNumber(pub, priv, rnd) } : null;
    default:
      return null;
  }
}

/** A guaranteed-legal move for whatever is owed, used when planning throws.
 *  Never lets a misbehaving rnd stop the table: worst case it takes the first
 *  legal number. */
function fallbackMove(priv, rnd) {
  if (!priv || !priv.action) return null;
  if (priv.action === 'tossCall') return { type: 'tossCall', call: 'odd' };
  if (priv.action === 'choose') return { type: 'choose', choice: 'bat' };
  if (!priv.legalNumbers.length) return null;
  let n = priv.legalNumbers[0];
  try { n = pickOf(priv.legalNumbers, rnd); } catch (_) { /* keep the first */ }
  return priv.action === 'tossPick' ? { type: 'tossPick', n } : { type: 'pick', n };
}

export function createBotDriver({ rnd = rand01, thinkMin = BOT_THINK_MIN_MS, thinkMax = BOT_THINK_MAX_MS,
  postRevealMs = BOT_POST_REVEAL_MS } = {}) {
  const pending = new Map();   // botId -> { key, move, dueAt, acted }

  /**
   * A fingerprint of the decision point. Everything that distinguishes two
   * positions is in it: a stale key is not a stale decision, it is a dead game.
   */
  function positionKey(engine, priv) {
    const t = engine.toss;
    return [
      engine.gamesPlayed, engine.phase, engine.innings.length, engine.ballSeq,
      t ? t.stage : '-', t && t.call ? t.call : '-', priv.action, priv.pendingPick,
    ].join(':');
  }

  function plan(engine, pub, priv, now, key) {
    let move = null;
    try {
      move = decide(pub, priv, rnd);
    } catch (err) {
      console.warn('[bot] decide threw', err);
    }
    if (!move) move = fallbackMove(priv, rnd);
    let dueAt = now + thinkMin;
    try { dueAt += rnd() * Math.max(0, thinkMax - thinkMin); } catch (_) { /* think the minimum */ }
    if (priv.action === 'pick' && engine.lastBallAt) {
      dueAt = Math.max(dueAt, engine.lastBallAt + postRevealMs);
    }
    return { key, move, dueAt, acted: false };
  }

  function act(engine, bot, slot, priv, now) {
    let { result } = applyGameIntent(engine, bot.id, slot.move, now);
    if (result && result.ok) return true;
    // A refusal is a bug in the planner; keep the game moving with a move that
    // cannot be refused rather than leaving the table waiting on a bot.
    console.warn('[bot] move refused:', result && result.error, slot.move && slot.move.type);
    const fb = fallbackMove(priv, rnd);
    if (!fb) return false;
    ({ result } = applyGameIntent(engine, bot.id, fb, now));
    return !!(result && result.ok);
  }

  return {
    /** @returns true if the engine changed and the caller should broadcast. */
    tick(engine, now = Date.now()) {
      if (!engine || !['toss', 'choose', 'ball'].includes(engine.phase)) { pending.clear(); return false; }
      let changed = false;
      let pub = null;
      for (const bot of engine.players) {
        if (!bot.isBot) continue;
        const priv = engine.privateStateFor(bot.id);
        if (!priv || !priv.action) { pending.delete(bot.id); continue; }
        const key = positionKey(engine, priv);
        let slot = pending.get(bot.id);
        if (!slot || slot.key !== key) {
          if (!pub) pub = engine.publicState(now);
          slot = plan(engine, pub, priv, now, key);
          pending.set(bot.id, slot);
        }
        if (slot.acted || !slot.move || now < slot.dueAt) continue;
        // Set before acting: one attempt per decision, whatever happens.
        slot.acted = true;
        if (act(engine, bot, slot, priv, now)) { changed = true; pub = null; }
      }
      return changed;
    },
    reset() { pending.clear(); },
  };
}
