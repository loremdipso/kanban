// Service worker: offline app shell + push notifications.
//
// Not served from public/ -- vite.config.js's `service-worker` plugin emits
// this file into the build with the `CONFIG` declaration below replaced by the build's
// own manifest: { build, entry, precache: [paths relative to the scope] }.
// The dev server serves it with `null` there, which turns every caching path
// below off (Vite's dev assets are neither hashed nor stable, and caching them
// would fight HMR); push still works in dev.
//
// Because the manifest is inlined, every deploy changes this file's bytes,
// which is what makes the browser install the new worker -- there is no
// other update mechanism to keep in step.
//
// Strategy:
//   * install: precache every file in the build (index.html, the hashed
//     assets incl. sql-wasm and the dictionaries, icons, manifest) into a
//     cache named for the build. Hashed assets already in an older build's
//     cache are copied rather than re-downloaded.
//   * navigations: cache-first index.html. The app is a client-routed SPA and
//     the data lives in the local SQLite mirror, so the cached shell is all a
//     cold start needs -- which is what makes it open instantly and offline.
//   * precached assets: cache-first across *all* of this app's caches, so a
//     tab still running the previous build can lazily fetch its own
//     (previous-hash) dictionary/wasm after a newer worker has taken over.
//   * everything else (version.json, Supabase, the backend, other origins):
//     untouched, straight to the network.
//
// Staleness: a cache-first shell means opening the app boots the build that
// was cached, even if a newer one is deployed. appVersion.svelte.ts already
// notices that (version.json vs the baked-in build id) and shows the "new
// version" banner; its reload() waits for the new worker to finish
// installing first, so the reload actually lands on the new build.
//
// Served from the app's own directory, so its scope is that directory -- see
// lib/serviceWorker.ts.

const CONFIG = {"build":"2026-12-30T12:39:23.428Z","entry":"assets/index-BHu9GufB.js","precache":["assets/dictionary-DFnZbpCH.txt","assets/index-BHu9GufB.js","assets/index-Cl2-36ST.css","assets/sql-wasm-UFUCzYNW.wasm","assets/wordle_words-tcGC1Pgc.txt","favicon-192x192.png","favicon-512x512.png","favicon.png","favicon.svg","index.html","manifest.json"]};
const CACHE_PREFIX = "kanban-shell-";
const CACHE = CONFIG ? CACHE_PREFIX + CONFIG.build : null;
// The current build plus the one before it: an open tab on the previous build
// may still need its own lazily-loaded assets. Anything older is pruned.
const CACHES_KEPT = 2;

function scopeUrl(path) {
  return new URL(path, self.registration.scope).href;
}

const PRECACHED = new Set(CONFIG ? CONFIG.precache.map(scopeUrl) : []);

/** A navigation can't be answered with a response that was itself
 * redirected (Chrome rejects it), so strip that flag by re-wrapping. */
async function unredirect(response) {
  if (!response.redirected) return response;
  return new Response(await response.blob(), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function precache() {
  const cache = await caches.open(CACHE);
  await Promise.all(
    CONFIG.precache.map(async (path) => {
      const url = scopeUrl(path);
      if (await cache.match(url)) return;
      // Content-hashed: identical bytes under the same name, so an older
      // build's copy is as good as a download (saves ~1.7MB of dictionary
      // on most deploys).
      if (path.startsWith("assets/")) {
        const existing = await caches.match(url);
        if (existing) {
          await cache.put(url, existing);
          return;
        }
      }
      // cache: "reload" -- bypass the HTTP cache. GitHub Pages serves
      // index.html with a 10-minute max-age, and a stale one paired with
      // this build's assets would boot the wrong bundle.
      const response = await fetch(new Request(url, { cache: "reload" }));
      if (!response.ok) throw new Error(`precache ${path}: ${response.status}`);
      if (path === "index.html") {
        // Belt and braces against a CDN edge still holding the previous
        // index.html: if it doesn't load this build's entry script, fail
        // the install; the browser retries on the next update check.
        const text = await response.clone().text();
        if (CONFIG.entry && !text.includes(CONFIG.entry)) {
          throw new Error("precache: index.html is not from this build");
        }
      }
      await cache.put(url, await unredirect(response));
    }),
  );
}

async function pruneCaches() {
  const ours = (await caches.keys())
    .filter((name) => name.startsWith(CACHE_PREFIX))
    // Build ids are ISO timestamps, so lexical order is age order.
    .sort()
    .reverse();
  const keep = new Set([CACHE, ...ours.filter((n) => n <= CACHE).slice(0, CACHES_KEPT)]);
  await Promise.all(
    ours.filter((name) => !keep.has(name)).map((name) => caches.delete(name)),
  );
}

async function serveShell(request) {
  const index = scopeUrl("index.html");
  const cached =
    (await (await caches.open(CACHE)).match(index)) || (await caches.match(index));
  if (cached) return cached;
  // Cache evicted (storage pressure) or not populated yet: plain network.
  return fetch(request);
}

async function serveAsset(request) {
  const cached = await caches.match(request);
  return cached || fetch(request);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      if (CONFIG) await precache();
      // Take over straight away rather than waiting for every tab to close:
      // tabs on the previous build keep working because its cache survives
      // pruneCaches (CACHES_KEPT), and waiting would leave push silently
      // broken until every tab happened to close.
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      if (CONFIG) await pruneCaches();
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  if (!CONFIG) return;
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    // version.json etc. are never navigated to in practice; anything with a
    // file extension is left to the network so a direct link to an asset
    // still gets the asset rather than the app.
    if (/\.[a-z0-9]+$/i.test(url.pathname) && !url.pathname.endsWith("index.html")) {
      return;
    }
    event.respondWith(serveShell(request));
    return;
  }

  if (PRECACHED.has(url.origin + url.pathname)) {
    event.respondWith(serveAsset(request));
  }
});

self.addEventListener("push", (event) => {
  // A push with no readable payload still means *something* happened, so it
  // shows a generic notification rather than nothing -- some push services
  // send an empty wake-up, and silently dropping it looks like a bug.
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const title = payload.title || "Companionship Kanban";
  const body = payload.body || "";
  const url = payload.url || "/";

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: "favicon-192x192.png",
      badge: "favicon-192x192.png",
      // Collapses repeats: a second notification about the same task replaces
      // the first instead of stacking up a column of near-identical alerts.
      tag: url,
      renotify: true,
      data: { url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  // Paths in the payload are app-relative ("/task/123"), but the app is
  // served from a subdirectory ("/kanban/"). The leading slash has to be
  // stripped before resolving: new URL("/task/123", ".../kanban/") resolves
  // an absolute path against the *origin*, giving ".../task/123" and
  // dropping the subdirectory entirely -- so every notification click landed
  // outside the app.
  const path = (event.notification.data && event.notification.data.url) || "/";
  const target = new URL(String(path).replace(/^\/+/, ""), self.registration.scope)
    .href;

  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clients) => {
        // Prefer an existing tab -- opening a second copy of a local-first
        // app means a second SQLite mirror and a jarring reload, when the
        // open one can just navigate.
        for (const client of clients) {
          if (client.url.startsWith(self.registration.scope) && "focus" in client) {
            client.navigate(target);
            return client.focus();
          }
        }
        return self.clients.openWindow(target);
      }),
  );
});
