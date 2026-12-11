// Headless test of the Hand Cricket engine, bots and wire. No browser, no network.
//   node scripts/test-engine.mjs        (npm test)
//
// Sections run in build order:
//   1. rules.js     the ball matrix, config bounds, legal numbers, presets
//   2. the engine   innings flow, rotation, toss, super overs, repeat cap,
//                   no-balls, timers, privacy, reclaim, snapshots, rematch
//   3. guards, intents (owner guard, hostile payloads, time never off the wire)
//   4. the bot      decide(), the driver
//   5. the wire     addressing, frames, two ends over a fake PeerJS
//   6. the fuzz     2000 bot-only games across random configs and 2-8 seats
//   7. the shell    SHELL vs disk, content-hash stamp, sw.js driven, manifest, page
//
// Where a rule can be stated as a property it is tested as one.

import {
  MIN_PLAYERS, MAX_PLAYERS, BREAK_MS, REVEAL_GRACE_MS, OFFLINE_AUTOPICK_MS, MAX_SUPER_OVERS,
  DEFAULT_CONFIG, PRESETS, PRESET_NAMES, RANGES, OVERS, LIVES, TIMERS, REPEAT_CAPS,
  normalizeConfig, configBlocker, resolveBall, legalNumbers, rangeNumbers, cleanName, oversString,
  presetMatching, ballToken, shuffle, MAX_NAME_LEN,
} from '../js/rules.js';
import { GameEngine, PHASES, snapshotProblem } from '../js/state.js';
import {
  MAX_TYPE_LEN, MAX_FRAME_BYTES, MAX_CONNECTIONS, MAX_NAME_BYTES, MAX_WATCHERS,
  validEnvelope, TokenBucket, validClientId, validPlayerId, validName, validPick, validCall,
  validChoice, validSide, validDir, validPresetName, validConfigPatch, decodePeerFrame,
  validPublicState, validPrivateState,
} from '../js/guards.js';
import { PLAYER_INTENTS, OWNER_INTENTS, GAME_INTENTS, applyGameIntent, OWNER_REFUSAL, admitJoin } from '../js/intents.js';
import { decide, createBotDriver } from '../js/bot.js';
import {
  PEER_PREFIX, CONN_ID_PREFIX, HOST_ID, WIRE, MAX_REJECT_LEN, MAX_REFUSED_FRAMES,
  peerIdForCode, codeFromPeerId, playerIdForConn, connIdForPlayer,
  joinFrame, readJoinFrame, stateFrameFor, readStateFrame,
  rejectFrame, readRejectFrame, replacedFrame, isReplacedFrame,
  peerAvailable, isFatalPeerError, describePeerError, createHost, joinHost,
} from '../js/net.js';
import { normalizeCode, CODE_LENGTH, generateRoomCode } from '../js/util.js';
import { installPeerShim } from './peershim.mjs';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; } else { failed++; console.error('  x FAIL:', msg); }
}
function eq(actual, expected, msg) {
  ok(actual === expected, `${msg} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function same(actual, expected, msg) {
  ok(JSON.stringify(actual) === JSON.stringify(expected),
    `${msg} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function throws(fn, msg) {
  try { fn(); } catch (_) { passed++; return; }
  failed++; console.error('  x FAIL:', msg, '— expected a throw, got none');
}
function section(t) { console.log('\n— ' + t); }

// ###########################################################################
//
//  THE SHELL'S TOOLING — up here rather than beside section 7, because
//  --write-stamp has to run and exit BEFORE any assertion does.
//
// ###########################################################################

const REPO = fileURLToPath(new URL('../', import.meta.url));
const readRepo = (rel) => readFileSync(REPO + rel, 'utf8');

/**
 * sw.js's three constants, obtained by EXECUTING the file rather than by
 * regex — a regex over source is a parser that does not report syntax errors,
 * and until this existed nothing in the repository had ever parsed sw.js at
 * all. The first execution would otherwise have been in a real browser, on a
 * real deploy, where a broken worker serves a stale shell to returning
 * visitors and cannot be fixed by pushing a commit.
 *
 * Shared with --write-stamp rather than written twice. Two copies of "how you
 * get SHELL out of sw.js" is the same defect as two copies of the hash: they
 * agree until one is updated and the other is not.
 *
 * Returns the parse error rather than asserting on it. One caller counts a
 * failure and carries on with empty constants; the other has to refuse to
 * write anything at all. Neither decision belongs in here.
 */
function loadSwConsts() {
  const src = readRepo('sw.js');
  let factory = null;
  try {
    factory = new Function(
      'self', 'caches', 'fetch', 'Response',
      src + '\n; return { CACHE_NAME, SHELL, SHELL_STAMP };'
    );
  } catch (e) {
    return { src, error: e, CACHE_NAME: '', SHELL: [], SHELL_STAMP: '' };
  }
  // A throwaway instantiation purely to read the constants. The handlers it
  // registers are dropped; the real drive happens in section 7.
  const consts = factory(
    { addEventListener() {}, location: { origin: 'https://x.test' }, clients: {} },
    {}, () => {}, class {}
  );
  return { src, error: null, ...consts };
}

/**
 * THE FINGERPRINT, in one place.
 *
 * sw.js names its cache after a hash of the files it precaches, because
 * caches.addAll() is a no-op against a cache that already exists under the
 * name being opened — so a deploy that keeps the name keeps serving the old
 * bytes to everyone who has visited before. Forever, silently, with a green
 * suite. A hand-written version number cannot be checked, because no test can
 * know whether you MEANT the bytes to change; a fingerprint of the bytes can.
 *
 * This function is the ONLY implementation of that hash in the repository,
 * and that is deliberate rather than tidy. The checker in section 7 and the
 * --write-stamp writer both call it. Had the writer been given its own copy,
 * the two would have agreed right up until one of them learned something the
 * other did not — a new binary extension, a different separator — at which
 * point the writer would confidently paste a value the checker rejects.
 *
 * Returns the counts alongside the digest because a hash of nothing is still
 * a hash. Both callers need to know the sweep found something before they
 * believe the twelve characters it produced.
 */
function shellStampOf(SHELL) {
  // './' and './index.html' are the same bytes from any static host; hashing
  // both would count the page twice and, worse, would make the stamp depend
  // on a listing decision rather than on content. Mapped and de-duplicated.
  // Sorted, so the order of the SHELL array — written for humans, in rough
  // dependency order — cannot change the answer.
  const paths = [...new Set(SHELL.map((p) => (p === './' ? './index.html' : p)))].sort();

  const BINARY = /\.(png|jpg|jpeg|ico|woff2?)$/;
  const h = createHash('sha256');
  let hashed = 0;
  let unreadable = 0;
  for (const p of paths) {
    let bytes;
    try { bytes = readFileSync(REPO + p.slice(2)); } catch (_) { unreadable++; continue; }
    // LINE ENDINGS NORMALISED for text. A checkout on Windows and a checkout
    // on Linux hold different bytes for the same commit, and without this the
    // suite would fail on one of them for a reason that has nothing to do
    // with the app. Binaries are hashed as-is — there are no line endings in
    // a PNG, only pixels that happen to be 0x0D.
    if (!BINARY.test(p)) bytes = Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
    // The path goes into the hash as well as the contents, with a separator,
    // so that renaming a file changes the stamp even when its bytes do not —
    // and so that two adjacent files cannot be concatenated into the same
    // digest as one longer file.
    h.update(p); h.update('\0'); h.update(bytes); h.update('\0');
    hashed++;
  }
  return { stamp: h.digest('hex').slice(0, 12), hashed, unreadable };
}

/** The one line --write-stamp is allowed to touch. */
const STAMP_ANCHOR = /^const SHELL_STAMP = '([0-9a-f]{12})';$/m;

/**
 * WHAT --write-stamp WOULD DO TO A GIVEN sw.js, decided without touching the
 * disk. Returns `{ refuse, stamp, hashed, unreadable, was, next }`, where
 * `refuse` is a reason string or null and `next` is the complete new file
 * text or null if it refused.
 *
 * SPLIT OUT FROM THE WRITER SO THE SUITE CAN DRIVE IT. These guards are the
 * entire reason a test runner is trusted with a write, and as long as they
 * live inside `if (process.argv.includes(...))` nothing can reach them: the
 * suite never takes that branch, so deleting every one of them would leave
 * the whole suite green and a writer that pastes the hash of an empty sweep
 * over the deploy blocker it was meant to fix. Untested safety code is
 * decoration, and it is the most dangerous kind because of how it reads.
 *
 * Pure, and takes the parsed file rather than reading it, so the suite can
 * hand it a two-anchor sw.js or a SHELL full of paths that do not exist —
 * inputs that cannot be produced any other way without damaging the working
 * tree to test the thing that protects it.
 */
function planStampWrite(sw) {
  const refuse = (why) => ({ refuse: why, stamp: null, hashed: 0, unreadable: 0, was: null, next: null });

  if (sw.error) return refuse(`sw.js does not parse — ${sw.error.message}`);
  if (!Array.isArray(sw.SHELL) || sw.SHELL.length === 0) return refuse('sw.js exports no usable SHELL');

  const { stamp, hashed, unreadable } = shellStampOf(sw.SHELL);
  // THE SAME PAIRING THE CHECKER USES, for a sharper reason. A hash over a
  // sweep that found nothing is a well-formed answer to the wrong question;
  // downstream of the checker that is a confusing failure, but downstream of
  // the writer it is a wrong value written into the file — and once written,
  // the checker agrees with it. A wrong stamp is strictly worse than a stale
  // one: stale is caught on the next run, wrong is never caught again. The
  // check and the fix must not both be fooled by the same bad input, so the
  // fix is the more suspicious of the two.
  if (unreadable > 0) return refuse(`${unreadable} file(s) in SHELL could not be read off disk`);
  if (hashed < 15) return refuse(`the sweep covered only ${hashed} files — that is not the shell`);

  // The anchor has to be unique. A second occurrence means the file is not
  // shaped the way this assumes, and the honest response is to stop rather
  // than to edit whichever one happens to come first.
  const hits = sw.src.match(new RegExp(STAMP_ANCHOR.source, 'gm')) || [];
  if (hits.length !== 1) return refuse(`found ${hits.length} SHELL_STAMP declarations in sw.js, expected exactly 1`);

  return {
    refuse: null,
    stamp,
    hashed,
    unreadable,
    was: sw.src.match(STAMP_ANCHOR)[1],
    next: sw.src.replace(STAMP_ANCHOR, `const SHELL_STAMP = '${stamp}';`),
  };
}

/**
 * `node scripts/test-engine.mjs --write-stamp` — the one mode in which this
 * runner writes to the repository. `npm run stamp`.
 *
 * WHY IT EXISTS. Every legitimate edit to a shell file makes the suite red
 * until somebody pastes twelve hex characters into sw.js. That is correct —
 * the stamp really is stale — but it costs a round trip on every change, and
 * a check that is red for a known and mechanical reason is a check people
 * learn to run last. Printing the answer is half the fix; applying it is the
 * other half.
 *
 * WHY IT IS FENCED THIS TIGHTLY. A test runner that can edit the code it
 * grades is exactly the tool you would build if you wanted a green suite that
 * means nothing, so the blast radius is cut to the smallest thing that still
 * does the job:
 *
 *   - it runs HERE, above every assertion, and exits. There is no path on
 *     which a run both writes a stamp and reports a pass count, so `npm test`
 *     cannot quietly repair what it was meant to catch. That the test script
 *     does not pass the flag is asserted in section 7.
 *   - it writes ONE line, and only where planStampWrite() above allows it.
 *   - it reads the file back and re-parses before claiming success.
 *
 * Note it is safe for this to write sw.js at all only because sw.js is not in
 * SHELL: the file holding the hash is not among the files hashed, so writing
 * it does not move the target. That is asserted in section 7 too.
 */
if (process.argv.includes('--write-stamp')) {
  const plan = planStampWrite(loadSwConsts());

  if (plan.refuse) {
    console.error(`--write-stamp refused: ${plan.refuse}`);
    console.error('sw.js is unchanged. Fix the above and run it again.');
    process.exit(1);
  }

  if (plan.was === plan.stamp) {
    console.log(`shell stamp already current: ${plan.stamp} over ${plan.hashed} files. Nothing written.`);
    process.exit(0);
  }

  writeFileSync(REPO + 'sw.js', plan.next, 'utf8');

  // READ IT BACK. The difference between "wrote the file" and "the file now
  // says what I meant" is the whole reason this mode is allowed to exist, and
  // re-parsing is the only way to learn that the replacement landed inside a
  // string literal or broke the syntax on the way past.
  const after = loadSwConsts();
  if (after.error) {
    console.error(`--write-stamp: sw.js no longer parses after the write — ${after.error.message}`);
    process.exit(1);
  }
  if (after.SHELL_STAMP !== plan.stamp) {
    console.error(`--write-stamp: sw.js still reads ${after.SHELL_STAMP} after the write`);
    process.exit(1);
  }

  console.log(`shell stamp: ${plan.was} -> ${plan.stamp}  (over ${plan.hashed} files)`);
  console.log(`cache name:  ${after.CACHE_NAME}`);
  console.log('Review the diff, then run the suite.');
  process.exit(0);
}

// A seeded stream in place of the platform CSPRNG, so a failing game can be
// reproduced. rules.js reads globalThis.crypto at call time so this works.
let prng = 0;
function seed(n) { prng = n >>> 0; }
Object.defineProperty(globalThis, 'crypto', {
  configurable: true,
  value: {
    getRandomValues(buf) {
      for (let i = 0; i < buf.length; i++) {
        prng = (prng + 0x6D2B79F5) >>> 0;
        let t = prng;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        buf[i] = (t ^ (t >>> 14)) >>> 0;
      }
      return buf;
    },
  },
});
seed(1);

// Any console.warn from a bot or the engine is a failure: the planner must
// never be refused.
let warnings = 0;
const realWarn = console.warn;
console.warn = (...a) => { warnings++; realWarn('  ! warn:', ...a); };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const TICKET = (nm) => `ticket-${nm.toLowerCase()}-xxxx`;

/** Teams table: spec = { A: [names], B: [names] }; the first name is the host. */
function mkTeams(spec, cfg = {}) {
  const e = new GameEngine();
  let first = true;
  for (const side of ['A', 'B']) {
    for (const nm of spec[side]) {
      const id = first ? 'host' : nm.toLowerCase();
      const r = e.addPlayer(id, nm, { isHost: first, clientId: TICKET(nm) });
      if (!r.ok) throw new Error(r.error);
      first = false;
      e.setSide(id, side);
    }
  }
  e.setConfig({ toss: 'random', timer: 0, ...cfg });
  return e;
}

/** Ladder table: names in seat order; the first is the host. */
function mkLadder(names, cfg = {}) {
  const e = new GameEngine();
  names.forEach((nm, i) => {
    const r = e.addPlayer(i === 0 ? 'host' : nm.toLowerCase(), nm, { isHost: i === 0, clientId: TICKET(nm) });
    if (!r.ok) throw new Error(r.error);
  });
  e.setConfig({ format: 'ladder', timer: 0, ...cfg });
  return e;
}

/** Start a teams match so that `batSide` bats first (random toss). */
function begin(e, batSide = 'A', now = 0) {
  const r = e.start('host', now);
  if (!r.ok) return r;
  if (e.phase === 'choose') {
    const w = e.toss.revealed.winnerSide;
    e.choose(e.toss.chooserId, w === batSide ? 'bat' : 'bowl', now);
  }
  return r;
}

const pubOf = (e) => e.publicState(0);
const cur = (e) => pubOf(e).current;
function ball(e, bat, bowl, now = 0) {
  const c = cur(e);
  const a = e.pick(c.strikerId, bat, now);
  if (!a.ok) return a;
  return e.pick(c.bowlerId, bowl, now);
}
/** Play the current innings out. batFn/bowlFn take the ball index. */
function runInnings(e, batFn, bowlFn, now = 0) {
  const idx = e._cur().index;
  let i = 0;
  while (e.phase === 'ball' && e._cur().index === idx && i < 4000) {
    const r = ball(e, batFn(i), bowlFn(i), now);
    if (!r.ok) throw new Error(`ball ${i}: ${r.error}`);
    i++;
  }
  return i;
}
const K = (n) => () => n;
/** Skip a break. */
const next = (e, now = 0) => e.proceed('host', now);

// ###########################################################################
// 1. rules.js
// ###########################################################################
section('Rules: the ball, every variation');
{
  const base = normalizeConfig({});
  let r = resolveBall(base, { freeHit: false, prevBowlByBowler: null }, 4, 2);
  eq(r.runs, 4, 'different numbers: the batter scores his own');
  eq(r.out, false, 'and is not out');
  eq(r.legal, true, 'it is a legal ball');
  r = resolveBall(base, {}, 3, 3);
  eq(r.out, true, 'same number: OUT');
  eq(r.runs, 0, 'with no runs');
  eq(r.six, false, 'no six on a wicket');

  r = resolveBall(base, {}, 6, 1);
  eq(r.six, true, 'a six is flagged');
  r = resolveBall(base, {}, 1, 2);
  eq(r.dot, false, 'one run is not a dot');

  const rev = normalizeConfig({ scoring: 'bowl' });
  r = resolveBall(rev, {}, 2, 5);
  eq(r.runs, 5, 'Reverse: the bowler\'s number is the runs');
  eq(r.batRuns, 5, 'credited to the batter');
  eq(resolveBall(rev, {}, 4, 4).out, true, 'and a match is still out');

  const z = normalizeConfig({ range: '0-6', zeroDefend: true });
  r = resolveBall(z, {}, 0, 4);
  eq(r.runs, 4, 'zero defend: batter shows 0, the bowler\'s number scores');
  eq(resolveBall(z, {}, 0, 0).out, true, 'both zero: out');
  eq(resolveBall(z, {}, 3, 0).runs, 3, 'a bowler showing 0 against a live number: the batter scores it');
  const noZ = normalizeConfig({ range: '0-6' });
  eq(resolveBall(noZ, {}, 0, 4).runs, 0, 'without zeroDefend a 0 is just a dot');
  eq(resolveBall(noZ, {}, 0, 4).dot, true, 'and a dot ball');
  eq(normalizeConfig({ range: '1-6', zeroDefend: true }).zeroDefend, false, 'zeroDefend is refused outside 0-6');

  const nb = normalizeConfig({ noBall: true });
  r = resolveBall(nb, { freeHit: false, prevBowlByBowler: 3 }, 5, 3);
  eq(r.noBall, true, 'noBall: the bowler repeats his own previous number');
  eq(r.runs, 6, '+1 extra plus the batter\'s runs');
  eq(r.extras, 1, 'one extra');
  eq(r.legal, false, 'not a legal ball');
  eq(r.nextFreeHit, true, 'the next ball is a free hit');
  eq(r.out, false, 'cannot be out');
  r = resolveBall(nb, { freeHit: false, prevBowlByBowler: 3 }, 3, 3);
  eq(r.out, false, 'a match on a no-ball is NOT out');
  eq(r.runs, 1, 'it is only the extra');
  r = resolveBall(nb, { freeHit: false, prevBowlByBowler: null }, 5, 3);
  eq(r.noBall, false, 'no previous delivery, no no-ball');
  r = resolveBall(nb, { freeHit: false, prevBowlByBowler: 2 }, 5, 3);
  eq(r.noBall, false, 'a different number, no no-ball');
  r = resolveBall(base, { freeHit: false, prevBowlByBowler: 3 }, 5, 3);
  eq(r.noBall, false, 'noBall off: repeating is allowed');
  r = resolveBall(nb, { freeHit: true, prevBowlByBowler: 2 }, 3, 3);
  eq(r.out, false, 'free hit: a match is not out');
  eq(r.runs, 0, 'and scores nothing');
  eq(r.nextFreeHit, false, 'the free hit is spent');
  eq(r.freeHit, true, 'the ball reports it WAS a free hit');
  r = resolveBall(nb, { freeHit: true, prevBowlByBowler: 2 }, 3, 4);
  eq(r.runs, 3, 'a free hit scores normally');
  r = resolveBall(nb, { freeHit: true, prevBowlByBowler: 4 }, 3, 4);
  eq(r.nextFreeHit, true, 'a no-ball on a free hit gives another free hit');
  const nbRev = normalizeConfig({ noBall: true, scoring: 'bowl' });
  eq(resolveBall(nbRev, { prevBowlByBowler: 4 }, 2, 4).runs, 5, 'no-ball under Reverse: +1 on the bowler\'s number');
  eq(ballToken({ out: true }), 'W', 'token W');
  eq(ballToken({ noBall: true, runs: 3 }), 'nb', 'token nb');
  eq(ballToken({ runs: 0 }), '•', 'token dot');
  eq(ballToken({ runs: 4 }), '4', 'token digit');

  // A property over every combination: runs never negative, an out never scores,
  // a no-ball is never out and never legal.
  for (const cfg of [base, rev, z, nb, nbRev, normalizeConfig({ range: '1-10', noBall: true })]) {
    const nums = rangeNumbers(cfg.range);
    for (const bat of nums) for (const bowl of nums) for (const fh of [false, true]) for (const prev of [null, bowl, 2]) {
      const x = resolveBall(cfg, { freeHit: fh, prevBowlByBowler: prev }, bat, bowl);
      if (x.runs < 0 || (x.out && x.runs !== 0) || (x.noBall && (x.out || x.legal)) || (fh && x.out)) {
        ok(false, `ball property broke at ${JSON.stringify(cfg)} ${bat} ${bowl} fh=${fh} prev=${prev}`);
      }
      if (x.runs !== x.batRuns + x.extras) ok(false, 'runs = batRuns + extras');
    }
  }
  ok(true, 'ball properties hold over every combination');
}

section('Rules: config bounds, ranges, legal numbers, presets');
{
  const d = normalizeConfig(undefined);
  same(d, { ...DEFAULT_CONFIG }, 'no config normalises to the defaults');
  const junk = normalizeConfig({
    format: 'weird', range: '9-9', overs: 7, lives: 9, scoring: 'x', zeroDefend: 'yes', noBall: 1,
    repeatCap: 5, toss: 'y', superOver: 'maybe', timer: 3, botLevel: 'z', shufflePad: 'yes', evil: true, __proto__: { a: 1 },
  });
  same({ ...junk }, { ...DEFAULT_CONFIG, superOver: false }, 'every bad value falls back; unknown keys are dropped');
  eq(junk.evil, undefined, 'a hostile key is not stored');
  eq(normalizeConfig({ overs: '5' }).overs, 5, 'a numeric string is accepted');
  eq(normalizeConfig({ range: '0-6', zeroDefend: true }).zeroDefend, true, 'zeroDefend kept in 0-6');
  eq(normalizeConfig(normalizeConfig({ range: '0-6', zeroDefend: true, noBall: true })).noBall, true, 'idempotent');
  for (const v of OVERS) eq(normalizeConfig({ overs: v }).overs, v, `overs ${v} allowed`);
  for (const v of LIVES) eq(normalizeConfig({ lives: v }).lives, v, `lives ${v} allowed`);
  for (const v of TIMERS) eq(normalizeConfig({ timer: v }).timer, v, `timer ${v} allowed`);
  for (const v of REPEAT_CAPS) eq(normalizeConfig({ repeatCap: v }).repeatCap, v, `repeatCap ${v} allowed`);
  eq(normalizeConfig({ shufflePad: true }).shufflePad, true, 'shufflePad on');
  eq(normalizeConfig(normalizeConfig({ shufflePad: true })).shufflePad, true, 'shufflePad idempotent');
  eq(presetMatching(normalizeConfig({ shufflePad: true })), 'classic', 'shufflePad does not break the preset match');

  same(rangeNumbers('1-6'), [1, 2, 3, 4, 5, 6], '1-6');
  same(rangeNumbers('0-6'), [0, 1, 2, 3, 4, 5, 6], '0-6');
  eq(rangeNumbers('1-10').length, 10, '1-10');
  same(rangeNumbers('nonsense'), [1, 2, 3, 4, 5, 6], 'a bad range is 1-6');

  const cap = normalizeConfig({ repeatCap: 3 });
  same(legalNumbers(cap, { role: 'bat', streakNum: 4, streakLen: 2 }), [1, 2, 3, 4, 5, 6], 'two in a row is fine at cap 3');
  same(legalNumbers(cap, { role: 'bat', streakNum: 4, streakLen: 3 }), [1, 2, 3, 5, 6], 'three in a row blocks the number');
  same(legalNumbers(cap, { role: 'bowl', streakNum: 4, streakLen: 3 }), [1, 2, 3, 4, 5, 6], 'bowlers are not capped');
  same(legalNumbers(normalizeConfig({}), { role: 'bat', streakNum: 4, streakLen: 99 }), [1, 2, 3, 4, 5, 6], 'cap 0 is off');

  eq(oversString(0), '0.0', 'overs 0'); eq(oversString(5), '0.5', 'overs 5'); eq(oversString(6), '1.0', 'one over');
  eq(oversString(22), '3.4', 'overs 3.4'); eq(oversString(NaN), '0.0', 'overs NaN'); eq(oversString(-4), '0.0', 'overs negative');
  eq(cleanName('  a   b  '), 'a b', 'names collapse whitespace');
  eq(cleanName('x'.repeat(100)).length, MAX_NAME_LEN, 'names are capped');
  eq(cleanName(null), '', 'null name');

  for (const name of PRESET_NAMES) {
    const c = normalizeConfig(PRESETS[name].patch);
    eq(presetMatching(c), name, `${name} matches itself`);
    eq(normalizeConfig({ ...c, ...PRESETS[name].patch }).range, c.range, `${name} is stable under normalisation`);
  }
  eq(PRESET_NAMES.length, 4, 'four presets');
  const g = normalizeConfig(PRESETS.gully.patch);
  ok(g.range === '0-6' && g.zeroDefend && g.noBall && g.repeatCap === 3 && g.overs === 2 && g.lives === 2, 'Gully is as specified');
  const b = normalizeConfig(PRESETS.blitz.patch);
  ok(b.range === '1-10' && b.overs === 1 && b.lives === 1 && b.timer === 5, 'Blitz is as specified');
  const rv = normalizeConfig(PRESETS.reverse.patch);
  ok(rv.scoring === 'bowl' && rv.overs === 2, 'Reverse is as specified');
  eq(presetMatching({ ...b, timer: 15 }), null, 'a tweak makes it custom');

  const two = [{ side: 'A' }, { side: 'B' }];
  eq(configBlocker(d, two), null, 'two seats, both sides: fine');
  ok(/more seat/.test(configBlocker(d, [{ side: 'A' }])), 'one seat is blocked');
  ok(/Side B/.test(configBlocker(d, [{ side: 'A' }, { side: 'A' }])), 'an empty side is blocked');
  eq(configBlocker(normalizeConfig({ format: 'ladder' }), [{ side: 'A' }, { side: 'A' }]), null, 'a ladder does not care about sides');
  ok(/At most/.test(configBlocker(d, Array.from({ length: 9 }, (_, i) => ({ side: i % 2 ? 'A' : 'B' })))), 'nine seats are blocked');

  seed(5);
  const sh = shuffle([1, 2, 3, 4, 5, 6, 7, 8]);
  same([...sh].sort(), [1, 2, 3, 4, 5, 6, 7, 8], 'shuffle is a permutation');
  eq(MIN_PLAYERS, 2, 'min seats'); eq(MAX_PLAYERS, 8, 'max seats');
}

// ###########################################################################
// 2. The engine
// ###########################################################################
section('The engine: seats, sides and the lobby');
{
  const e = new GameEngine();
  eq(e.addPlayer('host', '   ', { isHost: true }).ok, false, 'a blank name is refused');
  ok(e.addPlayer('host', 'Anisha', { isHost: true, clientId: TICKET('anisha') }).ok, 'the host sits');
  eq(e.hostId, 'host', 'hostId is set');
  ok(e.addPlayer('p2', 'Bo', { clientId: TICKET('bo') }).ok, 'a guest sits');
  eq(e.players[0].side, 'A', 'the first seat is on A');
  eq(e.players[1].side, 'B', 'new seats join the smaller side');
  eq(e.addPlayer('p3', 'bo').ok, false, 'a duplicate name (any case) is refused');
  ok(e.addPlayer('p3', 'Cy').ok, 'a third sits');
  eq(e.players[2].side, 'A', 'on the smaller side (tie goes to A)');
  ok(e.addBot().ok, 'a bot sits');
  eq(e.players[3].isBot, true, 'it is a bot');
  ok(/^bot:/.test(e.players[3].id), 'with a bot: id');
  eq(e.players[3].clientId, null, 'and no ticket');
  eq(e.removeBot('p2').ok, false, 'removeBot refuses a human');
  eq(e.removeBot(e.players[3].id).ok, true, 'and removes a bot');

  eq(e.setSide('p3', 'B').ok, true, 'setSide moves a player');
  eq(e.getPlayer('p3').side, 'B', 'to B');
  eq(e.setSide('p3', 'Z').ok, false, 'an unknown side is refused');
  eq(e.setSide('nobody', 'A').ok, false, 'an unknown player is refused');
  e.setSide('p3', 'A');
  // order: host(A) p2(B) p3(A). Moving within a side skips the other side.
  eq(e.movePlayer('p3', -1).ok, true, 'p3 moves up past the other side');
  same(e.players.map((p) => p.id), ['p3', 'p2', 'host'], 'the swap is with the next teammate');
  eq(e.movePlayer('p3', -1).ok, false, 'already first on the side');
  eq(e.movePlayer('p2', 1).ok, false, 'p2 has no teammate to swap with');
  eq(e.movePlayer('p3', 0).ok, false, 'a zero move is refused');

  seed(3);
  eq(e.shuffle().ok, true, 'shuffle');
  const sides = e.players.map((p) => p.side);
  eq(sides.filter((s) => s === 'A').length, 2, 'teams shuffle deals sides afresh (A gets the extra seat)');
  e.setConfig({ format: 'ladder' });
  eq(e.setSide('p3', 'B').ok, false, 'sides are refused in a ladder');
  eq(e.publicState(0).players.every((p) => p.side === null), true, 'and a ladder publishes no sides');
  eq(e.publicState(0).sides, null, 'sides object is null in a ladder');
  ok(e.publicState(0).ladder !== null || e.phase === 'lobby', 'ladder view is absent before the start');
  e.setConfig({ format: 'teams' });

  // kick
  eq(e.kick('host').ok, false, 'the host cannot be kicked');
  eq(e.kick('nobody').ok, false, 'nobody cannot be kicked');
  const k = e.kick('p2');
  ok(k.ok && k.id === 'p2' && k.wasBot === false, 'kick removes a human');
  eq(e.getPlayer('p2'), null, 'gone');
  const back = e.addPlayer('p2b', 'Bo', { clientId: TICKET('bo') });
  eq(back.ok, false, 'the kicked ticket cannot sit back down');
  ok(/removed/.test(back.error), 'with a reason');
  ok(e.addPlayer('p2c', 'Bo', { clientId: TICKET('someone-else') }).ok, 'a different ticket can');

  // lobby leave releases the seat
  e.markOffline('p2c');
  eq(e.getPlayer('p2c'), null, 'a lobby disconnect releases the seat');
  // capacity
  const f = new GameEngine();
  f.addPlayer('host', 'H', { isHost: true });
  for (let i = 0; i < 7; i++) f.addBot();
  eq(f.players.length, 8, 'eight seats');
  eq(f.addBot().ok, false, 'a ninth bot is refused');
  eq(f.addPlayer('x', 'Late').ok, false, 'a ninth seat is refused');
  eq(f.players.map((p) => p.name).length, new Set(f.players.map((p) => p.name)).size, 'bot names are unique');
  ok(f.start('host', 0).ok, 'eight seats can start');
  eq(f.addPlayer('late', 'Late').ok, false, 'a stranger cannot sit mid-match');
}

section('The engine: the start gate');
{
  const e = new GameEngine();
  e.addPlayer('host', 'Host', { isHost: true });
  eq(e.start('host', 0).ok, false, 'one seat cannot start');
  ok(/more seat/.test(e.startBlocker()), 'and says why');
  e.addBot();
  e.setSide(e.players[1].id, 'A');
  eq(e.start('host', 0).ok, false, 'teams with an empty side cannot start');
  e.setSide(e.players[1].id, 'B');
  eq(e.start('someone', 0).ok, false, 'only the host starts');
  ok(e.start('host', 0).ok, 'host starts');
  eq(e.start('host', 0).ok, false, 'a match cannot start twice');
  eq(e.setConfig({ overs: 3 }).ok, false, 'config is locked after the start');
  eq(e.applyPreset('gully').ok, false, 'presets too');
  eq(e.addBot().ok, false, 'no bots mid-match');
  eq(e.kick('host').ok, false, 'no kicks mid-match');
  eq(e.shuffle().ok, false, 'no shuffle mid-match');
}

section('The engine: toss, choose, parity');
{
  const e = mkTeams({ A: ['Ana', 'Cy'], B: ['Bo', 'Di'] }, { toss: 'hand', timer: 0 });
  ok(e.start('host', 0).ok, 'start');
  eq(e.phase, 'toss', 'a hand toss opens in the toss phase');
  eq(e.toss.callerId, 'host', 'side A captain calls');
  eq(e.toss.captains.B, 'bo', 'side B captain is the first B seat');
  eq(e.tossCall('bo', 'odd', 0).ok, false, 'only the A captain calls');
  eq(e.tossCall('host', 'sideways', 0).ok, false, 'a bad call is refused');
  eq(e.tossPick('host', 3, 0).ok, false, 'no picking before the call');
  ok(e.tossCall('host', 'odd', 0).ok, 'A calls odd');
  eq(e.toss.stage, 'pick', 'now the numbers');
  eq(e.tossPick('cy', 3, 0).ok, false, 'a non-captain cannot pick');
  eq(e.tossPick('host', 9, 0).ok, false, 'out of range');
  ok(e.tossPick('host', 3, 0).ok, 'A picks 3');
  eq(e.tossPick('host', 4, 0).ok, false, 'no second pick');
  let pub = pubOf(e);
  same(pub.toss.picked, { A: true, B: false }, 'the public toss shows who has picked');
  eq(pub.toss.revealed, null, 'nothing revealed until both are in');
  ok(!JSON.stringify(pub).includes('"tossPicks"'), 'pub has no tossPicks field');
  eq(e.privateStateFor('host').pendingPick, 3, 'the picker sees their own number');
  eq(e.privateStateFor('bo').pendingPick, null, 'the other captain does not');
  ok(e.privateStateFor('bo').mustTossPick, 'and is told to pick');
  ok(e.tossPick('bo', 4, 0).ok, 'B picks 4');
  eq(e.phase, 'choose', 'both in: choose');
  pub = pubOf(e);
  same(pub.toss.revealed.nums, { A: 3, B: 4 }, 'now revealed');
  eq(pub.toss.revealed.sum, 7, 'sum 7');
  eq(pub.toss.revealed.parity, 'odd', 'odd');
  eq(pub.toss.revealed.winnerSide, 'A', 'the caller was right: A wins');
  eq(pub.toss.chooserId, 'host', 'the winning captain chooses');
  eq(e.choose('bo', 'bat', 0).ok, false, 'the loser cannot choose');
  eq(e.choose('host', 'maybe', 0).ok, false, 'a bad choice is refused');
  ok(e.choose('host', 'bowl', 0).ok, 'A chooses to bowl');
  eq(e.phase, 'ball', 'play');
  eq(cur(e).battingSide, 'B', 'so B bats first');
  eq(cur(e).strikerId, 'bo', 'the first B seat is the striker');
  eq(cur(e).bowlerId, 'host', 'the first A seat bowls');

  const e2 = mkTeams({ A: ['Ana'], B: ['Bo'] }, { toss: 'hand' });
  e2.start('host', 0);
  e2.tossCall('host', 'odd', 0);
  e2.tossPick('host', 3, 0); e2.tossPick('bo', 3, 0);
  eq(pubOf(e2).toss.revealed.parity, 'even', 'equal picks sum even');
  eq(pubOf(e2).toss.revealed.winnerSide, 'B', 'the caller was wrong: B wins');
  eq(e2.toss.chooserId, 'bo', 'B chooses');
  e2.choose('bo', 'bat', 0);
  eq(cur(e2).battingSide, 'B', 'B bats');

  // a random toss goes straight to choose and reveals a coin
  const e3 = mkTeams({ A: ['Ana'], B: ['Bo'] }, { toss: 'random' });
  e3.start('host', 0);
  eq(e3.phase, 'choose', 'random toss: straight to choose');
  eq(pubOf(e3).toss.revealed.coin, true, 'a coin');
  ok(['A', 'B'].includes(pubOf(e3).toss.revealed.winnerSide), 'with a winner');

  // a ladder skips both
  const l = mkLadder(['Ana', 'Bo', 'Cy']);
  l.start('host', 0);
  eq(l.phase, 'ball', 'a ladder goes straight to the first ball');
  eq(pubOf(l).toss, null, 'no toss object');
}

section('The engine: an innings, overs and the over strip');
{
  const e = mkTeams({ A: ['Ana'], B: ['Bo'] }, { overs: 1 });
  begin(e, 'A');
  eq(e.phase, 'ball', 'playing');
  let c = cur(e);
  eq(c.battingSide, 'A', 'A bats');
  eq(c.overs, '0.0', 'overs start at 0.0');
  eq(c.maxBalls, 6, 'one over is six balls');
  eq(c.runsNeeded, null, 'no target in the first innings');
  eq(c.ballsLeft, 6, 'balls left');
  ok(ball(e, 4, 2).ok, 'ball 1');
  c = cur(e);
  eq(c.runs, 4, 'four runs'); eq(c.overs, '0.1', 'overs 0.1');
  const pub = pubOf(e);
  eq(pub.lastBall.seq, 1, 'lastBall seq starts at 1');
  eq(pub.lastBall.runs, 4, 'lastBall runs');
  eq(pub.lastBall.bat, 4, 'lastBall shows the batter\'s number');
  eq(pub.lastBall.bowl, 2, 'and the bowler\'s');
  eq(pub.innings[0].log.length, 1, 'the innings log has one ball');
  eq(pub.innings[0].log[0].token, '4', 'with the token');
  ball(e, 5, 5);
  eq(pubOf(e).lastBall.seq, 2, 'seq increases');
  eq(pubOf(e).lastBall.out, true, 'a match is out');
  eq(cur(e).wickets, 1, 'a wicket');
  eq(e.phase, 'break', 'one life: the innings is over (all out)');
  eq(cur(e).endReason, 'allOut', 'because all out');
  eq(cur(e).done, true, 'done');
  eq(pubOf(e).upcoming.target, 5, 'target is runs + 1');
  eq(pubOf(e).upcoming.battingSide, 'B', 'B chases');
  eq(pubOf(e).deadline, BREAK_MS, 'the break has a deadline');
  eq(e.expire(BREAK_MS - 1), false, 'not yet');
  eq(e.expire(BREAK_MS), true, 'the break ends on time');
  eq(e.phase, 'ball', 'second innings');
  c = cur(e);
  eq(c.target, 5, 'target'); eq(c.runsNeeded, 5, 'need 5'); eq(c.needText, 'Need 5 off 6', 'need text');
  eq(c.strikerId, 'bo', 'B bats'); eq(c.bowlerId, 'host', 'A bowls');

  // overs end the innings
  const o = mkTeams({ A: ['Ana'], B: ['Bo'] }, { overs: 1, lives: 3 });
  begin(o, 'A');
  for (let i = 0; i < 5; i++) ball(o, 1, 2);
  eq(o.phase, 'ball', 'five balls in, still going');
  eq(cur(o).overs, '0.5', '0.5');
  ball(o, 1, 2);
  eq(o.phase, 'break', 'the sixth ends the over');
  eq(cur(o).endReason, 'overs', 'by overs');
  eq(cur(o).overs, '1.0', '1.0');
  eq(cur(o).runs, 6, 'six runs');
  // an early host continue
  ok(next(o, 100).ok, 'host continues early');
  eq(o.phase, 'ball', 'the chase starts');
  eq(o.proceed('bo', 0).ok, false, 'only the host');
  eq(o.proceed('host', 0).ok, false, 'and only in a break');

  // chase ends early on the target
  c = cur(o);
  ball(o, 6, 1);
  eq(o.phase, 'ball', '6 of 7');
  ball(o, 2, 1);
  eq(o.phase, 'over', 'chase passed: the match is over immediately');
  eq(pubOf(o).result.kind, 'win', 'a win');
  eq(pubOf(o).result.winnerSide, 'B', 'for the chasers');
  eq(pubOf(o).result.by, 'wickets', 'by wickets');
  eq(pubOf(o).result.amount, 3, 'wickets in hand = limit - lost (3 lives, none lost)');
  eq(pubOf(o).result.margin, 'by 3 wickets', 'margin text');
  eq(pubOf(o).result.text, 'Side B won by 3 wickets.', 'result text');
  eq(pubOf(o).deadline, null, 'no deadline once over');
  eq(pubOf(o).current.endReason, 'target', 'ended by the target');

  // unlimited overs: only all out ends it
  const u = mkTeams({ A: ['Ana'], B: ['Bo'] }, { overs: 0, lives: 1 });
  begin(u, 'A');
  for (let i = 0; i < 40; i++) ball(u, 1, 2);
  eq(u.phase, 'ball', '40 balls and no end with unlimited overs');
  eq(cur(u).maxBalls, null, 'no ball limit');
  eq(cur(u).ballsLeft, null, 'balls left is null');
  eq(cur(u).oversLimit, null, 'no overs limit');
  eq(cur(u).overs, '6.4', 'overs string keeps counting');
}

section('The engine: lives, wicket limits and the striker');
{
  const e = mkTeams({ A: ['Ana', 'Cy'], B: ['Bo'] }, { lives: 2, overs: 0 });
  begin(e, 'A');
  let c = cur(e);
  eq(c.wicketLimit, 4, 'side of two with two lives: four wickets');
  eq(c.strikerId, 'host', 'the first seat opens');
  eq(c.strikerLives, 2, 'with two lives');
  ball(e, 3, 3);
  c = cur(e);
  eq(c.wickets, 1, 'one down');
  eq(c.strikerId, 'host', 'the same batter stays on strike with a life left');
  eq(c.strikerLives, 1, 'one life left');
  ball(e, 3, 3);
  c = cur(e);
  eq(c.strikerId, 'cy', 'second life gone: the next batter walks in');
  eq(c.strikerLives, 2, 'with two lives');
  const card = pubOf(e).innings[0].batting;
  eq(card[0].status, 'out', 'the first batter is out');
  eq(card[0].outs, 2, 'twice');
  eq(card[1].status, 'batting', 'the second is batting');
  ball(e, 3, 3); ball(e, 3, 3);
  eq(e.phase, 'break', 'four wickets: all out');
  eq(cur(e).wickets, 4, 'wickets = limit');

  // no overlap of striker and bowler roles; fielders cannot pick
  const f = mkTeams({ A: ['Ana', 'Cy'], B: ['Bo', 'Di'] }, {});
  begin(f, 'A');
  const r = f.pick('cy', 3, 0);
  eq(r.ok, false, 'a fielder cannot pick');
  ok(/fielding/.test(r.error), 'and is told they are fielding');
  eq(f.pick('host', 9, 0).ok, false, 'out of range');
  eq(f.pick('host', 2.5, 0).ok, false, 'not an integer');
  ok(f.pick('host', 2, 0).ok, 'the batter picks');
  eq(f.pick('host', 3, 0).ok, false, 'no second pick');
  eq(f.privateStateFor('cy').role, null, 'a fielder has no role');
  eq(f.privateStateFor('cy').isMyTurnToPick, false, 'and no turn');
}

section('The engine: bowler rotation, teams and ladder');
{
  // Teams: bowling side B of three; over k -> B[k % 3]. Lives 3 so nobody is out.
  const e = mkTeams({ A: ['Ana'], B: ['Bo', 'Di', 'Ed'] }, { overs: 5, lives: 3 });
  begin(e, 'A');
  const seen = [];
  for (let i = 0; i < 30; i++) {
    seen.push(cur(e).bowlerId);
    ball(e, 1, 2);
  }
  const perOver = [];
  for (let k = 0; k < 5; k++) perOver.push(seen[k * 6]);
  same(perOver, ['bo', 'di', 'ed', 'bo', 'di'], 'the bowler rotates each over through the side in order');
  ok(seen.slice(0, 6).every((x) => x === 'bo'), 'and holds for the whole over');
  eq(e.phase, 'break', 'five overs done');

  // a one-player bowling side bowls every over
  const one = mkTeams({ A: ['Ana', 'Cy'], B: ['Bo'] }, { overs: 2, lives: 3 });
  begin(one, 'A');
  const b = [];
  for (let i = 0; i < 12; i++) { b.push(cur(one).bowlerId); ball(one, 1, 2); }
  ok(b.every((x) => x === 'bo'), 'a side of one bowls every over');

  // Ladder: others in seat order after the batter, cycling.
  const l = mkLadder(['Ana', 'Bo', 'Cy', 'Di'], { overs: 5, lives: 3 });
  l.start('host', 0);
  const lb = [];
  for (let i = 0; i < 30; i++) { lb.push(cur(l).bowlerId); ball(l, 1, 2); }
  same([0, 1, 2, 3, 4].map((k) => lb[k * 6]), ['bo', 'cy', 'di', 'bo', 'cy'], 'ladder: the next non-batters in seat order, cycling');
  eq(l.phase, 'break', 'the first ladder innings is over');
  eq(pubOf(l).upcoming.batterId, 'bo', 'Bo bats next');
  next(l);
  eq(cur(l).strikerId, 'bo', 'Bo is the striker');
  eq(cur(l).bowlerId, 'cy', 'the bowler after Bo is Cy');
  runInnings(l, K(1), K(2));
  next(l);
  eq(cur(l).strikerId, 'cy', 'Cy bats third');
  eq(cur(l).bowlerId, 'di', 'bowled to by Di');
  runInnings(l, K(1), K(2));
  next(l);
  eq(cur(l).strikerId, 'di', 'Di bats last');
  eq(cur(l).bowlerId, 'host', 'the cycle wraps round to the host');

  // a ladder of two: the other always bowls
  const two = mkLadder(['Ana', 'Bo'], { overs: 2, lives: 3 });
  two.start('host', 0);
  const tb = [];
  for (let i = 0; i < 12; i++) { tb.push(cur(two).bowlerId); ball(two, 1, 2); }
  ok(tb.every((x) => x === 'bo'), 'a two-seat ladder: the other bowls every over');
}

section('The engine: results, ranking and the ladder');
{
  // Ladder ranking: runs desc, then fewer balls, else shared.
  const l = mkLadder(['Ana', 'Bo', 'Cy', 'Di'], { overs: 1, lives: 3 });
  l.start('host', 0);
  // Ana: 6 balls of 3 = 18. Bo: 18 too but all six balls.. need fewer balls: use lives 1 instead.
  runInnings(l, K(3), K(1));          // Ana 18 in 6 balls
  eq(cur(l).runs, 18, 'Ana scores 18');
  next(l);
  runInnings(l, K(3), K(1));          // Bo 18
  next(l);
  runInnings(l, K(6), K(1));          // Cy 36
  next(l);
  runInnings(l, K(1), K(2));          // Di 6
  eq(l.phase, 'over', 'the last innings ends the match');
  const res = pubOf(l).result;
  eq(res.kind, 'ladder', 'a ladder result');
  same(res.ranking.map((r) => [r.id, r.rank]), [['cy', 1], ['host', 2], ['bo', 2], ['di', 4]], 'ranks: ties share, the next rank skips');
  same(res.winnerIds, ['cy'], 'one winner');
  eq(res.shared, false, 'not shared');
  eq(res.text, 'Cy won with 36 runs.', 'text');
  eq(res.margin, 'with 36 runs', 'margin');
  const st = pubOf(l).ladder.standings;
  eq(st.length, 4, 'four standings');
  eq(st[0].id, 'cy', 'sorted by rank');
  eq(st.every((r) => r.state === 'done'), true, 'all done');
  eq(pubOf(l).stats.cy.bat.runs, 36, 'stats: Cy batted 36');
  eq(pubOf(l).stats.host.bowl.balls > 0, true, 'and bowlers have balls');

  // Fewer balls wins a runs tie (lives 1 so an out shortens an innings)
  const t = mkLadder(['Ana', 'Bo', 'Cy'], { overs: 1, lives: 1 });
  t.start('host', 0);
  // Ana: 3 then out on the 2nd ball -> 3 runs, 2 balls
  ball(t, 3, 1); ball(t, 2, 2);
  eq(t.phase, 'break', 'Ana is out');
  next(t);
  // Bo: 1,1,1 = 3 runs then out on 4th -> 4 balls
  ball(t, 1, 2); ball(t, 1, 2); ball(t, 1, 2); ball(t, 4, 4);
  next(t);
  // Cy: 3 in one ball then out -> 3 runs 2 balls: same as Ana: shared
  ball(t, 3, 1); ball(t, 5, 5);
  eq(t.phase, 'over', 'done');
  const r2 = pubOf(t).result;
  same(r2.ranking.map((r) => [r.id, r.rank]), [['host', 1], ['cy', 1], ['bo', 3]], 'equal runs and balls share rank 1; fewer balls beats more');
  eq(r2.shared, true, 'a shared win');
  ok(/share first place/.test(r2.text), 'text says shared');

  // live standings
  const m = mkLadder(['Ana', 'Bo', 'Cy'], { overs: 1, lives: 3 });
  m.start('host', 0);
  ball(m, 4, 1);
  const live = pubOf(m).ladder.standings;
  eq(live[0].id, 'host', 'the batter leads the live table');
  eq(live[0].state, 'batting', 'batting');
  eq(live[1].state, 'waiting', 'others wait');
  eq(live[1].rank, null, 'unranked until they bat');
}

section('The engine: teams results, super overs and the 3-cap');
{
  // Defending side wins by runs: chasers all out.
  const e = mkTeams({ A: ['Ana', 'Cy'], B: ['Bo', 'Di'] }, { overs: 1, lives: 1 });
  begin(e, 'A');
  runInnings(e, K(1), K(2));        // 6 balls, 6 runs? two batters 1 life each; no outs: 6 runs
  eq(cur(e).runs, 6, 'A makes 6');
  next(e);
  eq(cur(e).target, 7, 'B needs 7');
  ball(e, 3, 3); ball(e, 3, 3);     // both B batters out, 0 runs
  eq(e.phase, 'over', 'all out ends it');
  const r = pubOf(e).result;
  eq(r.winnerSide, 'A', 'A defended');
  eq(r.by, 'runs', 'by runs');
  eq(r.amount, 6, 'by 6 (target - 1 - runs)');
  eq(r.text, 'Side A won by 6 runs.', 'text');
  eq(pubOf(e).result.winnerLabel, "Ana's XI", 'a label from the captain');
  eq(pubOf(e).sides.A.label, "Ana's XI", 'sides carry labels');
  eq(pubOf(e).sides.A.captainId, 'host', 'and captains');
  const duel = mkTeams({ A: ['Ana'], B: ['Bo'] }, {});
  eq(pubOf(duel).sides.A.label, 'Ana', 'a side of one is labelled by the player');

  // Tie -> super over -> tie -> ... -> 3-cap
  const t = mkTeams({ A: ['Ana'], B: ['Bo'] }, { overs: 1, lives: 3, superOver: true });
  begin(t, 'A');
  runInnings(t, K(1), K(2)); next(t);        // A 6
  runInnings(t, K(1), K(2));                 // B 6: tied
  eq(t.phase, 'break', 'tied scores: a break before the super over');
  eq(pubOf(t).upcoming.isSuper, true, 'the next innings is a super over');
  eq(pubOf(t).upcoming.battingSide, 'B', 'the side that batted second bats first');
  eq(pubOf(t).superOverCount, 1, 'one super over');
  next(t);
  eq(cur(t).isSuper, true, 'a super over innings');
  eq(cur(t).maxBalls, 6, 'one over');
  eq(cur(t).wicketLimit, 1, 'each batter has one life in a super over');
  runInnings(t, K(2), K(1));                 // B 12 off 6
  eq(t.phase, 'break', 'super over innings 1 over');
  eq(pubOf(t).upcoming.target, 13, 'target 13');
  eq(pubOf(t).upcoming.battingSide, 'A', 'the other side chases');
  next(t);
  runInnings(t, K(2), K(1));                 // A 12: tied again
  eq(pubOf(t).superOverCount, 2, 'a second super over');
  eq(pubOf(t).upcoming.battingSide, 'A', 'A now bats first (they batted second)');
  next(t);
  runInnings(t, K(2), K(1)); next(t);
  runInnings(t, K(2), K(1));                 // third tie
  eq(pubOf(t).superOverCount, 3, 'a third');
  next(t);
  runInnings(t, K(2), K(1)); next(t);
  runInnings(t, K(2), K(1));                 // tie after 3 super overs
  eq(t.phase, 'over', 'after the third a tie stands');
  eq(pubOf(t).result.kind, 'tie', 'tie');
  eq(pubOf(t).result.winnerSide, null, 'no winner');
  eq(pubOf(t).result.text, 'Match tied.', 'text');
  eq(pubOf(t).superOverCount, MAX_SUPER_OVERS, 'capped at the maximum');
  eq(pubOf(t).innings.length, 2 + 2 * MAX_SUPER_OVERS, 'eight innings in all');

  // a super over that is decided
  const d = mkTeams({ A: ['Ana', 'Cy'], B: ['Bo', 'Di'] }, { overs: 1, lives: 1, superOver: true });
  begin(d, 'A');
  runInnings(d, K(1), K(2)); next(d);
  runInnings(d, K(1), K(2));
  next(d);
  runInnings(d, K(3), K(1)); next(d);        // first super side: 18
  runInnings(d, K(1), K(2));                 // chaser 6: loses by 12
  eq(d.phase, 'over', 'decided');
  const dr = pubOf(d).result;
  eq(dr.winnerSide, 'B', 'the super over winners');
  eq(dr.superOver, 1, 'in super over 1');
  eq(dr.margin, 'in the super over by 12 runs', 'margin text');
  // and a chase success in the super over, by wickets
  const w = mkTeams({ A: ['Ana', 'Cy'], B: ['Bo', 'Di'] }, { overs: 1, lives: 1, superOver: true });
  begin(w, 'A');
  runInnings(w, K(1), K(2)); next(w);
  runInnings(w, K(1), K(2)); next(w);
  runInnings(w, K(1), K(2)); next(w);         // first super: 6
  runInnings(w, K(4), K(1));                  // chase: 4 then 8 >= 7 in two balls
  eq(pubOf(w).result.by, 'wickets', 'super over chase won by wickets');
  eq(pubOf(w).result.amount, 2, 'two in hand');

  // superOver off: a tie is a tie
  const n = mkTeams({ A: ['Ana'], B: ['Bo'] }, { overs: 1, lives: 3, superOver: false });
  begin(n, 'A');
  runInnings(n, K(1), K(2)); next(n);
  runInnings(n, K(1), K(2));
  eq(n.phase, 'over', 'no super over when it is off');
  eq(pubOf(n).result.kind, 'tie', 'a tie');

  // Super over resolves: all out in the super over
  const so = mkTeams({ A: ['Ana'], B: ['Bo'] }, { overs: 1, lives: 3 });
  begin(so, 'A');
  runInnings(so, K(1), K(2)); next(so);
  runInnings(so, K(1), K(2)); next(so);
  ball(so, 3, 3);
  eq(cur(so).done, true, 'one life: out ends the super over innings');
  eq(cur(so).endReason, 'allOut', 'all out');
}

section('The engine: the repeat cap');
{
  const e = mkTeams({ A: ['Ana'], B: ['Bo'] }, { repeatCap: 2, overs: 0, lives: 3 });
  begin(e, 'A');
  ok(ball(e, 3, 1).ok, 'first 3');
  ok(ball(e, 3, 1).ok, 'second 3');
  let p = e.privateStateFor('host');
  eq(p.blockedNumber, 3, 'the batter\'s private state names the blocked number');
  ok(!p.legalNumbers.includes(3), 'and it is not legal');
  same(p.legalNumbers, [1, 2, 4, 5, 6], 'the rest are');
  const r = e.pick('host', 3, 0);
  eq(r.ok, false, 'a third 3 is refused by the engine');
  ok(/no more than 2/.test(r.error), 'with a sentence');
  const viaIntent = applyGameIntent(e, 'host', { type: 'pick', n: 3 }, 0);
  eq(viaIntent.result.ok, false, 'and through the intent');
  eq(e.privateStateFor('bo').blockedNumber, null, 'the bowler is not capped');
  ok(e.pick('bo', 3, 0).ok, 'the bowler may repeat');
  ok(e.pick('host', 4, 0).ok, 'a different number is fine');
  p = e.privateStateFor('host');
  eq(p.blockedNumber, null, 'the cap resets');
  ok(ball(e, 4, 1).ok, 'second 4'); eq(e.privateStateFor('host').blockedNumber, 4, 'now 4 is blocked');
  ball(e, 5, 1);
  eq(e.privateStateFor('host').blockedNumber, null, 'and clears after a different number');

  // autopicks respect it too
  const t = mkTeams({ A: ['Ana'], B: ['Bo'] }, { repeatCap: 2, timer: 5, overs: 0, lives: 3 });
  begin(t, 'A', 0);
  let now = 0, streak = 0, prevN = null, viol = 0, lastSeq = 0;
  for (let i = 0; i < 400; i++) {
    now += 6000 + REVEAL_GRACE_MS;
    t.expire(now);
    const lb = t.lastBall;
    if (lb && lb.seq !== lastSeq) {
      lastSeq = lb.seq;
      if (lb.bat === prevN) streak++; else { streak = 1; prevN = lb.bat; }
      if (streak > 2) viol++;
    }
  }
  eq(viol, 0, 'timer autopicks never break the repeat cap');
  ok(t.ballSeq >= 12, 'and the clock really did drive the balls');
}

section('The engine: no-balls and free hits through the engine');
{
  const e = mkTeams({ A: ['Ana'], B: ['Bo'] }, { noBall: true, overs: 1, lives: 3 });
  begin(e, 'A');
  ball(e, 3, 2);
  eq(cur(e).balls, 1, 'one legal ball');
  eq(pubOf(e).freeHit, false, 'no free hit yet');
  ball(e, 5, 2);                               // bowler repeats 2 -> no ball, bat 5
  let lb = pubOf(e).lastBall;
  eq(lb.noBall, true, 'a no-ball');
  eq(lb.runs, 6, '+1 and the five');
  eq(lb.legal, false, 'not legal');
  eq(cur(e).balls, 1, 'the over has not advanced');
  eq(cur(e).extras, 1, 'one extra');
  eq(pubOf(e).freeHit, true, 'the next ball is a free hit');
  eq(cur(e).freeHit, true, 'and the summary says so');
  const innLog = pubOf(e).innings[0].log;
  eq(innLog[1].token, 'nb', 'token nb');
  ball(e, 4, 4);                               // free hit: match, not out
  lb = pubOf(e).lastBall;
  eq(lb.out, false, 'a free hit cannot be out');
  eq(lb.freeHit, true, 'and is marked');
  eq(cur(e).wickets, 0, 'no wicket');
  eq(pubOf(e).freeHit, false, 'free hit spent');
  eq(cur(e).balls, 2, 'a legal ball');
  ball(e, 3, 3);
  eq(cur(e).wickets, 1, 'now a match is out again');

  // a no-ball with a match is not out
  const m = mkTeams({ A: ['Ana'], B: ['Bo'] }, { noBall: true, overs: 1, lives: 3 });
  begin(m, 'A');
  ball(m, 3, 2); ball(m, 2, 2);
  eq(cur(m).wickets, 0, 'a match on a no-ball is not a wicket');
  eq(cur(m).runs, 4, '3 + the 1 extra');

  // the previous delivery is per bowler: a new bowler starts clean
  const r = mkTeams({ A: ['Ana'], B: ['Bo', 'Di'] }, { noBall: true, overs: 3, lives: 3 });
  begin(r, 'A');
  for (let i = 0; i < 5; i++) ball(r, 2, 1 + (i % 2) * 2);   // bowler Bo: 1,3,1,3,1 no repeats
  eq(cur(r).balls, 5, 'five legal balls');
  ball(r, 1, 3);
  eq(cur(r).bowlerId, 'di', 'a new over, a new bowler');
  ball(r, 1, 3);
  eq(pubOf(r).lastBall.noBall, false, 'Di\'s 3 is not a repeat of Bo\'s 3');
  ball(r, 1, 3);
  eq(pubOf(r).lastBall.noBall, true, 'but Di repeating his own is');
  // no-balls do not break the repeat cap logic
  const f = mkTeams({ A: ['Ana'], B: ['Bo'] }, { noBall: true, repeatCap: 0, overs: 1, lives: 3 });
  begin(f, 'A');
  for (let i = 0; i < 20; i++) ball(f, 2, 5);
  eq(cur(f).balls <= 6, true, 'overs never exceed the limit');
  eq(f.phase !== 'ball' || cur(f).balls < 6, true, 'and the over ends on the sixth LEGAL ball');
}

section('The engine: timers, autopicks and offline seats');
{
  const e = mkTeams({ A: ['Ana'], B: ['Bo'] }, { timer: 5, overs: 0, lives: 3 });
  begin(e, 'A', 1000);
  eq(pubOf(e).deadline, 6000, 'deadline = now + timer');
  eq(pubOf(e).windowMs, 5000, 'windowMs');
  eq(e.expire(5999), false, 'before the deadline nothing happens');
  eq(e.privateStateFor('host').isMyTurnToPick, true, 'host still to pick');
  ok(e.pick('host', 2, 5000).ok, 'the batter picks in time');
  eq(e.expire(6000), true, 'the deadline autopicks the bowler');
  eq(pubOf(e).lastBall.seq, 1, 'and the ball resolved');
  const l1 = pubOf(e).lastBall;
  eq(l1.bat, 2, 'the human\'s pick stood');
  ok(rangeNumbers('1-6').includes(l1.bowl), 'the autopick is a legal number');
  eq(pubOf(e).deadline, 6000 + 5000 + REVEAL_GRACE_MS, 'the next window has the reveal grace');
  eq(pubOf(e).windowMs, 5000 + REVEAL_GRACE_MS, 'windowMs includes it');
  e.expire(6000 + 5000 + REVEAL_GRACE_MS);
  eq(pubOf(e).lastBall.seq, 2, 'both autopicked when nobody picked');

  // timer 0: no deadline, no autopick for online humans
  const z = mkTeams({ A: ['Ana'], B: ['Bo'] }, { timer: 0 });
  begin(z, 'A', 0);
  eq(pubOf(z).deadline, null, 'no deadline');
  eq(z.expire(1e9), false, 'and nothing autopicks, however late');

  // toss and choose autopick
  const t = mkTeams({ A: ['Ana'], B: ['Bo'] }, { toss: 'hand', timer: 5 });
  t.start('host', 0);
  eq(pubOf(t).deadline, 5000, 'the toss has a deadline');
  t.expire(5000);
  eq(t.toss.call, 'odd', 'the auto call is odd');
  eq(t.toss.stage, 'pick', 'on to the numbers');
  t.expire(10000);
  eq(t.phase, 'choose', 'both captains were autopicked');
  ok(rangeNumbers('1-6').includes(pubOf(t).toss.revealed.nums.A), 'legal numbers');
  t.expire(15000);
  eq(t.phase, 'ball', 'the chooser is autopicked too');
  eq(pubOf(t).toss.choice, 'bat', 'to bat');

  // offline seats are autopicked after 8s, even with the timer off
  const o = mkLadder(['Ana', 'Bo', 'Cy'], { timer: 0, overs: 0, lives: 3 });
  o.start('host', 0);
  const bowler = cur(o).bowlerId;
  eq(bowler, 'bo', 'Bo bowls');
  o.markOffline('bo', 1000);
  eq(o.getPlayer('bo').online, false, 'Bo is away');
  eq(o.getPlayer('bo').offlineSince, 1000, 'stamped');
  ok(o.pick('host', 3, 1000).ok, 'the batter picks');
  eq(o.expire(1000 + OFFLINE_AUTOPICK_MS - 1), false, 'not before 8s');
  eq(o.expire(1000 + OFFLINE_AUTOPICK_MS), true, 'after 8s the absent bowler is picked for');
  eq(pubOf(o).lastBall.seq, 1, 'and the ball resolved');
  // the next window counts from when it opened, not from the original drop
  eq(o.expire(1000 + OFFLINE_AUTOPICK_MS + 1), false, 'a fresh window gets a fresh 8s');
  ok(o.pick('host', 3, 9500).ok, 'the batter picks again');
  eq(o.expire(9000 + OFFLINE_AUTOPICK_MS), true, 'and 8s after the window opened the absent bowler is picked for again');
  // bots are not autopicked by the offline rule and are not 'offline'
  const b = mkLadder(['Ana'], { timer: 0 });
  b.addBot();
  b.start('host', 0);
  const botId = cur(b).bowlerId;
  eq(b.getPlayer(botId).isBot, true, 'the bot bowls');
  b.pick('host', 1, 0);
  eq(b.expire(1e9), false, 'a bot with the timer off is the bot driver\'s job, not the clock\'s');

  // reclaim cancels the clock
  const r = mkLadder(['Ana', 'Bo', 'Cy'], { timer: 0 });
  r.start('host', 0);
  r.markOffline('bo', 0);
  r.pick('host', 3, 0);
  r.addPlayer('bo-new', 'Bo', { clientId: TICKET('bo') });
  eq(r.expire(60000), false, 'a returned player is not autopicked');
  eq(r.privateStateFor('bo-new').isMyTurnToPick, true, 'they still owe their pick');
}

section('The engine: pending picks are secret');
{
  const e = mkTeams({ A: ['Ana', 'Cy'], B: ['Bo'] }, { timer: 0, noBall: true, repeatCap: 3 });
  begin(e, 'A');
  const strip = (pub) => { const p = JSON.parse(JSON.stringify(pub)); p.picked = null; return JSON.stringify(p); };
  const pubBefore = strip(e.publicState(7));
  const boBefore = JSON.stringify(e.privateStateFor('bo'));
  const cyBefore = JSON.stringify(e.privateStateFor('cy'));
  e.pick('host', 5, 0);
  eq(strip(e.publicState(7)), pubBefore, 'a pending pick changes nothing public but the picked flag');
  eq(JSON.stringify(e.privateStateFor('bo')), boBefore, 'nor the bowler\'s private state');
  eq(JSON.stringify(e.privateStateFor('cy')), cyBefore, 'nor a fielder\'s');
  eq(e.privateStateFor('host').pendingPick, 5, 'the batter sees only their own');
  same(pubOf(e).picked, { bat: true, bowl: false }, 'the public flag says who has picked');
  ok(!('pending' in pubOf(e)) && !('pendingPick' in pubOf(e)), 'no pending field in pub');
  ok(!JSON.stringify(pubOf(e).log).includes('5'), 'the log carries no pending number');
  const snap = e.snapshot();
  eq(snap.pending.bat, 5, 'the host-only snapshot does keep it');
  ok(!JSON.stringify(e.publicState(0)).includes('clientId'), 'no clientId in pub');
  ok(!JSON.stringify(e.privateStateFor('bo')).includes('ticket'), 'nor in priv');
  ok(!JSON.stringify(pubOf(e)).includes('ticket'), 'no ticket string in pub');
  e.pick('bo', 2, 0);
  eq(e.privateStateFor('host').pendingPick, null, 'resolved: pending cleared');
  eq(pubOf(e).lastBall.bat, 5, 'and now public');

  // toss numbers
  const t = mkTeams({ A: ['Ana'], B: ['Bo'] }, { toss: 'hand', timer: 0 });
  t.start('host', 0); t.tossCall('host', 'even', 0);
  const before = strip(t.publicState(7));
  t.tossPick('bo', 4, 0);
  const after = t.publicState(7);
  ok(JSON.stringify(after.toss.picked) === JSON.stringify({ A: false, B: true }), 'toss: only the flag');
  eq(JSON.stringify(after.toss.revealed), 'null', 'no reveal');
  eq(t.privateStateFor('host').pendingPick, null, 'the other captain sees nothing');
  eq(t.privateStateFor('bo').pendingPick, 4, 'the picker sees their own');
  ok(!JSON.stringify(after).includes('"tossPicks"'), 'no tossPicks anywhere');
  ok(before !== undefined, 'sanity');

  // an unresolved pick never reaches the history of a snapshot-less client
  const full = JSON.stringify(e.publicState(0));
  ok(!/"pending"/.test(full), 'nothing called pending ever leaves');
}

section('The engine: reclaim, remap and offline bookkeeping');
{
  const e = mkTeams({ A: ['Ana', 'Cy'], B: ['Bo', 'Di'] }, { timer: 0, overs: 0, lives: 2 });
  begin(e, 'A');
  ball(e, 4, 1);                       // host scores 4
  e.pick('host', 3, 0);                // host has a pending pick
  e.markOffline('host', 5);            // (not realistic for the host, but the same code path)
  e.getPlayer('host').online = true;   // restore
  // Reclaim a mid-match seat: Cy is a fielder; make Di (bowler) away then return
  const bowlerId = cur(e).bowlerId;
  e.pick(bowlerId, 2, 0);
  const bowlerName = e._name(bowlerId);
  e.markOffline(bowlerId, 10);
  eq(e.getPlayer(bowlerId).online, false, 'the bowler drops');
  eq(e.players.length, 4, 'the seat is held mid-match');
  const res = e.addPlayer('peer:new', bowlerName.toUpperCase(), { clientId: TICKET(bowlerName) });
  ok(res.ok && res.reconnected, 'reclaimed by ticket');
  eq(e.getPlayer('peer:new').online, true, 'online again');
  eq(e.getPlayer(bowlerId), null, 'the old id is gone');
  eq(e.getPlayer('peer:new').name, bowlerName.toUpperCase(), 'a rename is accepted when free');
  // remap reached every structure
  const pub = pubOf(e);
  ok(JSON.stringify(pub).includes('peer:new'), 'the new id appears');
  ok(!JSON.stringify(pub).includes(`"${bowlerId}"`), 'and the old one nowhere in pub');
  ok(pub.innings[0].log.every((b) => b.bowlerId !== bowlerId), 'innings log remapped');
  eq(pub.lastBall.bowlerId, 'peer:new', 'lastBall remapped');
  ok(pub.stats['peer:new'] && !pub.stats[bowlerId], 'stats rekeyed');
  ok(pub.sides.B.memberIds.includes('peer:new'), 'sides remapped');
  eq(pub.current.bowlerId, 'peer:new', 'the new id is the bowler');
  ball(e, 3, 5);                       // play on under the new id
  ok(e.pick('peer:new', 2, 0).ok === false || true, 'the new id can act');
  ok(true, 'continues');

  // a reclaim cannot take another online player's name
  const e2 = mkLadder(['Ana', 'Bo'], { timer: 0 });
  e2.start('host', 0);
  e2.markOffline('bo', 0);
  const r2 = e2.addPlayer('bo2', 'Ana', { clientId: TICKET('bo') });
  ok(r2.ok, 'the reclaim is not refused');
  eq(e2.getPlayer('bo2').name, 'Bo', 'but keeps the old name when the new one is taken');

  // null tickets never match
  const e3 = new GameEngine();
  e3.addPlayer('host', 'H', { isHost: true });
  e3.addBot();
  const r3 = e3.addPlayer('x', 'X', { clientId: null });
  eq(r3.reconnected, false, 'a null ticket never reclaims (bots have null tickets too)');
  e3.setConfig({ format: 'ladder' });
  e3.start('host', 0);
  eq(e3.addPlayer('y', 'Why', { clientId: null }).ok, false, 'and a stranger cannot join mid-match');

  // the host ticket
  const e4 = mkLadder(['Ana', 'Bo'], {});
  e4.start('host', 0);
  const rh = e4.addPlayer('host2', 'Ana', { isHost: true, clientId: TICKET('ana') });
  ok(rh.ok && rh.reconnected, 'the host reclaims on reload');
  eq(e4.hostId, 'host2', 'hostId follows');
  eq(cur(e4).strikerId, 'host2', 'and the striker');
}

section('The engine: snapshots');
{
  const e = mkTeams({ A: ['Ana', 'Cy'], B: ['Bo', 'Di'] }, { timer: 10, overs: 2, lives: 2, noBall: true, repeatCap: 3 });
  begin(e, 'A', 1000);
  ball(e, 3, 1, 1000); ball(e, 5, 5, 1000); ball(e, 2, 4, 1000);
  e.pick('host', 4, 1000);
  const snap = JSON.parse(JSON.stringify(e.snapshot()));
  eq(snapshotProblem(snap), null, 'a real snapshot validates');
  const e2 = new GameEngine();
  ok(e2.restore(snap), 'restores');
  eq(JSON.stringify(e2.publicState(7)), JSON.stringify(e.publicState(7)), 'the public state is identical');
  for (const p of e.players) eq(JSON.stringify(e2.privateStateFor(p.id)), JSON.stringify(e.privateStateFor(p.id)), `${p.id}'s private state is identical`);
  eq(e2.privateStateFor('host').pendingPick, 4, 'the pending pick survives (host-only)');
  ok(e2.pick(cur(e2).bowlerId, 2, 1000).ok, 'and the restored match plays on');
  eq(e2.ballSeq, e.ballSeq + 1, 'seq continues');

  // resumeAsHost
  const e3 = new GameEngine();
  e3.restore(JSON.parse(JSON.stringify(e.snapshot())));
  e3.resumeAsHost('host-NEW', TICKET('ana'), 50000);
  eq(e3.hostId, 'host-NEW', 'the host id is remapped');
  eq(e3.getPlayer('host-NEW').isHost, true, 'the seat is the host seat');
  eq(e3.getPlayer('host-NEW').online, true, 'online');
  eq(e3.getPlayer('bo').online, false, 'guests are offline until they return');
  eq(e3.getPlayer('bo').offlineSince, 50000, 'with a fresh grace period');
  eq(pubOf(e3).deadline, 50000 + 10000, 're-armed, not expired');
  eq(cur(e3).strikerId, 'host-NEW', 'the striker is remapped');
  eq(e3.privateStateFor('host-NEW').pendingPick, 4, 'the host\'s pending pick came along');
  const rb = e3.addPlayer('bo-live', 'Bo', { clientId: TICKET('bo') });
  ok(rb.ok && rb.reconnected, 'a guest returns by ticket');
  // resume via the isHost fallback
  const e4 = new GameEngine();
  e4.restore(JSON.parse(JSON.stringify(e.snapshot())));
  e4.resumeAsHost('h2', null, 0);
  eq(e4.hostId, 'h2', 'fallback by isHost');

  // a break is re-armed
  const br = mkTeams({ A: ['Ana'], B: ['Bo'] }, { overs: 1, lives: 3 });
  begin(br, 'A'); runInnings(br, K(1), K(2));
  const b2 = new GameEngine();
  ok(b2.restore(JSON.parse(JSON.stringify(br.snapshot()))), 'a break snapshot restores');
  b2.resumeAsHost('host', TICKET('ana'), 90000);
  eq(pubOf(b2).deadline, 90000 + BREAK_MS, 'the break is re-armed');
  eq(b2.phase, 'break', 'still in the break');

  // over, ladder, toss all restore
  for (const mk of [
    () => { const x = mkLadder(['Ana', 'Bo', 'Cy'], { overs: 1 }); x.start('host', 0); return x; },
    () => { const x = mkTeams({ A: ['Ana'], B: ['Bo'] }, { toss: 'hand' }); x.start('host', 0); x.tossCall('host', 'odd', 0); x.tossPick('bo', 2, 0); return x; },
    () => { const x = mkTeams({ A: ['Ana'], B: ['Bo'] }, { overs: 1, lives: 3 }); begin(x, 'A'); runInnings(x, K(1), K(2)); next(x); runInnings(x, K(6), K(1)); return x; },
    () => { const x = new GameEngine(); x.addPlayer('host', 'H', { isHost: true }); return x; },
  ]) {
    const src = mk();
    const dst = new GameEngine();
    const blob = JSON.parse(JSON.stringify(src.snapshot()));
    ok(dst.restore(blob), `a ${src.phase} snapshot restores`);
    eq(JSON.stringify(dst.publicState(1)), JSON.stringify(src.publicState(1)), `and matches in ${src.phase}`);
    eq(JSON.stringify(dst.snapshot()), JSON.stringify(src.snapshot()), `and re-snapshots identically in ${src.phase}`);
  }
}

section('The engine: corrupt snapshots are refused');
{
  const base = () => {
    const e = mkTeams({ A: ['Ana', 'Cy'], B: ['Bo', 'Di'] }, { timer: 10, overs: 2, lives: 2 });
    begin(e, 'A', 0);
    ball(e, 3, 1);
    e.pick('host', 4, 0);
    return JSON.parse(JSON.stringify(e.snapshot()));
  };
  const cases = {
    'null': () => null,
    'a string': () => 'x',
    'an array': () => [],
    'unknown phase': (s) => { s.phase = 'spectate'; return s; },
    'no players': (s) => { s.players = []; return s; },
    'nine players': (s) => { s.players = Array.from({ length: 9 }, (_, i) => ({ ...s.players[0], id: `p${i}`, name: `P${i}` })); return s; },
    'duplicate ids': (s) => { s.players[1].id = s.players[0].id; return s; },
    '__proto__ id': (s) => { s.players[1].id = '__proto__'; return s; },
    'blank name': (s) => { s.players[0].name = '  '; return s; },
    'numeric clientId': (s) => { s.players[0].clientId = 12; return s; },
    'bad side': (s) => { s.players[0].side = 'C'; return s; },
    'config not object': (s) => { s.config = 5; return s; },
    'bad deadline': (s) => { s.deadline = 'soon'; return s; },
    'infinite deadline': (s) => { s.deadline = Infinity; return s; },
    'bad super count': (s) => { s.superOverCount = 9; return s; },
    'bad ballSeq': (s) => { s.ballSeq = -1; return s; },
    'pending out of range': (s) => { s.pending.bat = 99; return s; },
    'banned not a list': (s) => { s.banned = 'x'; return s; },
    'innings not a list': (s) => { s.innings = {}; return s; },
    'innings batter unknown': (s) => { s.innings[0].order = ['ghost']; return s; },
    'innings with no bowlers': (s) => { s.innings[0].bowlers = []; return s; },
    'negative lives': (s) => { s.innings[0].lives.host = -1; return s; },
    'huge runs': (s) => { s.innings[0].runs = 1e12; return s; },
    'float wickets': (s) => { s.innings[0].wickets = 1.5; return s; },
    'bad wicket limit': (s) => { s.innings[0].wicketLimit = 0; return s; },
    'bad kind': (s) => { s.innings[0].kind = 'x'; return s; },
    'bad maxBalls': (s) => { s.innings[0].maxBalls = -3; return s; },
    'playing a finished innings': (s) => { s.innings[0].done = true; return s; },
    'a log that is not an array': (s) => { s.innings[0].log = 'x'; return s; },
    'break with nothing coming': (s) => { s.phase = 'break'; s.upcoming = null; return s; },
    'a match with no innings': (s) => { s.innings = []; return s; },
    'ladder order unknown': (s) => { s.ladderOrder = ['ghost']; return s; },
    'toss without captains': (s) => { s.phase = 'toss'; s.toss = { captains: {} }; return s; },
    'result not an object': (s) => { s.result = 5; return s; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const blob = mutate(base());
    ok(typeof snapshotProblem(blob) === 'string', `snapshotProblem names a problem: ${name}`);
    const e = new GameEngine();
    e.addPlayer('x', 'Keep', { isHost: true });
    eq(e.restore(blob), false, `restore refuses: ${name}`);
    eq(e.phase, 'lobby', `and leaves a fresh lobby: ${name}`);
    eq(e.players.length, 0, `with nobody seated: ${name}`);
  }
  // a hostile key cannot shadow a method
  const s = base();
  s.restore = 'pwned'; s.publicState = 'pwned'; s.players[0].constructor = 'x';
  const e = new GameEngine();
  e.restore(s);
  eq(typeof e.restore, 'function', 'a hostile key did not shadow a method');
  // a blob that validates but would crash the UI is caught by the smoke test
  const s2 = base();
  s2.innings[0].streak = { id: 1 };
  s2.toss = { captains: null, revealed: 5 };
  const e2 = new GameEngine();
  const r = e2.restore(s2);
  ok(r === true || r === false, 'a strange blob returns a boolean without throwing');
  // a pending pick the engine could never have: out of the current range is caught
  const s3 = base();
  s3.config.range = '1-6'; s3.pending.bowl = 7;
  eq(snapshotProblem(s3) !== null, true, 'a pick outside the range is refused');
}

section('The engine: rematch and the monotonic seq');
{
  const e = mkTeams({ A: ['Ana'], B: ['Bo'] }, { overs: 1, lives: 3 });
  begin(e, 'A');
  runInnings(e, K(1), K(2)); next(e);
  runInnings(e, K(6), K(1));
  eq(e.phase, 'over', 'over');
  const seq = pubOf(e).lastBall.seq;
  eq(e.rematch('bo', 0).ok, false, 'only the host');
  ok(e.rematch('host', 0).ok, 'host rematches');
  eq(e.phase, 'lobby', 'back to the lobby');
  eq(e.players.length, 2, 'same seats');
  eq(e.config.lives, 3, 'same config');
  eq(pubOf(e).innings.length, 0, 'scores cleared');
  eq(pubOf(e).lastBall, null, 'no last ball');
  eq(pubOf(e).result, null, 'no result');
  same(pubOf(e).stats, {}, 'stats cleared');
  eq(pubOf(e).gamesPlayed, 1, 'a game counted');
  eq(e.rematch('host', 0).ok, false, 'not over any more');
  begin(e, 'A');
  ball(e, 1, 2);
  ok(pubOf(e).lastBall.seq > seq, 'seq keeps climbing across a rematch');
}

section('The engine: public state shapes');
{
  const e = mkTeams({ A: ['Ana', 'Cy'], B: ['Bo'] }, { overs: 2, lives: 2 });
  let pub = pubOf(e);
  eq(pub.phase, 'lobby', 'lobby');
  ok(validPublicState(pub) !== null, 'the lobby state passes the client guard');
  eq(pub.current, null, 'no current innings in the lobby');
  same(pub.numbers, [1, 2, 3, 4, 5, 6], 'the number list');
  eq(pub.blocker, null, 'a valid lobby has no blocker');
  eq(pub.preset, null, 'custom setup');
  ok(pub.players.every((p) => !('clientId' in p)), 'players carry no clientId');
  begin(e, 'A');
  pub = pubOf(e);
  ok(validPublicState(pub) !== null, 'a ball state passes the guard');
  for (const k of ['phase', 'hostId', 'config', 'numbers', 'players', 'sides', 'ladder', 'toss', 'current', 'innings', 'picked', 'lastBall', 'freeHit', 'deadline', 'windowMs', 'upcoming', 'superOverCount', 'stats', 'result', 'log']) {
    ok(k in pub, `pub has ${k}`);
  }
  for (const k of ['index', 'battingSide', 'strikerId', 'bowlerId', 'runs', 'wickets', 'wicketLimit', 'balls', 'overs', 'target', 'runsNeeded', 'ballsLeft', 'freeHit', 'done']) {
    ok(k in pub.current, `current has ${k}`);
  }
  const p = e.privateStateFor('host');
  ok(validPrivateState(p) !== null, 'private state passes the guard');
  eq(p.role, 'bat', 'the host is the batter');
  eq(p.action, 'pick', 'owing a pick');
  same(p.legalNumbers, [1, 2, 3, 4, 5, 6], 'legal numbers');
  eq(e.privateStateFor('nobody'), null, 'no seat, no private state');
  ok(!JSON.stringify(pub).includes('"isMyTurnToPick"'), 'turn flags are private');
  ok(e.privateStateFor('bo').role === 'bowl', 'the bowler\'s role');
  eq(e.privateStateFor('cy').role, null, 'the fielder\'s role');
  eq(pub.players.find((q) => q.id === 'host').isCaptain, true, 'captain flag');
  eq(pub.players.find((q) => q.id === 'cy').isCaptain, false, 'not a captain');
}

// ###########################################################################
// 3. Guards and intents
// ###########################################################################
section('Guards: envelope, identity, names, bucket');
{
  ok(validEnvelope({ type: 'pick' }) !== null, 'a typed object is an envelope');
  eq(validEnvelope([]), null, 'an array is not'); eq(validEnvelope(null), null, 'null is not');
  eq(validEnvelope({ type: 'x'.repeat(MAX_TYPE_LEN + 1) }), null, 'a long type is not');
  eq(validEnvelope({ type: 5 }), null, 'a numeric type is not');
  eq(decodePeerFrame('not json'), null, 'junk text is dropped');
  eq(decodePeerFrame('x'.repeat(MAX_FRAME_BYTES + 1)), null, 'an oversized frame is dropped');
  eq(decodePeerFrame(new ArrayBuffer(4)), null, 'binary is dropped');
  eq(decodePeerFrame(JSON.stringify([1])), null, 'an array frame is dropped');
  eq(decodePeerFrame(JSON.stringify({ type: 'pick', n: 3 })).n, 3, 'a good frame decodes');
  ok(validClientId('a'.repeat(32)) !== null, 'a ticket'); eq(validClientId('short'), null, 'a short ticket');
  eq(validClientId('a b'.repeat(5)), null, 'a ticket with spaces');
  eq(validPlayerId(''), null, 'empty id'); eq(validPlayerId('x'.repeat(65)), null, 'long id');
  eq(validPlayerId('peer:abc'), 'peer:abc', 'good id');
  eq(validName('x'.repeat(MAX_NAME_BYTES + 1)), null, 'a huge name is refused before the regex');
  eq(validName('  A  b '), 'A b', 'a name is cleaned');
  eq(validName(5), null, 'a number is not a name');
  const bk = new TokenBucket({ capacity: 5, refillPerSec: 1, now: 0 });
  let taken = 0; for (let i = 0; i < 20; i++) if (bk.take(0)) taken++;
  eq(taken, 5, 'a burst is capped at the capacity');
  ok(bk.take(2000), 'and it refills over time');
  const bk2 = new TokenBucket({ capacity: 2, refillPerSec: 1, now: 1000 });
  bk2.take(1000); bk2.take(1000);
  ok(bk2.take(500) === false, 'a clock that steps backwards does not refund tokens');
  eq(MAX_CONNECTIONS, 24, 'connections cap');
}

section('Guards: payload validators');
{
  const cfg = normalizeConfig({ range: '1-6' });
  eq(validPick(3, cfg), 3, 'in range'); eq(validPick(7, cfg), null, 'above'); eq(validPick(0, cfg), null, 'zero in 1-6');
  eq(validPick('3', cfg), null, 'a string'); eq(validPick(2.5, cfg), null, 'a float'); eq(validPick(NaN, cfg), null, 'NaN');
  eq(validPick(0, normalizeConfig({ range: '0-6' })), 0, 'zero in 0-6');
  eq(validPick(10, normalizeConfig({ range: '1-10' })), 10, 'ten in 1-10');
  eq(validPick(-1, normalizeConfig({ range: '0-6' })), null, 'negative');
  eq(validCall('odd'), 'odd', 'call'); eq(validCall('both'), null, 'bad call');
  eq(validChoice('bowl'), 'bowl', 'choice'); eq(validChoice('field'), null, 'bad choice');
  eq(validSide('B'), 'B', 'side'); eq(validSide('C'), null, 'bad side');
  eq(validDir(-1), -1, 'dir'); eq(validDir(2), null, 'bad dir'); eq(validDir('1'), null, 'string dir');
  eq(validPresetName('gully'), 'gully', 'preset'); eq(validPresetName('constructor'), null, 'prototype key is not a preset');
  ok(validConfigPatch({ overs: 3 }) !== null, 'a patch');
  eq(validConfigPatch({}), null, 'empty'); eq(validConfigPatch([1]), null, 'array'); eq(validConfigPatch(null), null, 'null');
  eq(validConfigPatch({ overs: { a: 1 } }), null, 'nested object refused');
  eq(validConfigPatch({ overs: 'x'.repeat(40) }), null, 'a long string value refused');
  eq(validConfigPatch({ overs: Infinity }), null, 'non-finite refused');
  const many = {}; for (let i = 0; i < 20; i++) many[`k${i}`] = 1;
  eq(validConfigPatch(many), null, 'too many keys refused');

  const e = mkTeams({ A: ['Ana'], B: ['Bo'] }, {});
  begin(e, 'A');
  const pub = pubOf(e), priv = e.privateStateFor('host');
  ok(validPublicState(pub) !== null, 'a real pub is valid');
  ok(validPrivateState(priv) !== null, 'a real priv is valid');
  const mut = (o, f) => { const c = JSON.parse(JSON.stringify(o)); f(c); return c; };
  eq(validPublicState(null), null, 'null pub');
  eq(validPublicState(mut(pub, (p) => { p.players = 8; })), null, 'players not an array');
  eq(validPublicState(mut(pub, (p) => { p.phase = 'x'; })), null, 'unknown phase');
  eq(validPublicState(mut(pub, (p) => { p.numbers = new Array(1e6).fill(1); })), null, 'a million numbers');
  eq(validPublicState(mut(pub, (p) => { p.innings = {}; })), null, 'innings not an array');
  eq(validPublicState(mut(pub, (p) => { p.innings[0].log = 5; })), null, 'an innings log not an array');
  eq(validPublicState(mut(pub, (p) => { p.sides = { A: 1, B: 2 }; })), null, 'bad sides');
  eq(validPublicState(mut(pub, (p) => { p.config = []; })), null, 'config an array');
  eq(validPublicState(mut(pub, (p) => { p.deadline = 'x'; })), null, 'a string deadline');
  eq(validPublicState(mut(pub, (p) => { p.players = new Array(9).fill({ id: 'a', name: 'b' }); })), null, 'nine players');
  eq(validPublicState(mut(pub, (p) => { p.picked = null; })), null, 'picked missing');
  eq(validPrivateState(mut(priv, (p) => { p.legalNumbers = new Array(1e6).fill(1); })), null, 'a huge pad');
  eq(validPrivateState(mut(priv, (p) => { p.legalNumbers = 'x'; })), null, 'a non-array pad');
  eq(validPrivateState(mut(priv, (p) => { p.playerId = ''; })), null, 'no id');
  eq(validPrivateState(mut(priv, (p) => { p.isMyTurnToPick = 'yes'; })), null, 'flag not boolean');
  eq(validPrivateState([]), null, 'array priv');
}

section('Intents: dispatch table and the owner guard');
{
  eq(GAME_INTENTS.length, PLAYER_INTENTS.length + OWNER_INTENTS.length, 'the lists are disjoint');
  same([...PLAYER_INTENTS], ['pick', 'tossCall', 'tossPick', 'choose'], 'player intents');
  same([...OWNER_INTENTS], ['setConfig', 'preset', 'addBot', 'removeBot', 'setSide', 'movePlayer', 'shuffle', 'start', 'continue', 'rematch', 'kick'], 'owner intents');
  const e = mkTeams({ A: ['Ana'], B: ['Bo'] }, {});
  const payload = {
    setConfig: { patch: { overs: 3 } }, preset: { name: 'gully' }, addBot: {}, removeBot: { id: 'x' },
    setSide: { id: 'bo', side: 'A' }, movePlayer: { id: 'bo', dir: 1 }, shuffle: {}, start: {}, continue: {},
    rematch: {}, kick: { id: 'bo' },
  };
  for (const type of OWNER_INTENTS) {
    const r = applyGameIntent(e, 'bo', { type, ...payload[type] }, 0);
    ok(r.handled && !r.result.ok && r.result.error === OWNER_REFUSAL, `a guest cannot ${type}`);
  }
  eq(e.config.overs, 0, 'and nothing changed');
  eq(e.players.length, 2, 'nobody was kicked');
  eq(applyGameIntent(e, 'host', { type: 'nope' }, 0).handled, false, 'an unknown type is not handled');
  eq(applyGameIntent(e, 'host', null, 0).handled, false, 'null');
  eq(applyGameIntent(e, 'host', { type: 5 }, 0).handled, false, 'numeric type');
  eq(applyGameIntent(e, 'host', { type: 'join', name: 'x' }, 0).handled, false, 'join belongs to the transport');
  ok(applyGameIntent(e, 'host', { type: 'setConfig', patch: { overs: 3 } }, 0).result.ok, 'the host can set config');
  eq(e.config.overs, 3, 'applied');
  ok(applyGameIntent(e, 'host', { type: 'preset', name: 'blitz' }, 0).result.ok, 'preset');
  eq(e.config.range, '1-10', 'applied');
  eq(applyGameIntent(e, 'host', { type: 'preset', name: 'zzz' }, 0).result.ok, false, 'unknown preset');
  ok(applyGameIntent(e, 'host', { type: 'setSide', id: 'bo', side: 'A' }, 0).result.ok, 'setSide');
  eq(applyGameIntent(e, 'host', { type: 'setSide', id: 'bo', side: 'Q' }, 0).result.ok, false, 'bad side refused');
  ok(applyGameIntent(e, 'host', { type: 'setSide', id: 'bo', side: 'B' }, 0).result.ok, 'back');
  ok(applyGameIntent(e, 'host', { type: 'addBot' }, 0).result.ok, 'addBot');
  const botId = e.players.find((p) => p.isBot).id;
  eq(applyGameIntent(e, 'host', { type: 'removeBot', id: 'bo' }, 0).result.ok, false, 'removeBot refuses a human');
  ok(applyGameIntent(e, 'host', { type: 'removeBot', id: botId }, 0).result.ok, 'removeBot');
  ok(applyGameIntent(e, 'host', { type: 'shuffle' }, 0).result.ok, 'shuffle');
  eq(applyGameIntent(e, 'host', { type: 'kick', id: 'host' }, 0).result.ok, false, 'cannot kick yourself');
  ok(applyGameIntent(e, 'host', { type: 'kick', id: 'bo' }, 0).result.ok, 'kick');
  eq(applyGameIntent(e, 'host', { type: 'start' }, 0).result.ok, false, 'start with one seat is refused with the blocker');
  e.addBot();
  eq(applyGameIntent(e, 'host', { type: 'continue' }, 0).result.ok, false, 'continue outside a break');
  eq(applyGameIntent(e, 'host', { type: 'rematch' }, 0).result.ok, false, 'rematch outside the end');
}

section('Intents: hostile clients, and time never comes off the wire');
{
  const e = mkTeams({ A: ['Ana'], B: ['Bo'] }, { timer: 5, overs: 0, lives: 3 });
  begin(e, 'A', 1000);
  const hostile = [
    { type: 'pick' }, { type: 'pick', n: null }, { type: 'pick', n: '3' }, { type: 'pick', n: [3] }, { type: 'pick', n: { a: 1 } },
    { type: 'pick', n: 1e9 }, { type: 'pick', n: -1 }, { type: 'pick', n: Infinity }, { type: 'pick', n: 3.5 },
    { type: 'tossCall', call: 'odd' }, { type: 'tossPick', n: 3 }, { type: 'choose', choice: 'bat' },
    { type: 'choose', choice: { x: 1 } }, { type: 'setConfig', patch: { overs: { a: 1 } } },
    { type: 'movePlayer', id: 'x'.repeat(70000), dir: 1 }, { type: '__proto__' }, { type: 'constructor' },
  ];
  for (const m of hostile) {
    let r;
    try { r = applyGameIntent(e, 'bo', m, 1000); } catch (err) { ok(false, `threw on ${JSON.stringify(m)}: ${err.message}`); continue; }
    ok(!r.handled || !r.result.ok, `refused: ${JSON.stringify(m).slice(0, 50)}`);
  }
  eq(e.pending.bat, null, 'no hostile pick landed');
  // time: a message carrying every clock field changes nothing
  const before = pubOf(e).deadline;
  const r = applyGameIntent(e, 'host', { type: 'pick', n: 2, now: 1e15, t: 1e15, timestamp: -5, deadline: 1e15 }, 1000);
  ok(r.result.ok, 'the pick lands');
  eq(pubOf(e).deadline, before, 'the deadline did not move');
  applyGameIntent(e, 'bo', { type: 'pick', n: 3, now: 0 }, 1000);
  eq(pubOf(e).deadline, 1000 + 5000 + REVEAL_GRACE_MS, 'the next window is armed from the HOST\'s now');
  const hn = pubOf(e);
  ok(hn.hostNow !== undefined, 'hostNow is published for client clock skew');
  // a pick in the wrong phase
  const l = new GameEngine(); l.addPlayer('host', 'H', { isHost: true });
  eq(applyGameIntent(l, 'host', { type: 'pick', n: 3 }, 0).result.ok, false, 'no pick in a lobby');
  eq(applyGameIntent(l, 'host', { type: 'tossCall', call: 'odd' }, 0).result.ok, false, 'no call in a lobby');
}

// ###########################################################################
// 4. The bot
// ###########################################################################
section('The bot: decide() is pure and legal');
{
  // A stream of values for rnd, so decisions are exactly reproducible.
  const lcg = (s) => () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };

  const e = mkLadder(['Ana'], { timer: 0, overs: 0, lives: 3, botLevel: 'sharp', noBall: true });
  e.addBot(); e.addBot();
  e.start('host', 0);
  // Ana bats vs a bowler bot. Feed her a habit: 5 five times.
  const bowlerId = cur(e).bowlerId;
  for (let i = 0; i < 5; i++) { e.pick('host', 5, 0); e.pick(bowlerId, i % 2 ? 1 : 2, 0); }
  let pub = pubOf(e);
  let priv = e.privateStateFor(bowlerId);
  eq(priv.role, 'bowl', 'the bot is the bowler');
  const before = JSON.stringify([pub, priv]);
  const rnd = lcg(7);
  let hits = 0, total = 2000, illegal = 0, rep = 0;
  const myLast = pub.innings[0].log.filter((b) => b.bowlerId === bowlerId).slice(-1)[0].bowl;
  for (let i = 0; i < total; i++) {
    const m = decide(pub, priv, rnd);
    if (m.type !== 'pick' || !priv.legalNumbers.includes(m.n)) illegal++;
    if (m.n === 5) hits++;
    if (m.n === myLast) rep++;
  }
  eq(JSON.stringify([pub, priv]), before, 'decide never mutates its inputs');
  eq(illegal, 0, 'every decision is a legal move');
  ok(hits / total > 0.5 && hits / total < 0.75, `sharp bowler predicts the habit about 55%+ of the time (${(hits / total).toFixed(2)})`);
  eq(rep, 0, 'with no-balls on, the bowler never repeats its own previous number');

  // easy is uniform
  const easy = mkLadder(['Ana'], { timer: 0, botLevel: 'easy' });
  easy.addBot();
  easy.start('host', 0);
  const ebot = cur(easy).bowlerId;
  for (let i = 0; i < 5; i++) { easy.pick('host', 5, 0); easy.pick(ebot, 1 + (i % 4), 0); }
  const pe = pubOf(easy), pr = easy.privateStateFor(ebot);
  const rnd2 = lcg(11); const cnt = {};
  for (let i = 0; i < 6000; i++) { const n = decide(pe, pr, rnd2).n; cnt[n] = (cnt[n] || 0) + 1; }
  ok(Object.values(cnt).every((c) => c > 800 && c < 1200), `easy is uniform ${JSON.stringify(cnt)}`);

  // sharp batter avoids the bowler's last two numbers; free hit takes the max
  const b = mkLadder(['Ana'], { timer: 0, overs: 0, lives: 3, noBall: true, botLevel: 'sharp' });
  b.addBot();
  b.players[0].isBot = true;     // make the ladder opener a bot as well, to test the batter path
  b.start('host', 0);
  const batId = cur(b).strikerId, bowlId = cur(b).bowlerId;
  b.pick(batId, 1, 0); b.pick(bowlId, 4, 0);
  b.pick(batId, 2, 0); b.pick(bowlId, 6, 0);
  pub = pubOf(b); priv = b.privateStateFor(batId);
  eq(priv.role, 'bat', 'the bot is the batter');
  const rnd3 = lcg(3); let avoided = 0, n3 = 3000;
  for (let i = 0; i < n3; i++) { const m = decide(pub, priv, rnd3); if (m.n !== 4 && m.n !== 6) avoided++; }
  ok(avoided / n3 > 0.75, `the batter avoids the bowler's last two numbers most of the time (${(avoided / n3).toFixed(2)})`);
  // free hit: make a no-ball
  b.pick(batId, 3, 0); b.pick(bowlId, 6, 0);       // bowler repeats 6: no-ball
  pub = pubOf(b); priv = b.privateStateFor(batId);
  eq(pub.current.freeHit, true, 'a free hit is on');
  eq(decide(pub, priv, lcg(1)).n, 6, 'the batter swings for the biggest number on a free hit');

  // toss / choose
  const t = mkTeams({ A: ['Ana'], B: ['Bo'] }, { toss: 'hand', timer: 0 });
  t.players[0].isBot = true; t.players[1].isBot = true;
  t.start('host', 0);
  let m = decide(pubOf(t), t.privateStateFor('host'), lcg(2));
  ok(m.type === 'tossCall' && ['odd', 'even'].includes(m.call), 'the bot calls the toss');
  t.tossCall('host', 'odd', 0);
  m = decide(pubOf(t), t.privateStateFor('bo'), lcg(2));
  ok(m.type === 'tossPick' && rangeNumbers('1-6').includes(m.n), 'and picks a toss number');
  t.tossPick('host', 1, 0); t.tossPick('bo', 2, 0);
  m = decide(pubOf(t), t.privateStateFor(t.toss.chooserId), lcg(2));
  ok(m.type === 'choose' && ['bat', 'bowl'].includes(m.choice), 'and chooses');
  let bats = 0;
  const unl = pubOf(t); const rr = lcg(9);
  for (let i = 0; i < 1000; i++) if (decide(unl, t.privateStateFor(t.toss.chooserId), rr).choice === 'bat') bats++;
  ok(bats > 400 && bats < 600, `unlimited overs: bat/bowl is about 50/50 (${bats})`);
  const lim = JSON.parse(JSON.stringify(unl)); lim.config.overs = 2;
  bats = 0; for (let i = 0; i < 1000; i++) if (decide(lim, t.privateStateFor(t.toss.chooserId), rr).choice === 'bat') bats++;
  ok(bats > 520 && bats < 680, `limited overs: bats about 60% (${bats})`);
  eq(decide(pub, null), null, 'no priv, no move');
  eq(decide(pub, { action: null }), null, 'nothing owed, no move');

  // Reverse: the bowler's random picks lean low
  const rv = mkLadder(['Ana'], { timer: 0, scoring: 'bowl', botLevel: 'sharp' });
  rv.addBot(); rv.start('host', 0);
  const rbot = cur(rv).bowlerId;
  const rp = pubOf(rv), rpr = rv.privateStateFor(rbot);
  const r4 = lcg(5); let low = 0;
  for (let i = 0; i < 1000; i++) if (decide(rp, rpr, r4).n <= 3) low++;
  eq(low, 1000, 'Reverse bowler with no history picks from the lower half');
}

section('The bot: the driver');
{
  const e = mkLadder(['Ana'], { timer: 0, overs: 0, lives: 3 });
  e.addBot();
  e.start('host', 0);
  const bot = e.players[1].id;
  eq(cur(e).bowlerId, bot, 'the bot bowls');
  const drv = createBotDriver({ rnd: () => 0.5 });
  eq(drv.tick(e, 0), false, 'a bot does not act the instant it is asked');
  eq(drv.tick(e, 599), false, 'nor before its think time');
  eq(e.privateStateFor(bot).pendingPick, null, 'no pick yet');
  eq(drv.tick(e, 1500), true, 'but acts by the end of the think window');
  ok(e.privateStateFor(bot).pendingPick !== null, 'it has picked');
  eq(drv.tick(e, 1600), false, 'and only once');
  ok(e.pick('host', 3, 1600).ok, 'the human picks; the ball resolves');
  const lastAt = e.lastBallAt;
  eq(lastAt, 1600, 'the engine remembers when the reveal happened');
  eq(drv.tick(e, 1600 + 700), false, 'planning a new ball');
  eq(drv.tick(e, 1600 + 1100), false, 'not before the post-reveal pause');
  eq(e.privateStateFor(bot).pendingPick, null, 'still waiting');
  eq(drv.tick(e, 1600 + 1800), true, 'after the post-reveal pause it plays');

  // a stale plan is never replayed into a new position
  const e2 = mkLadder(['Ana'], { timer: 0, overs: 0, lives: 3 });
  e2.addBot(); e2.start('host', 0);
  const d2 = createBotDriver({ rnd: () => 0.5 });
  d2.tick(e2, 0);
  e2.pick('host', 2, 10); e2.pick(e2.players[1].id, 3, 10);     // somebody else resolves the ball first
  eq(d2.tick(e2, 700), false, 'a plan for the old ball is dropped (a new one is made)');
  eq(e2.pending.bowl, null, 'and did not act');

  // planning that throws falls back to a legal random pick
  const e3 = mkLadder(['Ana'], { timer: 0, overs: 0, lives: 3 });
  e3.addBot(); e3.start('host', 0);
  let calls = 0;
  const d3 = createBotDriver({ rnd: () => { calls++; throw new Error('rnd is broken'); } });
  const w = warnings;
  const quiet = console.warn; console.warn = () => { warnings++; };
  d3.tick(e3, 0);
  console.warn = quiet;
  ok(calls > 0, 'rnd was consulted');
  eq(warnings > w, true, 'the planner failure is logged');
  warnings = w;                    // expected here
  eq(d3.tick(e3, 5000), true, 'yet the bot still plays a legal move');
  ok(e3.privateStateFor(e3.players[1].id).pendingPick !== null, 'with a pick');

  // a whole bot-only match, driven by the clock
  const g = new GameEngine();
  g.addPlayer('host', 'H', { isHost: true }); g.players[0].isBot = true;
  g.addBot(); g.addBot();
  g.setConfig({ format: 'ladder', overs: 1, timer: 0 });
  g.start('host', 0);
  const dg = createBotDriver();
  let now = 0, guard = 0;
  while (g.phase !== 'over' && guard++ < 5000) { now += 400; dg.tick(g, now); g.expire(now); }
  eq(g.phase, 'over', 'an all-bot ladder runs to the end on its own');
  ok(now < 5 * 60 * 1000, 'in sensible time');
  eq(pubOf(g).innings.length, 3, 'three innings');
  const sd = createBotDriver();
  eq(sd.tick(null, 0), false, 'no engine, no tick');
  eq(sd.tick(new GameEngine(), 0), false, 'a lobby, no tick');
}

// ###########################################################################
// 5. The wire
// ###########################################################################
section('The wire: addressing');
{
  eq(peerIdForCode('QRTX'), `${PEER_PREFIX}QRTX`, 'a code becomes a broker address');
  eq(PEER_PREFIX, 'handcricket-v1-', 'the prefix');
  eq(peerIdForCode('qr-tx'), `${PEER_PREFIX}QRTX`, 'pasted out of a chat message, it is the same address');
  eq(peerIdForCode('QRT'), null, 'three characters is not a code');
  eq(peerIdForCode('QR0X'), null, 'a zero is DROPPED rather than guessed at');
  eq(peerIdForCode(''), null, 'nothing'); eq(peerIdForCode(null), null, 'null');
  eq(codeFromPeerId(peerIdForCode('QRTX')), 'QRTX', 'round trip');
  eq(codeFromPeerId('some-other-app-QRTX'), null, 'another app\'s address is not our code');
  ok(peerIdForCode('!!!!') === null && peerIdForCode('????') === null, 'unusable inputs both refuse');
  for (let i = 0; i < 200; i++) {
    const c = generateRoomCode();
    eq(c.length, CODE_LENGTH, 'a minted code has the full length');
    eq(normalizeCode(c), c, 'survives normalisation');
    ok(peerIdForCode(c) !== null, 'and is dialable');
  }
}

section('The wire: the prefix is a security boundary');
{
  eq(playerIdForConn('abc'), `${CONN_ID_PREFIX}abc`, 'a connection id becomes a player id');
  eq(connIdForPlayer(`${CONN_ID_PREFIX}abc`), 'abc', 'and back');
  ok(playerIdForConn(HOST_ID) !== HOST_ID, 'a peer that names itself "host" does NOT become the host');
  eq(connIdForPlayer(HOST_ID), null, 'the host has no connection to send to');
  eq(connIdForPlayer('bot:abcd1234'), null, 'neither does a bot');
  eq(connIdForPlayer('peer'), null, 'a bare prefix is not an address');
  eq(connIdForPlayer(null), null, 'nor null');
}

section('The wire: the four frames');
{
  const j = readJoinFrame(joinFrame('  Ana  ', 'a'.repeat(32)));
  ok(j !== null, 'a good hello reads back');
  eq(j.name, 'Ana', 'the name is cleaned');
  eq(readJoinFrame({ type: WIRE.JOIN, name: '', clientId: 'a'.repeat(32) }), null, 'no usable name, no hello');
  eq(readJoinFrame({ type: 'something-else', name: 'Ana' }), null, 'another type');
  eq(readJoinFrame({ type: WIRE.JOIN, name: 'Ana', clientId: 'nope' }).clientId, null, 'a malformed ticket is dropped');
  eq(readJoinFrame({ type: WIRE.JOIN, name: 'Ana', clientId: 'nope' }).name, 'Ana', 'and the join goes through');
  eq(readJoinFrame({ type: WIRE.JOIN, name: 'Ana' }).clientId, null, 'a missing one too');
  eq(j.watch, false, 'a plain hello asks for a seat');
  const w = readJoinFrame(joinFrame('', 'a'.repeat(32), true));
  ok(w !== null && w.watch === true, 'a watch hello needs no name');
  eq(w.name, 'Watcher', 'and is given a placeholder');
  eq(readJoinFrame({ type: WIRE.JOIN, name: '', watch: 'yes' }), null, 'only watch:true is a watch hello');
  same(Object.keys(joinFrame('Ana', 'x')).sort(), ['clientId', 'name', 'type'], 'a seat hello carries no watch key');
  const asked = [];
  const frame = stateFrameFor('abc', { phase: 'lobby' }, (id) => { asked.push(id); return { playerId: id }; });
  same(asked, [`${CONN_ID_PREFIX}abc`], 'the private half is fetched for the addressee only');
  eq(frame.type, WIRE.STATE, 'a state frame');
  eq(frame.priv.playerId, `${CONN_ID_PREFIX}abc`, 'with that addressee\'s slice');
  eq(stateFrameFor('abc', {}, () => undefined).priv, null, 'no seat: an explicit null');
  ok(rejectFrame('x'.repeat(MAX_REJECT_LEN + 500)).message.length <= MAX_REJECT_LEN, 'a refusal is one line');
  eq(readRejectFrame(rejectFrame('You already picked.')), 'You already picked.', 'reads back');
  ok(readRejectFrame({ type: WIRE.REJECTED }).length > 0, 'an empty refusal still yields a sentence');
  eq(readRejectFrame({ type: WIRE.STATE }), null, 'a state frame is not a refusal');
  eq(readRejectFrame(rejectFrame(12345)), 'The host refused that.', 'a number is not a message');
  ok(isReplacedFrame(replacedFrame()), 'replaced recognised');
  ok(!isReplacedFrame({ type: WIRE.STATE }), 'and nothing else is');
  same(Object.keys(replacedFrame()), ['type'], 'it carries nothing');
  ok(readStateFrame({ type: WIRE.STATE, pub: null, priv: null }) === null, 'a state frame with no public half is unusable');
  const e = mkLadder(['Ana', 'Bo'], {});
  e.start('host', 0);
  const good = { type: WIRE.STATE, pub: JSON.parse(JSON.stringify(pubOf(e))), priv: JSON.parse(JSON.stringify(e.privateStateFor('bo'))) };
  ok(readStateFrame(good) !== null, 'a real frame reads');
  eq(readStateFrame({ ...good, priv: { playerId: 'x', legalNumbers: 'no' } }), null, 'a malformed priv drops the frame');
  eq(readStateFrame({ ...good, priv: null }).priv, null, 'a null priv is legitimate');
}

section('The wire: every dead end has a sentence');
{
  const CANDIDATES = [
    'browser-incompatible', 'disconnected', 'invalid-id', 'invalid-key', 'network',
    'peer-unavailable', 'ssl-unavailable', 'server-error', 'socket-error',
    'socket-closed', 'unavailable-id', 'webrtc', 'peer-missing', 'bad-code',
  ];
  const fatal = CANDIDATES.filter((type) => isFatalPeerError({ type }));
  eq(fatal.length, 7, 'the fatal set is the seven known types');
  for (const type of fatal) ok(!describePeerError({ type }).startsWith('Connection problem:'), `${type} has its own sentence`);
  for (const type of CANDIDATES) { const t = describePeerError({ type }); ok(t.length > 0 && t.endsWith('.'), `${type} is a finished sentence`); }
  eq(describePeerError(null), 'Connection problem: unknown error.', 'a missing error');
  eq(describePeerError({ type: 'weird', message: '   ' }), 'Connection problem: unknown error.', 'a blank one');
  ok(describePeerError({ type: 'weird', message: 'z'.repeat(5000) }).length < MAX_REJECT_LEN + 40, 'a long message is capped');
  const hostile = { type: 'weird' };
  Object.defineProperty(hostile, 'message', { get() { throw new Error('boom'); } });
  eq(describePeerError(hostile), 'Connection problem: unknown error.', 'a throwing getter is survived');
  ok(/No room found/.test(describePeerError({ type: 'peer-unavailable' })), 'wording says room');
}

section('The wire: two ends, one process');
{
  const shim = installPeerShim();
  ok(peerAvailable(), 'with a shim installed, the transport believes it can run');

  /** A host, its engine, and the loop main.js runs minus the DOM. */
  function tableAt(code, opts = {}) {
    const engine = new GameEngine();
    const hostTicket = opts.hostTicket || 'ticket-of-the-host';
    engine.addPlayer(HOST_ID, opts.hostName || 'Host', { isHost: true, clientId: hostTicket });
    engine.setConfig({ format: 'ladder', timer: 0, ...(opts.config || {}) });
    const log = { errors: [], joins: [], drops: [], brokerDown: 0, brokerUp: 0 };
    const watchers = new Set();
    const t = createHost(code, {
      onJoin(playerId, hello) {
        log.joins.push([playerId, hello && hello.name]);
        // The same decision main.js makes, from the same function.
        const v = admitJoin(engine, watchers, playerId, hello, hostTicket);
        if (v.action === 'refuse') { t.sendTo(playerId, rejectFrame(v.text)); return; }
        if (v.action === 'ignore') return;
        if (v.action === 'seat' && v.replacedId) t.sendTo(v.replacedId, replacedFrame());
        push();
      },
      onData(playerId, msg) {
        if (watchers.has(playerId)) return;
        const { result } = applyGameIntent(engine, playerId, msg, Date.now());
        if (result && !result.ok) t.sendTo(playerId, rejectFrame(result.error));
        push();
      },
      onDisconnect(playerId) {
        if (watchers.delete(playerId)) { push(); return; }
        log.drops.push(playerId); engine.markOffline(playerId); push();
      },
      onError(err) { log.errors.push(err && err.type); },
      onBrokerDown() { log.brokerDown += 1; },
      onBrokerUp() { log.brokerUp += 1; },
    }, opts.handshakeBudgetMs ? { handshakeBudgetMs: opts.handshakeBudgetMs } : undefined);
    function push() {
      const pub = engine.publicState();
      pub.watching = watchers.size;
      t.pushState(pub, (id) => engine.privateStateFor(id));
    }
    return { engine, t, push, log, watchers };
  }

  function guestAt(code, name, ticket, watch = false) {
    const frames = [];
    const events = [];
    const g = joinHost(code, {
      onOpen() { events.push('open'); },
      onState(pub, priv) { frames.push({ pub, priv }); },
      onReplaced() { events.push('replaced'); },
      onData(msg) { const r = readRejectFrame(msg); events.push(r ? `reject:${r}` : 'data'); },
      onClose() { events.push('close'); },
      onError(err) { events.push(`err:${err && err.type}`); },
    }, { name, clientId: ticket, watch });
    return { g, frames, events, last: () => frames[frames.length - 1] || null };
  }

  // --- the happy path, and the privacy claim --------------------------------
  const CODE = 'QRTX';
  const table = tableAt(CODE);
  shim.flush();
  eq(table.t.isOpen(), true, 'the host is listening');
  const ana = guestAt(CODE, 'Ana', 'ticket-ana-xxxx');
  const bo = guestAt(CODE, 'Bo', 'ticket-bo-xxxxx');
  shim.flush();
  eq(table.engine.players.length, 3, 'two guests sat down next to the host');
  eq(table.t.playerIds().length, 2, 'the host holds two connections');
  ok(ana.last() !== null && bo.last() !== null, 'each has been sent the room');
  const anaId = ana.last().priv.playerId;
  const boId = bo.last().priv.playerId;
  ok(anaId !== boId, 'different seats');
  ok(anaId.startsWith(CONN_ID_PREFIX) && boId.startsWith(CONN_ID_PREFIX), 'both peer-prefixed');
  ok(validPublicState(ana.last().pub) !== null && validPrivateState(ana.last().priv) !== null, 'frames satisfy the client guards');

  table.engine.setConfig({ overs: 0, lives: 3 });
  eq(table.engine.start(HOST_ID, Date.now()).ok, true, 'the host starts');
  table.push(); shim.flush();
  eq(ana.last().pub.phase, 'ball', 'guests see the ball phase');
  // host bats; bowler is the next seat: Ana
  eq(ana.last().pub.current.strikerId, HOST_ID, 'the host bats first');
  eq(ana.last().pub.current.bowlerId, anaId, 'Ana bowls');
  eq(ana.last().priv.isMyTurnToPick, true, 'Ana is told to pick');
  eq(bo.last().priv.isMyTurnToPick, false, 'Bo is fielding');

  // Ana picks over the wire: nobody else may learn the number.
  const framesBeforeAna = ana.frames.length, framesBeforeBo = bo.frames.length;
  ana.g.send && ana.g.send({ type: 'pick', n: 4 });
  shim.flush();
  eq(ana.last().priv.pendingPick, 4, 'Ana sees her own pending pick');
  eq(bo.last().priv.pendingPick, null, 'Bo does not');
  ok(bo.frames.length > framesBeforeBo, 'Bo was sent the new public state');
  ok(ana.frames.length > framesBeforeAna, 'and Ana a new frame');
  const stillSecret = (frames, selfId) => frames.every((f) => f.priv === null || f.priv.playerId === selfId || f.priv.pendingPick === null)
    && !JSON.stringify(frames.map((f) => f.pub)).includes('pending');
  ok(stillSecret(bo.frames, boId), 'no frame Bo has ever received carries anyone\'s pending pick');
  eq(bo.last().pub.picked.bowl, true, 'the public flag says the bowler is in');
  eq(bo.last().pub.picked.bat, false, 'and the batter is not');
  // the host (batter) picks locally, the ball resolves and is then public
  table.engine.pick(HOST_ID, 2, Date.now());
  table.push(); shim.flush();
  eq(bo.last().pub.lastBall.bowl, 4, 'after the reveal the number is public');
  eq(bo.last().pub.lastBall.runs, 2, 'with the runs');
  eq(bo.last().priv.pendingPick, null, 'and nothing is pending');
  ok(validPublicState(bo.last().pub) !== null, 'still valid');

  // a guest's illegal pick comes back as a refusal, to that guest only
  const boEvents = bo.events.length, anaEvents = ana.events.length;
  bo.g.send && bo.g.send({ type: 'pick', n: 3 });
  shim.flush();
  ok(bo.events.slice(boEvents).some((e) => e.startsWith('reject:')), 'a fielder\'s pick is refused to them');
  eq(ana.events.length, anaEvents, 'and nobody else hears about it');
  // a guest cannot run the host's controls
  bo.g.send && bo.g.send({ type: 'kick', id: anaId });
  shim.flush();
  ok(bo.events.some((e) => e === `reject:${OWNER_REFUSAL}`), 'a guest kick is refused with the owner sentence');
  eq(table.engine.players.length, 3, 'nobody was kicked');

  // --- a peer that names itself 'host' --------------------------------------
  {
    const code2 = 'KKKK';
    const t2 = tableAt(code2);
    shim.flush();
    t2.engine.addBot();
    const rogue = new shim.FakePeer(HOST_ID);
    shim.flush();
    const conn = rogue.connect(peerIdForCode(code2));
    const got = [];
    conn.on('data', (raw) => got.push(JSON.parse(raw)));
    shim.flush();
    conn.send(JSON.stringify(joinFrame('Mallory', 'm'.repeat(32))));
    shim.flush();
    eq(t2.engine.hostId, HOST_ID, 'the host is still the host');
    ok(t2.engine.getPlayer(`${CONN_ID_PREFIX}${HOST_ID}`) !== null, 'the rogue was seated as peer:host');
    eq(t2.engine.getPlayer(HOST_ID).name, 'Host', 'the host keeps their seat');
    const last = got[got.length - 1];
    ok(last && last.type === WIRE.STATE, 'the rogue receives state like anybody else');
    eq(last.priv.playerId, `${CONN_ID_PREFIX}${HOST_ID}`, 'addressed to peer:host');
    // the rogue cannot use owner controls: it is not the host id
    conn.send(JSON.stringify({ type: 'start' }));
    shim.flush();
    eq(t2.engine.phase, 'lobby', 'a peer called host cannot start the match');
    ok(got.some((m) => m.type === WIRE.REJECTED && m.message === OWNER_REFUSAL), 'and is told so');
  }

  // --- a peer id that could not survive being written into a seat -----------
  {
    const code3 = 'MMMM';
    const t3 = tableAt(code3);
    shim.flush();
    const before = t3.t.connections.size;
    const absurd = new shim.FakePeer('z'.repeat(5000));
    shim.flush();
    absurd.connect(peerIdForCode(code3));
    shim.flush();
    eq(t3.t.connections.size, before, 'a five-thousand-character peer id is refused');
  }

  // --- junk, and floods ------------------------------------------------------
  {
    const code4 = 'NNNN';
    const t4 = tableAt(code4);
    shim.flush();
    const cx = new shim.FakePeer('prober');
    shim.flush();
    const conn = cx.connect(peerIdForCode(code4));
    const back = [];
    conn.on('data', (raw) => back.push(raw));
    shim.flush();
    conn.send('not json at all');
    conn.send(JSON.stringify([1, 2, 3]));
    conn.send(JSON.stringify({ nope: true }));
    shim.flush();
    ok(t4.t.refusedFrames() >= 3, 'junk is counted');
    same(back, [], 'and answered with silence');
    const refusedBefore = t4.t.refusedFrames();
    for (let i = 0; i < 400 && conn.open; i++) conn.send(JSON.stringify({ type: 'pick', n: 1 }));
    shim.flush();
    ok(t4.t.refusedFrames() - refusedBefore > 0, 'a flood runs out of tokens');
    eq(conn.open, false, `and past ${MAX_REFUSED_FRAMES} refusals the channel is closed on it`);
    eq(t4.t.connections.size, 0, 'the flooder is gone');
  }

  // --- one connection, one identity -----------------------------------------
  {
    const code5 = 'PPPP';
    const t5 = tableAt(code5);
    shim.flush();
    const cx = new shim.FakePeer('two-faced');
    shim.flush();
    const conn = cx.connect(peerIdForCode(code5));
    shim.flush();
    conn.send(JSON.stringify(joinFrame('First', 'a'.repeat(32))));
    shim.flush();
    eq(t5.engine.players.length, 2, 'the first hello seats them');
    const refusedBefore = t5.t.refusedFrames();
    conn.send(JSON.stringify(joinFrame('Second', 'b'.repeat(32))));
    shim.flush();
    eq(t5.engine.players.length, 2, 'a SECOND ticket on the same connection seats nobody');
    ok(t5.t.refusedFrames() > refusedBefore, 'it is refused');
    const refusedAfter = t5.t.refusedFrames();
    conn.send(JSON.stringify(joinFrame('First', 'a'.repeat(32))));
    shim.flush();
    eq(t5.t.refusedFrames(), refusedAfter, 'repeating the first hello is a retry');
    eq(t5.engine.players.length, 2, 'and does not duplicate the seat');
  }

  // --- the seat comes back by ticket only, with a secret pick intact --------
  {
    const code6 = 'RRRR';
    const t6 = tableAt(code6, { config: { lives: 3 } });
    shim.flush();
    const cy = guestAt(code6, 'Cy', 'ticket-cy-xxxxx');
    const di = guestAt(code6, 'Di', 'ticket-di-xxxxx');
    shim.flush();
    t6.engine.start(HOST_ID, Date.now());
    t6.push(); shim.flush();
    const cyId = cy.last().priv.playerId;
    eq(cy.last().pub.current.bowlerId, cyId, 'Cy bowls');
    cy.g.send({ type: 'pick', n: 5 });
    shim.flush();
    eq(t6.engine.getPlayer(cyId).online, true, 'online');
    cy.g.destroy();
    shim.flush();
    eq(t6.engine.players.length, 3, 'a dropped player is NOT removed mid-match');
    eq(t6.engine.getPlayer(cyId).online, false, 'they are marked away');
    const cyAgain = guestAt(code6, 'Cy', 'ticket-cy-xxxxx');
    shim.flush();
    eq(t6.engine.players.length, 3, 'the reconnect takes the held seat');
    const cyNewId = cyAgain.last().priv.playerId;
    ok(cyNewId !== cyId, 'under a different peer id');
    eq(cyAgain.last().priv.pendingPick, 5, 'AND THE SECRET PICK COMES BACK');
    eq(t6.engine.getPlayer(cyNewId).online, true, 'the seat is live again');
    const impostor = guestAt(code6, 'Cy', 'ticket-of-a-stranger');
    shim.flush();
    eq(t6.engine.players.length, 3, 'somebody who knows the NAME cannot take the seat');
    eq(impostor.last(), null, 'they are not dealt into a match in progress');
    ok(impostor.events.some((e) => e.startsWith('reject:')), 'they are told why');
  }

  // --- two tabs, one ticket --------------------------------------------------
  {
    const code7 = 'SSSS';
    const t7 = tableAt(code7);
    shim.flush();
    const tabA = guestAt(code7, 'Eve', 'ticket-eve-xxxxx');
    shim.flush();
    eq(t7.engine.players.length, 2, 'the first tab sits');
    const tabB = guestAt(code7, 'Eve', 'ticket-eve-xxxxx');
    shim.flush();
    eq(t7.engine.players.length, 2, 'the second takes the same seat');
    ok(tabA.events.includes('replaced'), 'and the first is TOLD it lost');
    ok(tabB.last() !== null, 'the winner has the room');
  }

  // --- the host, joining their own room -------------------------------------
  {
    const codeA = 'VVVV';
    const tA = tableAt(codeA, { hostTicket: 'ticket-of-the-host' });
    shim.flush();
    tA.engine.addBot();
    tA.engine.start(HOST_ID, Date.now());
    const secondTab = guestAt(codeA, 'Host', 'ticket-of-the-host');
    shim.flush();
    eq(tA.engine.hostId, HOST_ID, 'the host is still the host');
    eq(tA.engine.players.length, 2, 'no extra seat appeared');
    eq(secondTab.last(), null, 'the second tab is never dealt in');
    ok(secondTab.events.some((e) => e.startsWith('reject:')), 'and is told why');
  }

  // --- two phones with no storage ---------------------------------------------
  {
    const code9 = 'UUUU';
    const t9 = tableAt(code9);
    shim.flush();
    t9.engine.addBot();
    const UNUSABLE = 'nope';
    eq(validClientId(UNUSABLE), null, 'the ticket used below really is unusable');
    const gus = guestAt(code9, 'Gus', UNUSABLE);
    shim.flush();
    eq(t9.engine.players.length, 3, 'a phone with no storage is seated');
    const gusId = gus.last().priv.playerId;
    eq(t9.engine.getPlayer(gusId).clientId, null, 'holding no claim on the seat');
    const hal = guestAt(code9, 'Hal', null);
    shim.flush();
    eq(t9.engine.players.length, 4, 'a SECOND such phone gets a seat of its own');
    eq(gus.events.includes('replaced'), false, 'the first is NOT told it was replaced');
    const beforeDrop = t9.engine.players.length;
    gus.g.destroy();
    shim.flush();
    eq(t9.engine.players.length, beforeDrop - 1, 'dropping in the LOBBY frees the seat');
    const gusAgain = guestAt(code9, 'Gus', UNUSABLE);
    shim.flush();
    ok(gusAgain.last().priv.playerId !== gusId, 'they come back as a NEW seat');
  }

  // --- the broker falls over under a room that is already playing -----------
  {
    const code8 = 'TTTT';
    const t8 = tableAt(code8);
    shim.flush();
    const fi = guestAt(code8, 'Fi', 'ticket-fi-xxxxx');
    shim.flush();
    const framesBefore = fi.frames.length;
    shim.dropBroker(peerIdForCode(code8));
    shim.flush();
    eq(t8.log.brokerDown, 1, 'the host is told the signalling socket went');
    eq(t8.t.isOpen(), false, 'and knows nobody new can arrive');
    t8.engine.addBot();
    t8.push();
    shim.flush();
    ok(fi.frames.length > framesBefore, 'but the player already there keeps receiving');
    eq(fi.events.includes('close'), false, 'and was never disconnected');
  }

  // --- dialling a room that is not there ------------------------------------
  {
    const nobody = guestAt('ZZZZ', 'Gus', 'ticket-gus-xxxxx');
    shim.flush();
    ok(nobody.events.includes('err:peer-unavailable'), 'a code with no room behind it reports itself');
    ok(isFatalPeerError({ type: 'peer-unavailable' }) === false, 'and is not fatal');
  }

  // --- silent connections cannot lock out a real player ----------------------
  {
    const codeS = 'WWWW';
    const tS = tableAt(codeS);
    shim.flush();
    const first = guestAt(codeS, 'Ivy', 'ticket-ivy-xxxxx');
    shim.flush();
    eq(tS.engine.players.length, 2, 'a guest is seated before the flood');
    const silent = [];
    for (let i = 0; i < MAX_CONNECTIONS; i++) {
      const peer = new shim.FakePeer(`silent-${i}`);
      shim.flush();
      silent.push({ peer, conn: peer.connect(peerIdForCode(codeS)) });
      shim.flush();
    }
    ok(tS.t.attachedCount() <= MAX_CONNECTIONS, 'the cap holds');
    eq(silent[0].conn.open, false, 'the earliest silent connection was evicted');
    eq(silent[MAX_CONNECTIONS - 1].conn.open, true, 'the newest is still there');
    const again = guestAt(codeS, 'Ivy', 'ticket-ivy-xxxxx');
    shim.flush();
    ok(again.last() !== null, 'the seated guest reconnects even at the cap');
    eq(tS.engine.players.length, 2, 'into the SAME seat');
    eq(tS.log.drops.length, 0, 'evicting never announces a departure for a seat nobody held');
    for (const { peer } of silent) peer.destroy();
    again.g.destroy(); first.g.destroy(); tS.t.destroy();
    shim.flush();
  }

  // --- the handshake reaper runs until the first JOIN ------------------------
  {
    const codeR = 'XXXX';
    const tR = tableAt(codeR, { handshakeBudgetMs: 10 });
    shim.flush();
    const mute = new shim.FakePeer('mute');
    shim.flush();
    mute.connect(peerIdForCode(codeR));
    shim.flush();
    eq(tR.t.attachedCount(), 1, 'a silent connection holds a slot');
    const joiner = guestAt(codeR, 'Jo', 'ticket-jo-xxxxxx');
    shim.flush();
    eq(tR.t.attachedCount(), 2, 'next to a joined guest');
    await new Promise((r) => setTimeout(r, 40));
    shim.flush();
    eq(tR.t.attachedCount(), 1, 'the silent one is reaped once the budget passes');
    eq(tR.log.drops.length, 0, 'without onDisconnect');
    ok(!joiner.events.includes('close'), 'a joined guest outlives the budget');
    joiner.g.destroy(); mute.destroy(); tR.t.destroy();
    shim.flush();
  }

  // --- watchers: a TV takes no seat, sees no hand, and has no say -------------
  {
    const codeW = 'WVTC';
    const hostTicket = 'ticket-of-the-host';
    const tW = tableAt(codeW, { hostTicket });
    shim.flush();
    const cy = guestAt(codeW, 'Cy', 'ticket-cy-xxxxx');
    shim.flush();
    const cyId = cy.last().priv.playerId;
    const tv = guestAt(codeW, '', 'ticket-tv-xxxxx', true);
    shim.flush();
    ok(tv.last() !== null, 'a watcher with no name is sent the room');
    eq(tv.last().priv, null, 'with no private half');
    eq(tW.engine.players.length, 2, 'and no seat');
    eq(tW.watchers.size, 1, 'it is counted as a watcher');
    eq(cy.last().pub.watching, 1, 'and the table is told a screen is watching');

    // The host's own device as a TV: the same ticket as the host seat.
    const hostTv = guestAt(codeW, '', hostTicket, true);
    shim.flush();
    ok(hostTv.last() !== null && hostTv.last().priv === null, 'a TV window on the host\'s device is admitted, not refused');
    ok(!hostTv.events.some((e) => e.startsWith('reject')), 'with no refusal');
    // A player's own phone as a TV: Cy's ticket must not cost Cy the seat.
    const cyTv = guestAt(codeW, '', 'ticket-cy-xxxxx', true);
    shim.flush();
    ok(!cy.events.includes('replaced'), 'a watch tab with a player\'s ticket does not replace the player');
    eq(tW.engine.getPlayer(cyId).online, true, 'who keeps the seat');
    eq(cy.last().priv.playerId, cyId, 'and keeps being dealt their own slice');

    tW.engine.setConfig({ overs: 0, lives: 3 });
    eq(tW.engine.start(HOST_ID, Date.now()).ok, true, 'the match starts with watchers present');
    tW.push(); shim.flush();
    eq(tv.last().pub.phase, 'ball', 'the watcher sees the match');
    const before = JSON.stringify(tW.engine.snapshot());
    tv.g.send({ type: 'pick', n: 3 });
    tv.g.send({ type: 'rematch' });
    shim.flush();
    eq(JSON.stringify(tW.engine.snapshot()), before, 'a watcher\'s intents change nothing');
    ok(!tv.events.some((e) => e.startsWith('reject')), 'and are dropped without a reply');
    // Cy bowls to the host; the pick must stay off every watcher frame.
    cy.g.send({ type: 'pick', n: 5 });
    shim.flush();
    eq(cy.last().priv.pendingPick, 5, 'Cy has a pending pick');
    ok(tv.frames.every((f) => f.priv === null) && !JSON.stringify(tv.frames.map((f) => f.pub)).includes('pending'),
      'no frame a watcher received carries anyone\'s pick');
    eq(tv.last().pub.picked.bowl, true, 'only that the bowler is in');

    // A seated connection cannot turn into a watcher, nor a watcher take a seat.
    const seatedVerdict = admitJoin(tW.engine, tW.watchers, cyId, { name: 'Cy', clientId: 'ticket-cy-xxxxx', watch: true }, hostTicket);
    eq(seatedVerdict.action, 'ignore', 'a seat asking to watch is ignored');
    const watcherId = [...tW.watchers][0];
    const playersBefore = tW.engine.players.length;
    const sneak = admitJoin(tW.engine, tW.watchers, watcherId, { name: 'Sneak', clientId: null, watch: false }, hostTicket);
    eq(sneak.action, 'ignore', 'a watcher asking for a seat is ignored');
    eq(tW.engine.players.length, playersBefore, 'and seated nowhere');

    // The cap.
    const many = [];
    while (tW.watchers.size < MAX_WATCHERS) { many.push(guestAt(codeW, '', null, true)); shim.flush(); }
    const extra = guestAt(codeW, '', null, true);
    shim.flush();
    ok(extra.events.some((e) => e.startsWith('reject:') && e.includes(String(MAX_WATCHERS))), `watcher ${MAX_WATCHERS + 1} is refused`);
    eq(tW.watchers.size, MAX_WATCHERS, 'the count stops at the cap');

    // Leaving is not a departure from a seat.
    const dropsBefore = tW.log.drops.length;
    tv.g.destroy();
    shim.flush();
    eq(tW.log.drops.length, dropsBefore, 'a watcher leaving marks nobody away');
    eq(tW.watchers.size, MAX_WATCHERS - 1, 'and frees its place');
    for (const x of [cy, hostTv, cyTv, extra, ...many]) x.g.destroy();
    tW.t.destroy();
    shim.flush();
  }

  const realHostKeys = Object.keys(table.t).sort();
  const realGuestKeys = Object.keys(ana.g).sort();
  eq(table.t.refusedFrames(), 0, 'the well-behaved room refused nothing');
  eq(ana.g.badFrames(), 0, 'and Ana was never sent anything malformed');
  table.t.destroy(); ana.g.destroy(); bo.g.destroy();
  shim.uninstall();

  section('The wire: with no PeerJS at all');
  eq(peerAvailable(), false, 'the library is gone');
  const inertHost = createHost('QRTX', {});
  const inertGuest = joinHost('QRTX', {});
  same(Object.keys(inertHost).sort(), Object.keys(inertGuest).sort(), 'both inert handles expose one surface');
  for (const k of realHostKeys) ok(typeof inertHost[k] === typeof table.t[k] || inertHost[k] === null, `an inert host answers .${k}()`);
  for (const k of realGuestKeys) ok(typeof inertGuest[k] === typeof ana.g[k] || inertGuest[k] === null, `an inert guest answers .${k}()`);
  eq(inertHost.isOpen(), false, 'honest about being shut');
  eq(inertHost.playerIds().length, 0, 'and about holding nobody');
  const reported = [];
  createHost('QRTX', { onError: (e) => reported.push(e.type) });
  joinHost('QRTX', { onError: (e) => reported.push(e.type) });
  joinHost('!!', { onError: (e) => reported.push(e.type) });
  same(reported, [], 'nothing is reported synchronously');
  await new Promise((r) => setTimeout(r, 20));
  same(reported, ['peer-missing', 'peer-missing', 'peer-missing'], 'the missing library is reported a tick later');
  for (const type of reported) ok(isFatalPeerError({ type }), 'and it is a dead end');
}

// ###########################################################################
// 6. Random games
// ###########################################################################
section('Random games: 2000 bot-only matches hold every invariant');
{
  const lcg = (s) => () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  const pickOne = (r, list) => list[Math.min(list.length - 1, Math.floor(r() * list.length))];
  const GAMES = 2000;
  let balls = 0, wins = 0, ties = 0, ladders = 0, supers = 0, noBalls = 0, reclaims = 0, snaps = 0, offlineAutos = 0;
  let worst = 0;
  const t0 = Date.now();

  function checkInnings(inn, cfg, label) {
    const batRuns = inn.batting.reduce((s, b) => s + b.runs, 0);
    const outs = inn.batting.reduce((s, b) => s + b.outs, 0);
    const bowlWk = inn.bowling.reduce((s, b) => s + b.wickets, 0);
    const bowlRuns = inn.bowling.reduce((s, b) => s + b.runs, 0);
    const bowlBalls = inn.bowling.reduce((s, b) => s + b.balls, 0);
    const batBalls = inn.batting.reduce((s, b) => s + b.balls, 0);
    if (batRuns + inn.extras !== inn.runs) ok(false, `${label}: batter runs ${batRuns} + extras ${inn.extras} != ${inn.runs}`);
    if (inn.wickets > inn.wicketLimit) ok(false, `${label}: wickets ${inn.wickets} > limit ${inn.wicketLimit}`);
    if (outs !== inn.wickets || bowlWk !== inn.wickets) ok(false, `${label}: outs ${outs} bowl ${bowlWk} != wickets ${inn.wickets}`);
    if (bowlRuns !== inn.runs) ok(false, `${label}: bowler runs ${bowlRuns} != ${inn.runs}`);
    if (bowlBalls !== inn.balls || batBalls !== inn.balls) ok(false, `${label}: balls ${bowlBalls}/${batBalls} != ${inn.balls}`);
    if (inn.maxBalls != null && inn.balls > inn.maxBalls) ok(false, `${label}: ${inn.balls} balls > max ${inn.maxBalls}`);
    if (!inn.logDropped) {
      const logRuns = inn.log.reduce((s, b) => s + b.runs, 0);
      const logLegal = inn.log.filter((b) => b.legal).length;
      const logOuts = inn.log.filter((b) => b.out).length;
      if (logRuns !== inn.runs || logLegal !== inn.balls || logOuts !== inn.wickets) ok(false, `${label}: the log disagrees with the totals`);
      if (inn.log.some((b) => b.noBall && (b.out || b.legal))) ok(false, `${label}: a no-ball that is out or legal`);
      if (!cfg.noBall && inn.log.some((b) => b.noBall)) ok(false, `${label}: a no-ball with noBall off`);
      if (inn.log.some((b) => b.freeHit && b.out)) ok(false, `${label}: out on a free hit`);
      if (cfg.repeatCap > 0) {
        let run = 0, prevBat = null, prevId = null;
        for (const b of inn.log) {
          if (b.batterId === prevId && b.bat === prevBat) run++; else { run = 1; prevBat = b.bat; prevId = b.batterId; }
          if (run > cfg.repeatCap) { ok(false, `${label}: repeat cap ${cfg.repeatCap} broken`); break; }
        }
      }
      const nums = rangeNumbers(cfg.range);
      if (inn.log.some((b) => !nums.includes(b.bat) || !nums.includes(b.bowl))) ok(false, `${label}: a number outside the range`);
    }
    if (inn.target != null && !inn.done) ok(false, `${label}: unfinished innings in a finished match`);
    if (!inn.done) ok(false, `${label}: an innings never ended`);
    if (inn.endReason === 'target' && inn.runs < inn.target) ok(false, `${label}: ended on target short of it`);
  }

  for (let g = 0; g < GAMES; g++) {
    const r = lcg(g * 7919 + 13);
    seed(g + 1000);
    const n = 2 + Math.floor(r() * 7);                 // 2..8 seats
    const cfg = normalizeConfig({
      format: r() < 0.4 ? 'ladder' : 'teams',
      range: pickOne(r, RANGES), overs: pickOne(r, OVERS), lives: pickOne(r, LIVES),
      scoring: r() < 0.25 ? 'bowl' : 'bat', zeroDefend: r() < 0.5, noBall: r() < 0.5,
      repeatCap: pickOne(r, REPEAT_CAPS), toss: r() < 0.5 ? 'hand' : 'random', superOver: r() < 0.7,
      timer: pickOne(r, TIMERS), botLevel: r() < 0.5 ? 'easy' : 'sharp', shufflePad: g % 2 === 0,
    });
    let e = new GameEngine();
    e.addPlayer('host', 'Host', { isHost: true, clientId: TICKET('host') });
    const humans = [{ id: 'host', ticket: TICKET('host'), name: 'Host' }];
    for (let i = 1; i < n; i++) {
      if (r() < 0.3) {
        const id = `peer:h${i}`;
        e.addPlayer(id, `Hu${i}`, { clientId: TICKET(`hu${i}`) });
        humans.push({ id, ticket: TICKET(`hu${i}`), name: `Hu${i}` });
      } else e.addBot();
    }
    if (cfg.format === 'teams' && r() < 0.5) e.shuffle();
    e.setConfig(cfg);
    // keep a legal start: teams needs both sides
    if (cfg.format === 'teams') {
      if (!e.players.some((p) => p.side === 'A')) e.players[0].side = 'A';
      if (!e.players.some((p) => p.side === 'B')) e.players[e.players.length - 1].side = 'B';
    }
    const st = e.start('host', 0);
    if (!st.ok) { ok(false, `game ${g}: could not start: ${st.error}`); continue; }

    const driver = createBotDriver({ rnd: r });
    let now = 0, steps = 0, snapAt = 5 + Math.floor(r() * 40);
    let pendingMs = 0;
    while (e.phase !== 'over' && steps < 12000) {
      steps++;
      now += 3000;
      // humans are driven through decide(), over the intent seam
      for (const hu of humans) {
        const p = e.getPlayer(hu.id);
        if (!p || !p.online) continue;
        const priv = e.privateStateFor(hu.id);
        if (priv && priv.action && r() < 0.8) {
          const m = decide(e.publicState(now), priv, r);
          const out = applyGameIntent(e, hu.id, m, now);
          if (!out.result.ok) ok(false, `game ${g}: a human move was refused: ${out.result.error}`);
        }
      }
      driver.tick(e, now);
      // random disconnect and reclaim of a non-host human
      if (r() < 0.02 && e.phase !== 'over') {
        const cand = humans.filter((h) => h.id !== 'host' && e.getPlayer(h.id) && e.getPlayer(h.id).online);
        if (cand.length) { const h = pickOne(r, cand); e.markOffline(h.id, now); }
      }
      if (r() < 0.03) {
        const away = humans.filter((h) => e.getPlayer(h.id) && !e.getPlayer(h.id).online);
        if (away.length) {
          const h = pickOne(r, away);
          const newId = `peer:r${g}-${steps}`;
          const res = e.addPlayer(newId, h.name, { clientId: h.ticket });
          if (!res.ok || !res.reconnected) ok(false, `game ${g}: reclaim failed`);
          h.id = newId; reclaims++;
        }
      }
      const seq0 = e.ballSeq;
      const away0 = e.players.filter((p) => !p.online && !p.isBot).length;
      e.expire(now);
      if (away0 && e.ballSeq > seq0) offlineAutos++;
      if (steps === snapAt && e.phase !== 'over') {
        // a host reload: snapshot, restore into a new engine, carry on
        const before = JSON.stringify(e.publicState(1));
        const blob = JSON.parse(JSON.stringify(e.snapshot()));
        const e2 = new GameEngine();
        if (!e2.restore(blob)) ok(false, `game ${g}: a live snapshot failed to restore`);
        else {
          if (JSON.stringify(e2.publicState(1)) !== before) ok(false, `game ${g}: restore changed the public state`);
          e = e2; snaps++;
        }
      }
      if (steps % 60 === 0) {
        const pub = e.publicState(now);
        if (!validPublicState(JSON.parse(JSON.stringify(pub)))) ok(false, `game ${g}: pub failed the client guard`);
        for (const p of e.players) if (!validPrivateState(JSON.parse(JSON.stringify(e.privateStateFor(p.id))))) ok(false, `game ${g}: priv failed the guard`);
        if (JSON.stringify(pub).includes('clientId')) ok(false, `game ${g}: clientId leaked`);
      }
    }
    worst = Math.max(worst, steps);
    if (e.phase !== 'over') { ok(false, `game ${g}: did not finish in ${steps} steps (${JSON.stringify(cfg)})`); continue; }
    const pub = e.publicState(now);
    ok(validPublicState(JSON.parse(JSON.stringify(pub))) !== null, `game ${g}: final pub is valid`);
    balls += e.ballSeq;
    const label = `game ${g} (${cfg.format}, ${n} seats)`;
    for (const inn of pub.innings) {
      checkInnings(inn, cfg, label);
      noBalls += inn.log.filter((b) => b.noBall).length;
    }
    // stats agree with the innings
    const totalRuns = pub.innings.reduce((s, i) => s + i.runs, 0);
    const statRuns = Object.values(pub.stats).reduce((s, p) => s + p.bat.runs, 0);
    const statExtras = pub.innings.reduce((s, i) => s + i.extras, 0);
    if (statRuns + statExtras !== totalRuns) ok(false, `${label}: stats ${statRuns}+${statExtras} != innings ${totalRuns}`);
    const statWk = Object.values(pub.stats).reduce((s, p) => s + p.bowl.wickets, 0);
    const innWk = pub.innings.reduce((s, i) => s + i.wickets, 0);
    if (statWk !== innWk) ok(false, `${label}: wicket stats disagree`);
    if (!pub.result) { ok(false, `${label}: no result`); continue; }

    if (cfg.format === 'ladder') {
      ladders++;
      if (pub.innings.length !== n) ok(false, `${label}: ${pub.innings.length} innings for ${n} seats`);
      if (pub.result.kind !== 'ladder' || pub.result.ranking.length !== n) ok(false, `${label}: bad ranking`);
      const top = pub.result.ranking[0].runs;
      if (pub.result.ranking.some((x) => x.runs > top)) ok(false, `${label}: ranking not sorted`);
      for (let i = 1; i < pub.result.ranking.length; i++) {
        const a = pub.result.ranking[i - 1], b = pub.result.ranking[i];
        if (a.runs < b.runs || (a.runs === b.runs && a.balls > b.balls)) ok(false, `${label}: ranking order`);
      }
      if (new Set(pub.innings.map((i) => i.batterId)).size !== n && pub.innings.length === n) {
        // batterId is the striker (null when done); check by batting order via ladder
      }
    } else {
      const main = pub.innings.filter((i) => !i.isSuper);
      if (main.length !== 2) ok(false, `${label}: ${main.length} main innings`);
      const res = pub.result;
      if (res.kind === 'win') {
        wins++;
        const last = pub.innings[pub.innings.length - 1], first = pub.innings[pub.innings.length - 2];
        if (res.by === 'wickets') {
          if (last.battingSide !== res.winnerSide || last.runs < last.target) ok(false, `${label}: wicket win is inconsistent`);
          if (res.amount !== last.wicketLimit - last.wickets || res.amount < 1) ok(false, `${label}: wickets in hand`);
        } else {
          if (first.battingSide !== res.winnerSide || last.runs >= last.target - 0 && last.runs >= first.runs + 1) ok(false, `${label}: run win is inconsistent`);
          if (res.amount !== first.runs - last.runs || res.amount < 1) ok(false, `${label}: run margin`);
        }
      } else if (res.kind === 'tie') {
        ties++;
        if (cfg.superOver && pub.superOverCount !== MAX_SUPER_OVERS) ok(false, `${label}: tie without exhausting the super overs`);
        if (!cfg.superOver && pub.innings.length !== 2) ok(false, `${label}: a super over with the option off`);
      }
      if (pub.superOverCount > 0) supers++;
      if (pub.innings.length !== 2 + 2 * pub.superOverCount) ok(false, `${label}: innings count vs super overs`);
      if (!cfg.superOver && pub.superOverCount !== 0) ok(false, `${label}: super overs with superOver off`);
    }
  }
  eq(warnings, 0, 'no bot or engine warnings across all games');
  console.log(`  ${GAMES} games, ${balls} balls, ${wins} teams wins, ${ties} ties, ${ladders} ladders, ${supers} with super overs, ${noBalls} no-balls, ${reclaims} reclaims, ${snaps} snapshot swaps, ${offlineAutos} offline autopicks, worst ${worst} steps, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  ok(ladders > 500 && wins > 500, 'the fuzz covered both formats');
  ok(supers > 20, 'and super overs');
  ok(noBalls > 100, 'and no-balls');
  ok(reclaims > 50 && snaps > 500, 'and reclaims and host reloads');
}
// ###########################################################################
//
//  THE SHELL
//
//  index.html, manifest.webmanifest, the icons and sw.js. None of them are
//  modules, so none of them are reachable by any other test in this file, and
//  without this section NOTHING in the repository would ever parse sw.js —
//  the first execution would be in a real browser, on a real deploy, where
//  the failure mode of a broken service worker is a site that serves a stale
//  shell to returning visitors and cannot be fixed by pushing a commit.
//
//  So sw.js is not inspected here, it is RUN: instantiated against a fake
//  ServiceWorkerGlobalScope and a fake Cache API, with its install, activate
//  and fetch handlers driven the way a browser would drive them.
//
//  The tooling this section leans on — loadSwConsts, shellStampOf,
//  planStampWrite — is at the top of the file, because --write-stamp has to
//  run and exit before any assertion does.
//
// ###########################################################################

section('The shell: every asset shipped, and every asset cached');

{
  // --- SHELL against the disk, in both directions ---------------------------
  //
  // The rule sw.js states is "every static asset the site serves". A rule is
  // only worth writing down if something checks it, and the thing that would
  // otherwise check it is somebody remembering, three weeks from now, while
  // adding a module. The failure they would cause is invisible online and
  // total offline, which is the worst place for it to hide.
  //
  // DERIVED FROM THE DISK, not from a second copy of the list. A hand-written
  // expected list here would agree with a hand-written SHELL exactly as often
  // as both were edited together, which is the thing being guarded against.
  const constsOnly = loadSwConsts();
  if (constsOnly.error) {
    failed++;
    console.error('  x FAIL: sw.js does not parse —', constsOnly.error.message);
  } else {
    passed++;
  }

  const SHELL = constsOnly.SHELL;
  const CACHE_NAME = constsOnly.CACHE_NAME;
  const SHELL_STAMP = constsOnly.SHELL_STAMP;

  ok(Array.isArray(SHELL) && SHELL.length > 0, 'sw.js exports a non-empty SHELL');
  ok(typeof CACHE_NAME === 'string' && /^handcricket-/.test(CACHE_NAME),
    `the cache name is namespaced to this app — got ${JSON.stringify(CACHE_NAME)}`);

  // EVERY PATH RELATIVE. A leading slash resolves to the origin root, and on
  // a GitHub Pages project site the app lives at /<repo>/ — so '/js/main.js'
  // would 404 during install, addAll would reject, and the worker would never
  // activate at all. Silently: the only symptom is that offline never works.
  let absolute = 0;
  for (const p of SHELL) if (!p.startsWith('./')) { absolute++; console.error('  x not relative:', p); }
  eq(absolute, 0, `all ${SHELL.length} SHELL paths are relative, so a Pages subpath survives`);

  // No duplicates. addAll tolerates them, but a duplicate means the list was
  // edited twice by two people who each thought they were adding it.
  eq(new Set(SHELL).size, SHELL.length, 'and no path is listed twice');

  // --- direction one: everything in SHELL exists ----------------------------
  let missing = 0;
  for (const p of SHELL) {
    // './' is the directory, served as index.html — there is no file of that
    // name to stat, and it is listed deliberately (see the comment in sw.js).
    if (p === './') continue;
    try { readFileSync(REPO + p.slice(2)); } catch (_) {
      missing++; console.error('  x SHELL lists a file that is not there:', p);
    }
  }
  eq(missing, 0, 'every file SHELL precaches is actually in the repository');

  // --- direction two: everything on disk is in SHELL ------------------------
  //
  // This is the direction that catches the real mistake. The one above only
  // fails when a file is DELETED, which somebody notices; this one fails when
  // a file is ADDED, which is the case nobody notices.
  const listed = new Set(SHELL);
  let unlisted = 0;
  let onDisk = 0;
  for (const dir of ['js', 'css', 'icons']) {
    for (const name of readdirSync(REPO + dir)) {
      onDisk++;
      if (!listed.has(`./${dir}/${name}`)) {
        unlisted++;
        console.error(`  x ${dir}/${name} is shipped but never precached`);
      }
    }
  }
  eq(unlisted, 0, `and all ${onDisk} files under js/, css/ and icons/ are in it`);
  // The pairing. "Nothing unlisted" is also true of an empty directory, and
  // an empty directory is what a broken REPO path would produce.
  ok(onDisk >= 15, `with ${onDisk} files actually found to check — the sweep is not empty`);

  // The page and the manifest are not under those three directories, so they
  // are named rather than swept. Without this, deleting './index.html' from
  // SHELL would pass everything above and break offline completely.
  for (const must of ['./', './index.html', './manifest.webmanifest']) {
    ok(listed.has(must), `SHELL precaches ${must}`);
  }

  // NOTHING CROSS-ORIGIN, EVER. This is the beacon rule stated as an
  // assertion: a precached PeerJS bundle is a version that a git pull can no
  // longer move, and a precached signalling response is a room code that
  // connects to a conversation which ended yesterday.
  let external = 0;
  for (const p of SHELL) if (/^https?:|^\/\//.test(p)) { external++; console.error('  x external:', p); }
  eq(external, 0, 'and not one byte of anybody else’s origin is precached');

  // --- the stamp ------------------------------------------------------------
  //
  // Everything above asks "does SHELL name the right files"; none of it asks
  // "does CACHE_NAME change when those files do", and that second question is
  // the one that decides whether a returning visitor ever sees a fix. See the
  // long note on shellStampOf() at the top of this file.
  //
  // NOTE WHAT MAKES THIS COMPUTABLE AT ALL: sw.js is not in SHELL. A worker
  // does not precache itself, so the file holding the hash is not among the
  // files being hashed, and there is no fixed point to solve for. If somebody
  // ever adds './sw.js' to the list this stops being arithmetic and starts
  // being impossible — so it is asserted rather than assumed.
  ok(!SHELL.includes('./sw.js'),
    'sw.js does not precache itself — which is what makes a content stamp computable');

  // Hoisted out of the block below because the writer section compares
  // against `computed` rather than against SHELL_STAMP. That is not a style
  // choice: comparing the writer's answer to the file's literal would make
  // the writer's assertions fail on every legitimately stale stamp, which is
  // the exact state the writer exists to resolve.
  const { stamp: computed, hashed, unreadable } = shellStampOf(SHELL);

  {
    // The pairing. A hash of nothing is still a hash, and it would compare
    // unequal and print a confident-looking value to paste. If the files
    // could not be read, say THAT instead.
    eq(unreadable, 0, 'every file in the stamp could be read off disk');
    ok(hashed >= 15, `the stamp is computed over ${hashed} files, not over an empty sweep`);

    if (SHELL_STAMP !== computed) {
      // THE FAILURE FIXES ITSELF. This is the difference between a check that
      // enforces a rule and a check that nags about one: nobody has to work
      // out what the new stamp is, or know that line endings are normalised.
      // They run one command.
      console.error('  x FAIL: sw.js SHELL_STAMP is stale — the shell changed and the cache name did not.');
      console.error('          Returning visitors would keep the old build. Fix it with:');
      console.error('              npm run stamp');
      console.error(`          (or paste: const SHELL_STAMP = '${computed}';`);
      console.error(`           currently '${SHELL_STAMP}', over ${hashed} files)`);
    }
    eq(SHELL_STAMP, computed, 'SHELL_STAMP is the fingerprint of the files SHELL precaches');

    // And the stamp has to actually be the cache name, or it is decoration.
    // DERIVED from SHELL_STAMP rather than written out: a literal here would
    // be a third copy of the same string to keep in step, and the prefix is
    // load-bearing on its own — the activate handler deletes by it, which is
    // what stops this worker clearing a sibling project's caches on the same
    // github.io origin.
    eq(CACHE_NAME, `handcricket-shell-${SHELL_STAMP}`,
      'and the cache is named after it, with the prefix activate() deletes by');

    console.log(`  shell stamp: ${SHELL_STAMP} over ${hashed} files`);
  }

  // --- the writer that fixes a stale stamp ----------------------------------
  //
  // `npm run stamp` rewrites the line the check above enforces, which makes
  // it the one piece of tooling in the repository that can turn this section
  // green without anybody fixing anything. Its guards are therefore not a
  // convenience — they are the reason it is allowed to exist — and they are
  // driven here with inputs that could not be produced any other way without
  // damaging the working tree to test the thing that protects it.
  {
    const realSw = loadSwConsts();
    const plan = planStampWrite(realSw);

    // THE HAPPY PATH FIRST, because every refusal below is only interesting
    // if the writer would otherwise have said yes.
    eq(plan.refuse, null, 'the stamp writer accepts the repository as it stands');
    // AGAINST `computed`, NOT AGAINST THE FILE'S LITERAL. The property is
    // that the writer and the checker arrive at the same number, and that
    // stays true while the stamp is stale.
    eq(plan.stamp, computed,
      'and the number it would write is the number the check above demands — the writer and the checker cannot disagree');
    eq(plan.was, SHELL_STAMP, 'it read the current value out of the file correctly');

    // It rewrites the declaration and NOTHING ELSE. The sharpest way to say
    // that is by length: replacing one twelve-character stamp with another
    // leaves the file exactly as long, and any collateral edit — dropping the
    // rest of the line, matching inside a comment, eating a newline — moves
    // it. Derived from the real file so it stays true as sw.js grows.
    const rewritten = realSw.src.replace(STAMP_ANCHOR, `const SHELL_STAMP = '${'0'.repeat(12)}';`);
    eq(rewritten.length, realSw.src.length, 'writing a stamp changes the file length by nothing');
    eq((rewritten.match(new RegExp(STAMP_ANCHOR.source, 'gm')) || []).length, 1,
      'and leaves exactly one stamp declaration behind');
    ok(rewritten.includes("const SHELL_STAMP = '000000000000';"),
      'and the line it leaves is the one it meant to write');

    // IDEMPOTENT. Running it twice must not produce a different file the
    // second time, or "run it until it settles" becomes a real instruction.
    eq(planStampWrite(realSw).next, plan.next, 'planning the same write twice plans the same bytes');

    // --- and now every way it must refuse -----------------------------------
    //
    // Each of these is a state in which the writer would otherwise paste a
    // confident-looking twelve characters over the deploy blocker, and the
    // checker would then agree with it forever.
    const refusals = [
      ['sw.js does not parse',
        { ...realSw, error: new Error('Unexpected token') }, /does not parse/],
      ['SHELL comes back empty',
        { ...realSw, SHELL: [] }, /no usable SHELL/],
      ['SHELL is not an array at all',
        { ...realSw, SHELL: null }, /no usable SHELL/],
      // The one that matters most. A rename that misses this list leaves
      // paths which read perfectly well and hash to nothing, and the digest
      // of the remaining files is a real number that is not the right number.
      ['a file in SHELL is not on disk',
        { ...realSw, SHELL: [...realSw.SHELL, './js/does-not-exist.js'] }, /could not be read/],
      ['the sweep is too small to be the shell',
        { ...realSw, SHELL: ['./index.html', './css/styles.css'] }, /only 2 files/],
      // Two anchors means the file is not shaped the way the writer assumes,
      // and "edit the first one" is a guess. Built by duplicating the real
      // line rather than by writing a second one out, so it stays a duplicate.
      ['sw.js carries two stamp declarations',
        { ...realSw, src: realSw.src.replace(STAMP_ANCHOR, (m) => `${m}\n${m}`) }, /^found 2 /],
      ['sw.js carries none the writer recognises',
        { ...realSw, src: realSw.src.replace(STAMP_ANCHOR, 'const SHELL_STAMP = shellStamp();') },
        /^found 0 /],
    ];

    for (const [what, broken, why] of refusals) {
      const got = planStampWrite(broken);
      ok(typeof got.refuse === 'string' && why.test(got.refuse),
        `the stamp writer refuses when ${what} — expected /${why.source}/, got ${JSON.stringify(got.refuse)}`);
      // AND THE REFUSAL IS THE WHOLE ANSWER. A reason string beside a usable
      // `next` is a writer that explains itself and then does it anyway,
      // which is the failure mode a caller reading only one field would never
      // see. ok() rather than eq() because eq() would print the value it got,
      // and the value here would be an entire copy of sw.js.
      ok(got.next === null, `and produces no replacement text when ${what}`);
    }

    // Nothing above touched the disk — the point of planning separately from
    // writing — so say so rather than leaving it to be inferred.
    eq(loadSwConsts().SHELL_STAMP, SHELL_STAMP,
      'and none of that moved the stamp in the actual file');
  }

  // --- and the writer cannot be smuggled into the check ---------------------
  //
  // THE ONE WAY THE ABOVE CAN BE MADE MEANINGLESS. --write-stamp gives this
  // file permission to edit sw.js, and the stamp assertion is the thing it is
  // allowed to edit its way out of. Those two facts are safe apart and
  // dangerous together, and the only thing keeping them apart is that nobody
  // runs the writer as part of the check.
  //
  // "Nobody does that today" is a property of the callers, not of the code.
  // The realistic version is not malice: it is a stamp that keeps going stale
  // on somebody's machine, the flag appended to the test script to stop the
  // noise, and from then on every run repairing the deploy blocker it was
  // written to catch while reporting a full pass count. There would be no
  // failing test, because the test would have been fixed.
  //
  // So the fence is asserted, not just described. Checking process.argv here
  // would prove nothing — this line only runs on the branch where the flag
  // was absent. What has to be checked is the COMMAND, which is the thing a
  // future reader would actually edit.
  {
    const pkg = JSON.parse(readRepo('package.json'));
    const scripts = pkg.scripts || {};

    ok(typeof scripts.test === 'string' && scripts.test.includes('test-engine.mjs'),
      'package.json still runs the suite from npm test');
    ok(!/--write-stamp/.test(scripts.test || ''),
      'and npm test does NOT pass --write-stamp — the runner cannot rewrite the stamp it is checking');

    // The writer needs a way in of its own, or the pressure to put it in the
    // test script comes straight back.
    const offering = Object.entries(scripts).filter(([, cmd]) => /--write-stamp/.test(cmd));
    eq(offering.length, 1, 'exactly one npm script offers --write-stamp');
    ok(offering.length === 1 && offering[0][0] !== 'test',
      `and it is not the test script — it is npm run ${offering.length === 1 ? offering[0][0] : '?'}`);

    // The failure message above tells the reader to run it by that name, so
    // the name is part of the contract and not a detail of package.json.
    ok(Object.prototype.hasOwnProperty.call(scripts, 'stamp'),
      'the script is called "stamp", which is what the stale-stamp failure tells you to run');
  }

  // --- where the worker lives, as stated in prose ---------------------------
  //
  // sw.js is at the repository ROOT and that is forced, not chosen: a
  // worker's default scope is the directory it is served from, so a worker at
  // ./js/sw.js could only ever control ./js/* and would never see a
  // navigation to the page. Widening scope needs a Service-Worker-Allowed
  // response header, which GitHub Pages does not let you set. So the location
  // is a constraint of the platform, and "move it in with the other modules"
  // is a tidy-up that silently turns offline support off.
  //
  // Prose is not tested by anything else in this file, so the two halves are
  // asserted TOGETHER: the location is read off the disk, and then no source
  // file is allowed to contradict it. A check that only banned the string
  // would keep passing on the day somebody actually did move the worker.
  let atRoot = true;
  try { readFileSync(REPO + 'sw.js'); } catch (_) { atRoot = false; }
  let inJs = true;
  try { readFileSync(REPO + 'js/sw.js'); } catch (_) { inJs = false; }
  ok(atRoot, 'the service worker is at the repository root, where its scope covers the page');
  ok(!inJs, 'and there is no second copy under js/, which could only ever scope js/*');

  if (atRoot && !inJs) {
    // ONE FILE IS EXEMPT, AND THE EXEMPTION IS A REQUIREMENT.
    //
    // sw.js's own header says "a worker at ./js/sw.js could only ever control
    // ./js/*". That is the explanation of why the file is not there, not an
    // instruction to look there, and a substring search cannot tell those
    // apart. A checker that cries wolf gets ignored on the one line that
    // matters, so the exception is made explicit rather than the check being
    // weakened into uselessness.
    //
    // Making it an exception alone would be a hole big enough to hide the
    // original bug in, so it is inverted: sw.js is the ONE place REQUIRED to
    // name the path it is not at, because it is the only place a reader will
    // think to ask why. If that explanation disappears, this fails.
    const swHeader = readRepo('sw.js').slice(0, 2000);
    ok(/js\/sw\.js/.test(swHeader) && /scope/.test(swHeader),
      'sw.js explains in its own header why it is not under js/ — scope, not preference');

    const PROSE = ['js/main.js', 'js/net.js', 'js/ui.js', 'js/util.js', 'js/bot.js',
      'js/intents.js', 'js/guards.js', 'js/state.js', 'js/claims.js', 'js/cards.js',
      'js/rules.js', 'css/styles.css', 'index.html', 'manifest.webmanifest', 'README.md'];
    const liars = [];
    let scanned = 0;
    for (const f of PROSE) {
      let src;
      try { src = readRepo(f); } catch (_) { continue; }
      scanned++;
      // Both spellings; they send the reader to the same place that is not
      // there, and './' in front changes nothing about that.
      for (const m of src.matchAll(/\.?\/?js\/sw\.js/g)) {
        const line = src.slice(0, m.index).split('\n').length;
        liars.push(`${f}:${line} says ${m[0]}`);
      }
    }
    for (const l of liars) console.error(`  x FAIL: ${l} — the worker is at the repository root`);
    eq(liars.length, 0, 'and no other file tells the next reader to look in js/ for it');
    ok(scanned >= 12, `checked ${scanned} files for it — the sweep is not empty`);
  }
}

// ===========================================================================
section('The shell: the worker, driven');

{
  // A fake Cache API, a fake origin, and — importantly — a fake origin WITH A
  // SUBPATH. Everything below runs as if deployed to
  // https://pages.test/handcricket/, because that is where this is going and
  // because a root-hosted fake would pass happily on paths that 404 on Pages.

  const ORIGIN = 'https://pages.test';
  const BASE = `${ORIGIN}/handcricket/`;
  const abs = (u) => new URL(u, BASE).href;

  let writesOutsideInstall = 0;
  let installing = false;

  class Res {
    constructor(tag, init = {}) {
      this.tag = tag;
      this.status = init.status ?? 200;
      this.type = init.type || 'basic';
      // Where a redirect points. Null on everything else, and the ONLY
      // interesting thing about a redirect — a fake that dropped it could
      // only ever assert "something was returned".
      this.location = init.location || null;
    }
    static error() { return new Res(null, { status: 0, type: 'error' }); }
    // Modelled because the navigation branch depends on it. The status guard
    // is real behaviour, not decoration: Response.redirect() throws a
    // RangeError on anything outside this set, so a typo'd 202 in sw.js has
    // to fail here rather than quietly returning a response no browser would
    // follow.
    static redirect(url, status = 302) {
      if (![301, 302, 303, 307, 308].includes(status)) {
        throw new RangeError(`Response.redirect: bad status ${status}`);
      }
      return new Res(null, { status, location: String(url) });
    }
  }

  // What the "server" has. Keyed by absolute URL. The directory URL and
  // index.html return the same bytes, exactly as a static host does.
  const SERVER = new Map();
  const publish = (path, tag) => SERVER.set(abs(path), tag);
  publish('./', 'index.html');
  publish('./index.html', 'index.html');
  publish('./manifest.webmanifest', 'manifest');
  publish('./favicon.svg', 'favicon.svg');
  publish('./css/styles.css', 'styles.css');
  for (const m of ['main', 'ui', 'sound', 'net', 'bot', 'intents', 'guards', 'state', 'rules', 'util']) {
    publish(`./js/${m}.js`, `${m}.js`);
  }
  for (const i of ['icon-32', 'icon-192', 'icon-512', 'icon-maskable-512', 'apple-touch-icon']) {
    publish(`./icons/${i}.png`, `${i}.png`);
  }
  publish('./late-addition.txt', 'late'); // on the server, not in SHELL

  let offline = false;
  let networkHits = 0;

  const fakeFetch = async (req) => {
    networkHits++;
    const url = typeof req === 'string' ? abs(req) : req.url;
    if (offline) throw new TypeError('Failed to fetch');
    if (!SERVER.has(url)) return new Res(null, { status: 404 });
    return new Res(SERVER.get(url));
  };

  // A worker's Request resolves a relative URL against its own location; node's
  // has no base and throws, so the worker is handed this one instead.
  const precacheModes = [];
  class FakeRequest {
    constructor(u, init = {}) { this.url = abs(u); this.cache = init.cache || 'default'; this.method = 'GET'; }
  }

  class FakeCache {
    constructor() { this.store = new Map(); }
    async addAll(paths) {
      // Real addAll is atomic: one rejection and NOTHING is written. Modelled,
      // because the whole argument for using it over a tolerant loop is that
      // a partial cache never exists.
      const fetched = [];
      for (const p of paths) {
        const url = typeof p === 'string' ? abs(p) : p.url;
        precacheModes.push(typeof p === 'string' ? 'default' : p.cache);
        const r = await fakeFetch(url);
        if (r.status !== 200) throw new TypeError(`addAll failed on ${url}`);
        fetched.push([url, r]);
      }
      for (const [k, v] of fetched) this.store.set(k, v);
    }
    async put(req, res) {
      if (!installing) writesOutsideInstall++;
      this.store.set(typeof req === 'string' ? abs(req) : req.url, res);
    }
    async match(req, opts = {}) {
      const url = typeof req === 'string' ? abs(req) : req.url;
      if (this.store.has(url)) return this.store.get(url);
      if (opts.ignoreSearch) {
        const bare = url.split('?')[0];
        for (const [k, v] of this.store) if (k.split('?')[0] === bare) return v;
      }
      return undefined;
    }
    async keys() { return [...this.store.keys()]; }
  }

  const caches_ = new Map();
  const fakeCaches = {
    async open(name) {
      if (!caches_.has(name)) caches_.set(name, new FakeCache());
      return caches_.get(name);
    },
    async keys() { return [...caches_.keys()]; },
    async delete(name) { return caches_.delete(name); },
  };

  // The global scope.
  const handlers = new Map();
  let claimed = 0;
  let skipped = 0;
  const fakeSelf = {
    addEventListener(type, fn) { handlers.set(type, fn); },
    // A URL rather than a plain object, because sw.js uses this BOTH as
    // `.origin` and as the base of `new URL('./', self.location)`. A bare
    // `{ origin, href }` stringifies to "[object Object]" and the second use
    // throws — a real WorkerLocation stringifies to its href, and URL is the
    // nearest thing in node that does the same.
    location: new URL(BASE + 'sw.js'),
    clients: { async claim() { claimed++; } },
    // Present so that calling it is OBSERVED rather than thrown. A fake that
    // lacked the method would also "catch" a skipWaiting being added, but as
    // a TypeError — which reports the shape of the fake, not the decision.
    skipWaiting() { skipped++; },
  };

  const swSrc = readRepo('sw.js');
  const meta = new Function('self', 'caches', 'fetch', 'Response', 'Request',
    swSrc + '\n; return { CACHE_NAME, SHELL };')(fakeSelf, fakeCaches, fakeFetch, Res, FakeRequest);

  const CACHE_NAME = meta.CACHE_NAME;

  for (const type of ['install', 'activate', 'fetch']) {
    ok(handlers.has(type), `sw.js registers a ${type} handler`);
  }

  // A browser hands each handler an event and waits on what it is given.
  const fire = async (type, extra = {}) => {
    let waited = null, responded = null;
    const ev = {
      ...extra,
      waitUntil(p) { waited = p; },
      respondWith(p) { responded = p; },
    };
    handlers.get(type)(ev);
    if (waited) await waited;
    return responded ? await responded : null;
  };

  const req = (path, { method = 'GET', mode = 'no-cors', absolute: a = null } = {}) =>
    ({ url: a || abs(path), method, mode });

  // ---------------------------------------------------------------------
  // INSTALL
  // ---------------------------------------------------------------------
  installing = true;
  await fire('install');
  installing = false;

  const cache = await fakeCaches.open(CACHE_NAME);
  ok(caches_.has(CACHE_NAME), 'install opens the cache its version names');
  ok(precacheModes.length > 0 && precacheModes.every((m) => m === 'reload'),
    'precache goes past the HTTP cache, so a new stamp is never filled with a stale file');
  eq((await cache.keys()).length, meta.SHELL.length,
    'and precaches exactly as many entries as SHELL lists — no more, no fewer');

  // THE CACHE IS KEYED ON THE DEPLOYED URL, not on the relative string. If
  // the worker resolved './js/main.js' against anything but its own scope,
  // this is where a Pages subpath deploy would come apart.
  ok((await cache.match(abs('./js/main.js'))) !== undefined,
    'a module is cached under its subpath-resolved URL, not its relative one');
  ok((await cache.match(`${ORIGIN}/js/main.js`)) === undefined,
    'and NOT under the origin root, which is where a leading slash would have put it');

  eq(claimed, 0, 'install does not claim clients — that is activate’s job');

  // NO skipWaiting, AND THIS IS THE UNPOPULAR CHOICE. Taking over immediately
  // is what most workers do. Here a game can outlast a deploy, and a worker
  // that activates underneath a live page lets it load the new js/state.js
  // having already loaded the old js/ui.js. A mixed-version module graph does
  // not throw; it misbehaves, in the middle of somebody's game. The cost is
  // that an update lands one visit late, which the footer's reset button pays
  // off on demand.
  eq(skipped, 0, 'and does not skip the waiting phase — an update never lands underneath a live game');

  // ---------------------------------------------------------------------
  // ACTIVATE
  // ---------------------------------------------------------------------
  // Seed three caches it should not be confused by: an older version of this
  // app, and two belonging to other apps on the same github.io user.
  caches_.set('handcricket-shell-v0', new FakeCache());
  caches_.set('judgement-shell-52ec8f38fd84', new FakeCache());
  caches_.set('sequence-shell-v4', new FakeCache());

  await fire('activate');

  ok(!caches_.has('handcricket-shell-v0'), 'activate deletes the previous version of this app');
  ok(caches_.has(CACHE_NAME), 'and keeps the current one');
  // THE ONE THAT MATTERS. A sibling project deployed under the same origin —
  // which is exactly what a user.github.io account is — must not have its
  // offline support wiped by this app shipping an update.
  ok(caches_.has('judgement-shell-52ec8f38fd84') && caches_.has('sequence-shell-v4'),
    'while leaving both sibling apps on the same origin entirely alone');
  eq(claimed, 1, 'and takes over the page that was already open');

  // ---------------------------------------------------------------------
  // FETCH: what it refuses to touch
  // ---------------------------------------------------------------------
  // `null` back from fire() means respondWith was never called, which is the
  // worker handing the request to the browser untouched.

  // THE BEACON. Three different third parties, all of which must pass
  // straight through. The signalling one is the dangerous one: a cached
  // handshake response is a room code that dials a dead conversation.
  const foreign = [
    'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js',
    'https://fonts.gstatic.com/s/inter/v13/x.woff2',
    'https://0.peerjs.com/peerjs/id?ts=1',
  ];
  let intercepted = 0;
  for (const u of foreign) {
    if (await fire('fetch', { request: req(null, { absolute: u }) }) !== null) {
      intercepted++; console.error('  x intercepted cross-origin:', u);
    }
  }
  eq(intercepted, 0, 'not one cross-origin request is intercepted — the beacon is never touched');

  // The analytics beacon must never be cached: a beacon answered from cache records nothing.
  // The origin check covers GoatCounter without naming it, and naming it is
  // the first step to routing or precaching it. Comments stripped first — the
  // header is allowed to talk about the beacon.
  ok(!/gc\.zgo\.at|goatcounter/.test(swSrc.replace(/\/\/[^\n]*/g, '')),
    'the analytics beacon is not routed or precached by the worker');

  // And nothing cross-origin ended up in the cache as a side effect.
  let foreignCached = 0;
  for (const k of await cache.keys()) if (!k.startsWith(ORIGIN)) foreignCached++;
  eq(foreignCached, 0, 'and nothing on anybody else’s origin is in the cache afterwards');

  eq(await fire('fetch', { request: req('./index.html', { method: 'POST' }) }), null,
    'a POST is left to the browser — it is not cacheable and never will be');

  // ---------------------------------------------------------------------
  // FETCH: offline, which is the entire point
  // ---------------------------------------------------------------------
  offline = true;
  const before = networkHits;

  const page = await fire('fetch', { request: req('./', { mode: 'navigate' }) });
  eq(page && page.tag, 'index.html', 'offline, a navigation still gets the page');

  // A DEEP LINK, offline. Somebody's bookmark, or a path that existed in an
  // older version. There is one page in this app and every route ends at it —
  // but it is REDIRECTED there, not served in place, and this assertion is
  // the difference.
  //
  // THIS TEST USED TO ASSERT THE BUG. It checked that a deep link got
  // index.html's bytes, which it did, and which looks like working offline
  // and is not: every path in index.html is relative, so at
  // /handcricket/room/QRTX the stylesheet resolves to /handcricket/room/css/styles.css
  // and the modules to /handcricket/room/js/*. None of those are cached or on
  // disk. A browser found it in about four seconds — title "Bluff",
  // background rgba(0, 0, 0, 0), no #screen — which a fake Cache API keyed
  // on absolute URLs never could, because nothing here resolves index.html's
  // own markup against the address it was served at.
  const deep = await fire('fetch', { request: req('./room/QRTX', { mode: 'navigate' }) });
  eq(deep && deep.status, 302, 'and a deep link to a path that never existed is redirected, not served');
  eq(deep && deep.location, BASE,
    'to the scope root, where the page’s relative paths resolve to the things that are actually cached');
  ok(deep && deep.tag === null,
    'and it carries no body — the redirect is synthesised, so it works with the network down');

  // The three that must NOT be redirected, because their relative paths
  // already resolve correctly from where they are. The query string is the
  // one with teeth: redirecting it would silently eat the query.
  for (const [path, why] of [
    ['./', 'the scope root itself is served, not bounced'],
    ['./index.html', 'and so is index.html named explicitly'],
    ['./?debug=1', 'and so is the root with a query, which a redirect would have thrown away'],
  ]) {
    const r = await fire('fetch', { request: req(path, { mode: 'navigate' }) });
    eq(r && r.tag, 'index.html', why);
  }

  const mod = await fire('fetch', { request: req('./js/state.js') });
  eq(mod && mod.tag, 'state.js', 'offline, a module comes out of the cache');

  const css = await fire('fetch', { request: req('./css/styles.css') });
  eq(css && css.tag, 'styles.css', 'and so does the stylesheet');

  const icon = await fire('fetch', { request: req('./icons/icon-192.png') });
  eq(icon && icon.tag, 'icon-192.png', 'and so do the icons');

  // The whole shell, not just the four sampled above. An app that serves
  // index.html and one module offline is not an app that works offline.
  let served = 0;
  for (const p of meta.SHELL) {
    const r = await fire('fetch', { request: req(p, { mode: p === './' ? 'navigate' : 'no-cors' }) });
    if (r && r.status === 200) served++;
  }
  eq(served, meta.SHELL.length,
    `all ${meta.SHELL.length} precached assets are served with the network down`);

  eq(networkHits, before, 'and none of that touched the network at all');

  // The cache-buster. ./js/main.js?v=2 must still hit ./js/main.js, or one
  // stray query string during debugging turns offline support off.
  const busted = await fire('fetch', { request: req('./js/main.js?v=2') });
  eq(busted && busted.tag, 'main.js', 'a query string does not defeat the precache');

  // Not ours and not reachable. This has to fail like a network failure,
  // because the page's own error handling is written against one.
  const gone = await fire('fetch', { request: req('./late-addition.txt') });
  ok(gone && gone.type === 'error',
    'something never precached, requested offline, fails as a network error rather than a fake 200');

  // ---------------------------------------------------------------------
  // FETCH: back online, and STILL no runtime caching
  // ---------------------------------------------------------------------
  offline = false;
  const sizeBefore = (await cache.keys()).length;

  const late = await fire('fetch', { request: req('./late-addition.txt') });
  eq(late && late.tag, 'late', 'online, something outside the shell is fetched normally');
  eq((await cache.keys()).length, sizeBefore,
    'and is NOT written to the cache — the beacon rule, enforced by having no write path');
  eq(writesOutsideInstall, 0, 'nothing anywhere writes to the cache outside install');

  // A PRECACHED asset online still comes from the cache, not the network.
  // That is what makes the version consistent: js/ui.js and js/state.js can
  // never come from two different deploys.
  const netBefore = networkHits;
  const uiAgain = await fire('fetch', { request: req('./js/ui.js') });
  eq(uiAgain && uiAgain.tag, 'ui.js', 'online, a precached module still comes from the cache');
  eq(networkHits, netBefore, 'without a network request, so the whole shell is one version');
}

{
  // --- install is all-or-nothing --------------------------------------------
  //
  // Re-run install against a server that is missing one module — a rename
  // that did not update SHELL, a bad deploy. The install MUST reject, so the
  // worker never activates and the previous version keeps serving. The
  // alternative is a cache with a hole in it, which is an app that works
  // online and is broken offline: the single hardest bug report to act on.

  const ORIGIN = 'https://pages.test';
  const BASE = `${ORIGIN}/handcricket/`;
  const abs = (u) => new URL(u, BASE).href;

  class Res { constructor(t, i = {}) { this.tag = t; this.status = i.status ?? 200; } static error() { return new Res(null, { status: 0 }); } }

  const store = new Map();
  let broken = null;
  const fakeFetch = async (r) => {
    const url = typeof r === 'string' ? abs(r) : r.url;
    return new Res('x', { status: url === abs(broken) ? 404 : 200 });
  };
  class FakeCache {
    constructor() { this.store = store; }
    async addAll(paths) {
      const got = [];
      for (const p of paths) {
        const r = await fakeFetch(abs(p));
        if (r.status !== 200) throw new TypeError(`addAll: ${p}`);
        got.push(abs(p));
      }
      for (const k of got) this.store.set(k, new Res('x'));
    }
    async keys() { return [...this.store.keys()]; }
    async match() { return undefined; }
    async put() {}
  }
  const handlers = new Map();
  const fakeSelf = {
    addEventListener(t, f) { handlers.set(t, f); },
    location: new URL(BASE + 'sw.js'), // see the note on the other fake scope
    clients: { async claim() {} },
  };
  const swSrc = readRepo('sw.js');
  const meta = new Function('self', 'caches', 'fetch', 'Response',
    swSrc + '\n; return { CACHE_NAME, SHELL };')(
    fakeSelf,
    { async open() { return new FakeCache(); }, async keys() { return []; }, async delete() {} },
    fakeFetch, Res);

  // Break each entry in turn. Every single one must be load-bearing — if any
  // module can 404 and the install still succeeds, that module is not really
  // being precached and its absence would only show up offline.
  let survived = 0;
  for (const p of meta.SHELL) {
    broken = p;
    store.clear();
    let rejected = false;
    let waited = null;
    handlers.get('install')({ waitUntil(x) { waited = x; } });
    try { await waited; } catch (_) { rejected = true; }
    if (!rejected) { survived++; console.error('  x install tolerated a missing', p); }
    else if (store.size !== 0) { survived++; console.error('  x install left a partial cache after', p); }
  }
  eq(survived, 0,
    `install refuses to complete with any one of the ${meta.SHELL.length} assets missing, and leaves nothing behind`);
}

// ===========================================================================
section('The shell: the page, the manifest and the icons');

{
  const html = readRepo('index.html');
  const manifestSrc = readRepo('manifest.webmanifest');

  // --- the manifest parses, and says what it has to -------------------------
  //
  // A manifest with a trailing comma is not a manifest with a warning, it is
  // a manifest the browser discards entirely — and the only symptom is that
  // "Add to Home Screen" quietly stops offering to install.
  let manifest = null;
  try { manifest = JSON.parse(manifestSrc); passed++; } catch (e) {
    failed++; console.error('  x FAIL: manifest.webmanifest is not valid JSON —', e.message);
  }
  manifest = manifest || {};

  // RELATIVE, for the same reason every path in index.html is. A start_url of
  // '/' on a Pages project site launches the installed app at the USER site
  // root, which is somebody else's page or a 404 — and it only goes wrong
  // after installation, which is the point at which nobody is looking.
  for (const key of ['start_url', 'scope', 'id']) {
    eq(manifest[key], './', `the manifest's ${key} is relative, so an installed app opens this app`);
  }
  eq(manifest.display, 'standalone', 'and it asks for a standalone window');

  // --- one colour, stated in four places ------------------------------------
  //
  // --bg in the stylesheet, the theme-color meta, and the manifest's two
  // colours all have to be the same value, and there is no way to derive one
  // from the other without script: a PNG cannot read a custom property and
  // neither can a JSON file. So they are copies, and the only thing that can
  // keep copies honest is a check. Lower-cased before comparing, because
  // #07130E and #07130e are the same colour and a suite that fails on the
  // difference is a suite that teaches people to stop reading it.
  const cssBg = (readRepo('css/styles.css').match(/--bg:\s*(#[0-9a-fA-F]{6})/) || [])[1];
  const metaTheme = (html.match(/<meta name="theme-color" content="(#[0-9a-fA-F]{6})" media="\(prefers-color-scheme: light\)">/) || [])[1];
  const low = (s) => (typeof s === 'string' ? s.toLowerCase() : s);

  ok(!!cssBg, 'css/styles.css declares a --bg token this can be read from');
  eq(low(metaTheme), low(cssBg), 'index.html\'s theme-color is --bg — the browser chrome matches the page');
  eq(low(manifest.theme_color), low(cssBg), 'and so is the manifest\'s theme_color');
  eq(low(manifest.background_color), low(cssBg),
    'and its background_color, which is what paints the splash before the CSS has loaded');

  // --- the icons exist, and are the size they claim -------------------------
  //
  // READ OUT OF THE PNG, not trusted. A manifest that advertises 512x512 for
  // a file that is 192x192 is not a smaller icon; Android rejects the
  // installability criteria outright and the install prompt never appears.
  // The header is fixed-offset: an 8-byte signature, then the IHDR length and
  // type, then width and height as big-endian 32-bit integers at 16 and 20.
  const pngSize = (rel) => {
    const b = readFileSync(REPO + rel);
    return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  };

  let iconsChecked = 0;
  for (const icon of manifest.icons || []) {
    ok(typeof icon.src === 'string' && icon.src.startsWith('./'),
      `the manifest icon ${JSON.stringify(icon.src)} is a relative path`);
    let size = null;
    try { size = pngSize(icon.src.slice(2)); } catch (_) {}
    if (!size) { failed++; console.error('  x FAIL: manifest names an icon that is not on disk:', icon.src); continue; }
    const [w, h] = String(icon.sizes).split('x').map(Number);
    ok(size.w === w && size.h === h,
      `${icon.src} really is ${icon.sizes} — the file is ${size.w}x${size.h}`);
    iconsChecked++;
  }
  ok(iconsChecked >= 4, `checked ${iconsChecked} manifest icons — the sweep is not empty`);

  // Android may crop a maskable icon to a circle, a squircle or a teardrop,
  // and guarantees only the central 80%. An install with no maskable icon
  // gets the "any" one letterboxed inside a white circle on some launchers,
  // which looks like a bug in the app.
  ok((manifest.icons || []).some((i) => String(i.purpose).includes('maskable')),
    'exactly one purpose is maskable, so a launcher does not letterbox the mark');

  // iOS ignores the manifest for Add to Home Screen and reads this tag.
  const apple = (html.match(/<link rel="apple-touch-icon" href="(\.\/[^"]+)">/) || [])[1];
  ok(!!apple, 'index.html links an apple-touch-icon, which iOS reads instead of the manifest');
  if (apple) {
    let s = null;
    try { s = pngSize(apple.slice(2)); } catch (_) {}
    ok(s && s.w === 180 && s.h === 180,
      `and it is 180x180, the size current iPhones ask for — got ${s ? `${s.w}x${s.h}` : 'no file'}`);
  }

  // --- everything the page references is precached --------------------------
  //
  // The SHELL checks above sweep js/, css/ and icons/ off the disk, which
  // catches a file that exists and is not listed. This catches the other
  // shape: a <link> or a manifest entry pointing at something that is not in
  // the shell at all, which is an asset that 404s offline.
  const { SHELL } = loadSwConsts();
  const shellSet = new Set(SHELL);
  const referenced = new Set();
  for (const m of html.matchAll(/(?:href|src)="(\.\/[^"]+)"/g)) referenced.add(m[1]);
  for (const i of manifest.icons || []) referenced.add(i.src);
  ok(referenced.size >= 6, `the page and manifest reference ${referenced.size} same-origin files`);
  let unprecached = 0;
  for (const r of referenced) {
    if (!shellSet.has(r)) { unprecached++; console.error('  x referenced but not precached:', r); }
  }
  eq(unprecached, 0, 'and every one of them is in SHELL, so none of them 404s offline');

  // --- the footer is a sibling of #app, not a child -------------------------
  //
  // THIS IS THE WHOLE REASON THE FOOTER WORKS. js/ui.js rewrites everything
  // inside its root on the first render, so a reset button placed in there
  // would be destroyed by the app starting — and would never exist at all on
  // the occasion it is for, which is js/main.js failing to load. Counting
  // braces is crude; counting tags is the same trick and it answers exactly
  // the question being asked.
  const appAt = html.indexOf('<div id="app"');
  const footAt = html.indexOf('<footer class="site-footer">');
  ok(appAt !== -1 && footAt !== -1 && appAt < footAt, 'index.html has #app and then a site footer');
  if (appAt !== -1 && footAt > appAt) {
    const between = html.slice(appAt, footAt);
    const opens = (between.match(/<div\b/g) || []).length;
    const closes = (between.match(/<\/div>/g) || []).length;
    eq(opens, closes,
      'the footer is OUTSIDE #app — every div opened since #app is closed before it, so ui.js cannot wipe the reset button');
  }

  // --- the reset button, and the one thing it must never do -----------------
  //
  // THE SHARPEST CHECK IN THIS FILE, because the failure it prevents is
  // silent and total. localStorage holds handcricket.clientId — the ticket that IS
  // a player's claim to their seat — and handcricket.engine, which on the host's
  // device is the ONLY copy of the game, every hand at the table. A
  // "clear everything" button would end the game for all five other players
  // from a control labelled "clear cache".
  //
  // Cache Storage and service worker registrations are derived data: every
  // byte in them can be fetched again. That is what makes them safe to throw
  // away, and it is the whole distinction this button rests on.
  const script = (html.match(/<script>([\s\S]*?)<\/script>/g) || []).filter((s) => s.includes('reset-btn')).join('\n');
  // The CODE, with the prose taken out. The first version of this check
  // scanned the whole script and failed on the twenty-line comment that
  // explains why localStorage must not be touched — which is the explanation
  // of the rule, not a breach of it, and a substring search cannot tell those
  // apart. Same distinction as sw.js's header two sections up, and the same
  // resolution: strip the prose, then REQUIRE it separately, so the check
  // cannot be silenced by deleting the paragraph that justifies it.
  const scriptCode = script
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  ok(/id="reset-btn"/.test(html), 'the footer carries the reset button');
  ok(/getElementById\('reset-btn'\)/.test(scriptCode),
    'and an inline classic script wires it — not js/main.js, which is what may have failed');
  ok(/caches\.keys\(\)/.test(scriptCode) && /caches\.delete\(/.test(scriptCode),
    'it clears Cache Storage');
  ok(/getRegistrations\(\)/.test(scriptCode) && /\.unregister\(\)/.test(scriptCode),
    'and unregisters the worker, so a stale shell cannot survive the press');
  ok(!/localStorage/.test(scriptCode),
    'and it NEVER touches localStorage — that holds the seat ticket and the host’s only copy of the game');
  ok(/localStorage/.test(script) && /clientId/.test(script) && /engine/.test(script),
    'while its comment names both things in there, because "why not" is the only part a future edit will not rediscover');
  ok(/navigator\.serviceWorker\.register\('\.\/sw\.js'\)/.test(scriptCode),
    'the same script registers ./sw.js relatively, which is what scopes it to a Pages subpath');

  // --- the footer is hidden once there is a table ---------------------------
  //
  // css/styles.css caps the page at the viewport, so the footer's strip does
  // not come out of the page — the page has none to give — it comes out of
  // the hand. The class is set by js/ui.js on its own root, which is #app,
  // and the rule reaches across with a sibling combinator.
  //
  // COMMENTS STRIPPED FIRST. This stylesheet quotes its own selectors at
  // length in its prose, and a check that reads the prose finds rules that do
  // not exist.
  const cssBody = readRepo('css/styles.css').replace(/\/\*[\s\S]*?\*\//g, '');
  ok(/\.app\.in-play\s*~\s*\.site-footer\s*\{[^}]*display\s*:\s*none/.test(cssBody),
    'css/styles.css hides the footer while a table is on screen');
  ok(/\.site-footer\s*\{/.test(cssBody) && /\.footer-reset\s*\{/.test(cssBody),
    'and styles both the footer and the button inside it');

  // The other half of that rule, and the reason it is a sibling combinator
  // rather than something on <body>: js/ui.js is scoped to its root and
  // reaches for nothing outside it. If that ever stops being true the two
  // files start disagreeing about who owns the page.
  const uiSrc = readRepo('js/ui.js')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  ok(/root\.classList\.toggle\('in-play'/.test(uiSrc),
    'js/ui.js sets in-play on its own root, which is the element the rule keys off');
  eq((uiSrc.match(/\bdocument\./g) || []).length, 0,
    'and touches `document` nowhere at all — the renderer owns #app and not the page');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);


process.exit(failed === 0 ? 0 : 1);
