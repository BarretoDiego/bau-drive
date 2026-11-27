const SHELL_CACHE = "arquivoteca-shell-v4";
const SHELL = ["/", "/index.html", "/manifest.webmanifest", "/icon-192.png", "/apple-touch-icon.png"];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const response = await fetch("/index.html", { cache: "reload" });
    if (!response.ok) throw new Error("Shell unavailable");
    const html = await response.clone().text();
    const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
    await cache.addAll([...SHELL.filter((url) => url !== "/index.html"), ...assets]);
    await cache.put("/index.html", response);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    await Promise.all((await caches.keys())
      .filter((key) => key.startsWith("arquivoteca-shell-") && key !== SHELL_CACHE)
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/v1/") || url.pathname === "/healthz" || url.pathname.startsWith("/.well-known/")) return;
  if (request.mode === "navigate" || url.pathname.startsWith("/assets/") || SHELL.includes(url.pathname)) {
    event.respondWith(fetch(request).catch(async () => {
      const cache = await caches.open(SHELL_CACHE);
      const key = request.mode === "navigate" ? "/index.html" : url.pathname;
      return (await cache.match(key, { ignoreVary: true })) || Response.error();
    }));
  }
});
