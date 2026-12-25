import { db } from "./db.js";
import { readId3, guessFromFilename, getDuration, cleanYoutubeTitle } from "./tags.js";

// ---------- Estado ----------
const S = {
  songs: new Map(),
  playlists: [],
  coverUrls: new Map(),
  memBlobs: new Map(),
  memCovers: new Map(),
  tab: "library",
  stack: [], // navegación dentro de una pestaña
  libFilter: "songs",
  query: "",
  settings: { serverUrl: "", targetPlaylist: "" },
  jobs: [],
};
const P = { // reproductor
  queue: [],
  index: -1,
  shuffle: false,
  repeat: "off", // off | all | one
  currentUrl: null,
  original: [],
};

const $ = (s) => document.querySelector(s);
const audio = $("#audio");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const fmt = (sec) => { sec = Math.max(0, Math.floor(sec || 0)); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`; };
const fmtSize = (b) => b > 1e9 ? (b / 1e9).toFixed(2) + " GB" : b > 1e7 ? (b / 1e6).toFixed(0) + " MB" : (b / 1e6).toFixed(1) + " MB";
const byText = (a, b) => a.localeCompare(b, "es", { sensitivity: "base" });
const norm = (s) => (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

function toast(msg, ms = 2600) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), ms);
}

// ---------- Datos ----------
async function load() {
  const [songs, playlists, settings] = await Promise.all([
    db.getAll("songs"), db.getAll("playlists"), db.get("settings", "app"),
  ]);
  songs.forEach((s) => S.songs.set(s.id, s));
  S.playlists = playlists.sort((a, b) => a.createdAt - b.createdAt);
  if (settings) Object.assign(S.settings, settings);
  if (!S.settings.serverUrl && location.port === "8765") S.settings.serverUrl = location.origin;
  for (const s of songs) if (s.hasCover) loadCover(s.id);
}

async function loadCover(id) {
  if (S.coverUrls.has(id)) return S.coverUrls.get(id);
  const blob = S.memCovers.get(id) || await db.getBlob("covers", id).catch(() => null);
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  S.coverUrls.set(id, url);
  document.querySelectorAll(`[data-cover="${id}"]`).forEach((el) => setCover(el, id));
  return url;
}

function setCover(el, id) {
  const url = id && S.coverUrls.get(id);
  if (url) { el.style.backgroundImage = `url("${url}")`; el.classList.add("has-img"); }
  else { el.style.backgroundImage = ""; el.classList.remove("has-img"); }
}

const saveSettings = () => db.put("settings", { ...S.settings }, "app");
const savePlaylist = (p) => db.put("playlists", p);
const saveSong = (s) => (S.memBlobs.has(s.id) ? Promise.resolve() : db.put("songs", s));

function songList() { return [...S.songs.values()]; }

// Clave para detectar canciones repetidas: artista + título, sin tildes, mayúsculas ni adornos
function songKey(artist, title) {
  const t = norm(cleanYoutubeTitle(title || "")).replace(/\s*\((feat|ft)\.?[^)]*\)/g, "").replace(/[^a-z0-9ñ]+/g, " ").trim();
  const a = norm(artist || "").replace(/[^a-z0-9ñ]+/g, " ").trim();
  return t ? `${a}|${t}` : "";
}
function findDuplicate(artist, title, exceptId) {
  const k = songKey(artist, title);
  if (!k) return null;
  return songList().find((s) => s.id !== exceptId && songKey(s.artist, s.title) === k) || null;
}

// ---------- Importar ----------
const AUDIO_EXT = /\.(mp3|m4a|aac|wav|flac|ogg|opus|aiff?|caf|alac)$/i;
const VIDEO_EXT = /\.(mp4|mov|m4v|webm|mkv|3gp)$/i;

async function importFiles(files, playlistId) {
  files = [...files];
  if (!files.length) return;
  const existing = new Set(songList().map((s) => s.fileName + "|" + s.size));
  let added = 0, skipped = 0, failed = 0;
  let lastError = "";
  const newIds = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    toast(`Importando ${i + 1} de ${files.length}…`, 60000);
    const isVideo = (f.type || "").startsWith("video/") || VIDEO_EXT.test(f.name);
    const isAudio = (f.type || "").startsWith("audio/") || AUDIO_EXT.test(f.name);
    if (!isVideo && !isAudio) { failed++; lastError = `«${f.name}» no es un audio o vídeo que reconozca`; continue; }
    if (existing.has(f.name + "|" + f.size)) { skipped++; continue; }
    try {
      let tags = {};
      if (/\.mp3$/i.test(f.name) || f.type === "audio/mpeg") tags = await readId3(f).catch(() => ({}));
      const guess = guessFromFilename(f.name);
      const dupe = findDuplicate(tags.artist || guess.artist, tags.title || guess.title);
      if (dupe) { skipped++; continue; }
      const duration = await getDuration(f);
      const song = {
        id: uid(),
        title: tags.title || guess.title || f.name,
        artist: tags.artist || guess.artist || "",
        album: tags.album || "",
        genre: tags.genre || "",
        favorite: false,
        duration,
        size: f.size,
        fileName: f.name,
        mime: f.type || (isVideo ? "video/mp4" : "audio/mpeg"),
        isVideo,
        source: "archivos",
        hasCover: !!tags.cover,
        lyrics: tags.lyrics ? { synced: /^\[\d+:\d/m.test(tags.lyrics) ? tags.lyrics : "", plain: tags.lyrics, source: "mp3" } : null,
        addedAt: Date.now() + i,
        plays: 0,
      };
      const blob = new Blob([await f.arrayBuffer()], { type: song.mime });
      try {
        await db.addSong(song, blob, tags.cover || null);
      } catch (err) {
        if (err && err.name === "QuotaExceededError") throw err;
        // Si el almacenamiento falla, la canción se queda solo mientras la app esté abierta
        console.error(err);
        S.memBlobs.set(song.id, blob);
        if (tags.cover) S.memCovers.set(song.id, tags.cover);
        lastError = "No se pudo guardar en el iPhone (" + (err?.name || err) + "). Se escuchará solo mientras no cierres la app.";
      }
      S.songs.set(song.id, song);
      if (tags.cover) loadCover(song.id);
      newIds.push(song.id);
      added++;
    } catch (e) {
      console.error(e);
      failed++;
      lastError = `«${f.name}»: ${e?.name || ""} ${e?.message || e}`.trim();
      if (e && e.name === "QuotaExceededError") { toast("No queda espacio para más canciones."); break; }
    }
  }
  if (playlistId && newIds.length) await addToPlaylist(playlistId, newIds, true);
  let msg = `${added} añadida${added === 1 ? "" : "s"}`;
  if (skipped) msg += `, ${skipped} ya la${skipped === 1 ? "" : "s"} tenías (no se repite${skipped === 1 ? "" : "n"})`;
  if (failed) msg += `, ${failed} no se pudo`;
  if (lastError) msg += `\n${lastError}`;
  toast(msg, lastError ? 9000 : 3500);
  render();
  autoLyrics();
}

// ---------- Listas ----------
async function createPlaylist(name) {
  const p = { id: uid(), name: name.trim() || "Nueva lista", songIds: [], createdAt: Date.now() };
  S.playlists.push(p);
  await savePlaylist(p);
  return p;
}

async function addToPlaylist(pid, ids, quiet) {
  const p = S.playlists.find((x) => x.id === pid);
  if (!p) return;
  let n = 0;
  for (const id of ids) if (!p.songIds.includes(id)) { p.songIds.push(id); n++; }
  await savePlaylist(p);
  if (!quiet) toast(n ? `Añadida a «${p.name}»` : `Ya estaba en «${p.name}»`);
}

// ---------- Reproductor ----------
async function playList(ids, startIndex = 0) {
  ids = ids.filter((id) => S.songs.has(id));
  if (!ids.length) return;
  P.original = ids.slice();
  P.shuffle = false;
  P.queue = ids;
  P.index = Math.min(Math.max(0, startIndex), ids.length - 1);
  await loadCurrent(true);
}

function shuffleInPlace(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

function current() { return S.songs.get(P.queue[P.index]); }

// Pone la canción en el reproductor. En iPhone suena mejor si el audio se sirve
// como un archivo normal (a través de la app sin conexión) que como "blob".
// Tipo real del audio mirando sus primeros bytes (el iPhone no reproduce un audio sin tipo correcto).
async function playableBlob(song) {
  const blob = S.memBlobs.get(song.id) || await db.getBlob("audio", song.id).catch(() => null);
  if (!blob) return null;
  if (/^(audio|video)\//.test(blob.type) && blob.type !== "audio/x-unknown") return blob;
  const h = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const str = String.fromCharCode(...h);
  let type = "audio/mpeg";
  if (str.slice(4, 8) === "ftyp") type = song.isVideo ? "video/mp4" : "audio/mp4";
  else if (str.startsWith("RIFF")) type = "audio/wav";
  else if (str.startsWith("fLaC")) type = "audio/flac";
  else if (str.startsWith("OggS")) type = "audio/ogg";
  return new Blob([blob], { type });
}

// La canción se carga entera en memoria (blob). Así sigue sonando con la pantalla bloqueada,
// sin depender de la parte de la app que funciona sin conexión, que el iPhone duerme en segundo plano.
async function makeUrl(song) {
  const blob = await playableBlob(song);
  if (!blob) { toast("No encuentro el audio de esta canción. Prueba «Restaurar desde el PC»."); return null; }
  if (blob.size < 2000) { toast("El audio de esta canción está vacío. Prueba «Restaurar desde el PC»."); return null; }
  return URL.createObjectURL(blob);
}

function useUrl(url, mode) {
  const oldUrl = P.currentUrl;
  P.currentUrl = mode === "blob" ? url : null;
  audio.src = url;
  P.srcMode = mode;
  audio.load();
  if (oldUrl && oldUrl !== url) setTimeout(() => URL.revokeObjectURL(oldUrl), 10000);
}

async function setSource(song, useSw) {
  if (useSw && navigator.serviceWorker?.controller) {
    useUrl(`media/${encodeURIComponent(song.id)}?t=${Date.now()}`, "sw");
    return true;
  }
  const url = await makeUrl(song);
  if (!url) return false;
  if (current()?.id !== song.id) { URL.revokeObjectURL(url); return false; }
  useUrl(url, "blob");
  return true;
}

// Deja preparada la siguiente canción para que el cambio sea instantáneo (también bloqueado).
function nextId() {
  if (!P.queue.length) return null;
  if (P.repeat === "one") return null;
  if (P.index < P.queue.length - 1) return P.queue[P.index + 1];
  return P.repeat === "all" ? P.queue[0] : null;
}

async function preloadNext() {
  const id = nextId();
  if (!id || P.pre?.id === id) return;
  const song = S.songs.get(id);
  if (!song) return;
  const blob = await playableBlob(song).catch(() => null);
  if (!blob || nextId() !== id) return;
  if (P.pre) URL.revokeObjectURL(P.pre.url);
  P.pre = { id, url: URL.createObjectURL(blob) };
}

async function loadCurrent(autoplay) {
  const song = current();
  if (!song) return;
  P.errRetry = null;
  P.advancing = false;
  if (P.pre && P.pre.id === song.id) {
    const url = P.pre.url; P.pre = null;
    useUrl(url, "blob"); // sin esperas: importante con la pantalla bloqueada
    if (autoplay) safePlay(song.id);
  } else {
    if (P.pre) { URL.revokeObjectURL(P.pre.url); P.pre = null; }
    if (!(await setSource(song, false))) return;
    if (autoplay) safePlay(song.id);
  }
  setTimeout(preloadNext, 3000);
  song.plays = (song.plays || 0) + 1;
  song.lastPlayed = Date.now();
  saveSong(song);
  updatePlayerUI();
  updateMediaSession();
  if ($("#player").classList.contains("show-lyrics")) showLyrics();
  updateCar();
  if (!song.duration) audio.addEventListener("loadedmetadata", () => {
    if (isFinite(audio.duration)) { song.duration = Math.round(audio.duration); saveSong(song); }
  }, { once: true });
}

// Intenta reproducir. Si el iPhone se queda "atascado" (0:00), prueba la otra forma
// de cargar el audio, y si aun así no va, avisa.
async function retrySource(id, t) {
  const song = current();
  if (!song || song.id !== id) return false;
  const useSw = P.srcMode === "blob";
  if (!(await setSource(song, useSw))) return false;
  if (t) audio.addEventListener("loadedmetadata", () => { try { audio.currentTime = t; } catch { /* nada */ } }, { once: true });
  return true;
}

async function safePlay(id, retried = false) {
  P.userPaused = false; P.interrupted = false;
  stopResume();
  try {
    await audio.play();
  } catch (e) {
    console.warn(e);
    if (e.name === "NotAllowedError") { toast("Toca ▶ para empezar a escuchar"); updatePlayerUI(); return; }
    if (!retried && await retrySource(id, 0)) return safePlay(id, true);
    toast(`No suena (${e.name || e.message}). Cierra Pacofy del todo y ábrelo otra vez.`, 6000);
    return;
  }
  const start = audio.currentTime;
  setTimeout(async () => {
    if (current()?.id !== id || audio.paused || audio.currentTime > start + 0.5) return;
    if (!retried && await retrySource(id, audio.currentTime)) safePlay(id, true);
    else toast(`La canción no arranca (${P.srcMode} ${audio.readyState}/${audio.networkState}). Cierra Pacofy del todo y ábrelo otra vez.`, 6000);
  }, 4000);
}

function next(auto = false) {
  if (!P.queue.length) return;
  if (auto && P.repeat === "one") { audio.currentTime = 0; audio.play(); return; }
  if (P.index < P.queue.length - 1) P.index++;
  else if (P.repeat === "all" || !auto) P.index = 0;
  else { userPause(); updatePlayerUI(); return; }
  loadCurrent(true);
}

function prev() {
  if (audio.currentTime > 3 || P.index === 0) { audio.currentTime = 0; return; }
  P.index--;
  loadCurrent(true);
}

function togglePlay() {
  if (!current()) {
    const all = sortedSongs(songList());
    if (all.length) playList(all.map((s) => s.id), 0);
    return;
  }
  audio.paused ? safePlay(current().id) : userPause();
}

function toggleShuffle() {
  if (!P.queue.length) { P.shuffle = !P.shuffle; updatePlayerUI(); return; }
  const cur = P.queue[P.index];
  P.shuffle = !P.shuffle;
  if (P.shuffle) {
    P.original = P.queue.slice();
    const rest = P.queue.filter((id, i) => i !== P.index);
    P.queue = [cur, ...shuffleInPlace(rest)];
    P.index = 0;
  } else {
    P.queue = P.original.length ? P.original.slice() : P.queue;
    P.index = Math.max(0, P.queue.indexOf(cur));
  }
  updatePlayerUI();
}

function cycleRepeat() {
  P.repeat = P.repeat === "off" ? "all" : P.repeat === "all" ? "one" : "off";
  updatePlayerUI();
  toast(P.repeat === "off" ? "Repetir desactivado" : P.repeat === "all" ? "Repetir lista" : "Repetir canción", 1500);
}

function playNext(id) {
  if (!current()) return playList([id], 0);
  P.queue.splice(P.index + 1, 0, id);
  toast("Sonará a continuación");
}

function addToQueue(id) {
  if (!current()) return playList([id], 0);
  P.queue.push(id);
  toast("Añadida a la cola");
}

function updatePlayerUI() {
  const song = current();
  $("#mini").classList.toggle("hidden", !song);
  const playing = !audio.paused;
  $("#mini-play").textContent = playing ? "⏸" : "▶";
  $("#btn-play").textContent = playing ? "⏸" : "▶";
  $("#btn-shuffle").classList.toggle("on", P.shuffle);
  $("#btn-repeat").classList.toggle("on", P.repeat !== "off");
  $("#btn-repeat").textContent = P.repeat === "one" ? "↻¹" : "↻";
  if (!song) return;
  $("#mini-title").textContent = song.title;
  $("#mini-artist").textContent = song.artist || "Artista desconocido";
  $("#player-title").textContent = song.title;
  $("#player-artist").textContent = song.artist || "Artista desconocido";
  $("#player-fav").textContent = song.favorite ? "♥" : "♡";
  $("#player-fav").classList.toggle("on", !!song.favorite);
  for (const el of [$("#mini-cover"), $("#player-cover")]) { el.dataset.cover = song.id; setCover(el, song.id); }
  document.querySelectorAll(".row[data-id]").forEach((r) => r.classList.toggle("playing", r.dataset.id === song.id));
}

function updateProgress() {
  const d = audio.duration || current()?.duration || 0;
  const t = audio.currentTime || 0;
  $("#mini-bar").style.width = d ? `${(t / d) * 100}%` : "0";
  if (!seeking) $("#seek").value = d ? Math.round((t / d) * 1000) : 0;
  $("#t-cur").textContent = fmt(t);
  $("#t-dur").textContent = fmt(d);
}
let seeking = false;

async function updateMediaSession() {
  if (!("mediaSession" in navigator)) return;
  const song = current();
  if (!song) return;
  const artwork = [];
  const url = await loadCover(song.id);
  if (url) artwork.push({ src: url, sizes: "512x512", type: "image/jpeg" });
  else artwork.push({ src: "icons/icon-512.png", sizes: "512x512", type: "image/png" });
  navigator.mediaSession.metadata = new MediaMetadata({
    title: song.title, artist: song.artist || "", album: song.album || "Pacofy", artwork,
  });
}

// ---------- Registro del reproductor (para encontrar fallos en el iPhone) ----------
const PLOG_KEY = "pacofy-registro";
function plog(what) {
  try {
    const t = new Date();
    const line = `${t.toLocaleTimeString("es-ES")} ${what} [${P.srcMode || "-"} t=${(audio.currentTime || 0).toFixed(1)} ${document.visibilityState}${navigator.audioSession ? " ses=" + navigator.audioSession.state : ""}]`;
    const arr = JSON.parse(localStorage.getItem(PLOG_KEY) || "[]");
    arr.push(line);
    localStorage.setItem(PLOG_KEY, JSON.stringify(arr.slice(-150)));
  } catch { /* nada */ }
}
for (const ev of ["play", "playing", "pause", "ended", "stalled", "waiting", "error", "emptied", "abort"]) {
  audio.addEventListener(ev, () => plog(ev + (ev === "error" && audio.error ? " " + audio.error.code : "") + (ev === "pause" ? (P.userPaused ? " (tú)" : " (iPhone)") : "")));
}
document.addEventListener("visibilitychange", () => plog("pantalla " + document.visibilityState));
window.addEventListener("pagehide", () => plog("app en segundo plano"));
window.addEventListener("pageshow", () => plog("app vuelve"));
try { navigator.audioSession?.addEventListener?.("statechange", () => plog("sesión de audio " + navigator.audioSession.state)); } catch { /* nada */ }

// ---------- Llamadas y otras interrupciones ----------
// Si la música se para sin que tú la pares (una llamada, Siri...), Pacofy NO intenta
// ponerla mientras dura la llamada. Solo la vuelve a poner cuando el iPhone avisa de que
// la interrupción ha terminado (navigator.audioSession, iOS 17 o posterior).
function userPause() { P.userPaused = true; P.interrupted = false; stopResume(); audio.pause(); }

function stopResume() { clearInterval(P.resumeTimer); P.resumeTimer = null; }

const AS = navigator.audioSession;
function sessionInterrupted() { try { return AS?.state === "interrupted"; } catch { return false; } }

function checkResume() {
  if (!P.interrupted || P.userPaused || !audio.paused || !current()) { stopResume(); return; }
  if (sessionInterrupted()) { P.sawInterruption = true; return; } // la llamada sigue
  if (!P.sawInterruption) return; // no sabemos si ha terminado: mejor no sonar encima
  if (Date.now() > P.resumeUntil) { stopResume(); P.interrupted = false; return; }
  stopResume();
  setTimeout(() => {
    if (!P.interrupted || P.userPaused || sessionInterrupted()) { if (P.interrupted) startWatch(); return; }
    P.interrupted = false; P.sawInterruption = false;
    audio.play().then(() => { setupMediaSession(); updateMediaSession(); }).catch(() => { P.interrupted = true; startWatch(); });
  }, 1500); // un momento de margen al colgar
}

function startWatch() {
  if (!AS || P.resumeTimer) return;
  P.resumeTimer = setInterval(checkResume, 1000);
}

audio.addEventListener("pause", () => {
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
  if (P.userPaused || audio.ended || P.advancing || !current()) return;
  P.interrupted = true;
  P.sawInterruption = sessionInterrupted();
  P.resumeUntil = Date.now() + 60 * 60 * 1000;
  startWatch();
});
audio.addEventListener("playing", () => {
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
  P.interrupted = false; stopResume();
});
try {
  AS?.addEventListener?.("statechange", () => {
    if (sessionInterrupted()) { P.sawInterruption = true; startWatch(); }
    else checkResume();
  });
} catch { /* no disponible */ }

function setupMediaSession() {
  if (!("mediaSession" in navigator)) return;
  const ms = navigator.mediaSession;
  const h = (a, fn) => { try { ms.setActionHandler(a, (e) => { plog("botón " + a); fn(e); }); } catch { /* no soportado */ } };
  h("play", () => { const s = current(); s ? safePlay(s.id) : audio.play(); });
  h("pause", () => userPause());
  h("previoustrack", prev);
  h("nexttrack", () => next());
  h("seekto", (e) => { if (e.seekTime != null) audio.currentTime = e.seekTime; });
}


// ---------- Letras ----------
const L = { lines: [], songId: null, active: -1, loading: false, userScroll: 0 };

function parseLrc(text) {
  const out = [];
  for (const raw of (text || "").split(/\n/)) {
    const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:[.:]\d+)?)\]/g)];
    if (!stamps.length) continue;
    const words = raw.replace(/\[[^\]]*\]/g, "").trim();
    for (const m of stamps) out.push({ t: Number(m[1]) * 60 + Number(m[2].replace(":", ".")), text: words });
  }
  return out.sort((a, b) => a.t - b.t);
}

async function fetchLyrics(song, useAudio = true) {
  const q = (o) => Object.entries(o).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  const title = song.title, artist = song.artist || "";
  const dur = Math.round(song.duration || (useAudio ? audio.duration : 0) || 0);
  let hit = null;
  try {
    const r = await fetch(`https://lrclib.net/api/get?${q({ artist_name: artist, track_name: title, duration: dur || "" })}`);
    if (r.ok) hit = await r.json();
  } catch { /* sin conexión */ }
  if (!hit || !(hit.syncedLyrics || hit.plainLyrics)) {
    const r = await fetch(`https://lrclib.net/api/search?${q({ track_name: title, artist_name: artist })}`);
    if (!r.ok) throw new Error("red");
    let list = (await r.json()).filter((x) => x.syncedLyrics || x.plainLyrics);
    if (!list.length && artist) {
      const r2 = await fetch(`https://lrclib.net/api/search?${q({ q: `${artist} ${title}` })}`);
      if (r2.ok) list = (await r2.json()).filter((x) => x.syncedLyrics || x.plainLyrics);
    }
    list.sort((a, b) => (!a.syncedLyrics - !b.syncedLyrics) || (dur ? Math.abs(a.duration - dur) - Math.abs(b.duration - dur) : 0));
    hit = list[0] || null;
  }
  return hit ? { synced: hit.syncedLyrics || "", plain: hit.plainLyrics || "", source: "LRCLIB" } : { synced: "", plain: "", source: "none" };
}

