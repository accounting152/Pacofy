// Almacenamiento local en el iPhone (IndexedDB). Todo queda dentro de la app.
const DB_NAME = "pacofy";
const DB_VERSION = 1;
let dbPromise;

// En iPhone, Safari a veces pierde la conexión con la base de datos cuando la app
// pasa un rato en segundo plano. Entonces se vuelve a abrir sola.
function reset() { dbPromise = null; }

function open() {
  if (dbPromise) return dbPromise;
  const p = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("La base de datos no responde")), 5000);
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("songs")) db.createObjectStore("songs", { keyPath: "id" });
      if (!db.objectStoreNames.contains("audio")) db.createObjectStore("audio");
      if (!db.objectStoreNames.contains("covers")) db.createObjectStore("covers");
      if (!db.objectStoreNames.contains("playlists")) db.createObjectStore("playlists", { keyPath: "id" });
      if (!db.objectStoreNames.contains("settings")) db.createObjectStore("settings");
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      const db = req.result;
      db.onclose = reset;
      db.onversionchange = () => { db.close(); reset(); };
      resolve(db);
    };
    req.onerror = () => { clearTimeout(timer); reject(req.error); };
  });
  dbPromise = p;
  p.catch(() => { if (dbPromise === p) reset(); });
  return p;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(stores, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    try {
      result = fn(t);
    } catch (e) {
      try { t.abort(); } catch { /* ya cerrada */ }
      reject(e);
      return;
    }
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error("Transacción cancelada"));
  });
}

async function toStored(blob) {
  return { buf: await blob.arrayBuffer(), type: blob.type || "" };
}

const raw = {
  getAll: async (store) => wrap((await open()).transaction(store).objectStore(store).getAll()),
  has: async (store, key) => (await wrap((await open()).transaction(store).objectStore(store).count(key))) > 0,
  get: async (store, key) => wrap((await open()).transaction(store).objectStore(store).get(key)),
  put: (store, value, key) => tx([store], "readwrite", (t) => { t.objectStore(store).put(value, key); }),
  del: (store, key) => tx([store], "readwrite", (t) => { t.objectStore(store).delete(key); }),

  // Safari en iPhone a veces no deja guardar Blobs en IndexedDB, así que se guardan
  // como ArrayBuffer + tipo, y se vuelven a convertir en Blob al leer.
  addSong: async (song, audioBlob, coverBlob) => {
    const audio = await toStored(audioBlob);
    const cover = coverBlob ? await toStored(coverBlob) : null;
    return tx(["songs", "audio", "covers"], "readwrite", (t) => {
      t.objectStore("audio").put(audio, song.id);
      if (cover) t.objectStore("covers").put(cover, song.id);
      t.objectStore("songs").put(song);
    });
  },

  putAudio: async (id, blob) => {
    const v = await toStored(blob);
    return tx(["audio"], "readwrite", (t) => { t.objectStore("audio").put(v, id); });
  },

  getBlob: async (store, key) => {
    const v = await wrap((await open()).transaction(store).objectStore(store).get(key));
    if (!v) return null;
    if (v instanceof Blob) return v;
    return new Blob([v.buf], { type: v.type || "" });
  },

  deleteSong: (id) =>
    tx(["songs", "audio", "covers", "playlists"], "readwrite", (t) => {
      t.objectStore("songs").delete(id);
      t.objectStore("audio").delete(id);
      t.objectStore("covers").delete(id);
      const ps = t.objectStore("playlists");
      const req = ps.getAll();
      req.onsuccess = () => {
        for (const p of req.result) {
          if (p.songIds.includes(id)) {
            p.songIds = p.songIds.filter((s) => s !== id);
            ps.put(p);
          }
        }
      };
    }),

  clearAll: () =>
    tx(["songs", "audio", "covers", "playlists"], "readwrite", (t) => {
      for (const s of ["songs", "audio", "covers", "playlists"]) t.objectStore(s).clear();
    }),
};

// Si algo falla (conexión perdida), se reabre la base de datos y se intenta otra vez.
export const db = Object.fromEntries(Object.entries(raw).map(([name, fn]) => [name, async (...args) => {
  try { return await fn(...args); }
  catch (e) {
    console.warn("db", name, e);
    try { (await dbPromise)?.close(); } catch { /* ya cerrada */ }
    reset();
    return fn(...args);
  }
}]));

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && dbPromise) {
    // Comprueba que la conexión sigue viva al volver a la app.
    dbPromise.then((d) => { try { d.transaction("settings").abort(); } catch { reset(); } }).catch(reset);
  }
});
