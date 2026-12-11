// ============================================================================
// main.js — the controller: which of three things this tab is, and the single
// clock everything else runs on. Idioms from bluff, adapted.
//
// THE THREE MODES, AND WHY THERE ARE ONLY TWO CODE PATHS
//   solo   — an engine, bots, no transport.
//   host   — the same engine, the same bots, plus a transport others dial into.
//   client — no engine at all: a screen, a socket, somebody else's authority.
//            A WATCHER is a client with no seat (a TV, a second screen): it
//            says hello with watch:true and is sent the public table only.
//
//   Solo is host mode with `transport === null`; every host function tolerates
//   that, so the offline game and the hosted game are the same tested code.
//   The client owns no rules, so there is no second copy to disagree with the
//   first: what it does with a tap is put it on the wire, with a frame, draw it.
//
// TIME
//   The engine has no timers: time is a parameter and this file's interval is
//   the owner, on the host only. A guest draws its countdown from the DEADLINE
//   in the frame (ui.js corrects for clock skew); it never decides anything.
//
// IDENTITY
//   MY_CLIENT_ID is this device's seat ticket, read once. It is what a seat is
//   reclaimed by (a name or peer id would be a seat anyone could steal).
//
// THE ONE HONESTY PROBLEM
//   The host's tab holds every pending pick. A host who opens the console can
//   read them. That is inherent to peer-to-peer; the README says so.
// ============================================================================

import { GameEngine } from './state.js';
import { applyGameIntent, admitJoin } from './intents.js';
import { createBotDriver } from './bot.js';
import { createUI } from './ui.js';
import * as sound from './sound.js';
import {
  createHost, joinHost, peerAvailable, isFatalPeerError, describePeerError,
  rejectFrame, readRejectFrame, replacedFrame, HOST_ID,
} from './net.js';
import {
  generateRoomCode, normalizeCode, CODE_LENGTH, clientId,
  loadName, saveName, loadCode, saveCode,
  saveSession, loadSession, clearSession,
  saveEngineSnapshot, loadEngineSnapshot,
} from './util.js';

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** How often the host looks at the clock. */
const TICK_MS = 100;
/** How often the host writes the table to disk: at most this much play lost to a crash. */
const SNAPSHOT_MS = 3000;
/** How long a dial may sit there before we call it. Nothing else imposes it: an
 *  unreachable host produces no error, the connection simply never opens. */
const JOIN_BUDGET_MS = 12000;
const NO_ANSWER = 'No answer from that room. Check the four characters, and that the host still has the game open.';
/** Four tries, backing off, then stop and say so. */
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000];
/** Let a refusal reach a phone before closing its channel. */
const FLUSH_MS = 400;
/** Room codes swapped silently for another before the host is told. */
const MAX_REHOSTS = 2;

// ---------------------------------------------------------------------------
// What this tab is
// ---------------------------------------------------------------------------

const MY_CLIENT_ID = clientId();

let mode = 'home';        // 'home' | 'solo' | 'host' | 'client'
let engine = null;        // host and solo only
let transport = null;     // null in solo, and between a drop and a redial
let session = { name: '', code: null };
/** This tab is a seatless watcher (TV mode). See startWatch(). */
let watching = false;
/** Host only: connection ids watching without a seat. Belongs to the transport,
 *  so teardown() empties it. */
const watchers = new Set();

/**
 * THE STALE-CALLBACK GUARD. A PeerJS peer keeps firing after destroy(); every
 * handler set closes over the epoch it was created at and does nothing once
 * teardown() has moved the counter.
 */
let netEpoch = 0;

let joinTimer = null;
let retryTimer = null;
let snapTimer = null;
let attempt = 0;
let rehosts = 0;
let seatedOnce = false;

const bots = createBotDriver();

