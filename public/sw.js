/* eslint-disable no-restricted-globals */
/**
 * Service Worker PWA Offline-First + Web Push (VAPID) — CODIZULCA C.A. Trade Marketing (`/` y `/portal`)
 *
 * Reglas de seguridad, privacidad e invalidación automática de caché:
 *  1. `APP_BUILD_ID` se estampa automáticamente en cada build por `createBuildVersionPlugin`
 *     (cero versionado manual): cada despliegue cambia el archivo byte-a-byte y purga cachés viejas.
 *  2. NUNCA intercepta ni cachea `/api/*`, `/version.json`, `/sw.js`, `*.supabase.co`, ni datos de negocio:
 *     toda copia offline operativa reside exclusivamente en IndexedDB.
 *  3. Jamás guarda respuestas `text/html` bajo rutas `/assets/*` o estáticos (evita cache poisoning).
 *  4. Responde a `SKIP_WAITING`, `PURGE_PRIVATE_CACHES` y `PURGE_ALL_SHELL_CACHES`.
 *  5. Recibe notificaciones Web Push (VAPID) para nuevas degustaciones creadas desde FDV.
 */

const APP_BUILD_ID = '__APP_BUILD_ID__';
const SHELL_CACHE_PREFIX = 'codizulca-trade-shell-';
const SHELL_CACHE = `${SHELL_CACHE_PREFIX}${APP_BUILD_ID}`;
const SHELL_URLS = [
  '/',
  '/portal',
  '/manifest.webmanifest',
  '/favicon.ico',
  '/codizulca-logo.png',
  '/icons/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
];

function isHtmlResponse(res) {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  return ct.includes('text/html');
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) =>
        Promise.all(
          SHELL_URLS.map((url) =>
            fetch(new Request(url, { cache: 'reload' }))
              .then((res) => {
                if (res.ok && res.type === 'basic') {
                  return cache.put(url, res);
                }
                return undefined;
              })
              .catch(() => undefined)
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('codizulca-trade-') && k !== SHELL_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  const type = event.data && event.data.type;
  if (type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (type === 'PURGE_ALL_SHELL_CACHES') {
    event.waitUntil(
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('codizulca-trade-'))
            .map((k) => caches.delete(k))
        )
      )
    );
    return;
  }
  if (type === 'PURGE_PRIVATE_CACHES') {
    event.waitUntil(
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL_CACHE && !k.startsWith('rutadegustacion-fuentes'))
            .map((k) => caches.delete(k))
        )
      )
    );
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Nunca interceptar llamadas API, manifiesto de versión, Supabase, WebSockets ni el sub-PWA /logistica
  if (
    url.origin !== self.location.origin ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/logistica') ||
    url.pathname === '/version.json' ||
    url.pathname.endsWith('/version.json') ||
    url.pathname.endsWith('/sw.js')
  ) {
    return;
  }

  // Navegación SPA (Network-First estricto con fallback offline seguro para iOS Safari y Android)
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (
            res.ok &&
            res.type === 'basic' &&
            !res.redirected &&
            isHtmlResponse(res) &&
            !url.searchParams.has('t')
          ) {
            const clone = res.clone();
            const cacheKey = url.pathname.startsWith('/portal') ? '/portal' : '/';
            caches.open(SHELL_CACHE).then((cache) => cache.put(cacheKey, clone)).catch(() => undefined);
          }
          return res;
        })
        .catch(async () => {
          const fallback =
            (await caches.match(url.pathname.startsWith('/portal') ? '/portal' : '/')) ||
            (await caches.match('/'));
          return fallback || Response.error();
        })
    );
    return;
  }

  // Manifest PWA: Network-First para reflejar íconos y metadatos nuevos sin caché pegada
  if (url.pathname === '/manifest.webmanifest') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok && res.type === 'basic' && !isHtmlResponse(res)) {
            const clone = res.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(req, clone)).catch(() => undefined);
          }
          return res;
        })
        .catch(() => caches.match(req).then((cached) => cached || Response.error()))
    );
    return;
  }

  // Assets inmutables con hash de Vite (`/assets/*`): Cache-First blindado contra HTML fallback
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached && !isHtmlResponse(cached)) return cached;
        return fetch(req)
          .then((res) => {
            if (res.ok && res.type === 'basic' && !isHtmlResponse(res)) {
              const clone = res.clone();
              caches.open(SHELL_CACHE).then((cache) => cache.put(req, clone)).catch(() => undefined);
            }
            return res;
          })
          .catch(() => Response.error());
      })
    );
    return;
  }

  // Íconos y branding sin hash: Stale-While-Revalidate blindado contra HTML fallback
  if (
    url.pathname.startsWith('/icons/') ||
    url.pathname === '/favicon.ico' ||
    url.pathname === '/codizulca-logo.png'
  ) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const networkPromise = fetch(req)
          .then((res) => {
            if (res.ok && res.type === 'basic' && !isHtmlResponse(res)) {
              const clone = res.clone();
              caches.open(SHELL_CACHE).then((cache) => cache.put(req, clone)).catch(() => undefined);
            }
            return res;
          })
          .catch(() => cached || Response.error());

        return cached && !isHtmlResponse(cached) ? cached : networkPromise;
      })
    );
  }
});

// Notificaciones Web Push (VAPID) de nuevas degustaciones FDV -> Trade Marketing
self.addEventListener('push', (event) => {
  let data = {
    title: 'CODIZULCA · Nueva Degustación FDV',
    body: 'Se recibió una nueva solicitud de degustación en Trade Marketing.',
    url: '/promotoras',
    tag: 'codizulca-degustacion-fdv',
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        data = {
          title: typeof parsed.title === 'string' && parsed.title ? parsed.title : data.title,
          body: typeof parsed.body === 'string' && parsed.body ? parsed.body : data.body,
          url: typeof parsed.url === 'string' && parsed.url.startsWith('/') ? parsed.url : data.url,
          tag: typeof parsed.tag === 'string' && parsed.tag ? parsed.tag : data.tag,
        };
      }
    } catch {
      const text = event.data.text();
      if (text) data.body = text.slice(0, 240);
    }
  }

  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: data.tag,
      renotify: true,
      data: { url: data.url },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl =
    (event.notification && event.notification.data && event.notification.data.url) || '/promotoras';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if ('focus' in client && client.url.startsWith(self.location.origin)) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
