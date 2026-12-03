// Almacenamiento local en el iPhone (IndexedDB). Todo queda dentro de la app.
const DB_NAME = "pacofy";
const DB_VERSION = 1;
let dbPromise;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("songs")) db.createObjectStore("songs", { keyPath: "id" });
      if (!db.objectStoreNames.contains("audio")) db.createObjectStore("audio");
      if (!db.objectStoreNames.contains("covers")) db.createObjectStore("covers");
      if (!db.objectStoreNames.contains("playlists")) db.createObjectStore("playlists", { keyPath: "id" });
      if (!db.objectStoreNames.contains("settings")) db.createObjectStore("settings");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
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

export const db = {
  getAll: async (store) => wrap((await open()).transaction(store).objectStore(store).getAll()),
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