// ---------------------------------------------------------------------------
// Theme: auto | light | dark, persisted. The inline script in index.html applies
// it before first paint; this keeps it in step afterwards.
// ---------------------------------------------------------------------------
const THEME_KEY = 'handcricket.theme';
const THEME_ORDER = ['auto', 'light', 'dark'];
const THEME_COLOR = { light: '#F4F2ED', dark: '#101010' };
const metaThemes = Array.from(document.querySelectorAll('meta[name="theme-color"]'));
const metaOriginal = metaThemes.map((m) => m.getAttribute('content'));

function loadTheme() {
  try { const t = localStorage.getItem(THEME_KEY); return THEME_ORDER.includes(t) ? t : 'auto'; } catch (_) { return 'auto'; }
}
let theme = loadTheme();

function applyTheme() {
  const root = document.documentElement;
  if (theme === 'auto') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', theme);
  // Browser chrome follows an explicit choice; auto restores the media-query pair.
  metaThemes.forEach((m, i) => m.setAttribute('content', theme === 'auto' ? metaOriginal[i] : THEME_COLOR[theme]));
}

function cycleTheme() {
  theme = THEME_ORDER[(THEME_ORDER.indexOf(theme) + 1) % THEME_ORDER.length];
  try { localStorage.setItem(THEME_KEY, theme); } catch (_) { /* ignore */ }
  applyTheme();
  ui.setPrefs({ theme });
}

function toggleMute() {
  sound.unlock();
  const m = sound.toggleMuted();
  ui.setPrefs({ muted: m });
}

applyTheme();

// ---------------------------------------------------------------------------
// The screen
// ---------------------------------------------------------------------------

/** ?room=CODE prefills the join field (it never auto-joins). */
function roomFromUrl() {
  try {
    const raw = new URLSearchParams(location.search).get('room');
    const code = raw ? normalizeCode(raw) : '';
    return code.length === CODE_LENGTH ? code : '';
  } catch (_) { return ''; }
}

/** ?watch=CODE: this tab is a TV for that room. */
function watchFromUrl() {
  try {
    const raw = new URLSearchParams(location.search).get('watch');
    const code = raw ? normalizeCode(raw) : '';
    return code.length === CODE_LENGTH ? code : '';
  } catch (_) { return ''; }
}

const ui = createUI({
  root: document.getElementById('app'),
  savedName: loadName(),
  savedCode: roomFromUrl() || loadCode(),
  theme,
  muted: sound.isMuted(),
  sfx: (name) => sound.play(name),
  send: sendIntent,
  onHost: (name) => startHost(name),
  onJoin: startJoin,
  onWatch: startWatch,
  onSolo: startSolo,
  onLeave: () => goHome(),
  onTheme: cycleTheme,
  onMute: toggleMute,
});

// One keyboard listener for the page. ui.js owns what keys mean; it never
// touches the document, so the listener lives here.
document.addEventListener('keydown', (ev) => { sound.unlock(); ui.onKey(ev); });
// Browsers refuse to start audio before a gesture; the first one unlocks it.
document.addEventListener('pointerdown', () => sound.unlock(), { once: true });

/**
 * Every tap, as the wire message a remote phone would have sent. On the host it
 * goes through applyGameIntent rather than into the engine, so the owner guard
 * stays live for the host's own lobby controls and the local path is the
 * tested path.
 */
function sendIntent(msg) {
  if (mode === 'client') {
    if (transport) transport.send(msg);
    return;
  }
  if (!engine) return;
  const { handled, result } = applyGameIntent(engine, HOST_ID, msg, Date.now());
  if (!handled) { console.warn('[main] unhandled intent', msg && msg.type); return; }
  if (result && !result.ok) ui.flash(result.error);
  if (msg.type === 'rematch' && result && result.ok) bots.reset();
  // A kicked human is told why, then cut loose a beat later (see FLUSH_MS).
  if (msg.type === 'kick' && result && result.ok && !result.wasBot && transport && result.id) {
    const id = result.id;
    transport.sendTo(id, rejectFrame('The host removed you from this room.'));
    const epoch = netEpoch;
    setTimeout(() => { if (epoch === netEpoch && transport) transport.dropConnection(id); }, FLUSH_MS);
  }
  push();
}

