/**
 * Retired service worker (#502).
 *
 * Earlier versions registered a background-sync worker here. It was never wired to
 * the checkout and polled testnet only. Browsers keep an installed worker until it
 * is replaced, so this file stays to remove it: it unregisters itself, deletes the
 * IndexedDB cache it read, and does nothing else. The checkout's one recovery
 * system is in src/pendingSession.js.
 */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    try {
      indexedDB.deleteDatabase("orbit_checkout_cache");
    } catch {
      // ignore
    }
    await self.registration.unregister();
  })());
});
