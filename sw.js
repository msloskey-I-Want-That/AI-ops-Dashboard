// AI Ops service worker: push notifications only (no caching, so deploys are never stale).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { d = { title: 'AI Ops', body: event.data ? event.data.text() : '' }; }
  event.waitUntil(
    self.registration.showNotification(d.title || 'AI Ops', {
      body: d.body || '',
      icon: d.icon || 'icons/icon-192.png',
      badge: d.badge || 'icons/badge-96.png',
      tag: d.tag || 'ai-ops',
      renotify: true,
      data: { url: d.url || self.registration.scope },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || self.registration.scope;
  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const c of all) {
        if (c.url.startsWith(self.registration.scope)) {
          await c.focus();
          c.postMessage({ type: 'open-url', url });
          return;
        }
      }
      await self.clients.openWindow(url);
    })()
  );
});
