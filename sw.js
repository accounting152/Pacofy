// Guarda la app para que funcione sin internet.
const CACHE = "pacofy-v17";
const SHELL = ["./", "index.html", "styles.css", "app.js", "db.js", "tags.js", "manifest.webmanifest",
  "icons/icon-180.png", "icons/icon-192.png", "icons/icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// ---- Audio guardado en el iPhone, servido como un archivo normal (con "Range") ----
let last = null; // última canción leída, para no leerla entera en cada trozo

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("pacofy");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function readAudio(id, fresh) {
  if (!fresh && last && last.id === id) return last;
  const db = await openDb();
  try {
    const v = await new Promise((resolve, reject) => {
      const r = db.transaction("audio").objectStore("audio").get(id);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    if (!v) return null;
    const buf = v instanceof Blob ? await v.arrayBuffer() : v.buf;
    let type = (v.type || "").split(";")[0];
    if (!type || type === "application/octet-stream") type = "audio/mpeg";
    last = { id, buf, type };
    return last;
  } finally { db.close(); }
}

async function mediaResponse(req, id) {
  const rh = req.headers.get("range") || "";
  // Al empezar una canción (trozo desde el byte 0) se vuelve a leer, por si ha cambiado.
  const a = await readAudio(id, !rh || /bytes=0-/.test(rh)).catch(() => null);
  if (!a) return new Response("", { status: 404 });
  const size = a.buf.byteLength;
  const range = /bytes=(\d*)-(\d*)/.exec(rh);
  const headers = { "Content-Type": a.type, "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
  if (!range) return new Response(a.buf.slice(0), { status: 200, headers: { ...headers, "Content-Length": String(size) } });
  let start = range[1] === "" ? NaN : Number(range[1]);
  let end = range[2] === "" ? size - 1 : Math.min(Number(range[2]), size - 1);
  if (isNaN(start)) { start = Math.max(0, size - Number(range[2])); end = size - 1; }
  if (start >= size || start > end) return new Response("", { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  return new Response(a.buf.slice(start, end + 1), { status: 206, headers: {
    ...headers, "Content-Length": String(end - start + 1), "Content-Range": `bytes ${start}-${end}/${size}` } });
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  const m = url.origin === location.origin && /\/media\/([^/]+)$/.exec(url.pathname);
  if (m) { e.respondWith(mediaResponse(e.request, decodeURIComponent(m[1]))); return; }
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  // Red primero (para recibir mejoras), y si no hay red, la copia guardada.
  e.respondWith(
    fetch(e.request).then((r) => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match("index.html")))
  );
});
