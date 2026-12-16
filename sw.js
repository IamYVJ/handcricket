// sw.js: offline support, nothing else. Lives at the repo root because a worker's scope is its own directory (a js/sw.js could only ever control js/*), is not a module,
// and is never listed in its own SHELL.
//
// PRECACHE ONLY. The cache is written exactly once, during `install`, from SHELL. There is no
// runtime caching, so nothing cross-origin (PeerJS bundle, fonts, signalling, the GoatCounter
// beacon) is ever stored, and the shell can never be half old, half new.
//
// SHELL_STAMP is a content hash of every SHELL file, rewritten by `npm run stamp`
// (node scripts/test-engine.mjs --write-stamp). The test suite fails when it is stale. A new
// stamp means a new cache name, so a deploy installs a fresh shell beside the old one; there is
// no skipWaiting(), so a running game is never swapped underneath. The activate step deletes
// older handcricket-* caches.
const SHELL_STAMP = 'b3affc35a7de';

const CACHE_NAME = `handcricket-shell-${SHELL_STAMP}`;

const SHELL = [
  './',
  './index.html',
  './css/styles.css',
  './favicon.svg',
  './manifest.webmanifest',

  './js/main.js',
  './js/ui.js',
  './js/sound.js',
  './js/rules.js',
  './js/state.js',
  './js/intents.js',
  './js/guards.js',
  './js/net.js',
  './js/util.js',
  './js/bot.js',

  './icons/icon-32.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // addAll is atomic: one 404 fails the install and the old worker stays in charge.
    // cache:'reload' goes past the browser's HTTP cache. Without it a fresh stamp can be
    // filled with a stale file (GitHub Pages sends max-age=600), and that file is then
    // pinned until the NEXT deploy.
    await cache.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })));
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(
      names.filter((n) => n.startsWith('handcricket-') && n !== CACHE_NAME).map((n) => caches.delete(n))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  // Cross-origin (PeerJS, fonts, signalling, beacon): never touched.
  if (url.origin !== self.location.origin) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);

    if (req.mode === 'navigate') {
      // Only the app root is a page. Anything else under scope goes home.
      const here = new URL('./', url).href;
      const root = new URL('./', self.location).href;
      if (here !== root) return Response.redirect(root, 302);
      const page = await cache.match('./index.html');
      if (page) return page;
      return fetch(req);
    }

    // ignoreSearch so ./js/main.js?v=1 and ?room=CODE still hit.
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try { return await fetch(req); } catch (_) { return Response.error(); }
  })());
});