/** Publish. `pub` is built once; the private half is fetched per connection. */
function push() {
  if (!engine) return;
  const pub = engine.publicState(Date.now());
  pub.watching = watchers.size;
  if (transport) transport.pushState(pub, (id) => engine.privateStateFor(id));
  ui.render(pub, engine.privateStateFor(HOST_ID));
}

// ---------------------------------------------------------------------------
// SOLO
// ---------------------------------------------------------------------------

function startSolo(rawName) {
  const name = String(rawName || '').trim();
  if (!name) return ui.flash('Pick a name first.');

  teardown();
  clearSession();
  bots.reset();
  mode = 'solo';
  engine = new GameEngine();

  const seat = engine.addPlayer(HOST_ID, name, { isHost: true, clientId: MY_CLIENT_ID });
  if (!seat.ok) { mode = 'home'; engine = null; return ui.flash(seat.error); }
  // One opponent already at the table, so Start works at once; more are a tap away.
  engine.addBot();

  saveName(name);
  ui.setNet({ mode: 'solo', code: null, status: 'idle', message: null, detail: null });
  push();
  return undefined;
}

// ---------------------------------------------------------------------------
// HOST
// ---------------------------------------------------------------------------

/**
 * Seat the host and open a room. `opts.code` is the address to listen on, for a
 * resume; `opts.snapshot` is a stored engine, in which case the host is NOT
 * added (they are in there under a dead peer id; resumeAsHost moves the seat).
 */
function startHost(rawName, opts = {}) {
  const name = String(rawName || '').trim();
  if (!name) return ui.flash('Pick a name first.');

  teardown();
  bots.reset();
  engine = new GameEngine();

  if (opts.snapshot && engine.restore(opts.snapshot)) {
    engine.resumeAsHost(HOST_ID, MY_CLIENT_ID, Date.now());
  } else {
    const seat = engine.addPlayer(HOST_ID, name, { isHost: true, clientId: MY_CLIENT_ID });
    if (!seat.ok) { mode = 'home'; engine = null; return ui.flash(seat.error); }
  }

  saveName(name);
  session = { name, code: null };
  rehosts = 0;
  openTable(opts.code || generateRoomCode());
  return undefined;
}

/** Listen on one address. Separate from startHost so a taken code can be swapped
 *  WITHOUT rebuilding the engine. */
function openTable(code) {
  teardown();
  mode = 'host';
  session.code = code;

  // 'connecting': the room strip shows "Opening…" until the broker confirms the id.
  ui.setNet({ mode: 'host', code, status: 'connecting', message: null, detail: null });

  const epoch = netEpoch;
  transport = createHost(code, hostHandlers(epoch));

  clearInterval(snapTimer);
  snapTimer = setInterval(snapshotNow, SNAPSHOT_MS);

  push();
}

function snapshotNow() {
  if (mode === 'host' && engine) saveEngineSnapshot(engine.snapshot());
}

