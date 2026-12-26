// Recollect's service worker: phone notifications only. No fetch handler and no caching: the site sits behind
// Cloudflare Access, and a cached page or a cached sign-in redirect would cause trouble.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

// {title, body, url, badge}: text only, from the Worker (push.ts)
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : "" }; }
  const shown = self.registration.showNotification(d.title || "Recollect", {
    body: d.body || "", icon: "/icon-192.png", badge: "/icon-192.png", tag: "recollect-activity", data: { url: d.url || "/#/activity" },
  });
  const badge = Number.isInteger(d.badge) && self.navigator.setAppBadge ? self.navigator.setAppBadge(d.badge).catch(() => {}) : null;
  e.waitUntil(Promise.all([shown, badge]));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "/#/activity", self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const w = wins.find((c) => new URL(c.url).origin === self.location.origin);
    if (!w) return self.clients.openWindow(url);
    await w.focus();
    if (w.url !== url && "navigate" in w) await w.navigate(url).catch(() => {});
  })());
});