async function showLyrics(force = false) {
  const box = $("#lyrics");
  const song = current();
  if (!song) return;
  L.songId = song.id; L.active = -1;
  // Busca si no hay letra, si se pide otra, o si la del mp3 no está sincronizada (una vez)
  const want = !song.lyrics || force || (!song.lyrics.synced && !song.lyrics.checkedAt);
  if (want && !L.loading) {
    if (!song.lyrics || force) {
      box.className = "lyrics plain";
      box.innerHTML = `<div class="lmsg">Buscando la letra…</div>`;
    }
    L.loading = true;
    try {
      const found = await fetchLyrics(song);
      if (!song.lyrics || force || found.synced) song.lyrics = { ...found, checkedAt: Date.now() };
      else song.lyrics.checkedAt = Date.now();
      await saveSong(song);
    } catch {
      L.loading = false;
      if (!song.lyrics) {
        box.innerHTML = `<div class="lmsg">Sin conexión. La letra se busca por internet la primera vez; luego queda guardada.</div>`;
        return;
      }
    }
    L.loading = false;
    if (current()?.id !== song.id) return showLyrics();
  }
  const ly = song.lyrics || {};
  L.lines = parseLrc(ly.synced);
  if (L.lines.length) {
    box.className = "lyrics";
    box.innerHTML = L.lines.map((l, i) => `<p class="ln" data-li="${i}">${esc(l.text || "♪")}</p>`).join("") +
      `<div class="lsrc">Letra: ${esc(ly.source || "")} · <a href="#" data-lyr="again" style="color:inherit">buscar otra</a></div>`;
    syncLyrics(true);
  } else if (ly.plain) {
    box.className = "lyrics plain";
    box.innerHTML = ly.plain.split("\n").map((t) => `<p class="ln">${esc(t) || "&nbsp;"}</p>`).join("") +
      `<div class="lsrc">Letra sin sincronizar (${esc(ly.source || "")}) · <a href="#" data-lyr="again" style="color:inherit">buscar otra</a></div>`;
  } else {
    box.className = "lyrics plain";
    box.innerHTML = `<div class="lmsg">No he encontrado la letra de «${esc(song.title)}»${song.artist ? ` de ${esc(song.artist)}` : ""}.<br><br>
      Si el título o el artista no están bien escritos, corrígelos con <b>Editar</b> y vuelve a intentarlo.</div>
      <button class="btn secondary" data-lyr="again">Buscar otra vez</button>`;
  }
}

// Busca en segundo plano la letra de las canciones que aún no la tienen
let lyricsWorker = false;
async function autoLyrics() {
  if (lyricsWorker) return;
  lyricsWorker = true;
  try {
    while (navigator.onLine !== false) {
      const song = songList().find((s) => !S.memBlobs.has(s.id) && !s.isVideo &&
        (!s.lyrics || (!s.lyrics.synced && !s.lyrics.checkedAt)));
      if (!song) break;
      try {
        const found = await fetchLyrics(song, false);
        if (!song.lyrics || found.synced) song.lyrics = { ...found, checkedAt: Date.now() };
        else song.lyrics.checkedAt = Date.now();
        await saveSong(song);
      } catch {
        break; // sin conexión: se reintenta la próxima vez
      }
      await new Promise((r) => setTimeout(r, 1200));
    }
  } finally {
    lyricsWorker = false;
  }
}

