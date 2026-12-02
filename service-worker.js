/* VTB - Service Worker (hors ligne)
 *
 * >>> À CHAQUE DÉPLOIEMENT : changer le numéro ci-dessous (vtb-1 -> vtb-2 -> vtb-3...) <<<
 * Si le numéro ne change pas, les tablettes gardent l'ancienne version.
 *
 * Si tu AJOUTES un fichier à l'appli (nouveau .js, .css, image...), ajoute-le aussi dans PRECACHE.
 * Si tu SUPPRIMES un fichier, retire-le aussi de PRECACHE (sinon l'installation échoue).
 */
const VERSION = 'vtb-1.1.15';

// Fichiers vitaux : si UN seul manque, l'installation échoue et l'ancienne version reste active.
const PRECACHE = [
  './',
  './index.html',
  './manifest.json',
  './css/app.css',
  './js/app.js',
  './js/sw-register.js',
  './vendor/exceljs.min.js',
  './vendor/jspdf.umd.min.js',
  './vendor/jspdf-autotable.min.js',
  './vendor/pdf.min.js',
  './vendor/pdf.worker.min.js',
  './assets/favicon.svg',
  './assets/favicon-32.png',
  './assets/apple-touch-icon.png',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/icon-maskable-512.png',
  './data/referentiel.json'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(PRECACHE.map(u => new Request(u, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Supprime les caches des anciennes versions
    const keys = await caches.keys();
    await Promise.all(
      keys.filter((k) => k.startsWith('vtb-') && k !== VERSION).map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

// Cache d'abord (démarrage instantané, 100 % hors ligne), réseau en secours.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  // Ne jamais servir le Service Worker depuis son propre cache : sinon les mises à jour sont bloquées.
  if (url.pathname.endsWith('/service-worker.js')) return;
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;

  event.respondWith((async () => {
    // ignoreSearch : "index.html?x=1" retrouve quand même la page en cache
    const cached = await caches.match(req, { ignoreSearch: true });
    if (cached) return cached;
    try {
      return await fetch(req);
    } catch (err) {
      // Hors ligne + URL inconnue : on retombe sur l'app
      if (req.mode === 'navigate') return (await caches.match('./index.html')) || Response.error();
      return Response.error();
    }
  })());
});
