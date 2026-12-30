// Service worker di TreeD (versione web): permette di aprire l'app anche senza rete.
// Mette in cache solo i file dell'app (stesso dominio); le mappe restano online.
// CACHE e PRECACHE sono riscritti a ogni build da vite.config.ts (hash dei file).
const CACHE = 'treed-app-dev';
const PRECACHE = [];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['./', './index.html', './manifest.webmanifest', ...PRECACHE])).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // pagine di accesso di Firebase (/__/auth/...): mai dalla cache
  if (url.pathname.startsWith('/__/')) return;
  // pagina pubblica "Segui la mia gita": sempre dalla rete (e non deve sostituire l'app in cache)
  if (url.pathname.endsWith('/segui.html')) return;

  // pagina: prima la rete (per avere sempre l'ultima versione), poi la cache
  // (con poco campo in montagna non aspetta più di 3 s, poi usa la copia salvata)
  if (req.mode === 'navigate') {
    const net = fetch(req).then((res) => {
      // non salvare pagine d'errore o di Wi-Fi dei rifugi (captive portal) al posto dell'app
      if (res.ok && (res.headers.get('content-type') || '').includes('text/html')) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put('./index.html', copy));
      }
      return res;
    });
    const timeout = new Promise((r) => setTimeout(r, 3000)).then(() => caches.match('./index.html'));
    e.respondWith(
      Promise.race([net, timeout]).then((res) => res || net)
        .catch(() => caches.match('./index.html')),
    );
    return;
  }
  // file con hash nel nome (assets): prima la cache
  e.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    })),
  );
});