function syncLyrics(jump = false) {
  if (!L.lines.length || L.songId !== current()?.id || !$("#player").classList.contains("show-lyrics")) return;
  const t = audio.currentTime + 0.25;
  let i = -1;
  for (let k = 0; k < L.lines.length; k++) { if (L.lines[k].t <= t) i = k; else break; }
  if (i === L.active && !jump) return;
  L.active = i;
  const box = $("#lyrics");
  box.querySelectorAll(".ln").forEach((el, k) => { el.classList.toggle("on", k === i); el.classList.toggle("past", k < i); });
  const el = box.querySelector(`[data-li="${Math.max(0, i)}"]`);
  if (el && Date.now() - L.userScroll > 3000) box.scrollTo({ top: el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2, behavior: jump ? "auto" : "smooth" });
}

// ---------- Modo coche ----------
const CAR = { lines: [], songId: null, idx: -2, wake: null };
function carOpen() { return !$("#car").classList.contains("hidden"); }

async function openCar() {
  $("#car").classList.remove("hidden");
  $("#car").setAttribute("aria-hidden", "false");
  CAR.songId = null;
  updateCar(true);
  try { CAR.wake = await navigator.wakeLock?.request("screen"); } catch { /* no disponible */ }
}
function closeCar() {
  $("#car").classList.add("hidden");
  $("#car").setAttribute("aria-hidden", "true");
  try { CAR.wake?.release(); } catch { /* nada */ }
  CAR.wake = null;
}
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState === "visible" && carOpen() && !CAR.wake) {
    try { CAR.wake = await navigator.wakeLock?.request("screen"); } catch { /* nada */ }
  }
});

async function updateCar(force = false) {
  if (!carOpen()) return;
  const song = current();
  $("#car-play").textContent = audio.paused ? "▶" : "⏸";
  if (!song) { $("#car-title").textContent = "Elige una canción"; $("#car-artist").textContent = ""; return; }
  const d = audio.duration || song.duration || 0;
  $("#car-bar").style.width = d ? `${(audio.currentTime / d) * 100}%` : "0";
  if (CAR.songId !== song.id || force) {
    CAR.songId = song.id; CAR.idx = -2;
    $("#car-title").textContent = song.title;
    $("#car-artist").textContent = song.artist || "";
    CAR.lines = parseLrc(song.lyrics?.synced);
    if (!song.lyrics && navigator.onLine !== false) {
      $("#car-line").innerHTML = `<span class="none">Buscando la letra…</span>`; $("#car-next").textContent = "";
      try {
        song.lyrics = { ...(await fetchLyrics(song)), checkedAt: Date.now() };
        await saveSong(song);
        if (current()?.id === song.id) { CAR.lines = parseLrc(song.lyrics.synced); }
      } catch { /* sin conexión */ }
    }
    if (!CAR.lines.length) {
      $("#car-line").innerHTML = `<span class="none">${song.lyrics?.plain ? "Letra sin sincronizar" : "Sin letra"}</span>`;
      $("#car-next").textContent = "";
    }
  }
  if (!CAR.lines.length) return;
  const t = audio.currentTime + 0.25;
  let i = -1;
  for (let k = 0; k < CAR.lines.length; k++) { if (CAR.lines[k].t <= t) i = k; else break; }
  if (i === CAR.idx) return;
  CAR.idx = i;
  $("#car-line").textContent = i >= 0 ? (CAR.lines[i].text || "♪") : "♪";
  $("#car-next").textContent = CAR.lines[i + 1]?.text || "";
}

function toggleLyrics() {
  const pl = $("#player");
  const on = !pl.classList.contains("show-lyrics");
  pl.classList.toggle("show-lyrics", on);
  $("#lyrics").classList.toggle("hidden", !on);
  if (on) showLyrics();
}

// ---------- Vistas ----------
function sortedSongs(list) {
  return list.sort((a, b) => byText(a.title, b.title));
}

function filterSongs(list, q) {
  if (!q) return list;
  const n = norm(q);
  return list.filter((s) => norm(`${s.title} ${s.artist} ${s.album} ${s.genre}`).includes(n));
}

function songRow(s, opts = {}) {
  const sub = [s.isVideo ? "🎬" : "", opts.plays && s.plays ? `${s.plays} ${s.plays === 1 ? "vez" : "veces"}` : "", s.artist || "Artista desconocido", s.duration ? fmt(s.duration) : ""].filter(Boolean).join(" · ");
  return `<li class="row${current()?.id === s.id ? " playing" : ""}" data-id="${s.id}" data-action="play" data-ctx="${opts.ctx || ""}" data-i="${opts.i ?? ""}">
    ${opts.handle ? `<button class="handle" data-action="move-up" data-i="${opts.i}" aria-label="Subir">↑</button>` : ""}
    <div class="cover small" data-cover="${s.id}"></div>
    <div class="text"><div class="t">${esc(s.title)}</div><div class="s">${esc(sub)}</div></div>
    <button class="icon-btn heart${s.favorite ? " on" : ""}" data-action="fav" data-id="${s.id}" aria-label="Favorita">${s.favorite ? "♥" : "♡"}</button>
    <button class="icon-btn more" data-action="song-menu" data-id="${s.id}" data-pl="${opts.pl || ""}" data-i="${opts.i ?? ""}" aria-label="Opciones">⋯</button>
  </li>`;
}

function groupBy(list, key) {
  const m = new Map();
  for (const s of list) {
    const k = (s[key] || "").trim() || (key === "artist" ? "Artista desconocido" : key === "album" ? "Sin álbum" : "Sin género");
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(s);
  }
  return [...m.entries()].sort((a, b) => byText(a[0], b[0]));
}

let ctxLists = {}; // listas de ids por contexto para reproducir

function renderLibrary() {
  const all = songList();
  if (!all.length) {
    return `<div class="empty">${S.settings.user ? `Hola, ${esc(S.settings.user)}. ` : ""}Todavía no tienes canciones.<br><br>
      ${S.settings.code ? `<button class="btn" data-action="go-add">Añadir canciones</button>`
        : `<button class="btn" data-action="paste-invite">Pegar mi invitación</button>
      <p class="hint" style="margin-top:14px">Copia la invitación que te ha mandado Paco y pulsa el botón.</p>`}</div>`;
  }
  const chips = [["songs", "Canciones"], ["artists", "Artistas"], ["albums", "Álbumes"], ["genres", "Géneros"], ["favs", "Favoritas"], ["recent", "Recientes"]]
    .map(([k, l]) => `<button class="pill${S.libFilter === k ? " active" : ""}" data-action="lib-filter" data-k="${k}">${l}</button>`).join("");
  let body = "";
  const list = filterSongs(all, S.query);
  const f = S.libFilter;
  if (f === "songs" || f === "favs" || f === "recent" || S.query) {
    let items = list;
    if (f === "favs" && !S.query) items = items.filter((s) => s.favorite);
    if (f === "recent" && !S.query) items = items.sort((a, b) => b.addedAt - a.addedAt).slice(0, 100);
    else sortedSongs(items);
    ctxLists.lib = items.map((s) => s.id);
    body = `<div style="display:flex;gap:8px;margin-bottom:6px">
        <button class="pill" data-action="play-ctx" data-ctx="lib">▶ Reproducir</button>
        <button class="pill" data-action="shuffle-ctx" data-ctx="lib">🔀 Aleatorio</button>
        <span class="hint" style="margin-left:auto;align-self:center">${items.length} canciones</span></div>
      <ul class="list">${items.map((s, i) => songRow(s, { ctx: "lib", i })).join("") || `<div class="empty">Nada por aquí.</div>`}</ul>`;
  } else {
    const key = f === "artists" ? "artist" : f === "albums" ? "album" : "genre";
    const groups = groupBy(list, key);
    body = `<ul class="list">${groups.map(([name, songs]) => `
      <li class="row" data-action="open-group" data-key="${key}" data-name="${esc(name)}">
        <div class="cover small" data-cover="${songs.find((s) => s.hasCover)?.id || ""}"></div>
        <div class="text"><div class="t">${esc(name)}</div><div class="s">${songs.length} ${songs.length === 1 ? "canción" : "canciones"}</div></div>
        <span class="more">›</span></li>`).join("")}</ul>`;
  }
  return `<input class="search" type="search" placeholder="Buscar canción, artista, álbum…" value="${esc(S.query)}" id="lib-search">
    <div class="chips">${chips}</div>${body}`;
}

function renderGroup(key, name) {
  const items = sortedSongs(songList().filter((s) => {
    const v = (s[key] || "").trim();
    return v === name || (!v && ["Artista desconocido", "Sin álbum", "Sin género"].includes(name));
  }));
  ctxLists.group = items.map((s) => s.id);
  return `<div style="display:flex;gap:8px;margin-bottom:6px">
      <button class="pill" data-action="play-ctx" data-ctx="group">▶ Reproducir</button>
      <button class="pill" data-action="shuffle-ctx" data-ctx="group">🔀 Aleatorio</button>
      <button class="pill" data-action="group-to-list">＋ A una lista</button></div>
    <ul class="list">${items.map((s, i) => songRow(s, { ctx: "group", i })).join("")}</ul>`;
}

function renderPlaylists() {
  const favCount = songList().filter((s) => s.favorite).length;
  const tiles = S.playlists.map((p) => {
    const first = p.songIds.find((id) => S.songs.get(id)?.hasCover);
    return `<button class="tile" data-action="open-playlist" data-id="${p.id}">
      <div class="cover" data-cover="${first || ""}"></div>
      <div class="t">${esc(p.name)}</div><div class="s">${p.songIds.length} canciones</div></button>`;
  }).join("");
  return `<button class="btn" data-action="new-playlist">＋ Nueva lista</button>
    <div class="section-title">Tus listas</div>
    <div class="grid">
      <button class="tile" data-action="open-favs"><div class="cover auto" style="background:linear-gradient(135deg,#450af5,#c4efd9)">♥</div>
        <div class="t">Favoritas</div><div class="s">${favCount} canciones</div></button>
      <button class="tile" data-action="open-smart" data-kind="top"><div class="cover auto" style="background:linear-gradient(135deg,#e13300,#f9a03f)">🔥</div>
        <div class="t">Más escuchadas</div><div class="s">Automática</div></button>
      <button class="tile" data-action="open-smart" data-kind="recent"><div class="cover auto" style="background:linear-gradient(135deg,#0d72ea,#7ad7f0)">🆕</div>
        <div class="t">Añadidas recientemente</div><div class="s">Automática</div></button>
      ${tiles}
    </div>
    ${S.playlists.length ? "" : `<p class="hint" style="margin-top:16px">Crea una lista y añade canciones desde el botón ⋯ de cada canción.</p>`}`;
}

function renderPlaylist(id) {
  const p = S.playlists.find((x) => x.id === id);
  if (!p) return `<div class="empty">Esta lista ya no existe.</div>`;
  const items = p.songIds.map((sid) => S.songs.get(sid)).filter(Boolean);
  ctxLists.pl = items.map((s) => s.id);
  const total = items.reduce((a, s) => a + (s.duration || 0), 0);
  return `<p class="hint">${items.length} canciones · ${Math.round(total / 60)} min</p>
    <div style="display:flex;gap:8px;margin-bottom:6px;flex-wrap:wrap">
      <button class="pill" data-action="play-ctx" data-ctx="pl">▶ Reproducir</button>
      <button class="pill" data-action="shuffle-ctx" data-ctx="pl">🔀 Aleatorio</button>
      <button class="pill" data-action="add-songs-to" data-id="${p.id}">＋ Añadir canciones</button>
    </div>
    <ul class="list">${items.map((s, i) => songRow(s, { ctx: "pl", i, pl: p.id, handle: S.reorder })).join("") ||
      `<div class="empty">Lista vacía. Pulsa «Añadir canciones».</div>`}</ul>`;
}

function renderSmart(kind) {
  let items;
  if (kind === "top") items = songList().filter((s) => s.plays > 0).sort((a, b) => b.plays - a.plays || (b.lastPlayed || 0) - (a.lastPlayed || 0)).slice(0, 50);
  else items = songList().sort((a, b) => b.addedAt - a.addedAt).slice(0, 50);
  ctxLists.smart = items.map((s) => s.id);
  return `<p class="hint">${kind === "top" ? "Tus 50 canciones más escuchadas. Se actualiza sola." : "Las 50 últimas canciones que has añadido."}</p>
    <div style="display:flex;gap:8px;margin-bottom:6px">
      <button class="pill" data-action="play-ctx" data-ctx="smart">▶ Reproducir</button>
      <button class="pill" data-action="shuffle-ctx" data-ctx="smart">⇄ Aleatorio</button></div>
    <ul class="list">${items.map((s, i) => songRow(s, { ctx: "smart", i, plays: kind === "top" })).join("") ||
      `<div class="empty">${kind === "top" ? "Escucha algunas canciones y aparecerán aquí." : "Todavía no hay canciones."}</div>`}</ul>`;
}

function renderFavs() {
  const items = sortedSongs(songList().filter((s) => s.favorite));
  ctxLists.favs = items.map((s) => s.id);
  return `<div style="display:flex;gap:8px;margin-bottom:6px">
      <button class="pill" data-action="play-ctx" data-ctx="favs">▶ Reproducir</button>
      <button class="pill" data-action="shuffle-ctx" data-ctx="favs">🔀 Aleatorio</button></div>
    <ul class="list">${items.map((s, i) => songRow(s, { ctx: "favs", i })).join("") ||
      `<div class="empty">Marca canciones con ♡ para verlas aquí.</div>`}</ul>`;
}

