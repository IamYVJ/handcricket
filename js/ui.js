// ============================================================================
// ui.js — every pixel, and nothing else.
//
// WHAT THIS MODULE KNOWS
//   Two objects: the public state every device receives, and the one private
//   state belonging to this device. It never touches a GameEngine and never
//   decides whether a move is legal: it asks (priv.legalNumbers, priv.action),
//   renders the answer and sends the intent. `send` is the one way out, and it
//   takes the same wire message a remote phone would send, so the host's own
//   taps and a guest's taps travel the identical path through intents.js.
//
// THE LIFECYCLE CALLBACKS
//   onHost / onJoin / onSolo / onLeave / onTheme / onMute are not game intents.
//   They are about not having a seat yet, or about this device only.
//
// THE RENDER MODEL
//   A pure function from (pub, priv, net, local prefs) to a string, then a
//   small morph into the live DOM: nodes that did not change are never touched,
//   so a text field keeps its caret, a focused button keeps focus, and the
//   reveal animation is not restarted by the next unrelated frame. The reveal
//   carries data-key="ball-<seq>"; a new ball is a new key, which swaps the
//   node and plays the animation exactly once per ball.
//
//   tick() is the only thing that runs ten times a second. It writes two
//   properties (the timer bar's --t, the break countdown's text) and nothing
//   else, so nothing is rebuilt under a thumb.
//
// THE DOCUMENT
//   This file never names `document`. It owns #app (`root`) and nothing else:
//   the keyboard listener is attached by main.js, which hands each key event to
//   onKey(); scratch markup is parsed in a detached clone of root.
//
// ESCAPING
//   Names are the only free text and they arrive from strangers. Every `${...}`
//   in a template below either wraps esc(), is a number, a boolean, or a token
//   this module chose itself.
// ============================================================================

import { MAX_NAME_LEN, MAX_PLAYERS, PRESETS, PRESET_NAMES, plural } from './rules.js';
import { copyText, CODE_LENGTH } from './util.js';

const esc = (s) => String(s == null ? '' : s).replace(
  /[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]),
);

/** A seat-less viewer: nothing owed, nothing legal. */
const NO_PRIV = Object.freeze({
  playerId: null, name: '', side: null, isHost: false, isCaptain: false, role: null, action: null,
  isMyTurnToPick: false, mustCallToss: false, mustTossPick: false, mustChoose: false,
  pendingPick: null, legalNumbers: [], blockedNumber: null,
});

const THEMES = { auto: 'auto', light: 'light', dark: 'dark' };

