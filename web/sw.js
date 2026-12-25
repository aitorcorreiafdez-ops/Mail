self.addEventListener("push", event => {
  let incoming;
  try { incoming = event.data.json()?.notification; } catch { return; }
  if (!incoming) return;
  const target = new URL(incoming.navigate || "/", self.location.origin);
  const navigate = target.origin === self.location.origin ? target.href : self.location.origin;
  const badge = /^\d{1,5}$/.test(incoming.app_badge || "") ? Number(incoming.app_badge) : undefined;
  const show = self.registration.showNotification(incoming.title, {
    body: incoming.body,
    lang: "es",
    icon: "/icon-192.png",
    tag: incoming.tag || "asistente-gmail",
    renotify: false,
    data: { navigate },
  });
  const update = badge === undefined ? null : self.navigator?.setAppBadge?.(badge);
  event.waitUntil(Promise.all([show, update?.catch(()=>{})]));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const target = new URL(event.notification.data?.navigate || "/", self.location.origin);
  if (target.origin !== self.location.origin) return;
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async clients => {
    for (const client of clients) {
      if (new URL(client.url).origin !== target.origin) continue;
      const tab = await client.navigate(target.href);
      if (tab) return tab.focus();
    }
    return self.clients.openWindow(target.href);
  }));
});
