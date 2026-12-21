const CACHE_NAME = "ctrl-kaoyan-desk:v3";
const ASSETS = [
  "./",
  "index.html",
  "manifest.json",
  "icon.svg",
  "css/app.css",
  "assets/bg-neu.jpg",
  "assets/bg-sia.jpg",
  "js/data.js",
  "js/db.js",
  "js/sync.js",
  "js/app.js",
  "lib/html2canvas.min.js",
  "lib/jspdf.umd.min.js"
].map(p => new URL(p, self.registration.scope).href);

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k.startsWith("ctrl-kaoyan-desk:") && k !== CACHE_NAME).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const req = event.request;
  const url = new URL(req.url);
  url.hash = "";
  if (req.method !== "GET" || !ASSETS.includes(url.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const res = await fetch(req);
      if (res.ok) await cache.put(url.href, res.clone()).catch(() => {});
      return res;
    } catch {
      return (await cache.match(url.href)) || Response.error();
    }
  })());
});