function hostHandlers(epoch) {
  const live = () => epoch === netEpoch && mode === 'host' && !!engine;

  /** Say no to a device, then stop talking to it (the close waits FLUSH_MS). */
  const refuse = (playerId, text) => {
    transport.sendTo(playerId, rejectFrame(text));
    setTimeout(() => { if (live() && transport) transport.dropConnection(playerId); }, FLUSH_MS);
  };

  return {
    onOpen(room) {
      if (!live()) return;
      session.code = room;
      saveCode(room);
      saveSession({ role: 'host', code: room, name: session.name });
      ui.setNet({ code: room, status: 'live', message: null });
    },

    onJoin(playerId, hello) {
      if (!live()) return;
      // admitJoin (intents.js) owns the order of the checks, watchers first;
      // see the note there for why that order is the one that matters.
      const verdict = admitJoin(engine, watchers, playerId, hello, MY_CLIENT_ID);
      if (verdict.action === 'refuse') return refuse(playerId, verdict.text);
      if (verdict.action === 'ignore') return undefined;
      if (verdict.action === 'seat' && verdict.replacedId) {
        // Another tab on that device had the seat: tell it explicitly that it
        // lost (REPLACED), which breaks the reclaim-forever loop.
        const stale = verdict.replacedId;
        transport.sendTo(stale, replacedFrame());
        setTimeout(() => { if (live() && transport) transport.dropConnection(stale); }, FLUSH_MS);
      }
      return push();
    },

    onData(playerId, msg) {
      if (!live()) return;
      // A watcher has no seat and no say. Dropped in silence: a refusal would
      // only flash on a TV nobody is holding.
      if (watchers.has(playerId)) return;
      const { handled, result } = applyGameIntent(engine, playerId, msg, Date.now());
      if (!handled) return;
      // A refused move is ordinary play: the sentence goes back, the channel stays.
      if (result && !result.ok) transport.sendTo(playerId, rejectFrame(result.error));
      if (msg.type === 'rematch' && result && result.ok) bots.reset();
      push();
    },

    onDisconnect(playerId) {
      if (!live()) return;
      if (watchers.delete(playerId)) { push(); return; }
      // Not a forfeit: a lobby seat is released, an in-match seat is flagged away
      // and the engine autopicks for it after a while.
      engine.markOffline(playerId, Date.now());
      push();
    },

    onError(err) {
      if (!live()) return;
      const type = err && err.type;
      // Somebody else holds that address on the public broker: mint another.
      if ((type === 'unavailable-id' || type === 'invalid-id') && rehosts < MAX_REHOSTS) {
        rehosts += 1;
        openTable(generateRoomCode());
        return;
      }
      if (isFatalPeerError(err)) { fatal(err); return; }
      ui.setNet({ status: 'lost', message: describePeerError(err) });
    },

    onBrokerDown() {
      if (!live()) return;
      ui.setNet({ status: 'retrying', message: 'Lost the connection server. Nobody new can join for a moment.' });
    },
    onBrokerUp() {
      if (!live()) return;
      ui.setNet({ status: 'live', message: null });
    },
    onBrokerLost() {
      if (!live()) return;
      ui.setNet({
        status: 'lost',
        message: 'Cannot reach the connection server. Everyone already here can keep playing; nobody new can join.',
      });
    },
  };
}

// ---------------------------------------------------------------------------
// CLIENT
// ---------------------------------------------------------------------------

function startJoin(rawName, rawCode) {
  const name = String(rawName || '').trim();
  if (!name) return ui.flash('Pick a name first.');

  // normalizeCode drops characters outside the alphabet rather than guessing, so
  // what comes back is SHORT, not null: the length is the check.
  const code = normalizeCode(rawCode);
  if (code.length !== CODE_LENGTH) {
    return ui.flash('That is not a room code: four characters, with no O, zero, I or one.');
  }

  saveName(name);
  saveCode(code);
  session = { name, code };
  engine = null;
  attempt = 0;
  seatedOnce = false;
  mode = 'client';
  dial(false);
  return undefined;
}

/**
 * Watch a room without a seat: TV mode. Needs only the code. The tab's address
 * becomes ?watch=CODE, so a reload (or a TV left on overnight) comes straight
 * back to the scoreboard without touching the shared session in storage.
 */
function startWatch(rawCode) {
  const code = normalizeCode(rawCode);
  if (code.length !== CODE_LENGTH) {
    return ui.flash('That is not a room code: four characters, with no O, zero, I or one.');
  }
  session = { name: 'Watcher', code };
  engine = null;
  attempt = 0;
  seatedOnce = false;
  mode = 'client';
  setWatching(true, code);
  dial(false);
  return undefined;
}

/** Enter or leave TV mode: the address, the big-screen styles, the wake lock. */
let wakeLock = null;
function setWatching(on, code = null) {
  watching = on;
  document.documentElement.classList.toggle('tv', on);
  try {
    const url = new URL(location.href);
    url.searchParams.delete('room');
    if (on && code) url.searchParams.set('watch', code);
    else url.searchParams.delete('watch');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  } catch (_) { /* an odd URL is not worth failing over */ }
  ui.setNet({ watch: on });
  if (on) requestWakeLock();
  else if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}

