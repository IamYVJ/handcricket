// ============================================================================
// intents.js — The one dispatcher that turns a wire message into an engine call.
//
// Transport-neutral: no sockets, no peer ids. The caller supplies the actor's
// playerId (already decided, already prefixed) and handles the result. The
// host's OWN taps go through here too, so the local path is the tested path,
// and an authoritative server could later own the same function.
//
// `now` IS AN ARGUMENT AND NEVER COMES OUT OF `msg`. The clock belongs to
// whoever owns the authority: a client that could send its own time could
// backdate a pick or arm a deadline at Infinity. msg.now / msg.t / msg.timestamp
// are not read here or anywhere downstream, and the tests fire a message
// carrying all three to prove it.
//
// Node-safe: imports guards.js (-> rules.js) only.
// ============================================================================

import {
  validPick, validCall, validChoice, validSide, validDir, validPresetName,
  validConfigPatch, validPlayerId,
} from './guards.js';
import { rangeBounds } from './rules.js';

// Anyone at the table may send these. The engine's own turn/phase checks are the
// guard: who may pick, and when, changes every ball.
export const PLAYER_INTENTS = Object.freeze(['pick', 'tossCall', 'tossPick', 'choose']);

// Only the owner (the room's host seat) may send these.
export const OWNER_INTENTS = Object.freeze([
  'setConfig', 'preset', 'addBot', 'removeBot', 'setSide', 'movePlayer', 'shuffle',
  'start', 'continue', 'rematch', 'kick',
]);

export const GAME_INTENTS = Object.freeze([...PLAYER_INTENTS, ...OWNER_INTENTS]);

export const OWNER_REFUSAL = 'Only the host can do that.';

const NEEDS_OWNER_GUARD = new Set(OWNER_INTENTS);

/**
 * Apply one game intent.
 * @returns { handled, result }  handled=false: not a game intent (join and
 *   lifecycle belong to the transport, junk is ignored). `result` is the
 *   engine's usual { ok } / { ok:false, error }.
 */
export function applyGameIntent(engine, actorId, msg, now = Date.now()) {
  const type = msg && msg.type;
  if (typeof type !== 'string') return { handled: false, result: null };

  // One guard in front of every owner intent. The engine repeats the check for
  // start/continue/rematch, but the rest are also called directly by the host's
  // lobby UI and so carry none; the guard lives at the seam that made them
  // remotely reachable.
  if (NEEDS_OWNER_GUARD.has(type) && actorId !== engine.hostId) {
    return { handled: true, result: { ok: false, error: OWNER_REFUSAL } };
  }

  switch (type) {
    // --- anyone at the table -------------------------------------------------
    case 'pick': {
      const n = validPick(msg.n, engine.config);
      if (n === null) return done({ ok: false, error: rangeSentence(engine) });
      return done(engine.pick(actorId, n, now));
    }
    case 'tossCall': {
      const call = validCall(msg.call);
      if (!call) return done({ ok: false, error: 'Call odd or even.' });
      return done(engine.tossCall(actorId, call, now));
    }
    case 'tossPick': {
      const n = validPick(msg.n, engine.config);
      if (n === null) return done({ ok: false, error: rangeSentence(engine) });
      return done(engine.tossPick(actorId, n, now));
    }
    case 'choose': {
      const choice = validChoice(msg.choice);
      if (!choice) return done({ ok: false, error: 'Choose to bat or to bowl.' });
      return done(engine.choose(actorId, choice, now));
    }

    // --- owner only ----------------------------------------------------------
    case 'setConfig': {
      const patch = validConfigPatch(msg.patch);
      if (!patch) return done({ ok: false, error: 'That setup change was not understood.' });
      return done(engine.setConfig(patch));
    }
    case 'preset': {
      const name = validPresetName(msg.name);
      if (!name) return done({ ok: false, error: 'Unknown preset.' });
      return done(engine.applyPreset(name));
    }
    // No name on addBot: the engine names bots itself, so there is no
    // attacker-supplied string on this path.
    case 'addBot':
      return done(engine.addBot());
    case 'removeBot': {
      const id = validPlayerId(msg.id);
      if (!id) return done({ ok: false, error: 'That is not a bot.' });
      return done(engine.removeBot(id));
    }
    case 'setSide': {
      const id = validPlayerId(msg.id);
      const side = validSide(msg.side);
      if (!id || !side) return done({ ok: false, error: 'That change was not understood.' });
      return done(engine.setSide(id, side));
    }
    case 'movePlayer': {
      const id = validPlayerId(msg.id);
      const dir = validDir(msg.dir);
      if (!id || !dir) return done({ ok: false, error: 'That move was not understood.' });
      return done(engine.movePlayer(id, dir));
    }
    case 'shuffle':
      return done(engine.shuffle());
    case 'start':
      return done(engine.start(actorId, now));
    case 'continue':
      return done(engine.proceed(actorId, now));
    case 'rematch':
      return done(engine.rematch(actorId, now));
    case 'kick': {
      const id = validPlayerId(msg.id);
      if (!id) return done({ ok: false, error: 'No such player.' });
      return done(engine.kick(id));
    }
    default:
      return { handled: false, result: null };
  }
}

function rangeSentence(engine) {
  const [lo, hi] = rangeBounds(engine.config.range);
  return `Pick a number from ${lo} to ${hi}.`;
}

// An engine method that returns nothing still counts as handled, so the caller
// syncs. Defensive: every current method returns { ok }.
function done(result) {
  return { handled: true, result: result || { ok: true } };
}