function playlistOptions(selected) {
  return `<option value="">— Ninguna (solo biblioteca) —</option>` +
    S.playlists.map((p) => `<option value="${p.id}"${p.id === selected ? " selected" : ""}>${esc(p.name)}</option>`).join("") +
    `<option value="__new">＋ Crear lista nueva…</option>`;
}

function renderAdd() {
  setTimeout(checkConvert, 0);
  return `
  <div class="card">
    <h3>▶️ Desde YouTube</h3>
    <p>Pega enlaces de YouTube o escribe nombres de canciones, <b>una por línea</b> (por ejemplo: <i>Rosalía - Despechá</i>). Se buscan, se convierten a mp3 y se guardan aquí. Puedes poner todas las que quieras.</p>
    <div style="position:relative">
      <textarea id="yt-input" placeholder="https://youtu.be/...&#10;Estopa - La raja de tu falda&#10;Melendi - Caminando por la vida" style="padding-right:56px;min-height:160px"></textarea>
      <button class="icon-btn mic" data-action="mic" data-target="yt-input" aria-label="Dictar" style="position:absolute;right:4px;top:4px">🎤</button>
    </div>
    <p class="hint">Pulsa 🎤 y di el nombre de la canción, o sube fotos o capturas con la lista de canciones y Pacofy las lee.</p>
    <button class="btn secondary" data-action="ocr-photos">📷 Leer canciones de fotos</button>
    <input type="file" id="ocr-input" accept="image/*" multiple hidden>
    <p class="hint" id="ocr-info"></p>
    <label class="field">Añadir a la lista
      <select id="yt-target">${playlistOptions(S.settings.targetPlaylist)}</select></label>
    <button class="btn ${S.convertOk === false ? "bad" : S.convertOk ? "ok" : ""}" id="yt-go" data-action="yt-go" ${S.convertOk === false ? "disabled" : ""}>${S.convertOk === false ? "Contacta con Paco" : "Buscar y convertir"}</button>
    <div id="jobs">${renderJobs()}</div>
  </div>`;
}

// Comprueba si el PC puede convertir canciones: botón verde si sí, rojo si no.
async function checkConvert() {
  const base = serverBase();
  let ok = false;
  if (base) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 6000);
      const r = await srv(base + "/api/status", { cache: "no-store", signal: ctl.signal });
      clearTimeout(t);
      const d = await r.json();
      ok = r.ok && !!d.ffmpeg && (!d.users || (!!d.user && d.active));
    } catch { ok = false; }
  }
  S.convertOk = ok;
  const btn = $("#yt-go");
  if (!btn) return;
  btn.classList.toggle("ok", ok);
  btn.classList.toggle("bad", !ok);
  btn.disabled = !ok;
  btn.textContent = ok ? "Buscar y convertir" : "Contacta con Paco";
}
setInterval(() => { if (S.tab === "add" && document.visibilityState === "visible") checkConvert(); }, 15000);
document.addEventListener("visibilitychange", () => { if (S.tab === "add" && document.visibilityState === "visible") checkConvert(); });

// ---------- Leer canciones de fotos ----------
let ocrWorker = null;
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = src; el.onload = resolve; el.onerror = () => reject(new Error("No se pudo cargar el lector"));
    document.head.appendChild(el);
  });
}

function cleanOcrLines(text) {
  const out = [];
  for (let l of text.split(/\n+/)) {
    l = l.replace(/[|•·●▶►✓✔♥❤…]+/g, " ").replace(/^\s*\d{1,3}[.)\-]?\s+/, "").replace(/\s+\d{1,2}:\d{2}\s*$/, "")
      .replace(/\s{2,}/g, " ").trim();
    if (l.length < 3 || !/[a-záéíóúñü]{2}/i.test(l)) continue;
    if (/^\d{1,2}:\d{2}$/.test(l)) continue;
    if (!out.some((x) => x.toLowerCase() === l.toLowerCase())) out.push(l);
  }
  return out;
}

async function ocrPhotos(files) {
  const info = $("#ocr-info");
  const say = (m) => { if (info) info.textContent = m; };
  try {
    if (!ocrWorker) {
      say("Preparando el lector de fotos (la primera vez tarda un poco)…");
      const base = new URL("ocr/", location.href).href;
      if (!window.Tesseract) await loadScript(base + "tesseract.min.js");
      ocrWorker = await window.Tesseract.createWorker(["spa", "eng"], 1, {
        workerPath: base + "worker.min.js", corePath: base, langPath: base, gzip: true,
      });
    }
    const found = [];
    let i = 0;
    for (const f of files) {
      i++;
      say(`Leyendo foto ${i} de ${files.length}…`);
      const { data } = await ocrWorker.recognize(f);
      found.push(...cleanOcrLines(data.text || ""));
    }
    const ta = $("#yt-input");
    if (!found.length) { say("No he encontrado texto en las fotos. Prueba con una foto más nítida."); return; }
    if (ta) ta.value = (ta.value.trim() ? ta.value.trim() + "\n" : "") + found.join("\n");
    say(`He leído ${found.length} líneas. Revisa la lista, borra lo que no sea una canción y pulsa «Buscar y convertir».`);
  } catch (e) {
    console.warn(e);
    say("No he podido leer las fotos. Comprueba que tienes internet e inténtalo otra vez.");
  }
}

const JOB_WAITING = ["en_cola", "descargando", "convirtiendo"];
const isDone = (j) => ["listo", "repetida"].includes(j.status);
const canRetry = (j) => j.status === "error" && !!j.id; // sin id: el enlace no era de YouTube

// ---------- Plan B: buscar la canción en webs de música gratis y legal ----------
const PLAN_B = [
  ["Jamendo", (q) => `https://www.jamendo.com/search/tracks?q=${encodeURIComponent(q)}`],
  ["Free Music Archive", (q) => `https://freemusicarchive.org/search?quicksearch=${encodeURIComponent(q)}`],
  ["Internet Archive", (q) => `https://archive.org/search.php?query=${encodeURIComponent(`(${q}) AND mediatype:audio`)}`],
];
const hasPlanB = (j) => canRetry(j) && !j.saveFailed && !/^https?:/i.test(j.input);
// "43. Mark Ronson feat. Bruno Mars – Uptown Funk (2014)" → artista y canción, sin adornos
function splitSong(input) {
  const t = input.replace(/^\s*\d{1,3}[.)]\s+/, "").replace(/[([][^)\]]*[)\]]/g, " ").trim();
  const m = t.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  return m ? { artist: m[1].replace(/\s+(feat|ft|featuring)\b.*$/i, "").trim(), title: m[2].trim() } : { artist: "", title: t };
}

function planBSheet(j) {
  const { artist, title } = splitSong(j.input);
  const q = `${artist} ${title}`.replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/g, " ").trim();
  sheet(`<h2>Plan B: ${esc(title)}</h2>
    <p class="hint">Busca la canción en estas webs gratuitas y legales. Casi nunca tienen los éxitos originales, así que escúchala antes: puede ser una versión.</p>
    ${PLAN_B.map(([name, url]) => `<a class="btn secondary" target="_blank" rel="noopener" href="${esc(url(q))}">Buscar en ${name}</a>`).join("")}
    <p class="hint">Si la encuentras, descárgala en el iPhone, vuelve aquí y elige el archivo.</p>
    <button class="btn" data-action="plan-b-import" data-id="${esc(j.id)}">Añadir el archivo descargado</button>
    <button class="btn secondary" data-action="close-sheet">Cerrar</button>`);
}

function renderJobs() {
  if (!S.jobs.length) return "";
  const left = S.jobs.filter((j) => JOB_WAITING.includes(j.status)).length;
  const failed = S.jobs.filter(canRetry).length;
  const blocked = S.jobs.filter((j) => j.status === "error" && j.blocked).length;
  const notice = blocked && !left
    ? `<div class="notice"><b>YouTube ha frenado las descargas</b>
        <p>Pacofy ha parado para no empeorarlo. ${blocked === 1 ? "Queda 1 canción pendiente" : `Quedan ${blocked} canciones pendientes`}. Tus canciones están bien: espera unas horas y pulsa «Reintentar».</p></div>`
    : left ? `<p class="hint">${left === 1 ? "Queda 1 canción" : `Quedan ${left} canciones`}. Van de una en una y con pausas para que YouTube no las frene. Si sales de Pacofy, el PC sigue; vuelve a abrirla para guardarlas en el iPhone.</p>` : "";
  const retry = failed && !left
    ? `<button class="btn" data-action="retry-jobs">${failed === 1 ? "Reintentar la que falló" : `Reintentar las ${failed} que fallaron`}</button>` : "";
  return `<div class="section-title" style="font-size:15px">Conversiones</div>${notice}${retry}` + S.jobs.map((j) => {
    const waiting = j.status === "error" && j.blocked;
    const label = { en_cola: "En cola", descargando: j.alternative ? `Ese vídeo no se puede descargar. Probando otro (${j.alternative} de ${j.alternatives})…` : "Descargando…", convirtiendo: "Convirtiendo a mp3…", guardando: j.saveTry > 1 ? `Se cortó la conexión. Guardando otra vez (${j.saveTry} de ${SAVE_WAITS.length + 1})…` : "Guardando en el iPhone…", listo: "✓ Añadida", repetida: "Ya la tenías: no la he repetido", error: waiting ? "Pendiente: YouTube la ha frenado" : "Error: " + (j.error || "") }[j.status] || j.status;
    return `<div class="job${j.status === "error" && !waiting ? " error" : ""}"><div class="text">
      <div class="t">${esc(["listo", "repetida"].includes(j.status) ? `${j.artist ? j.artist + " - " : ""}${j.title}` : j.input)}</div>
      <div class="s">${esc(label)}</div>
      ${!["listo", "error", "repetida"].includes(j.status) ? `<div class="bar"><div style="width:${j.progress || 3}%"></div></div>` : ""}
      </div>${hasPlanB(j) ? `<button class="pill" data-action="plan-b" data-id="${esc(j.id)}">Plan B</button>` : ""}</div>`;
  }).join("") + (S.jobs.some(isDone) ? `<button class="pill" style="margin-top:8px" data-action="clear-jobs">Limpiar terminadas</button>`
    : S.jobs.some((j) => j.status === "error") ? `<button class="pill" style="margin-top:8px" data-action="clear-failed">Quitar las que fallaron</button>` : "");
}

function renderSettings() {
  return `
  <div class="card">
    <h3>👤 ${S.settings.user ? esc(S.settings.user) : "Tu usuario"}</h3>
    <p id="server-status" class="hint"></p>
    <button class="btn secondary" data-action="paste-invite">Pegar invitación</button>
    <details style="margin-top:10px"><summary class="hint">Datos de conexión</summary>
      <label class="field">Dirección del PC
        <input id="server-url" type="url" placeholder="https://..." value="${esc(S.settings.serverUrl)}" autocapitalize="off" autocorrect="off"></label>
      <label class="field">Usuario
        <input id="user-name" value="${esc(S.settings.user || "")}" autocapitalize="words" autocorrect="off"></label>
      <label class="field">Código
        <input id="user-code" value="${esc(S.settings.code || "")}" autocapitalize="characters" autocorrect="off"></label>
      <button class="btn" data-action="save-server">Guardar y probar</button>
    </details>
  </div>
  <div id="admin-card"></div>
  <div class="card">
    <h3>📦 Espacio</h3>
    <p id="storage-info">Calculando…</p>
    <p class="hint">Las canciones se guardan dentro de Pacofy, en el iPhone. Funcionan sin internet.</p>
  </div>
  <div class="card">
    <h3>💾 Copia de seguridad en el PC</h3>
    <p>Guarda en tu PC todas las canciones, carátulas, letras y listas. Si borras la app o cambias de iPhone, las recuperas con «Restaurar».</p>
    <p class="hint" id="backup-info">${S.settings.lastBackup ? `Última copia: ${new Date(S.settings.lastBackup).toLocaleString("es-ES", { dateStyle: "medium", timeStyle: "short" })}` : "Todavía no has hecho ninguna copia."}</p>
    <button class="btn" data-action="backup" ${S.settings.serverUrl ? "" : "disabled"}>Guardar copia en el PC</button>
    <button class="btn secondary" data-action="restore" ${S.settings.serverUrl ? "" : "disabled"}>Restaurar desde el PC</button>
    <p class="hint" style="margin-top:10px">Solo se envían las canciones nuevas, así que las siguientes copias son rápidas. Deja Pacofy abierta mientras se hace.</p>
  </div>
  <div class="card">
    <h3>🔊 Igualar el volumen</h3>
    <p>Hace que todas las canciones suenen igual de fuerte. Se hace en tu PC. Las de YouTube ya vienen igualadas, y los vídeos se quedan solo en audio (ocupan menos).</p>
    <p class="hint" id="norm-info">${(() => { const n = songList().filter((x) => !x.normalized).length; return n ? `${n} canciones sin igualar.` : "Todas las canciones están igualadas ✓"; })()}</p>
    <button class="btn secondary" data-action="normalize" ${S.settings.serverUrl ? "" : "disabled"}>Igualar volumen ahora</button>
  </div>
  <div class="card">
    <h3>🔧 Registro del reproductor</h3>
    <p class="hint">Si la música se para sola, pulsa aquí y pégale el texto a Paco.</p>
    <button class="btn secondary" data-action="copy-log">Copiar registro</button>
  </div>
  <div class="card">
    <button class="btn danger" data-action="wipe">Borrar todo</button>
  </div>
  <p class="hint" style="text-align:center">Pacofy 2.6</p>`;
}

