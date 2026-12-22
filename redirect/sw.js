// The old TriCoach app installed a service worker here, which opens the app from a saved copy
// without asking the server, so the redirect never ran. Browsers re-check this file, so this
// replacement cleans out the saved copy, removes itself and reloads the page, which then
// gets the redirect to the new app.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.map((n) => caches.delete(n)));
      await self.registration.unregister();
      const windows = await self.clients.matchAll({ type: "window" });
      for (const w of windows) w.navigate(w.url);
    })(),
  );
});
// Never answer from a cache: every request goes to the network.
self.addEventListener("fetch", () => {});