/** A TV that dims to black is no scoreboard. Best effort: not every browser
 *  has the API, and the lock is dropped whenever the tab is hidden. */
function requestWakeLock() {
  if (!watching || wakeLock || !navigator.wakeLock || document.visibilityState !== 'visible') return;
  navigator.wakeLock.request('screen').then((lock) => {
    if (!watching) { lock.release().catch(() => {}); return; }
    wakeLock = lock;
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
  }).catch(() => {});
}
document.addEventListener('visibilitychange', requestWakeLock);

function dial(isRetry) {
  teardown();
  mode = 'client';
  ui.setNet({
    mode: 'client', code: session.code,
    status: isRetry ? 'retrying' : 'connecting', message: null, detail: null,
  });

  const epoch = netEpoch;
  // joinHost sends the JOIN frame itself, on open: the ticket travels as a
  // property of the transport, not of whoever remembered to write the line.
  transport = joinHost(session.code, clientHandlers(epoch), {
    name: session.name || 'Watcher',
    clientId: MY_CLIENT_ID,
    watch: watching,
  });

  joinTimer = setTimeout(() => {
    if (epoch !== netEpoch) return;
    // Never seated is a wrong code (home screen); seated once is a room we are
    // trying to get back to (keep the last frame, climb the ladder).
    if (seatedOnce) scheduleRetry();
    else goHome(NO_ANSWER);
  }, JOIN_BUDGET_MS);
}

function clientHandlers(epoch) {
  const live = () => epoch === netEpoch && mode === 'client';

  return {
    onOpen() {
      if (!live()) return;
      ui.setNet({ detail: watching ? 'Found the room. Waiting for the scoreboard.' : 'Found the room. Waiting to be dealt in.' });
    },

    onState(pub, priv) {
      if (!live()) return;
      clearTimeout(joinTimer);
      joinTimer = null;
      attempt = 0;
      seatedOnce = true;
      // A watcher never writes the session: every tab on this origin shares it,
      // and the TV is most often a second window on the host's own device.
      if (!watching) saveSession({ role: 'client', code: session.code, name: session.name });
      ui.setNet({ status: 'live', message: null, detail: null });
      ui.render(pub, priv);
    },

    onReplaced() {
      if (!live()) return;
      // Another tab on this device took the seat. Not an error and never retried
      // (redialling is exactly the loop the frame exists to stop).
      goHome('You have this room open in another tab, and that one has the seat.', { keepSession: true });
    },

    onData(msg) {
      if (!live()) return;
      const text = readRejectFrame(msg);
      if (text) ui.flash(text);
    },

    onClose() {
      if (!live()) return;
      scheduleRetry();
    },

    onError(err) {
      if (!live()) return;
      if (isFatalPeerError(err)) {
        if (!seatedOnce) { fatal(err); return; }
        ui.setNet({ status: 'lost', message: describePeerError(err) });
        return;
      }
      scheduleRetry();
    },

    onBrokerDown() {
      if (!live() || seatedOnce) return;
      ui.setNet({ detail: 'Reaching the connection server…' });
    },
    onBrokerUp() { /* nothing to undo */ },
    onBrokerLost() {
      if (!live() || seatedOnce) return;
      fatal({ type: 'network' });
    },
  };
}

/**
 * Climb the ladder, or stop. Idempotent: errors arrive in bursts (an ICE failure
 * and a socket close for the same event) and three must schedule one retry.
 */
function scheduleRetry() {
  if (mode !== 'client') return;

  // A watcher that has had the scoreboard keeps knocking at the slowest pace:
  // a TV left on should find the room again when the host's phone wakes up.
  if (attempt >= RECONNECT_DELAYS_MS.length && !(watching && seatedOnce)) {
    if (!seatedOnce) { goHome(NO_ANSWER); return; }
    teardown();
    mode = 'client';
    ui.setNet({ status: 'lost', message: 'Could not get back to the room. The host may have closed it.' });
    return;
  }

  const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
  attempt += 1;

  teardown();
  mode = 'client';
  ui.setNet({ status: 'retrying', message: null, detail: null });

  const epoch = netEpoch;
  retryTimer = setTimeout(() => { if (epoch === netEpoch) dial(true); }, delay);
}