async function fillStorage() {
  const el = $("#storage-info");
  if (!el) return;
  const songs = songList();
  const used = songs.reduce((a, s) => a + (s.size || 0), 0);
  let txt = `${songs.length} canciones · ${fmtSize(used)}`;
  try {
    const est = await navigator.storage?.estimate?.();
    if (est?.quota) txt += ` · Libre para Pacofy: ~${fmtSize(Math.max(0, est.quota - est.usage))}`;
    const persisted = await navigator.storage?.persisted?.();
    if (persisted === false) txt += "<br><span class='hint'>Consejo: instala Pacofy en la pantalla de inicio para que iOS no borre nada.</span>";
  } catch { /* nada */ }
  el.innerHTML = txt;
}

function render() {
  const top = S.stack[S.stack.length - 1];
  let title, html, action = false;
  if (top?.type === "group") { title = top.name; html = renderGroup(top.key, top.name); }
  else if (top?.type === "playlist") {
    const p = S.playlists.find((x) => x.id === top.id);
    title = p?.name || "Lista"; html = renderPlaylist(top.id); action = true;
  }
  else if (top?.type === "favs") { title = "Favoritas ♥"; html = renderFavs(); }
  else if (top?.type === "smart") { title = top.kind === "top" ? "Más escuchadas" : "Añadidas recientemente"; html = renderSmart(top.kind); }
  else if (S.tab === "library") { title = "Biblioteca"; html = renderLibrary(); }
  else if (S.tab === "playlists") { title = "Listas"; html = renderPlaylists(); }
  else if (S.tab === "add") { title = "Añadir"; html = renderAdd(); }
  else { title = "Ajustes"; html = renderSettings(); }
  $("#view-title").textContent = title;
  $("#btn-back").classList.toggle("hidden", !S.stack.length);
  $("#btn-header-action").classList.toggle("hidden", !action);
  $("#view").innerHTML = html;
  document.querySelectorAll("#view [data-cover]").forEach((el) => setCover(el, el.dataset.cover));
  const search = $("#lib-search");
  if (search) {
    search.addEventListener("input", () => {
      S.query = search.value;
      const pos = search.selectionStart;
      render();
      const s2 = $("#lib-search"); s2.focus(); s2.setSelectionRange(pos, pos);
    });
  }
  if (S.tab === "settings" && !top) { fillStorage(); testServer(); }
}

function go(tab) {
  S.tab = tab; S.stack = []; S.reorder = false;
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  render(); window.scrollTo(0, 0);
}
function push(v) { S.stack.push(v); S.reorder = false; render(); window.scrollTo(0, 0); }

// ---------- Hojas (menús) ----------
function sheet(html) {
  $("#sheet").innerHTML = html;
  $("#sheet").classList.remove("hidden");
  $("#sheet-backdrop").classList.remove("hidden");
}
function closeSheet() {
  $("#sheet").classList.add("hidden");
  $("#sheet").innerHTML = "";
  $("#sheet-backdrop").classList.add("hidden");
}

function songMenu(id, plId, i) {
  const s = S.songs.get(id);
  if (!s) return;
  sheet(`<h2>${esc(s.title)}</h2><p class="hint">${esc(s.artist || "Artista desconocido")}</p>
    <button class="opt" data-action="m-next" data-id="${id}">Sonar a continuación</button>
    <button class="opt" data-action="m-queue" data-id="${id}">Añadir a la cola</button>
    <button class="opt" data-action="m-addlist" data-id="${id}">Listas (marcar en cuáles está)…</button>
    <button class="opt" data-action="m-fav" data-id="${id}">${s.favorite ? "Quitar de favoritas" : "Añadir a favoritas ♥"}</button>
    <button class="opt" data-action="m-edit" data-id="${id}">Editar (título, artista, género…)</button>
    ${s.artist ? `<button class="opt" data-action="m-artist" data-id="${id}">Ver artista</button>` : ""}
    ${plId ? `<button class="opt danger" data-action="m-remove-pl" data-pl="${plId}" data-i="${i}">Quitar de esta lista</button>` : ""}
    <button class="opt danger" data-action="m-delete" data-id="${id}">Borrar del iPhone</button>`);
}

function listsSheet(id) {
  const s = S.songs.get(id);
  if (!s) return;
  sheet(`<h2>Listas</h2><p class="hint">${esc(s.title)}${s.artist ? " · " + esc(s.artist) : ""}</p>
    <ul class="list" id="song-lists">${S.playlists.map((p) => `<li class="row">
      <label style="display:flex;gap:12px;align-items:center;width:100%">
        <input type="checkbox" data-song="${id}" data-pl="${p.id}" ${p.songIds.includes(id) ? "checked" : ""} style="width:24px;height:24px;flex:none">
        <div class="text"><div class="t">${esc(p.name)}</div><div class="s">${p.songIds.length} ${p.songIds.length === 1 ? "canción" : "canciones"}</div></div></label></li>`).join("") ||
      `<p class="hint">Todavía no tienes listas.</p>`}</ul>
    <button class="btn secondary" data-action="lists-new" data-id="${id}">＋ Nueva lista con esta canción</button>
    <button class="btn" data-action="close-sheet">Hecho</button>`);
}

function pickPlaylistSheet(ids) {
  sheet(`<h2>Añadir a lista</h2>
    <button class="opt" data-action="pick-new" data-ids="${ids.join(",")}">＋ Nueva lista…</button>
    ${S.playlists.map((p) => `<button class="opt" data-action="pick-pl" data-pl="${p.id}" data-ids="${ids.join(",")}">${esc(p.name)} <span class="hint">(${p.songIds.length})</span></button>`).join("")}`);
}

function editSheet(id) {
  const s = S.songs.get(id);
  const genres = [...new Set(songList().map((x) => x.genre).filter(Boolean))].sort(byText);
  const artists = [...new Set(songList().map((x) => x.artist).filter(Boolean))].sort(byText);
  sheet(`<h2>Editar canción</h2>
    <label class="field">Título<input id="e-title" value="${esc(s.title)}"></label>
    <label class="field">Artista<input id="e-artist" value="${esc(s.artist)}" list="dl-artists"></label>
    <label class="field">Álbum<input id="e-album" value="${esc(s.album)}"></label>
    <label class="field">Género<input id="e-genre" value="${esc(s.genre)}" list="dl-genres" placeholder="Pop, Rock, Flamenco…"></label>
    <datalist id="dl-genres">${genres.map((g) => `<option value="${esc(g)}">`).join("")}</datalist>
    <datalist id="dl-artists">${artists.map((g) => `<option value="${esc(g)}">`).join("")}</datalist>
    <button class="btn" data-action="e-save" data-id="${id}">Guardar</button>
    <button class="btn secondary" data-action="close-sheet">Cancelar</button>`);
}

function addSongsSheet(plId) {
  const p = S.playlists.find((x) => x.id === plId);
  const items = sortedSongs(songList());
  sheet(`<h2>Añadir a «${esc(p.name)}»</h2>
    <input class="search" type="search" id="pick-search" placeholder="Buscar…">
    <ul class="list" id="pick-list">${items.map((s) => `<li class="row" data-search="${esc(norm(s.title + " " + s.artist))}">
      <label style="display:flex;gap:12px;align-items:center;width:100%">
        <input type="checkbox" value="${s.id}" ${p.songIds.includes(s.id) ? "checked disabled" : ""} style="width:22px;height:22px">
        <div class="text"><div class="t">${esc(s.title)}</div><div class="s">${esc(s.artist)}</div></div></label></li>`).join("")}</ul>
    <button class="btn" data-action="pick-save" data-pl="${plId}">Añadir seleccionadas</button>`);
  $("#pick-search").addEventListener("input", (e) => {
    const n = norm(e.target.value);
    document.querySelectorAll("#pick-list li").forEach((li) => li.classList.toggle("hidden", !li.dataset.search.includes(n)));
  });
}

function playlistMenu(id) {
  const p = S.playlists.find((x) => x.id === id);
  sheet(`<h2>${esc(p.name)}</h2>
    <button class="opt" data-action="pl-rename" data-id="${id}">Cambiar nombre</button>
    <button class="opt" data-action="pl-reorder" data-id="${id}">${S.reorder ? "Terminar de ordenar" : "Ordenar canciones"}</button>
    <button class="opt" data-action="pl-sort" data-id="${id}">Ordenar por artista</button>
    <button class="opt danger" data-action="pl-delete" data-id="${id}">Borrar lista</button>`);
}

function queueSheet() {
  const items = P.queue.map((id, i) => ({ s: S.songs.get(id), i })).filter((x) => x.s && x.i >= P.index);
  sheet(`<h2>Cola</h2><ul class="list">${items.map(({ s, i }) => `<li class="row${i === P.index ? " playing" : ""}" data-action="q-jump" data-i="${i}">
    <div class="text"><div class="t">${esc(s.title)}</div><div class="s">${esc(s.artist)}</div></div></li>`).join("")}</ul>`);
}

async function ask(title, value = "") {
  return new Promise((resolve) => {
    sheet(`<h2>${esc(title)}</h2><input id="ask-input" value="${esc(value)}">
      <button class="btn" id="ask-ok">Aceptar</button><button class="btn secondary" id="ask-cancel">Cancelar</button>`);
    const inp = $("#ask-input");
    setTimeout(() => inp.focus(), 50);
    $("#ask-ok").onclick = () => { closeSheet(); resolve(inp.value.trim()); };
    $("#ask-cancel").onclick = () => { closeSheet(); resolve(null); };
    inp.onkeydown = (e) => { if (e.key === "Enter") $("#ask-ok").click(); };
  });
}

async function confirmSheet(title, okLabel) {
  return new Promise((resolve) => {
    sheet(`<h2>${esc(title)}</h2><button class="btn danger" id="c-ok">${esc(okLabel)}</button><button class="btn secondary" id="c-no">Cancelar</button>`);
    $("#c-ok").onclick = () => { closeSheet(); resolve(true); };
    $("#c-no").onclick = () => { closeSheet(); resolve(false); };
  });
}

async function resolveTarget(selectEl) {
  let v = selectEl?.value || "";
  if (v === "__new") {
    const name = await ask("Nombre de la nueva lista");
    if (!name) return null;
    v = (await createPlaylist(name)).id;
  }
  S.settings.targetPlaylist = v;
  saveSettings();
  return v;
}

// ---------- YouTube (vía PC) ----------
function serverBase() { return (S.settings.serverUrl || "").replace(/\/+$/, ""); }

// Todas las peticiones al PC llevan el usuario y su código.
function srv(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (S.settings.user) headers["X-Pacofy-User"] = encodeURIComponent(S.settings.user);
  if (S.settings.code) headers["X-Pacofy-Code"] = S.settings.code;
  return fetch(url, { ...opts, headers });
}