export function createUI({
  root, send, onHost, onJoin, onWatch, onSolo, onLeave, onTheme, onMute, sfx,
  savedName = '', savedCode = '', theme = 'auto', muted = false,
}) {
  const ui = {
    name: savedName,
    code: savedCode,
    overlay: false,        // scorecard open
    copied: false,
    copiedTv: false,
    theme: THEMES[theme] || 'auto',
    muted: !!muted,
    seenSeq: null,         // lastBall.seq of the last frame rendered; null = no frame yet
    freshSeq: null,        // the ball whose reveal is animating
    announce: '',
    annFlip: false,
    flashText: '',
    flashWarn: true,
    skew: 0,
    wasOverlay: false,
  };

  // `watch`: this tab is a seatless watcher (TV mode), set by main.js.
  const net = { mode: 'home', code: null, status: 'idle', message: null, detail: null, watch: false };
  const isWatcher = () => net.watch && net.mode === 'client';

  let lastHtml = null;
  let lastPub = null;
  let lastPriv = null;
  let flashTimer = null;
  let copyTimer = null;

  // A detached copy of root, used only to parse markup into nodes.
  const scratch = root.cloneNode(false);
  scratch.removeAttribute('id');

  const play = (name) => { if (typeof sfx === 'function') { try { sfx(name); } catch (_) {} } };

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------
  root.addEventListener('click', (ev) => {
    const a = ev.target.closest && ev.target.closest('.wordmark a');
    if (a) {
      // In a game the wordmark must not reload the page under a live match.
      if (net.mode !== 'home') ev.preventDefault();
      return;
    }
    if (ev.target.classList && ev.target.classList.contains('overlay')) {
      ev.preventDefault();
      closeOverlay();
      return;
    }
    const el = ev.target.closest && ev.target.closest('[data-act]');
    if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return;
    ev.preventDefault();
    handle(el.dataset.act, el.dataset);
  });

  root.addEventListener('input', (ev) => {
    if (ev.target.id === 'nm') ui.name = ev.target.value;
    if (ev.target.id === 'cd') {
      // Upper-cased for the eye only; normalizeCode() in the controller decides.
      const up = ev.target.value.toUpperCase();
      if (up !== ev.target.value) ev.target.value = up;
      ui.code = up;
    }
  });

  function handle(act, d) {
    switch (act) {
      case 'host': return onHost && onHost(ui.name);
      case 'join': return onJoin && onJoin(ui.name, ui.code);
      case 'watch': return onWatch && onWatch(ui.code);
      case 'solo': return onSolo && onSolo(ui.name);
      case 'leave': return onLeave && onLeave();
      case 'theme': return onTheme && onTheme();
      case 'mute': return onMute && onMute();
      case 'copy': return copyLink(false);
      case 'copyTv': return copyLink(true);
      case 'scorecard': return openOverlay();
      case 'closeScorecard': return closeOverlay();

      case 'num': {
        const n = Number(d.n);
        const priv = lastPriv || NO_PRIV;
        if (priv.action === 'pick') { play('pick'); return send({ type: 'pick', n }); }
        if (priv.action === 'tossPick') { play('pick'); return send({ type: 'tossPick', n }); }
        return undefined;
      }
      case 'call': return send({ type: 'tossCall', call: d.v });
      case 'choose': return send({ type: 'choose', choice: d.v });

      case 'preset': return send({ type: 'preset', name: d.v });
      case 'cfg': {
        let v = d.v;
        if (d.t === 'n') v = Number(v);
        else if (d.t === 'b') v = v === 'true';
        return send({ type: 'setConfig', patch: { [d.key]: v } });
      }
      case 'addBot': return send({ type: 'addBot' });
      case 'removeBot': return send({ type: 'removeBot', id: d.id });
      case 'kick': return send({ type: 'kick', id: d.id });
      case 'move': return send({ type: 'movePlayer', id: d.id, dir: Number(d.dir) });
      case 'side': return send({ type: 'setSide', id: d.id, side: d.side });
      case 'shuffle': return send({ type: 'shuffle' });
      case 'start': return send({ type: 'start' });
      case 'continue': return send({ type: 'continue' });
      case 'rematch': return send({ type: 'rematch' });
      default: return undefined;
    }
  }

  const roomLink = (tv) => `${location.origin}${location.pathname}?${tv ? 'watch' : 'room'}=${net.code}`;

  /** `tv`: the watch link, which opens straight onto the scoreboard. */
  function copyLink(tv) {
    if (!net.code) return;
    copyText(roomLink(tv)).then((ok) => {
      if (!ok) { flash('Could not copy. The code is on screen.'); return; }
      ui.copied = !tv;
      ui.copiedTv = !!tv;
      paint();
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { ui.copied = false; ui.copiedTv = false; paint(); }, 1600);
    });
  }

  function openOverlay() {
    if (!lastPub || lastPub.phase === 'lobby' || !lastPub.innings || !lastPub.innings.length) return;
    ui.overlay = true;
    paint();
  }
  function closeOverlay() {
    if (!ui.overlay) return;
    ui.overlay = false;
    paint();
  }

  /**
   * Keyboard. main.js attaches ONE document listener and hands every keydown
   * here (this file does not touch the document).
   */
  function onKey(ev) {
    if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const t = ev.target;
    const tag = t && t.tagName ? t.tagName.toLowerCase() : '';
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select';
    const key = ev.key;

    // Overlay: Esc closes, Tab stays inside.
    if (ui.overlay) {
      if (key === 'Escape') { ev.preventDefault(); closeOverlay(); return; }
      if (key === 'Tab') {
        const box = root.querySelector('.overlay');
        const list = box ? Array.from(box.querySelectorAll('button, [href], input, [tabindex]:not([tabindex="-1"])')) : [];
        if (!list.length) { ev.preventDefault(); return; }
        const first = list[0];
        const last = list[list.length - 1];
        if (!box.contains(t)) { ev.preventDefault(); first.focus(); }
        else if (ev.shiftKey && t === first) { ev.preventDefault(); last.focus(); }
        else if (!ev.shiftKey && t === last) { ev.preventDefault(); first.focus(); }
        return;
      }
      if (key === 's' || key === 'S') { ev.preventDefault(); closeOverlay(); }
      if (key === 'm' || key === 'M') { ev.preventDefault(); if (onMute) onMute(); }
      return;
    }

    if (key === 'Enter') {
      if (typing && t.id === 'cd') { ev.preventDefault(); handle('join', {}); return; }
      if (typing && t.id === 'nm') { ev.preventDefault(); handle('host', {}); return; }
      if (tag === 'button' || tag === 'a') return;            // native activation
      const prim = root.querySelector('main [data-primary]:not([disabled])');
      if (prim) { ev.preventDefault(); prim.click(); }
      return;
    }
    if (typing || ev.repeat) return;

    if (key === 'm' || key === 'M') { ev.preventDefault(); if (onMute) onMute(); return; }
    if (!lastPub || net.mode === 'home') return;
    // S works for a watcher too, which is why lastPriv is checked after it.
    if (key === 's' || key === 'S') { ev.preventDefault(); openOverlay(); return; }
    if (!lastPriv) return;

    const priv = lastPriv;
    const pub = lastPub;
    if (priv.action === 'pick' || priv.action === 'tossPick') {
      const n = keyToNumber(key, pub.numbers);
      if (n != null) { ev.preventDefault(); handle('num', { n: String(n) }); }
      return;
    }
    if (priv.action === 'tossCall') {
      const k = key.toLowerCase();
      if (k === 'o') { ev.preventDefault(); handle('call', { v: 'odd' }); }
      else if (k === 'e') { ev.preventDefault(); handle('call', { v: 'even' }); }
      return;
    }
    if (priv.action === 'choose') {
      const k = key.toLowerCase();
      if (k === 'b') { ev.preventDefault(); handle('choose', { v: 'bat' }); }
      else if (k === 'w') { ev.preventDefault(); handle('choose', { v: 'bowl' }); }
    }
  }

  /** 0 is 10 on a 1-10 pad; otherwise the digit itself, if the pad has it. */
  function keyToNumber(key, numbers) {
    if (!/^[0-9]$/.test(key) || !numbers || !numbers.length) return null;
    const d = Number(key);
    const lo = numbers[0];
    const hi = numbers[numbers.length - 1];
    if (hi === 10 && d === 0) return 10;
    return d >= lo && d <= hi && numbers.includes(d) ? d : null;
  }

  // ---------------------------------------------------------------------------
  // Painting
  // ---------------------------------------------------------------------------
  function paint() { render(lastPub, lastPriv); }

  function render(pub, priv) {
    if (pub && pub !== lastPub) onFrame(pub, priv || NO_PRIV);
    lastPub = pub;
    lastPriv = priv;

    const inPlay = !!pub && net.mode !== 'home' && pub.phase !== 'lobby';
    root.classList.toggle('in-play', inPlay);
    root.classList.toggle('tv', isWatcher());

    const html = viewApp(pub, priv || NO_PRIV);
    if (html !== lastHtml) {
      lastHtml = html;
      scratch.innerHTML = html;
      morph(root, scratch);
      afterPaint();
    }
    tick(Date.now());
  }

  /** Once per new frame: the clock offset, and everything a NEW BALL triggers. */
  function onFrame(pub, priv) {
    ui.skew = typeof pub.hostNow === 'number' ? pub.hostNow - Date.now() : 0;
    if (pub.phase !== 'ball') ui.freshSeq = null;
    const lb = pub.lastBall;
    const seq = lb ? lb.seq : 0;
    if (ui.seenSeq !== null && lb && seq !== ui.seenSeq) {
      ui.freshSeq = seq;
      ui.annFlip = !ui.annFlip;
      ui.announce = lb.text + (ui.annFlip ? '' : '​');
      play(lb.six ? 'six' : lb.out ? 'out' : 'reveal');
      if (lb.out && lb.batterId === priv.playerId && typeof navigator !== 'undefined' && navigator.vibrate
        && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) {
        try { navigator.vibrate(60); } catch (_) {}
      }
    }
    ui.seenSeq = seq;
    if (pub.phase === 'over' && pub.result && !ui._overAnnounced) {
      ui._overAnnounced = true;
      ui.announce = pub.result.text;
    }
    if (pub.phase !== 'over') ui._overAnnounced = false;
    if (pub.phase === 'lobby' || !pub.innings || !pub.innings.length) ui.overlay = false;
  }

  /** Focus management for the overlay, after the DOM has been updated. */
  function afterPaint() {
    if (ui.overlay && !root.querySelector('.overlay :focus')) {
      const b = root.querySelector('.overlay [data-primary]');
      if (b) b.focus();
    }
    if (!ui.overlay && ui.wasOverlay) {
      const b = root.querySelector('[data-act="scorecard"]');
      if (b) b.focus();
    }
    ui.wasOverlay = ui.overlay;
  }

  function setNet(patch) {
    Object.assign(net, patch);
    paint();
  }

  function setPrefs(p) {
    if (p && p.theme) ui.theme = THEMES[p.theme] || 'auto';
    if (p && typeof p.muted === 'boolean') ui.muted = p.muted;
    paint();
  }

  function flash(text, warn = true) {
    if (!text) return;
    ui.flashText = String(text);
    ui.flashWarn = warn;
    paint();
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { ui.flashText = ''; paint(); }, 3400);
  }

  function resetEntry() {
    ui.code = '';
    ui.overlay = false;
    ui.copied = false;
    ui.seenSeq = null;
    ui.freshSeq = null;
    ui.announce = '';
    ui._overAnnounced = false;
    lastPub = null;
    lastPriv = null;
    lastHtml = null;
  }

  /** The 10 Hz job: two properties, nothing rebuilt. */
  function tick(now = Date.now()) {
    const pub = lastPub;
    if (!pub || pub.deadline == null) return;
    const left = Math.max(0, pub.deadline - (now + ui.skew));
    const bar = root.querySelector('.timer__bar');
    if (bar && pub.windowMs > 0) {
      bar.style.setProperty('--t', String(Math.max(0, Math.min(1, left / pub.windowMs)).toFixed(3)));
    }
    const cd = root.querySelector('.countdown');
    if (cd) {
      const s = String(Math.max(0, Math.ceil(left / 1000)));
      if (cd.textContent !== s) cd.textContent = s;
    }
  }

  // ---------------------------------------------------------------------------
  // morph: make `dst`'s children match `src`'s, touching only what differs.
  // Elements with different data-key (or tag) are swapped wholesale.
  // ---------------------------------------------------------------------------
  function sameKind(a, b) {
    if (a.nodeType !== b.nodeType) return false;
    if (a.nodeType !== 1) return true;
    return a.localName === b.localName && a.getAttribute('data-key') === b.getAttribute('data-key');
  }

  function syncAttrs(a, b) {
    for (const at of Array.from(a.attributes)) {
      // `style` is written by tick() (the timer bar's --t); never strip it.
      if (at.name !== 'style' && !b.hasAttribute(at.name)) a.removeAttribute(at.name);
    }
    for (const at of Array.from(b.attributes)) {
      if (a.getAttribute(at.name) !== at.value) a.setAttribute(at.name, at.value);
    }
  }

  function morph(dst, src) {
    const dk = Array.from(dst.childNodes);
    const sk = Array.from(src.childNodes);
    const n = Math.max(dk.length, sk.length);
    for (let i = 0; i < n; i++) {
      const a = dk[i];
      const b = sk[i];
      if (!b) { a.remove(); continue; }
      if (!a) { dst.appendChild(b); continue; }
      if (!sameKind(a, b)) { dst.replaceChild(b, a); continue; }
      if (a.nodeType !== 1) {
        if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue;
        continue;
      }
      syncAttrs(a, b);
      morph(a, b);
    }
  }

  // ---------------------------------------------------------------------------
  // Views
  // ---------------------------------------------------------------------------
  const pnameOf = (pub, id) => {
    const p = pub.players.find((x) => x.id === id);
    return p ? p.name : 'Someone';
  };
  // A watcher's playerId is null, so a null id must never read as "You".
  const whoOf = (pub, priv, id) => (id != null && id === priv.playerId ? 'You' : pnameOf(pub, id));
  const sideLabel = (pub, s) => (pub.sides && pub.sides[s] ? pub.sides[s].label : `Side ${s}`);
  const inningsLabel = (pub, inn) => (pub.config.format === 'teams' && inn.battingSide
    ? sideLabel(pub, inn.battingSide) : inn.battingName);
  const rangeHint = (pub) => {
    const r = pub.config.range;
    return r === '1-10' ? '1-9 pick, 0 is 10' : `${r} pick`;
  };

  function viewApp(pub, priv) {
    let screen;
    let inertAttr = '';
    if (net.mode === 'home') screen = homeScreen();
    else if (!pub) screen = waitingScreen();
    else {
      switch (pub.phase) {
        case 'lobby': screen = lobbyScreen(pub, priv); break;
        case 'toss':
        case 'choose': screen = tossScreen(pub, priv); break;
        case 'ball': screen = playScreen(pub, priv); break;
        case 'break': screen = breakScreen(pub, priv); break;
        case 'over': screen = resultScreen(pub, priv); break;
        default: screen = waitingScreen();
      }
    }
    const overlay = ui.overlay && pub ? scorecardOverlay(pub, priv) : '';
    if (overlay) inertAttr = ' inert';
    return `<a class="skip-link" href="#screen">Skip to game</a>`
      + `<header class="top"${inertAttr}>${headerInner()}</header>`
      + netBar()
      + screen.replace('<main ', `<main${inertAttr} `)
      + overlay
      + (ui.flashText ? `<div class="flash${ui.flashWarn ? ' warn' : ''}" role="status">${esc(ui.flashText)}</div>` : '')
      + `<div class="sr" aria-live="polite">${esc(ui.announce)}</div>`;
  }

  function netStatus() {
    const { mode, status } = net;
    if (mode === 'home') return status === 'lost' ? ['warn', 'Offline'] : null;
    if (mode === 'solo') return ['', 'Solo'];
    if (status === 'live') return ['ok', isWatcher() ? 'Watching' : 'Live'];
    if (status === 'lost') return ['warn', 'Offline'];
    if (status === 'retrying') return ['busy', 'Reconnecting'];
    if (status === 'connecting') return ['busy', mode === 'host' ? 'Opening' : isWatcher() ? 'Tuning in' : 'Joining'];
    return ['', mode === 'host' ? 'Hosting' : 'Connected'];
  }

  function headerInner() {
    const st = netStatus();
    return `<div class="brand"><h1 class="wordmark"><a href="./">Hand Cricket</a></h1>`
      + (st ? `<span class="net-status ${st[0]}">${st[1]}</span>` : '')
      + `</div><div class="tools">`
      + (isWatcher() ? '<button type="button" class="link" data-act="leave">Stop watching</button>' : '')
      + `<button type="button" class="link" data-act="mute" aria-pressed="${!ui.muted}">Sound ${ui.muted ? 'off' : 'on'}</button>`
      + `<button type="button" class="link" data-act="theme">Theme: ${ui.theme}</button>`
      + `</div>`;
  }

  function netBar() {
    if (net.mode === 'home' || (net.status !== 'retrying' && net.status !== 'lost')) return '';
    const lost = net.status === 'lost';
    const text = net.message || (lost ? 'Not connected.' : 'Reconnecting…');
    return `<div class="net-bar ${lost ? 'bad' : 'warn'}" role="status"><span>${esc(text)}</span>`
      + (net.mode === 'client' ? '<button type="button" class="link accent" data-act="leave">Leave</button>' : '')
      + `</div>`;
  }

  // ---- HOME -----------------------------------------------------------------
  function homeScreen() {
    return `<main class="screen home" id="screen" data-key="home">
      <div class="hero">
        <h2 class="display">Hand <em>Cricket</em><span class="accent">.</span></h2>
        <p class="sub">The schoolyard finger game, for two to eight.</p>
      </div>
      <div class="menu">
        <div class="field"><label class="label" for="nm">Your name</label>
          <input id="nm" class="input" value="${esc(ui.name)}" maxlength="${MAX_NAME_LEN}" autocomplete="nickname" autocapitalize="words" spellcheck="false" enterkeyhint="go"></div>
        <button type="button" class="btn primary block" data-primary data-act="host">Host a room</button>
        <div class="or">or</div>
        <div class="code-row">
          <div class="field" style="flex:1"><label class="label" for="cd">Room code</label>
            <input id="cd" class="input code" value="${esc(ui.code)}" placeholder="CODE" maxlength="${CODE_LENGTH}" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" enterkeyhint="go"></div>
          <button type="button" class="btn" data-act="join">Join</button>
          <button type="button" class="btn" data-act="watch">Watch</button>
        </div>
        <div class="or">or</div>
        <button type="button" class="btn block" data-act="solo">Play with bots</button>
        ${net.message ? `<p class="net-note" role="status">${esc(net.message)}</p>` : ''}
      </div>
      <section class="how">
        <h3 class="label">How to play</h3>
        <ol class="rules-list">
          <li>Each ball, batter and bowler <b>secretly pick a number</b> at the same time.</li>
          <li>Different numbers: the batter <b>scores</b>. Same number: <b>OUT</b>.</li>
          <li>Most runs, or a successful chase, wins.</li>
        </ol>
        <dl class="keys"><dt>Pick</dt><dd>0-9 (0 is 10 on 1-10)</dd><dt>Toss call</dt><dd>O / E</dd><dt>Bat / Bowl</dt><dd>B / W</dd><dt>Scorecard</dt><dd>S</dd><dt>Mute</dt><dd>M</dd></dl>
        <p class="sub">Watch puts a room on a TV or second screen: the live scoreboard, no seat and no name needed.</p>
      </section>
    </main>`;
  }

  function waitingScreen() {
    const retrying = net.status === 'retrying';
    return `<main class="screen home" id="screen" data-key="waiting">
      <div class="hero">
        <h2 class="display">${net.code ? esc(net.code) : isWatcher() ? 'Watching' : 'Joining'}<span class="accent">.</span></h2>
        <p class="sub">${esc(net.detail || (retrying
          ? 'No answer yet. Trying that code again. Worth checking the four characters.'
          : 'Looking for the room. The host needs the game open.'))}</p>
      </div>
      <div class="menu">
        ${net.message ? `<p class="net-note" role="status">${esc(net.message)}</p>` : ''}
        <button type="button" class="btn block" data-act="leave">Leave</button>
      </div>
    </main>`;
  }

  // ---- LOBBY ----------------------------------------------------------------
  function roomStrip(pub) {
    if (isWatcher()) {
      // The TV's lobby is a sign on the wall: the code, and where to type it.
      const where = `${location.host}${location.pathname}`.replace(/\/$/, '');
      return `<div class="room room--tv"><div class="room__id"><span class="label">Join this room</span>`
        + `<span class="room__code">${esc(net.code || '')}</span>`
        + `<span class="sub">${esc(where)} &middot; Join with the code</span></div>`
        + `<div class="room__links"><button type="button" class="link" data-act="leave">Stop watching</button></div></div>`;
    }
    if (net.mode === 'solo') {
      return `<div class="room"><div class="room__id"><span class="label">Solo game</span><span class="sub">You and the bots.</span></div>`
        + `<div class="room__links"><button type="button" class="link" data-act="leave">Leave</button></div></div>`;
    }
    const opening = !net.code || net.status === 'connecting';
    return `<div class="room${opening ? ' pending' : ''}"><div class="room__id"><span class="label">Room code</span>`
      + `<span class="room__code">${opening ? 'Opening…' : esc(net.code)}</span></div>`
      + `<div class="room__links">`
      + (opening ? '' : `<button type="button" class="link" data-act="copy">${ui.copied ? 'Copied' : 'Copy link'}</button>`
        + `<button type="button" class="link" data-act="copyTv" title="A link that opens this room as a scoreboard on a TV or second screen">${ui.copiedTv ? 'Copied' : 'TV link'}</button>`)
      + `<button type="button" class="link" data-act="leave">Leave</button></div>`
      + (pub && pub.watching > 0 ? `<span class="room__watching label">${plural(pub.watching, 'screen')} watching</span>` : '')
      + `</div>`;
  }

  function tagsFor(p, priv) {
    let t = '';
    if (p.isHost) t += '<span class="tag host">Host</span>';
    if (p.id === priv.playerId) t += '<span class="tag you">You</span>';
    if (p.isBot) t += '<span class="tag bot">Bot</span>';
    if (!p.isBot && !p.online) t += '<span class="tag away">Away</span>';
    return `<span class="tags">${t}</span>`;
  }

  function seatRow(pub, priv, p, idx, count, isHost) {
    const teams = pub.config.format === 'teams';
    const cls = ['seat'];
    if (p.id === priv.playerId) cls.push('is-you');
    if (p.isBot) cls.push('is-bot');
    if (!p.isBot && !p.online) cls.push('is-away');
    let ctl = '';
    if (isHost) {
      const id = esc(p.id);
      const other = p.side === 'A' ? 'B' : 'A';
      ctl = '<span class="seat__ctl">'
        + `<button type="button" class="ico" data-act="move" data-id="${id}" data-dir="-1" aria-label="Move up"${idx === 0 ? ' disabled' : ''}>&uarr;</button>`
        + `<button type="button" class="ico" data-act="move" data-id="${id}" data-dir="1" aria-label="Move down"${idx === count - 1 ? ' disabled' : ''}>&darr;</button>`
        + (teams ? `<button type="button" class="ico" data-act="side" data-id="${id}" data-side="${other}" aria-label="Move to Side ${other}">&rlarr;</button>` : '')
        + (p.isHost ? '' : p.isBot
          ? `<button type="button" class="ico danger" data-act="removeBot" data-id="${id}" aria-label="Remove ${esc(p.name)}">&times;</button>`
          : `<button type="button" class="ico danger" data-act="kick" data-id="${id}" aria-label="Remove ${esc(p.name)}">&times;</button>`)
        + '</span>';
    }
    return `<li class="${cls.join(' ')}"><span class="seat__n">${idx + 1}</span><span class="seat__name">${esc(p.name)}</span>${tagsFor(p, priv)}${ctl}</li>`;
  }

  const emptySeat = (n) => `<li class="seat is-empty"><span class="seat__n">${n}</span><span class="seat__name">Waiting for players</span></li>`;

  function seatsBlock(pub, priv, isHost) {
    const byId = new Map(pub.players.map((p) => [p.id, p]));
    if (pub.config.format === 'teams' && pub.sides) {
      const col = (s) => {
        const side = pub.sides[s];
        const list = side.memberIds.map((id) => byId.get(id)).filter(Boolean);
        return `<div class="seats__col"><div class="seats__title"><h4 class="label">${esc(side.label)}</h4><span class="label">${list.length}</span></div>`
          + `<ul class="seatlist">${list.length ? list.map((p, i) => seatRow(pub, priv, p, i, list.length, isHost)).join('') : emptySeat(1)}</ul></div>`;
      };
      return `<div class="seats seats--teams">${col('A')}${col('B')}</div>`;
    }
    const list = pub.players;
    return `<div class="seats seats--ladder"><div class="seats__col"><ul class="seatlist">`
      + list.map((p, i) => seatRow(pub, priv, p, i, list.length, isHost)).join('')
      + (list.length < 2 ? emptySeat(list.length + 1) : '')
      + `</ul></div></div>`;
  }

  function segRule(label, key, options, current, edit, disabled) {
    return `<div class="rule${disabled ? ' is-disabled' : ''}"><div class="rule__k"><span class="label">${label}</span></div>`
      + `<div class="seg" role="group" aria-label="${label}">`
      + options.map(([v, text]) => {
        const on = current === v;
        const t = typeof v === 'number' ? 'n' : 's';
        return `<button type="button" aria-pressed="${on}"`
          + (edit && !disabled ? ` data-act="cfg" data-key="${key}" data-t="${t}" data-v="${esc(v)}"` : '')
          + (disabled ? ' disabled' : '') + (!edit ? ' tabindex="-1"' : '') + `>${text}</button>`;
      }).join('')
      + `</div></div>`;
  }

  function switchRule(label, hint, key, on, edit, disabled) {
    return `<div class="rule${disabled ? ' is-disabled' : ''}"><button type="button" class="switch" role="switch" aria-checked="${on}"`
      + (edit && !disabled ? ` data-act="cfg" data-key="${key}" data-t="b" data-v="${!on}"` : '')
      + (disabled ? ' disabled' : '') + (!edit ? ' tabindex="-1"' : '')
      + `><span class="switch__box"></span><span class="switch__txt"><span class="label">${label}</span><span class="rule__hint">${hint}</span></span></button></div>`;
  }

  function rulesPanel(pub, isHost) {
    const c = pub.config;
    const teams = c.format === 'teams';
    const chips = PRESET_NAMES.map((name) => `<button type="button" class="chip" aria-pressed="${pub.preset === name}"`
      + (isHost ? ` data-act="preset" data-v="${name}"` : ' tabindex="-1"')
      + ` title="${esc(PRESETS[name].blurb)}">${esc(PRESETS[name].label)}</button>`).join('');
    return `<section class="sect rules${isHost ? '' : ' readonly'}" aria-label="Rules">`
      + `<div class="sect__head"><h3 class="label">Rules</h3>${isHost ? '' : '<span class="label">Set by host</span>'}</div>`
      + `<div class="presets">${chips}</div>`
      + segRule('Format', 'format', [['teams', 'Teams'], ['ladder', 'Ladder']], c.format, isHost)
      + segRule('Numbers', 'range', [['1-6', '1-6'], ['0-6', '0-6'], ['1-10', '1-10']], c.range, isHost)
      + segRule('Overs', 'overs', [[0, '&infin;'], [1, '1'], [2, '2'], [3, '3'], [5, '5'], [10, '10']], c.overs, isHost)
      + segRule('Lives', 'lives', [[1, '1'], [2, '2'], [3, '3']], c.lives, isHost)
      + segRule('Runs count', 'scoring', [['bat', 'Batter'], ['bowl', 'Bowler']], c.scoring, isHost)
      + segRule('Toss', 'toss', [['hand', 'Hand'], ['random', 'Coin']], c.toss, isHost, !teams)
      + segRule('Timer', 'timer', [[0, 'Off'], [5, '5s'], [10, '10s'], [15, '15s']], c.timer, isHost)
      + segRule('Bots', 'botLevel', [['easy', 'Easy'], ['sharp', 'Sharp']], c.botLevel, isHost)
      + switchRule('Zero defend', 'Needs 0-6. Batter shows 0 and scores the bowler&#39;s number.', 'zeroDefend', c.zeroDefend, isHost, c.range !== '0-6')
      + switchRule('No-ball and free hit', 'Repeating your last delivery is a no-ball.', 'noBall', c.noBall, isHost, false)
      + segRule('Repeat cap', 'repeatCap', [[0, 'Off'], [2, '2'], [3, '3']], c.repeatCap, isHost)
      + switchRule('Super over', 'A tie is decided over one over, up to three times.', 'superOver', c.superOver, isHost, !teams)
      + switchRule('Shuffle pad', 'The number keys change places every ball.', 'shufflePad', c.shufflePad, isHost, false)
      + `</section>`;
  }

  function lobbyScreen(pub, priv) {
    const isHost = priv.isHost || priv.playerId === pub.hostId;
    const full = pub.players.length >= MAX_PLAYERS;
    return `<main class="screen lobby" id="screen" data-key="lobby">`
      + roomStrip(pub)
      + `<section class="sect"><div class="sect__head"><h3 class="label">Seats ${pub.players.length} / ${MAX_PLAYERS}</h3>`
      + (isHost ? `<div class="seats-tools"><button type="button" class="link" data-act="addBot"${full ? ' disabled' : ''}>Add bot</button>`
        + `<button type="button" class="link" data-act="shuffle">Shuffle</button></div>` : '')
      + `</div>${seatsBlock(pub, priv, isHost)}</section>`
      + rulesPanel(pub, isHost)
      + `<div class="lobby__foot">`
      + (isHost
        ? (pub.blocker ? `<p class="blocker" role="status">${esc(pub.blocker)}</p>` : '')
          + `<div class="actions"><button type="button" class="btn primary block" data-primary data-act="start"${pub.blocker ? ' disabled' : ''}>Start match</button></div>`
        : `<p class="status">${isWatcher() ? 'Watching. The scoreboard appears when the host starts the match.' : 'Waiting for the host to start.'}</p>`)
      + `</div></main>`;
  }

  // ---- TIMER, PAD ------------------------------------------------------------
  function timerBar(pub) {
    const on = pub.deadline != null && pub.windowMs > 0 && pub.config.timer > 0;
    return `<div class="timer${on ? '' : ' off'}"><div class="timer__bar"></div></div>`;
  }

  // Shuffle pad: one random order per delivery, drawn on this device only. The
  // key changes once per ball (a new lastBall.seq, a new innings, a new phase)
  // and never within one, so a re-render mid-ball cannot move a key under a
  // thumb. The pad's data-key changes with the order, so morph swaps the whole
  // pad and no focused button is left holding a different number.
  const padOrder = { key: null, list: null, n: 0 };
  function padNumbers(pub) {
    const nums = pub.numbers;
    if (!pub.config || !pub.config.shufflePad) return { list: nums, dataKey: '' };
    const key = `${pub.phase}|${pub.innings ? pub.innings.length : 0}|${pub.lastBall ? pub.lastBall.seq : '-'}|${nums.join(',')}`;
    if (padOrder.key !== key) {
      const list = nums.slice();
      for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
      }
      padOrder.key = key; padOrder.list = list; padOrder.n += 1;
    }
    return { list: padOrder.list, dataKey: ` data-key="pad-${padOrder.n}"` };
  }

  function padHtml(pub, priv) {
    const nums = pub.numbers;
    const cls = nums.length <= 6 ? 'pad--6' : nums.length === 7 ? 'pad--7' : 'pad--10';
    const mine = priv.action === 'pick' || priv.action === 'tossPick';
    const legal = priv.legalNumbers || [];
    const { list, dataKey } = padNumbers(pub);
    return `<div class="pad ${cls}${mine ? '' : ' is-locked'}"${dataKey} role="group" aria-label="Number pad">`
      + list.map((n) => {
        const sel = priv.pendingPick === n;
        const capped = mine && n === priv.blockedNumber;
        const off = mine && !legal.includes(n);
        return `<button type="button" class="key${sel ? ' is-selected' : ''}${capped ? ' is-capped' : ''}" data-act="num" data-n="${n}"`
          + ` aria-pressed="${sel}"${off ? ' disabled' : ''}${mine ? '' : ' tabindex="-1" aria-disabled="true"'}`
          + `${capped ? ` aria-label="${n}, not allowed again"` : ''}>${n}</button>`;
      }).join('')
      + `</div>`;
  }

  // ---- TOSS -------------------------------------------------------------------
  function tossScreen(pub, priv) {
    const t = pub.toss;
    if (!t) return waitingScreen();
    const nameOf = (id) => whoOf(pub, priv, id);
    const capName = (s) => nameOf(t.captains[s]);
    let head;
    let body = '';
    let status = '';
    let hint = '';

    if (pub.phase === 'choose' || t.stage === 'choose' || t.stage === 'done') {
      const r = t.revealed;
      const winLabel = r ? sideLabel(pub, r.winnerSide) : '';
      head = `<span class="label">Toss</span><h2 class="h2">${esc(winLabel)} <em>won</em> the toss.</h2>`;
      if (r && !r.coin && r.nums) {
        body += `<div class="reveal" data-key="toss-sum"><div class="reveal__nums"><span class="num">${r.nums.A}</span><span class="reveal__dot">+</span>`
          + `<span class="num">${r.nums.B}</span><span class="reveal__dot">=</span><span class="num accent">${r.sum}</span></div>`
          + `<div class="reveal__verdict">${r.parity === 'odd' ? 'Odd' : 'Even'}</div></div>`;
        head += `<p class="sub">${esc(nameOf(t.callerId))} called ${esc(t.call)}${r.callerWon ? ' and was right' : ' and was wrong'}.</p>`;
      } else {
        head += '<p class="sub">The coin decided it.</p>';
      }
      if (priv.action === 'choose') {
        body += `<div class="callrow"><button type="button" class="btn primary" data-primary data-act="choose" data-v="bat">Bat</button>`
          + `<button type="button" class="btn" data-act="choose" data-v="bowl">Bowl</button></div>`;
        status = '<p class="status is-you">You choose: bat or bowl first?</p>';
        hint = '<p class="hint">B bat &middot; W bowl</p>';
      } else if (t.choice) {
        status = `<p class="status">${esc(sideLabel(pub, r ? r.winnerSide : 'A'))} chose to ${t.choice === 'bat' ? 'bat' : 'bowl'}.</p>`;
      } else {
        status = `<p class="status">Waiting for ${esc(nameOf(t.chooserId))} to choose&hellip;</p>`;
      }
    } else if (t.stage === 'call') {
      head = `<span class="label">Toss</span><h2 class="h2">Odd or even?</h2>`
        + `<p class="sub">${t.callerId != null && t.callerId === priv.playerId ? 'You call' : `${esc(nameOf(t.callerId))} calls`}, then both captains show a number.</p>`;
      if (priv.action === 'tossCall') {
        body += `<div class="callrow"><button type="button" class="btn" data-act="call" data-v="odd">Odd</button>`
          + `<button type="button" class="btn" data-act="call" data-v="even">Even</button></div>`;
        status = '<p class="status is-you">Your call.</p>';
        hint = '<p class="hint">O odd &middot; E even</p>';
      } else {
        status = `<p class="status">Waiting for ${esc(nameOf(t.callerId))} to call&hellip;</p>`;
      }
      body += `<div class="reveal is-idle" data-key="toss-idle"><div class="reveal__nums"><span class="num is-hidden">?</span><span class="reveal__dot">+</span><span class="num is-hidden">?</span></div>`
        + `<div class="reveal__verdict">Waiting</div></div>`;
    } else {
      // pick
      head = `<span class="label">Toss</span><h2 class="h2">Pick a number.</h2>`
        + `<p class="sub">${esc(nameOf(t.callerId))} called ${esc(t.call)}. The two captains show a number each.</p>`;
      const waiting = ['A', 'B'].filter((s) => !t.picked[s]).map(capName);
      body += `<div class="reveal is-idle" data-key="toss-wait"><div class="reveal__nums"><span class="num${t.picked.A ? '' : ' is-hidden'}">${t.picked.A ? '&bull;' : '?'}</span>`
        + `<span class="reveal__dot">+</span><span class="num${t.picked.B ? '' : ' is-hidden'}">${t.picked.B ? '&bull;' : '?'}</span></div>`
        + `<div class="reveal__verdict">${waiting.length ? `Waiting for ${esc(waiting.join(' and '))}` : 'Revealing'}</div></div>`;
      body += timerBar(pub);
      if (priv.action === 'tossPick') {
        status = `<p class="status is-you">${priv.playerId === t.callerId ? `You called ${esc(t.call)}. ` : ''}Pick a number.</p>`;
      } else if (priv.pendingPick != null) {
        status = '<p class="status">Locked in. Waiting for the other captain&hellip;</p>';
      } else {
        status = '<p class="status">The captains are picking numbers.</p>';
      }
      if (priv.action === 'tossPick' || priv.pendingPick != null) {
        body += padHtml(pub, priv);
        hint = `<p class="hint">${esc(rangeHint(pub))}</p>`;
      }
    }
    // The timer sits under the head for call and choose, under the reveal for pick.
    const timer = t.stage === 'pick' && pub.phase === 'toss' ? '' : timerBar(pub);
    return `<main class="screen toss" id="screen" data-key="toss"><div class="toss__head">${head}</div>${timer}${body}${status}${hint}</main>`;
  }

  // ---- PLAY -------------------------------------------------------------------
  function overStrip(pub, cur) {
    const inn = pub.innings.find((i) => i.index === cur.index);
    const log = inn ? inn.log : [];
    const k = cur.balls % 6;
    const picked = [];
    let legal = 0;
    for (let i = log.length - 1; i >= 0; i--) {
      const b = log[i];
      if (b.legal) {
        if (legal >= k) break;
        legal += 1;
      }
      picked.unshift(b);
    }
    const slots = Math.max(0, Math.min(6 - k, cur.ballsLeft == null ? 6 : cur.ballsLeft));
    const label = cur.isSuper ? 'Super over' : `Over ${Math.floor(cur.balls / 6) + 1}`;
    const balls = picked.map((b) => {
      let c = 'ball';
      if (b.token === 'W') c += ' ball--w';
      else if (b.noBall) c += ' ball--nb';
      else if (b.six) c += ' ball--six';
      else if (b.dot) c += ' ball--dot';
      if (b.freeHit) c += ' ball--free';
      return `<span class="${c}">${esc(b.token)}</span>`;
    }).join('');
    return `<div class="overstrip"><span class="label">${label}</span>${balls}`
      + '<span class="ball ball--empty"></span>'.repeat(slots) + `</div>`;
  }

  function revealBlock(pub, priv, cur, fresh) {
    const lb = pub.lastBall;
    if (!lb || lb.inningsIndex !== cur.index) {
      return `<div class="reveal is-idle" data-key="idle-${cur.index}"><div class="reveal__nums"><span class="num is-hidden">?</span>`
        + `<span class="reveal__dot">&middot;</span><span class="num is-hidden">?</span></div><div class="reveal__verdict">First ball</div></div>`;
    }
    let verdict;
    let cls = '';
    if (lb.out) { verdict = 'Out'; cls = ' is-out'; }
    else if (lb.noBall) { verdict = `No ball +${lb.runs}`; cls = ' is-nb'; }
    else if (lb.six) { verdict = 'Six'; cls = ' is-six'; }
    else if (lb.freeHit) { verdict = lb.bat === lb.bowl ? 'Free hit, safe' : `Free hit +${lb.runs}`; cls = ' is-free'; }
    else if (lb.runs === 0) verdict = 'Dot';
    else verdict = `+${lb.runs}`;
    return `<div class="reveal${cls}${fresh ? ' fresh' : ''}" data-key="ball-${lb.seq}"><div class="reveal__nums"><span class="num">${lb.bat}</span>`
      + `<span class="reveal__dot">&middot;</span><span class="num">${lb.bowl}</span></div><div class="reveal__verdict">${esc(verdict)}</div></div>`;
  }

  function ballStatus(pub, priv, cur) {
    const fh = pub.freeHit ? 'Free hit: the batter cannot be out. ' : '';
    if (!priv.playerId) {
      // A watcher: who is up, and who the table is waiting on. Never a number.
      const waiting = [];
      if (!pub.picked.bat) waiting.push(esc(pnameOf(pub, cur.strikerId)));
      if (!pub.picked.bowl) waiting.push(esc(pnameOf(pub, cur.bowlerId)));
      const tail = waiting.length ? `Waiting for ${waiting.join(' and ')}&hellip;` : 'Both in.';
      return `<p class="status">${esc(fh)}${esc(pnameOf(pub, cur.strikerId))} v ${esc(pnameOf(pub, cur.bowlerId))}. ${tail}</p>`;
    }
    if (priv.action === 'pick') {
      const base = priv.role === 'bat' ? 'You are batting. Pick your number.' : 'You are bowling. Pick your number.';
      const cap = priv.blockedNumber != null ? ` Repeat cap: not ${priv.blockedNumber} again.` : '';
      return `<p class="status is-you">${esc(fh + base + cap)}</p>`;
    }
    if (priv.pendingPick != null) {
      const other = priv.role === 'bat' ? pnameOf(pub, cur.bowlerId) : pnameOf(pub, cur.strikerId);
      return `<p class="status">${esc(fh)}Locked in. Waiting for ${esc(other)}&hellip;</p>`;
    }
    if (priv.role == null) {
      return `<p class="status">${esc(fh)}You are fielding. ${esc(pnameOf(pub, cur.strikerId))} v ${esc(pnameOf(pub, cur.bowlerId))}.</p>`;
    }
    return `<p class="status">${esc(fh)}Waiting&hellip;</p>`;
  }

  function standings(pub, priv) {
    if (!pub.ladder || !pub.ladder.standings) return '';
    const cur = pub.current;
    return '<ol class="standings">' + pub.ladder.standings.map((s) => {
      const cls = [];
      if (s.id === priv.playerId) cls.push('is-you');
      if (cur && s.id === cur.strikerId) cls.push('is-batting');
      const runs = s.state === 'waiting' ? '&mdash;' : String(s.runs);
      return `<li${cls.length ? ` class="${cls.join(' ')}"` : ''}><span class="st__pos">${s.rank == null ? '&middot;' : s.rank}</span>`
        + `<span class="st__name">${esc(s.name)}</span><span class="st__runs">${runs}</span></li>`;
    }).join('') + '</ol>';
  }

  function playScreen(pub, priv) {
    const cur = pub.current;
    if (!cur) return waitingScreen();
    const teams = pub.config.format === 'teams';
    const fresh = !!pub.lastBall && ui.freshSeq === pub.lastBall.seq;

    let who;
    if (cur.isSuper) who = `Super over &middot; ${esc(inningsLabel(pub, cur))} batting`;
    else if (teams) who = `${esc(inningsLabel(pub, cur))} batting`;
    else {
      const order = pub.ladder ? pub.ladder.order : [];
      const at = order.indexOf(cur.batterId);
      who = `Batting ${at + 1} of ${order.length}`;
    }
    const batName = whoOf(pub, priv, cur.strikerId);
    const lives = pub.config.lives > 1 ? ` &middot; Lives <b>${cur.strikerLives}</b>` : '';

    let chase;
    if (cur.target != null) {
      const need = cur.runsNeeded != null
        ? ` &middot; Need <span class="accent">${cur.runsNeeded}</span>${cur.ballsLeft != null ? ` off <b>${cur.ballsLeft}</b>` : ''}` : '';
      chase = `Target <b>${cur.target}</b>${need}${lives}`;
    } else if (!teams && !cur.isSuper) {
      chase = `${cur.oversLimit ? `${plural(cur.ballsLeft == null ? 0 : cur.ballsLeft, 'ball')} left` : 'No overs limit'}${lives}`;
    } else {
      chase = `${cur.isSuper ? 'Super over' : 'First innings'} &middot; ${cur.oversLimit && cur.ballsLeft != null ? `${plural(cur.ballsLeft, 'ball')} left` : 'no overs limit'}${lives}`;
    }

    const watcher = !priv.playerId;
    const hint = `<p class="hint">${watcher ? '' : `${esc(rangeHint(pub))} &middot; `}S scorecard &middot; M mute</p>`;
    return `<main class="screen play" id="screen" data-key="play">`
      + `<div class="scoreline"><div class="scoreline__who"><span class="label">${who}</span><span class="scoreline__name">${esc(batName)}</span></div>`
      + `<div class="score">${cur.runs}<span class="score__wk">/${cur.wickets}</span></div>`
      + `<div class="scoreline__side"><span>${esc(cur.overs)} ov</span><button type="button" class="link" data-act="scorecard">Scorecard</button></div></div>`
      + `<p class="chase">${chase}</p>`
      + `<p class="crease"><span><span class="label">Bat</span>${esc(batName)}</span><span><span class="label">Bowl</span>${esc(whoOf(pub, priv, cur.bowlerId))}</span></p>`
      + revealBlock(pub, priv, cur, fresh)
      + overStrip(pub, cur)
      + timerBar(pub)
      + ballStatus(pub, priv, cur)
      + (teams ? '' : standings(pub, priv))
      + (watcher ? '' : padHtml(pub, priv))
      + hint
      + `</main>`;
  }

  // ---- BREAK ------------------------------------------------------------------
  function lastBallLine(pub) {
    return pub.lastBall ? `<p class="status">Last ball: ${esc(pub.lastBall.text)}</p>` : '';
  }

  function breakScreen(pub, priv) {
    const cur = pub.current;
    const up = pub.upcoming;
    if (!cur) return waitingScreen();
    const inn = pub.innings.find((i) => i.index === cur.index);
    const sixes = inn ? inn.batting.reduce((a, r) => a + r.sixes, 0) : 0;
    const label = up && up.isSuper ? 'Tied. Super over next' : (pub.config.format === 'teams' ? 'Innings break' : 'Next batter up');
    const upName = up ? (up.battingSide ? sideLabel(pub, up.battingSide) : up.battingName) : '';
    let sub = '';
    if (up) sub = up.target != null ? `${upName} need ${up.target} to win.` : `${upName} bat${up.battingSide ? '' : 's'} next.`;
    const isHost = priv.isHost || priv.playerId === pub.hostId;
    return `<main class="screen breaker" id="screen" data-key="break">`
      + `<div class="verdict"><span class="label">${esc(label)}</span>`
      + `<h2 class="display display--sm">${esc(inningsLabel(pub, cur))} <em>${cur.runs}</em>/${cur.wickets}</h2>`
      + (sub ? `<p class="sub">${esc(sub)}</p>` : '') + `</div>`
      + `<dl class="table"><dt>Overs</dt><dd>${esc(cur.overs)}</dd><dt>Sixes</dt><dd>${sixes}</dd><dt>Extras</dt><dd>${cur.extras}</dd>`
      + (up && up.target != null ? `<dt class="total">Target</dt><dd class="total">${up.target}</dd>` : '') + `</dl>`
      + lastBallLine(pub)
      + `<div class="countdown" aria-live="off">${pub.deadline != null ? Math.max(0, Math.ceil((pub.deadline - (Date.now() + ui.skew)) / 1000)) : ''}</div>`
      + (isHost ? `<div class="actions"><button type="button" class="btn primary" data-primary data-act="continue">Continue</button></div>` : '')
      + `</main>`;
  }

  // ---- TABLES, RESULT ---------------------------------------------------------
  function batTable(rows, priv, extras) {
    return '<table class="tbl"><thead><tr><th>Batter</th><th class="r">R</th><th class="r">B</th><th class="r">Out</th><th class="r">6s</th></tr></thead><tbody>'
      + rows.map((r) => {
        const notBat = r.status === 'yet to bat' || r.status === 'did not bat';
        const mark = r.status === 'batting' ? ' *' : '';
        return `<tr${r.id === priv.playerId ? ' class="is-you"' : ''}><td class="name">${esc(r.name)}${mark}</td>`
          + (notBat ? '<td class="r" colspan="4">' + esc(r.status) + '</td>'
            : `<td class="r">${r.runs}</td><td class="r">${r.balls}</td><td class="r">${r.outs}</td><td class="r">${r.sixes}</td>`)
          + '</tr>';
      }).join('')
      + '</tbody>' + (extras != null ? `<tfoot><tr><td>Extras</td><td class="r" colspan="4">${extras}</td></tr></tfoot>` : '')
      + '</table>';
  }

  function bowlTable(rows, priv) {
    if (!rows || !rows.length) return '';
    return '<table class="tbl"><thead><tr><th>Bowler</th><th class="r">O</th><th class="r">R</th><th class="r">W</th></tr></thead><tbody>'
      + rows.map((r) => `<tr${r.id === priv.playerId ? ' class="is-you"' : ''}><td class="name">${esc(r.name)}</td>`
        + `<td class="r">${esc(r.overs)}</td><td class="r">${r.runs}</td><td class="r">${r.wickets}</td></tr>`).join('')
      + '</tbody></table>';
  }

  function inningsCard(pub, priv, inn, withBowling) {
    const nth = inn.isSuper ? `Super over ${inn.superIndex}` : `Innings ${inn.index + 1}`;
    const head = `${nth}: ${inningsLabel(pub, inn)}, ${inn.runs}/${inn.wickets} (${inn.overs} ov)`
      + (inn.target != null ? `, chasing ${inn.target}` : '');
    return `<div class="card-block"><h3 class="label">${esc(head)}</h3>${batTable(inn.batting || [], priv, inn.extras)}`
      + `${withBowling ? bowlTable(inn.bowling, priv) : ''}</div>`;
  }

  function scorecardOverlay(pub, priv) {
    return `<div class="overlay" role="dialog" aria-modal="true" aria-labelledby="sc-t" data-key="scorecard"><div class="sheet">`
      + `<div class="sheet__head"><h2 class="h2" id="sc-t">Scorecard</h2><button type="button" class="link" data-primary data-act="closeScorecard">Close</button></div>`
      + pub.innings.map((inn) => inningsCard(pub, priv, inn, true)).join('')
      + `</div></div>`;
  }

  function resultScreen(pub, priv) {
    const r = pub.result;
    const isHost = priv.isHost || priv.playerId === pub.hostId;
    let label = 'Result';
    let title = 'Match <em>over</em>.';
    let sub = r ? r.text : '';
    let body = '';
    if (r && r.kind === 'win') {
      title = `${esc(r.winnerLabel)} <em>won</em> ${esc(r.margin)}.`;
      const main = pub.innings.filter((i) => !i.isSuper).slice(0, 2);
      sub = main.map((i) => `${inningsLabel(pub, i)} ${i.runs}/${i.wickets}`).join(', ') + '.';
      body = pub.innings.map((i) => inningsCard(pub, priv, i, false)).join('');
    } else if (r && r.kind === 'tie') {
      title = 'Match <em>tied</em>.';
      body = pub.innings.map((i) => inningsCard(pub, priv, i, false)).join('');
    } else if (r && r.kind === 'ladder') {
      const names = r.winnerNames.map((n) => esc(n)).join(' and ');
      title = r.shared ? `${names} <em>share</em> first place.` : `<em>${names}</em> wins.`;
      body = '<table class="tbl"><thead><tr><th>#</th><th>Player</th><th class="r">Runs</th><th class="r">Balls</th></tr></thead><tbody>'
        + r.ranking.map((x) => `<tr class="${[x.rank === 1 ? 'is-win' : '', x.id === priv.playerId ? 'is-you' : ''].filter(Boolean).join(' ')}">`
          + `<td>${x.rank}</td><td class="name">${esc(x.name)}</td><td class="r">${x.runs}</td><td class="r">${x.balls}</td></tr>`).join('')
        + '</tbody></table>';
    }
    return `<main class="screen result" id="screen" data-key="result">`
      + `<div class="verdict"><span class="label">${label}</span><h2 class="display display--sm">${title}</h2>`
      + (sub ? `<p class="sub">${esc(sub)}</p>` : '') + `</div>`
      + body
      + lastBallLine(pub)
      + `<div class="actions">`
      + (isHost ? '<button type="button" class="btn primary" data-primary data-act="rematch">Rematch</button>' : '')
      + `<button type="button" class="btn" data-act="scorecard">Scorecard</button>`
      + `<button type="button" class="btn" data-act="leave">Leave</button></div>`
      + (isHost ? '<p class="hint">Rematch takes everyone back to the lobby with the same seats and rules.</p>'
        : '<p class="status">Waiting for the host. A rematch brings everyone back to the lobby.</p>')
      + `</main>`;
  }

  return { render, tick, flash, setNet, setPrefs, resetEntry, onKey };
}