// ---------------------------------------------------------------------------
// Leaving
// ---------------------------------------------------------------------------

/** Drop the transport and every timer that could resurrect it. Leaves the
 *  engine, the mode and the screen alone: those outlive a reconnect. */
function teardown() {
  netEpoch += 1;
  clearTimeout(joinTimer);  joinTimer = null;
  clearTimeout(retryTimer); retryTimer = null;
  clearInterval(snapTimer); snapTimer = null;
  if (transport) { try { transport.destroy(); } catch (_) { /* already gone */ } }
  transport = null;
  watchers.clear();
}

/** Back to the start. A host leaving does not announce it: guests see the
 *  channel close, climb their ladders and land on an honest message. */
function goHome(message = null, { keepSession = false } = {}) {
  teardown();
  // A watcher owns no session, and clearing it would also delete the host's
  // engine snapshot if this TV is a second window on the host's device.
  if (!keepSession && !watching) clearSession();
  if (watching) setWatching(false);
  mode = 'home';
  engine = null;
  bots.reset();
  attempt = 0;
  rehosts = 0;
  seatedOnce = false;
  session = { name: session.name, code: null };
  ui.resetEntry();
  ui.setNet({ mode: 'home', code: null, status: 'idle', message, detail: null });
}

/** A dead end, in the words describePeerError chose. `peer-missing` keeps the
 *  session: it is about THIS tab's network, not the room. */
function fatal(err) {
  goHome(describePeerError(err), { keepSession: err && err.type === 'peer-missing' });
}

// ---------------------------------------------------------------------------
// The host's heartbeat: expire windows, then let bots decide against the
// position AFTER the expiry, then push; or, when nothing moved, touch only the
// countdown. A client has no engine: its clock is the host's, in frames.
// ---------------------------------------------------------------------------
setInterval(() => {
  const now = Date.now();
  if (!engine) { ui.tick(now); return; }
  let moved = engine.expire(now);
  if (bots.tick(engine, now)) moved = true;
  if (moved) push();
  else ui.tick(now);
}, TICK_MS);

// A host whose tab is closed or frozen should lose as little as possible.
window.addEventListener('pagehide', snapshotNow);

// ---------------------------------------------------------------------------
// Boot: a reload is the commonest disaster. Who this device is and which room it
// was at are on disk (TTL'd together in util.js), and so is the host's game.
// ---------------------------------------------------------------------------
function boot() {
  // ?watch=CODE goes straight to the scoreboard, BEFORE the saved session is
  // looked at: on the host's own device that session says "host", and resuming
  // it here would open a second table on the same code. Unlike ?room (which
  // only prefills the join field), watching starts at once: it takes no seat
  // and sends nothing but a hello, and a TV has nobody to press a button.
  const watchCode = watchFromUrl();
  if (watchCode) { startWatch(watchCode); return; }

  const saved = loadSession();

  if (saved && saved.role === 'host' && saved.code && saved.name) {
    startHost(saved.name, { code: saved.code, snapshot: loadEngineSnapshot() || undefined });
    return;
  }

  if (saved && saved.role === 'client' && saved.code && saved.name) {
    session = { name: saved.name, code: saved.code };
    attempt = 0;
    seatedOnce = false;
    mode = 'client';
    dial(false);
    return;
  }

  ui.setNet({ mode: 'home' });
  if (!peerAvailable()) {
    ui.setNet({ message: describePeerError({ type: 'peer-missing' }) });
  }
}

boot();

// Debug hooks, only behind ?debug.
try {
  if (new URLSearchParams(location.search).has('debug')) {
    window.__game = {
      get engine() { return engine; },
      get mode() { return mode; },
      get watchers() { return watchers; },
      get watching() { return watching; },
      get transport() { return transport; },
      ui, bots, sound,
    };
  }
} catch (_) { /* ignore */ }