// ---------- Invitaciones ----------
function b64url(str) { return btoa(unescape(encodeURIComponent(str))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function unb64url(s) { return decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/")))); }
function makeInvite(u) { return "pacofy:" + b64url(JSON.stringify({ s: serverBase(), u: u.name, c: u.code })); }
function parseInvite(text) {
  const m = /pacofy:([A-Za-z0-9_-]{10,})/.exec(text || "");
  if (!m) return null;
  try { const d = JSON.parse(unb64url(m[1])); return d.s && d.u && d.c ? d : null; } catch { return null; }
}

async function applyInvite(text) {
  const d = parseInvite(text);
  if (!d) { toast("Eso no parece una invitación de Pacofy. Copia el mensaje entero de Paco.", 4000); return false; }
  Object.assign(S.settings, { serverUrl: d.s, user: d.u, code: d.c });
  await saveSettings();
  closeSheet();
  toast(`¡Hola, ${d.u}! Ya estás conectado.`, 3500);
  render();
  return true;
}

async function pasteInvite() {
  try {
    const t = await navigator.clipboard.readText();
    if (t && parseInvite(t)) return applyInvite(t);
  } catch { /* el iPhone no dejó leer el portapapeles */ }
  sheet(`<h2>Pegar invitación</h2>
    <p class="hint">Mantén pulsado en el recuadro, toca <b>Pegar</b> y luego <b>Usar invitación</b>.</p>
    <textarea id="invite-text" style="min-height:120px"></textarea>
    <button class="btn" data-action="use-invite">Usar invitación</button>
    <button class="btn secondary" data-action="close-sheet">Cancelar</button>`);
}

function inviteText(u) {
  const app = new URL("./", location.href).href;
  return `Hola ${u.name}, para usar Pacofy:
1. Abre este enlace en Safari: ${app}
2. Toca el botón Compartir y luego «Añadir a pantalla de inicio». Abre Pacofy desde el icono nuevo.
3. Copia este mensaje entero y en Pacofy toca «Pegar mi invitación».

${makeInvite(u)}`;
}

// ---------- Panel de Paco (administrador) ----------
let adminUsers = [];
async function loadAdmin() {
  const el = $("#admin-card");
  if (!el || !S.isAdmin) { if (el) el.innerHTML = ""; return; }
  try {
    const r = await srv(serverBase() + "/api/admin/users", { cache: "no-store" });
    if (!r.ok) throw new Error(r.status);
    adminUsers = (await r.json()).users;
  } catch { el.innerHTML = ""; return; }
  renderAdminCard();
}

function renderAdminCard() {
  const el = $("#admin-card");
  if (!el) return;
  const when = (t) => t ? new Date(t * 1000).toLocaleString("es-ES", { dateStyle: "short", timeStyle: "short" }) : "nunca";
  el.innerHTML = `<div class="card">
    <h3>👥 Usuarios (solo tú lo ves)</h3>
    <ul class="list">${adminUsers.map((u) => `<li class="row"><div class="text">
      <div class="t">${esc(u.name)}${u.admin ? " · administrador" : ""}${u.active ? "" : " · <span style='color:var(--danger)'>desactivado</span>"}</div>
      <div class="s">${u.conversions} convertidas · copia: ${u.backup_songs} canciones · última vez: ${when(u.last_seen)}</div>
      ${u.admin ? "" : `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">
        <button class="pill" data-action="admin-invite" data-name="${esc(u.name)}">Invitación</button>
        <button class="pill" data-action="admin-toggle" data-name="${esc(u.name)}">${u.active ? "Desactivar" : "Activar"}</button>
        <button class="pill" data-action="admin-code" data-name="${esc(u.name)}">Nuevo código</button></div>`}
      </div></li>`).join("")}</ul>
    <label class="field">Nuevo usuario <input id="admin-new" placeholder="Nombre (por ejemplo Adriana)" autocapitalize="words"></label>
    <button class="btn" data-action="admin-add">Crear usuario</button>
  </div>`;
}

async function adminPost(path, body) {
  try {
    const r = await srv(serverBase() + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const d = await r.json();
    if (!r.ok) { toast(d.error || "No se pudo", 3500); return false; }
    adminUsers = d.users; renderAdminCard(); return true;
  } catch { toast("No puedo conectar con el PC", 3000); return false; }
}

function showInvite(name) {
  const u = adminUsers.find((x) => x.name === name);
  if (!u) return;
  const text = inviteText(u);
  S.inviteToSend = text;
  sheet(`<h2>Invitación para ${esc(u.name)}</h2>
    <p class="hint">Mándale este mensaje (por WhatsApp, por ejemplo). Es personal: no lo compartas con nadie más.</p>
    <textarea readonly style="min-height:200px;font-size:13px">${esc(text)}</textarea>
    ${navigator.share ? `<button class="btn" data-action="invite-share">Enviar…</button>` : ""}
    <button class="btn secondary" data-action="invite-copy">Copiar</button>
    <button class="btn secondary" data-action="close-sheet">Cerrar</button>`);
}

async function startYoutube(fromLines, force = false) {
  let lines = fromLines || ($("#yt-input").value || "").split(/\n+/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return toast("Escribe al menos un enlace o una canción");
  if (!force) {
    const dups = lines.map((l) => {
      const m = l.match(/^(.+?)\s+[-–—]\s+(.+)$/);
      return m && !/^https?:/i.test(l) ? { line: l, song: findDuplicate(m[1], m[2]) } : null;
    }).filter((x) => x && x.song);
    if (dups.length) {
      S.pendingLines = lines;
      sheet(`<h2>Ya tienes ${dups.length === 1 ? "esta canción" : "estas canciones"}</h2>
        <ul class="list">${dups.map((d) => `<li class="row"><div class="text"><div class="t">${esc(d.song.title)}</div>
          <div class="s">${esc(d.song.artist)}</div></div></li>`).join("")}</ul>
        ${lines.length > dups.length ? `<button class="btn" data-action="yt-skip-dups">Convertir solo las nuevas (${lines.length - dups.length})</button>` : ""}
        <button class="btn secondary" data-action="yt-force">Convertir todas igualmente</button>
        <button class="btn secondary" data-action="close-sheet">Cancelar</button>`);
      S.pendingDups = new Set(dups.map((d) => d.line));
      return;
    }
  }
  const target = await resolveTarget($("#yt-target"));
  if (target === null) return;
  // Se envían por tandas, así no hay límite de canciones.
  for (let i = 0; i < lines.length; i += 100) {
    let res;
    try {
      const r = await srv(serverBase() + "/api/jobs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: lines.slice(i, i + 100) }),
      });
      res = await r.json();
      if (!r.ok) throw new Error(res.error || r.status);
    } catch (e) {
      checkConvert();
      if (!i) return toast("No se pueden bajar canciones ahora. Contacta con Paco.", 4000);
      toast("Se cortó la conexión con el PC a mitad. Contacta con Paco.", 4000);
      break;
    }
    for (const j of res.jobs) S.jobs.unshift({ ...j, target, input: j.input, force });
  }
  if (!fromLines) $("#yt-input").value = "";
  render();
  persistJobs();
  pollJobs();
}

// Vuelve a pedir solo las canciones que fallaron.
let retrying = false;
async function retryJobs() {
  if (retrying) return;
  retrying = true;
  try {
    // Las que ya tienes (por ejemplo, añadidas con el plan B) no se vuelven a pedir.
    for (const j of S.jobs.filter((x) => canRetry(x) && !x.force)) {
      const { artist, title } = splitSong(j.input);
      const dupe = artist && findDuplicate(artist, title);
      if (dupe) Object.assign(j, { status: "repetida", title: dupe.title, artist: dupe.artist });
    }
    const failed = S.jobs.filter(canRetry);
    // Si el mp3 ya está hecho en el PC, basta con volver a guardarlo: no hace falta pedírselo a YouTube.
    for (const j of failed.filter((x) => x.saveFailed)) Object.assign(j, { status: "convirtiendo", error: null, saveFailed: false });
    // La más antigua está al final de la lista: se piden en el mismo orden que la primera vez.
    const again = failed.filter((x) => x.status === "error").reverse();
    for (let i = 0; i < again.length; i += 100) {
      const part = again.slice(i, i + 100);
      try {
        const r = await srv(serverBase() + "/api/jobs", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: part.map((j) => j.input) }),
        });
        const res = await r.json();
        if (!r.ok) throw new Error(res.error || r.status);
        res.jobs.forEach((n, k) => Object.assign(part[k], { blocked: false }, n));
      } catch {
        checkConvert();
        toast("No se pueden bajar canciones ahora. Contacta con Paco.", 4000);
        break;
      }
    }
  } finally { retrying = false; }
  refreshJobs();
  pollJobs();
}

// La lista de conversiones se guarda, para no perderla si el iPhone cierra Pacofy a mitad.
let jobsSaved = "[]";
function persistJobs() {
  const keep = S.jobs.filter((j) => !isDone(j)).map((j) => ({
    id: j.id, input: j.input, target: j.target, force: j.force, created: j.created, error: j.error, blocked: j.blocked, saveFailed: j.saveFailed,
    status: j.status === "guardando" ? "convirtiendo" : j.status, // al volver se guarda desde el principio
  }));
  const text = JSON.stringify(keep);
  if (text === jobsSaved) return;
  jobsSaved = text;
  db.put("settings", keep, "jobs").catch(() => { jobsSaved = ""; });
}

async function restoreJobs() {
  const saved = await db.get("settings", "jobs").catch(() => null);
  if (!saved?.length) return;
  S.jobs.push(...saved);
  refreshJobs();
  pollJobs();
}

async function pollJob(j) {
  try {
    const r = await srv(`${serverBase()}/api/jobs/${j.id}`);
    if (r.status === 404) { // el PC se ha reiniciado o ha pasado más de un día
      Object.assign(j, { status: "error", error: "El PC se reinició antes de terminarla. Pulsa «Reintentar»." });
      return;
    }
    if (!r.ok) throw new Error();
    const data = await r.json();
    Object.assign(j, { ...data, target: j.target });
    if (data.status === "listo") { await saveJob(j); autoLyrics(); }
  } catch { /* reintenta luego */ }
}

let polling = false;
async function pollJobs() {
  if (polling) return;
  polling = true;
  try {
    while (S.jobs.some((j) => JOB_WAITING.includes(j.status))) {
      // El PC va por orden: basta con preguntar por las que están en marcha y las primeras de la cola.
      const queued = S.jobs.filter((j) => j.status === "en_cola").sort((a, b) => (a.created || 0) - (b.created || 0));
      const active = S.jobs.filter((j) => JOB_WAITING.includes(j.status) && j.status !== "en_cola");
      for (const j of [...active, ...queued.slice(0, 3)]) await pollJob(j);
      // Si YouTube ha frenado al PC, la cola entera se ha parado: se actualiza todo de una vez.
      if ([...active, ...queued.slice(0, 3)].some((j) => j.blocked)) for (const j of queued.slice(3)) await pollJob(j);
      refreshJobs();
      await new Promise((r) => setTimeout(r, 1500));
    }
  } finally {
    polling = false;
    refreshJobs();
  }
}

// Baja un archivo del PC. Si se corta la conexión, espera un poco y lo vuelve a intentar.
const SAVE_WAITS = [2000, 5000, 10000, 20000];
async function downloadFromPc(j, path, size) {
  for (let i = 0; ; i++) {
    j.saveTry = i + 1;
    if (i) refreshJobs();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 120000);
    try {
      const r = await srv(serverBase() + path, { signal: ctl.signal });
      if (r.status === 404) throw Object.assign(new Error("Ya no está en el PC"), { gone: true });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const buf = await r.arrayBuffer();
      if (size && buf.byteLength !== size) throw new Error("Llegó incompleto");
      return buf;
    } catch (e) {
      if (e.gone || i >= SAVE_WAITS.length) throw Object.assign(e, { download: true });
      console.warn("descarga", path, e);
    } finally { clearTimeout(timer); }
    await new Promise((r) => setTimeout(r, SAVE_WAITS[i]));
  }
}

async function saveJob(j) {
  const dupe = !j.force && findDuplicate(j.artist, cleanYoutubeTitle(j.title || ""));
  if (dupe) {
    if (j.target) await addToPlaylist(j.target, [dupe.id], true);
    j.status = "repetida";
    j.title = dupe.title; j.artist = dupe.artist;
    return;
  }
  j.status = "guardando";
  refreshJobs();
  try {
    const blob = new Blob([await downloadFromPc(j, `/api/files/${j.id}.mp3`, j.size)], { type: "audio/mpeg" });
    let cover = null;
    if (j.has_cover) {
      const c = await downloadFromPc(j, `/api/files/${j.id}.jpg`).catch(() => null); // sin carátula también vale
      if (c) cover = new Blob([c], { type: "image/jpeg" });
    }
    const song = {
      id: uid(), title: cleanYoutubeTitle(j.title || j.input), artist: j.artist || "", album: j.album || "", genre: "",
      favorite: false, duration: j.duration || 0, size: blob.size, fileName: `${j.artist} - ${j.title}.mp3`,
      mime: "audio/mpeg", isVideo: false, source: "youtube", normalized: true, sourceUrl: j.source_url || "", hasCover: !!cover,
      lyrics: (j.lyrics_synced || j.lyrics_plain) ? { synced: j.lyrics_synced || "", plain: j.lyrics_plain || "", source: "LRCLIB" } : null,
      addedAt: Date.now(), plays: 0,
    };
    await db.addSong(song, blob, cover);
    S.songs.set(song.id, song);
    if (cover) loadCover(song.id);
    if (j.target) await addToPlaylist(j.target, [song.id], true);
    j.status = "listo";
  } catch (e) {
    j.status = "error";
    j.saveFailed = !e?.gone;
    j.error = e?.name === "QuotaExceededError" ? "No queda espacio en el iPhone"
      : e?.gone ? "El mp3 ya no está en el PC. Pulsa «Reintentar»."
      : e?.download ? "Se cortó la conexión con el PC al guardarla. Pulsa «Reintentar»."
      : "No se pudo guardar en el iPhone";
    console.warn("guardar", e);
  }
}

function refreshJobs() {
  const el = $("#jobs");
  if (el) el.innerHTML = renderJobs();
  persistJobs();
}

async function testServer() {
  const st = $("#server-status");
  if (!st) return;
  const base = serverBase();
  if (!base) { st.textContent = "Todavía no estás conectado. Pega la invitación que te ha mandado Paco."; return; }
  st.innerHTML = `<span class="status-dot"></span>Probando…`;
  try {
    const r = await srv(base + "/api/status", { cache: "no-store" });
    const d = await r.json();
    S.isAdmin = !!d.admin;
    if (d.users && !d.user) st.innerHTML = `<span class="status-dot bad"></span>Usuario o código incorrecto. Contacta con Paco.`;
    else if (d.users && !d.active) st.innerHTML = `<span class="status-dot bad"></span>Tu usuario está desactivado. Contacta con Paco.`;
    else if (!d.ffmpeg) st.innerHTML = `<span class="status-dot bad"></span>Conectado, pero al PC le falta ffmpeg.`;
    else st.innerHTML = `<span class="status-dot ok"></span>Conectado${d.user ? ` como ${esc(d.user)}` : ""}.`;
  } catch {
    S.isAdmin = false;
    st.innerHTML = `<span class="status-dot bad"></span>El PC no responde. Contacta con Paco.`;
  }
  loadAdmin();
}

