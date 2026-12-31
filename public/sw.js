/* EgretBill lightweight PWA Service Worker (network-first navigation only; never caches /api/, mutations, private/token routes, or no-store/private responses) */
const CACHE_NAME = 'egretbill-shell-v2';

const PRIVATE_PATH_PREFIXES = [
  '/admin',
  '/dashboard',
  '/autopilot',
  '/tax-prep',
  '/expenses',
  '/time',
  '/workspaces',
  '/settings',
  '/invite',
  '/login',
  '/sign-up',
  '/sign-in',
  '/sso-callback',
];

function isPrivateOrTokenPath(pathname) {
  if (pathname.startsWith('/i/') || pathname.startsWith('/s/')) {
    return true;
  }
  return PRIVATE_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(prefix + '/')
  );
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CLEAR_CACHES') {
    const purge = caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k.startsWith('egretbill-')).map((k) => caches.delete(k))
        )
      )
      .catch(() => undefined);
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(purge);
    }
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  if (url.pathname.startsWith('/_next/webpack-hmr')) return;
  if (isPrivateOrTokenPath(url.pathname)) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const cacheControl = res.headers.get('cache-control') || '';
          const vary = (res.headers.get('vary') || '').toLowerCase();
          if (
            res.ok &&
            !/(?:no-store|private)/i.test(cacheControl) &&
            !res.headers.has('set-cookie') &&
            !vary.includes('cookie')
          ) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit || Response.error()))
    );
  }
});