// ---------- Voz ----------
let recognizing = null;
function dictate(targetId, btn) {
  const target = document.getElementById(targetId);
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (recognizing) { recognizing.stop(); return; }
  if (!SR) {
    target.focus();
    toast("Tu iPhone no deja usar el micrófono aquí. Usa el 🎤 del teclado para dictar.", 5000);
    return;
  }
  const rec = new SR();
  rec.lang = "es-ES";
  rec.interimResults = false;
  rec.maxAlternatives = 1;
  recognizing = rec;
  btn.classList.add("listening");
  toast("Te escucho…", 8000);
  rec.onresult = (e) => {
    const text = [...e.results].map((r) => r[0].transcript).join(" ").trim();
    if (!text) return;
    const nice = text.charAt(0).toUpperCase() + text.slice(1);
    target.value = (target.value.trim() ? target.value.trim() + "\n" : "") + nice;
    toast(`«${nice}»`, 2500);
  };
  rec.onerror = (e) => {
    const msg = e.error === "not-allowed" || e.error === "service-not-allowed"
      ? "No tengo permiso para el micrófono. Usa el 🎤 del teclado para dictar."
      : e.error === "no-speech" ? "No te he oído. Vuelve a intentarlo." : "El micrófono ha fallado. Usa el 🎤 del teclado.";
    toast(msg, 5000);
    if (e.error !== "no-speech") target.focus();
  };
  rec.onend = () => { recognizing = null; btn.classList.remove("listening"); };
  try { rec.start(); } catch { recognizing = null; btn.classList.remove("listening"); target.focus(); }
}

// ---------- Copia de seguridad en el PC ----------
let busy = false;
function setInfo(id, text) { const el = $("#" + id); if (el) el.textContent = text; }

async function backupNow() {
  if (busy) return toast("Ya hay una copia en marcha");
  busy = true;
  try {
    const base = serverBase();
    const st = await (await srv(base + "/api/backup", { cache: "no-store" })).json();
    const haveAudio = new Set(st.audio), haveCovers = new Set(st.covers);
    const songs = songList().filter((x) => !S.memBlobs.has(x.id));
    const todo = songs.filter((x) => !haveAudio.has(x.id) || (x.hasCover && !haveCovers.has(x.id)) || x.backupDirty);
    let n = 0;
    for (const x of todo) {
      n++;
      setInfo("backup-info", `Enviando ${n} de ${todo.length}: ${x.title}…`);
      if (!haveAudio.has(x.id) || x.backupDirty) {
        const blob = await db.getBlob("audio", x.id);
        if (blob) {
          const r = await srv(`${base}/api/backup/audio/${x.id}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: blob });
          if (!r.ok) throw new Error("audio");
          if (x.backupDirty) { delete x.backupDirty; await saveSong(x); }
        }
      }
      if (x.hasCover && !haveCovers.has(x.id)) {
        const c = await db.getBlob("covers", x.id);
        if (c) await srv(`${base}/api/backup/covers/${x.id}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: c });
      }
    }
    const meta = { app: "pacofy", version: 2, date: new Date().toISOString(), songs, playlists: S.playlists };
    const r = await srv(base + "/api/backup/meta", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: JSON.stringify(meta) });
    if (!r.ok) throw new Error("meta");
    S.settings.lastBackup = Date.now(); await saveSettings();
    setInfo("backup-info", `Copia hecha ✓ (${songs.length} canciones, ${S.playlists.length} listas). Carpeta del PC: ${st.folder}`);
    toast("Copia de seguridad guardada en el PC ✓", 4000);
  } catch (e) {
    console.error(e);
    setInfo("backup-info", "La copia no se ha terminado. Comprueba que el PC está encendido con Pacofy abierto y vuelve a pulsar: seguirá donde lo dejó.");
    toast("No se pudo terminar la copia", 4000);
  } finally {
    busy = false;
  }
}

async function restoreNow() {
  if (busy) return toast("Ya hay una copia en marcha");
  busy = true;
  try {
    const base = serverBase();
    const st = await (await srv(base + "/api/backup", { cache: "no-store" })).json();
    if (!st.meta) { setInfo("backup-info", "No hay ninguna copia en el PC todavía."); return; }
    const haveAudio = new Set(st.audio), haveCovers = new Set(st.covers);
    const missing = st.meta.songs.filter((x) => !S.songs.has(x.id) && haveAudio.has(x.id));
    let n = 0;
    for (const x of missing) {
      n++;
      setInfo("backup-info", `Recuperando ${n} de ${missing.length}: ${x.title}…`);
      const r = await srv(`${base}/api/backup/audio/${x.id}`);
      if (!r.ok) continue;
      const blob = new Blob([await r.arrayBuffer()], { type: x.mime || "audio/mpeg" });
      let cover = null;
      if (x.hasCover && haveCovers.has(x.id)) {
        const c = await srv(`${base}/api/backup/covers/${x.id}`);
        if (c.ok) cover = new Blob([await c.arrayBuffer()], { type: "image/jpeg" });
      }
      const song = { ...x, hasCover: !!cover };
      await db.addSong(song, blob, cover);
      S.songs.set(song.id, song);
      if (cover) loadCover(song.id);
    }
    for (const p of st.meta.playlists || []) {
      let mine = S.playlists.find((x) => x.id === p.id);
      if (!mine) { mine = { ...p, songIds: [] }; S.playlists.push(mine); }
      for (const sid of p.songIds) if (S.songs.has(sid) && !mine.songIds.includes(sid)) mine.songIds.push(sid);
      await savePlaylist(mine);
    }
    if (!S.settings.lastBackup) { S.settings.lastBackup = Date.parse(st.meta.date) || Date.now(); await saveSettings(); }
    render();
    setInfo("backup-info", `Restaurado ✓ ${missing.length} canciones recuperadas, ${(st.meta.playlists || []).length} listas.`);
    toast("Restaurado ✓", 3000);
  } catch (e) {
    console.error(e);
    setInfo("backup-info", "No se pudo terminar. Comprueba que el PC está encendido con Pacofy abierto y vuelve a pulsar: seguirá donde lo dejó.");
  } finally {
    busy = false;
  }
}

// ---------- Igualar volumen (en el PC) ----------
async function normalizeAll() {
  if (busy) return toast("Espera a que termine lo que está en marcha");
  busy = true;
  const list = songList().filter((x) => !x.normalized && !S.memBlobs.has(x.id));
  let n = 0, fail = 0, msg = "";
  try {
    for (const x of list) {
      n++;
      setInfo("norm-info", `Igualando ${n} de ${list.length}: ${x.title}…`);
      try {
        const blob = await db.getBlob("audio", x.id);
        if (!blob) continue;
        const r = await srv(serverBase() + "/api/normalize", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: blob });
        if (!r.ok) { fail++; continue; }
        const out = new Blob([await r.arrayBuffer()], { type: "audio/mpeg" });
        if (out.size < 1000) { fail++; continue; }
        await db.putAudio(x.id, out);
        Object.assign(x, { normalized: true, size: out.size, mime: "audio/mpeg", isVideo: false, backupDirty: true });
        await saveSong(x); // backupDirty: la próxima copia enviará la versión igualada
      } catch (e) {
        if (e instanceof TypeError) throw e; // sin conexión con el PC
        fail++;
      }
    }
    msg = fail ? `Hecho, pero ${fail} no se pudieron igualar.` : "Todas las canciones están igualadas ✓";
  } catch {
    msg = "Se ha cortado la conexión con el PC. Vuelve a pulsar y seguirá donde lo dejó.";
  } finally {
    busy = false;
    render();
    setInfo("norm-info", msg);
  }
}

// ---------- Copias ----------
async function exportBackup() {
  const data = {
    app: "pacofy", version: 1, date: new Date().toISOString(),
    songs: songList().map(({ id, title, artist, album, genre, favorite, fileName, size, sourceUrl }) => ({ id, title, artist, album, genre, favorite, fileName, size, sourceUrl })),
    playlists: S.playlists,
  };
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: "application/json" });
  const file = new File([blob], `pacofy-listas-${new Date().toISOString().slice(0, 10)}.json`, { type: "application/json" });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: "Copia de Pacofy" }); return; } catch { /* cancelado */ }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = file.name; a.click();
}

async function importBackup(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== "pacofy") throw new Error();
    // Enlaza por id; si no, por nombre de archivo + tamaño
    const byKey = new Map(songList().map((s) => [s.fileName + "|" + s.size, s]));
    const idMap = new Map();
    for (const b of data.songs) {
      const s = S.songs.get(b.id) || byKey.get(b.fileName + "|" + b.size);
      if (!s) continue;
      idMap.set(b.id, s.id);
      Object.assign(s, { title: b.title, artist: b.artist, album: b.album, genre: b.genre, favorite: b.favorite });
      await saveSong(s);
    }
    for (const p of data.playlists) {
      const ids = p.songIds.map((x) => idMap.get(x)).filter(Boolean);
      let mine = S.playlists.find((x) => x.id === p.id || x.name === p.name);
      if (!mine) { mine = { id: p.id, name: p.name, songIds: [], createdAt: p.createdAt || Date.now() }; S.playlists.push(mine); }
      for (const id of ids) if (!mine.songIds.includes(id)) mine.songIds.push(id);
      await savePlaylist(mine);
    }
    toast(`Restauradas ${data.playlists.length} listas`);
    render();
  } catch {
    toast("Ese archivo no es una copia de Pacofy");
  }
}

// ---------- Eventos ----------
document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-action]");
  if (!el) return;
  const a = el.dataset.action;
  const id = el.dataset.id;
  if (a !== "play") e.stopPropagation();
  switch (a) {
    case "play": {
      const ctx = el.dataset.ctx;
      const list = ctxLists[ctx] || [el.dataset.id];
      playList(list, Number(el.dataset.i) || 0);
      break;
    }
    case "play-ctx": playList(ctxLists[el.dataset.ctx] || [], 0); break;
    case "shuffle-ctx": {
      const l = (ctxLists[el.dataset.ctx] || []).slice();
      if (l.length) { shuffleInPlace(l); P.shuffle = true; P.original = ctxLists[el.dataset.ctx].slice(); P.queue = l; P.index = 0; loadCurrent(true); }
      break;
    }
    case "lib-filter": S.libFilter = el.dataset.k; S.query = ""; render(); break;
    case "open-group": push({ type: "group", key: el.dataset.key, name: el.dataset.name }); break;
    case "open-playlist": push({ type: "playlist", id }); break;
    case "open-favs": push({ type: "favs" }); break;
    case "open-smart": push({ type: "smart", kind: el.dataset.kind }); break;
    case "fav": {
      const s = S.songs.get(id); s.favorite = !s.favorite; await saveSong(s);
      el.textContent = s.favorite ? "♥" : "♡"; el.classList.toggle("on", s.favorite);
      updatePlayerUI(); toast(s.favorite ? "Añadida a Favoritas ♥" : "Quitada de Favoritas", 1500);
      if (S.stack[S.stack.length - 1]?.type === "favs") render();
      break;
    }
    case "group-to-list": pickPlaylistSheet(ctxLists.group); break;
    case "import": {
      const sel = $("#import-target");
      const target = sel ? await resolveTarget(sel) : "";
      if (target === null) return;
      importFiles._target = target;
      const fi = $("#file-input");
      // Solo audio: iOS abre directamente Archivos. Con vídeo: ofrece Fototeca, cámara o Archivos.
      if (el.dataset.kind === "any") fi.removeAttribute("accept"); // sin filtro: el selector enseña todas las carpetas
      else fi.accept = el.dataset.kind === "video"
        ? "video/*,.mp4,.mov,.m4v,.webm"
        : "audio/*,.mp3,.m4a,.aac,.wav,.flac,.ogg,.opus,.aiff";
      fi.click();
      break;
    }
    case "new-playlist": {
      const name = await ask("Nombre de la lista");
      if (name) { const p = await createPlaylist(name); push({ type: "playlist", id: p.id }); }
      break;
    }
    case "add-songs-to": addSongsSheet(id); break;
    case "song-menu": songMenu(id, el.dataset.pl, el.dataset.i); break;
    case "move-up": {
      const top = S.stack[S.stack.length - 1];
      const p = S.playlists.find((x) => x.id === top.id);
      const i = Number(el.dataset.i);
      const realIds = p.songIds.filter((x) => S.songs.has(x));
      if (i > 0) { [realIds[i - 1], realIds[i]] = [realIds[i], realIds[i - 1]]; p.songIds = realIds; await savePlaylist(p); render(); }
      break;
    }
    case "m-next": closeSheet(); playNext(id); break;
    case "m-queue": closeSheet(); addToQueue(id); break;
    case "m-addlist": listsSheet(id); break;
    case "lists-new": {
      const name = await ask("Nombre de la lista");
      if (name) { const p = await createPlaylist(name); await addToPlaylist(p.id, [id], true); render(); }
      listsSheet(id);
      break;
    }
    case "m-fav": {
      const s = S.songs.get(id); s.favorite = !s.favorite; await saveSong(s); closeSheet(); render(); updatePlayerUI();
      toast(s.favorite ? "Añadida a favoritas ♥" : "Quitada de favoritas"); break;
    }
    case "m-edit": editSheet(id); break;
    case "m-artist": { const s = S.songs.get(id); closeSheet(); S.tab = "library"; S.stack = [{ type: "group", key: "artist", name: s.artist }]; go_tabsOnly("library"); render(); break; }
    case "m-remove-pl": {
      const p = S.playlists.find((x) => x.id === el.dataset.pl);
      const realIds = p.songIds.filter((x) => S.songs.has(x));
      realIds.splice(Number(el.dataset.i), 1); p.songIds = realIds; await savePlaylist(p); closeSheet(); render(); break;
    }
    case "m-delete": {
      const s = S.songs.get(id);
      if (!(await confirmSheet(`¿Borrar «${s.title}» del iPhone?`, "Borrar"))) return;
      if (current()?.id === id) { userPause(); P.queue.splice(P.index, 1); P.index = Math.min(P.index, P.queue.length - 1); if (P.index < 0) { P.queue = []; audio.removeAttribute("src"); } }
      await db.deleteSong(id);
      S.songs.delete(id);
      S.playlists.forEach((p) => { p.songIds = p.songIds.filter((x) => x !== id); });
      render(); updatePlayerUI(); toast("Borrada"); break;
    }
    case "pick-new": {
      const ids = el.dataset.ids.split(",");
      const name = await ask("Nombre de la lista");
      if (name) { const p = await createPlaylist(name); await addToPlaylist(p.id, ids); render(); }
      break;
    }
    case "pick-pl": await addToPlaylist(el.dataset.pl, el.dataset.ids.split(",")); closeSheet(); render(); break;
    case "pick-save": {
      const ids = [...document.querySelectorAll("#pick-list input:checked:not(:disabled)")].map((c) => c.value);
      await addToPlaylist(el.dataset.pl, ids, true); closeSheet(); render(); toast(`${ids.length} añadidas`); break;
    }
    case "e-save": {
      const s = S.songs.get(id);
      const oldKey = `${s.title}|${s.artist}`;
      s.title = $("#e-title").value.trim() || s.title;
      s.artist = $("#e-artist").value.trim();
      if (oldKey !== `${s.title}|${s.artist}` && s.lyrics?.source !== "mp3") s.lyrics = null; // volver a buscar la letra
      s.album = $("#e-album").value.trim();
      s.genre = $("#e-genre").value.trim();
      await saveSong(s); closeSheet(); render(); updatePlayerUI(); updateMediaSession(); toast("Guardado");
      if (current()?.id === id && $("#player").classList.contains("show-lyrics")) showLyrics();
      break;
    }
    case "close-sheet": closeSheet(); break;
    case "pl-rename": {
      const p = S.playlists.find((x) => x.id === id);
      const name = await ask("Nuevo nombre", p.name);
      if (name) { p.name = name; await savePlaylist(p); render(); }
      break;
    }
    case "pl-reorder": S.reorder = !S.reorder; closeSheet(); render(); break;
    case "pl-sort": {
      const p = S.playlists.find((x) => x.id === id);
      p.songIds = p.songIds.filter((x) => S.songs.has(x)).sort((x, y) => {
        const a1 = S.songs.get(x), b1 = S.songs.get(y);
        return byText(a1.artist || "~", b1.artist || "~") || byText(a1.title, b1.title);
      });
      await savePlaylist(p); closeSheet(); render(); break;
    }
    case "pl-delete": {
      const p = S.playlists.find((x) => x.id === id);
      if (!(await confirmSheet(`¿Borrar la lista «${p.name}»? Las canciones no se borran.`, "Borrar lista"))) return;
      await db.del("playlists", id);
      S.playlists = S.playlists.filter((x) => x.id !== id);
      S.stack.pop(); render(); break;
    }
    case "q-jump": P.index = Number(el.dataset.i); closeSheet(); loadCurrent(true); break;
    case "yt-go": startYoutube(); break;
    case "ocr-photos": $("#ocr-input").click(); break;
    case "yt-skip-dups": closeSheet(); startYoutube(S.pendingLines.filter((l) => !S.pendingDups.has(l)), true); $("#yt-input") && ($("#yt-input").value = ""); break;
    case "yt-force": closeSheet(); startYoutube(S.pendingLines, true); $("#yt-input") && ($("#yt-input").value = ""); break;
    case "mic": dictate(el.dataset.target, el); break;
    case "plan-b": { const j = S.jobs.find((x) => x.id === id); if (j) planBSheet(j); break; }
    case "plan-b-import": {
      importFiles._target = S.jobs.find((x) => x.id === id)?.target || "";
      const fi = $("#file-input");
      fi.accept = "audio/*,.mp3,.m4a,.aac,.wav,.flac,.ogg,.opus,.aiff";
      closeSheet();
      fi.click();
      break;
    }
    case "retry-jobs": retryJobs(); break;
    case "clear-jobs": S.jobs = S.jobs.filter((j) => !isDone(j)); refreshJobs(); break;
    case "clear-failed": S.jobs = S.jobs.filter((j) => j.status !== "error"); refreshJobs(); break;
    case "paste-invite": pasteInvite(); break;
    case "copy-log": {
      const txt = `Pacofy 2.6 · ${navigator.userAgent}\n` + JSON.parse(localStorage.getItem(PLOG_KEY) || "[]").join("\n");
      navigator.clipboard.writeText(txt).then(() => toast("Registro copiado. Pégalo en el chat."), () => {
        sheet(`<h2>Registro</h2><textarea readonly style="min-height:300px;font-size:11px">${esc(txt)}</textarea><button class="btn secondary" data-action="close-sheet">Cerrar</button>`);
      });
      break;
    }
    case "use-invite": applyInvite($("#invite-text").value); break;
    case "go-add": S.tab = "add"; render(); break;
    case "admin-add": {
      const name = $("#admin-new").value.trim();
      if (!name) { toast("Escribe el nombre"); break; }
      if (await adminPost("/api/admin/users", { name })) showInvite(adminUsers.find((u) => u.name.toLowerCase() === name.toLowerCase())?.name);
      break;
    }
    case "admin-invite": showInvite(el.dataset.name); break;
    case "admin-toggle": {
      const u = adminUsers.find((x) => x.name === el.dataset.name);
      if (u && (u.active ? confirm(`¿Desactivar a ${u.name}? No podrá bajar canciones hasta que lo actives.`) : true)) adminPost(`/api/admin/users/${encodeURIComponent(u.name)}`, { active: !u.active });
      break;
    }
    case "admin-code": {
      const n = el.dataset.name;
      if (confirm(`¿Crear un código nuevo para ${n}? El anterior dejará de funcionar y tendrás que mandarle otra invitación.`)
        && await adminPost(`/api/admin/users/${encodeURIComponent(n)}`, { new_code: true })) showInvite(n);
      break;
    }
    case "invite-share": navigator.share({ text: S.inviteToSend }).catch(() => {}); break;
    case "invite-copy": navigator.clipboard.writeText(S.inviteToSend).then(() => toast("Copiada"), () => toast("No se pudo copiar")); break;
    case "save-server": {
      let v = $("#server-url").value.trim();
      if (v && !/^https?:\/\//i.test(v)) v = "https://" + v;
      S.settings.serverUrl = v.replace(/\/+$/, "");
      S.settings.user = $("#user-name").value.trim();
      S.settings.code = $("#user-code").value.trim().toUpperCase();
      await saveSettings();
      $("#server-url").value = S.settings.serverUrl;
      testServer(); break;
    }
    case "export": exportBackup(); break;
    case "backup": backupNow(); break;
    case "restore": restoreNow(); break;
    case "normalize": normalizeAll(); break;
    case "import-backup": $("#backup-input").click(); break;
    case "wipe": {
      if (!(await confirmSheet("¿Borrar TODAS las canciones y listas del iPhone?", "Sí, borrar todo"))) return;
      userPause(); audio.removeAttribute("src"); P.queue = []; P.index = -1;
      await db.clearAll(); S.songs.clear(); S.playlists = []; render(); updatePlayerUI(); toast("Todo borrado"); break;
    }
  }
});

function go_tabsOnly(tab) {
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
}

document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => go(b.dataset.tab)));
$("#btn-back").addEventListener("click", () => { S.stack.pop(); S.reorder = false; render(); });
$("#btn-header-action").addEventListener("click", () => {
  const top = S.stack[S.stack.length - 1];
  if (top?.type === "playlist") playlistMenu(top.id);
});
$("#sheet-backdrop").addEventListener("click", closeSheet);
$("#file-input").addEventListener("change", async (e) => {
  const files = e.target.files;
  await importFiles(files, importFiles._target || "");
  e.target.value = "";
});
$("#backup-input").addEventListener("change", async (e) => {
  if (e.target.files[0]) await importBackup(e.target.files[0]);
  e.target.value = "";
});

// Reproductor
const openPlayer = () => { $("#player").classList.remove("hidden"); $("#player").setAttribute("aria-hidden", "false"); };
const closePlayer = () => { $("#player").classList.add("hidden"); $("#player").setAttribute("aria-hidden", "true"); };
$("#mini-open").addEventListener("click", openPlayer);
$("#mini-cover").addEventListener("click", openPlayer);
$("#player-close").addEventListener("click", closePlayer);
let touchY = null;
$("#player").addEventListener("touchstart", (e) => { touchY = e.touches[0].clientY; }, { passive: true });
$("#player").addEventListener("touchend", (e) => {
  if (touchY != null && e.changedTouches[0].clientY - touchY > 120 && e.target.id !== "seek" && !e.target.closest("#lyrics")) closePlayer();
  touchY = null;
});
$("#mini-play").addEventListener("click", togglePlay);
$("#mini-next").addEventListener("click", () => next());
$("#btn-play").addEventListener("click", togglePlay);
$("#btn-next").addEventListener("click", () => next());
$("#btn-prev").addEventListener("click", prev);
$("#btn-shuffle").addEventListener("click", toggleShuffle);
$("#btn-repeat").addEventListener("click", cycleRepeat);
$("#player-fav").addEventListener("click", async () => {
  const s = current(); if (!s) return;
  s.favorite = !s.favorite; await saveSong(s); updatePlayerUI(); render();
});
$("#player-edit").addEventListener("click", () => current() && editSheet(current().id));
$("#player-addlist").addEventListener("click", () => current() && listsSheet(current().id));
$("#sheet").addEventListener("change", async (e) => {
  const cb = e.target.closest("input[data-song][data-pl]");
  if (!cb) return;
  const p = S.playlists.find((x) => x.id === cb.dataset.pl);
  const sid = cb.dataset.song;
  if (cb.checked) { if (!p.songIds.includes(sid)) p.songIds.push(sid); }
  else p.songIds = p.songIds.filter((x) => x !== sid);
  await savePlaylist(p);
  cb.closest("li").querySelector(".s").textContent = `${p.songIds.length} ${p.songIds.length === 1 ? "canción" : "canciones"}`;
  render();
});
$("#player-queue").addEventListener("click", queueSheet);
$("#player-lyrics").addEventListener("click", toggleLyrics);
$("#lyrics").addEventListener("click", (e) => {
  const again = e.target.closest("[data-lyr=again]");
  if (again) { e.preventDefault(); showLyrics(true); return; }
  const ln = e.target.closest("[data-li]");
  if (ln) { audio.currentTime = L.lines[Number(ln.dataset.li)].t; L.userScroll = 0; syncLyrics(true); }
});
for (const ev of ["touchmove", "wheel"]) $("#lyrics").addEventListener(ev, () => { L.userScroll = Date.now(); }, { passive: true });
const seek = $("#seek");
seek.addEventListener("input", () => { seeking = true; const d = audio.duration || 0; $("#t-cur").textContent = fmt((seek.value / 1000) * d); });
seek.addEventListener("change", () => { const d = audio.duration || 0; if (d) audio.currentTime = (seek.value / 1000) * d; seeking = false; });

audio.addEventListener("timeupdate", () => {
  updateProgress(); syncLyrics(); updateCar();
  // Pasa a la siguiente justo antes de que acabe: si la canción llega a "terminar"
  // con la pantalla bloqueada, el iPhone puede cortar el sonido de la siguiente.
  const d = audio.duration;
  if (!P.advancing && !audio.paused && isFinite(d) && d > 5 && d - audio.currentTime < 0.4 && P.repeat !== "one"
      && (P.index < P.queue.length - 1 || P.repeat === "all")) {
    P.advancing = true;
    next(true);
  }
});
$("#player-car").addEventListener("click", openCar);
$("#car-close").addEventListener("click", closeCar);
$("#car-play").addEventListener("click", () => { togglePlay(); });
$("#car-prev").addEventListener("click", prev);
$("#car-next-btn").addEventListener("click", () => next());
audio.addEventListener("play", () => { updatePlayerUI(); updateCar(); });
audio.addEventListener("pause", () => { updatePlayerUI(); updateCar(); });
audio.addEventListener("ended", () => { if (!P.advancing) next(true); });
audio.addEventListener("error", () => {
  if (!audio.getAttribute("src")) return;
  const s = current();
  if (s && !P.errRetry) { P.errRetry = s.id; retrySource(s.id, 0).then((ok) => ok && safePlay(s.id, true)); return; }
  P.errRetry = null;
  toast(`No se puede reproducir «${s?.title || ""}». Saltando…`);
  setTimeout(() => next(true), 800);
});

// ---------- Arranque ----------
(async function start() {
  try {
    await load();
  } catch (e) {
    $("#view").innerHTML = `<div class="empty">No se pudo abrir el almacenamiento (${esc(e.message)}). Si estás en modo privado de Safari, ábrelo en modo normal.</div>`;
    return;
  }
  navigator.storage?.persist?.().catch(() => {});
  try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch { /* no disponible */ }
  setupMediaSession();
  render();
  restoreJobs();
  setTimeout(autoLyrics, 3000);
  window.addEventListener("online", autoLyrics);
  updatePlayerUI();
  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW", e));
  }
})();

document.addEventListener("change", (e) => {
  if (e.target.id === "ocr-input" && e.target.files?.length) {
    const files = [...e.target.files];
    e.target.value = "";
    ocrPhotos(files);
  }
});
