// Lee título, artista, álbum, género y carátula de los mp3 (etiquetas ID3v2).
// Si el archivo no tiene etiquetas, intenta sacarlo del nombre: "Artista - Canción".

function readSyncsafe(b, o) {
  return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
}

function decodeText(bytes) {
  if (!bytes.length) return "";
  const enc = bytes[0];
  const body = bytes.subarray(1);
  let s;
  try {
    if (enc === 0) s = new TextDecoder("latin1").decode(body);
    else if (enc === 1) s = new TextDecoder("utf-16").decode(body);
    else if (enc === 2) s = new TextDecoder("utf-16be").decode(body);
    else s = new TextDecoder("utf-8").decode(body);
  } catch { s = ""; }
  return s.replace(/\u0000+$/g, "").split("\u0000")[0].trim();
}

function parseApic(bytes) {
  const enc = bytes[0];
  let i = 1;
  let mimeEnd = bytes.indexOf(0, i);
  const mime = new TextDecoder("latin1").decode(bytes.subarray(i, mimeEnd)) || "image/jpeg";
  i = mimeEnd + 1; // tipo de imagen
  i += 1;
  // descripción terminada en 0 (o 00 00 en utf-16)
  if (enc === 1 || enc === 2) {
    while (i + 1 < bytes.length && !(bytes[i] === 0 && bytes[i + 1] === 0)) i += 2;
    i += 2;
  } else {
    while (i < bytes.length && bytes[i] !== 0) i++;
    i += 1;
  }
  return new Blob([bytes.subarray(i)], { type: mime.includes("/") ? mime : "image/" + mime.toLowerCase() });
}

function parseUslt(bytes) {
  // codificación (1) + idioma (3) + descripción terminada en 0 + texto
  const enc = bytes[0];
  let i = 4;
  if (enc === 1 || enc === 2) {
    while (i + 1 < bytes.length && !(bytes[i] === 0 && bytes[i + 1] === 0)) i += 2;
    i += 2;
  } else {
    while (i < bytes.length && bytes[i] !== 0) i++;
    i += 1;
  }
  const body = new Uint8Array(bytes.length - i + 1);
  body[0] = enc;
  body.set(bytes.subarray(i), 1);
  const label = enc === 0 ? "latin1" : enc === 1 ? "utf-16" : enc === 2 ? "utf-16be" : "utf-8";
  let text;
  try { text = new TextDecoder(label).decode(body.subarray(1)); } catch { text = ""; }
  return text.replace(/\u0000+$/g, "").replace(/\r\n?/g, "\n").trim();
}

const GENRES = ["Blues","Classic Rock","Country","Dance","Disco","Funk","Grunge","Hip-Hop","Jazz","Metal","New Age","Oldies","Other","Pop","R&B","Rap","Reggae","Rock","Techno","Industrial","Alternative","Ska","Death Metal","Pranks","Soundtrack","Euro-Techno","Ambient","Trip-Hop","Vocal","Jazz+Funk","Fusion","Trance","Classical","Instrumental","Acid","House","Game","Sound Clip","Gospel","Noise","Alternative Rock","Bass","Soul","Punk","Space","Meditative","Instrumental Pop","Instrumental Rock","Ethnic","Gothic","Darkwave","Techno-Industrial","Electronic","Pop-Folk","Eurodance","Dream","Southern Rock","Comedy","Cult","Gangsta","Top 40","Christian Rap","Pop/Funk","Jungle","Native American","Cabaret","New Wave","Psychedelic","Rave","Showtunes","Trailer","Lo-Fi","Tribal","Acid Punk","Acid Jazz","Polka","Retro","Musical","Rock & Roll","Hard Rock"];

function cleanGenre(g) {
  const m = g.match(/^\((\d+)\)$/) || g.match(/^(\d+)$/);
  if (m) return GENRES[+m[1]] || "";
  return g.replace(/^\(\d+\)/, "").trim();
}

export async function readId3(file) {
  const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  if (head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return {};
  const ver = head[3];
  const size = readSyncsafe(head, 6);
  if (size > 20 * 1024 * 1024) return {};
  const b = new Uint8Array(await file.slice(10, 10 + size).arrayBuffer());
  const out = {};
  let o = 0;
  if (head[5] & 0x40) { // cabecera extendida
    const ext = ver === 4 ? readSyncsafe(b, 0) : ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) + 4;
    o += ext;
  }
  while (o + 10 <= b.length) {
    const id = String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const fsize = ver === 4 ? readSyncsafe(b, o + 4) : ((b[o + 4] << 24) | (b[o + 5] << 16) | (b[o + 6] << 8) | b[o + 7]) >>> 0;
    const data = b.subarray(o + 10, o + 10 + fsize);
    o += 10 + fsize;
    if (!fsize) continue;
    if (id === "TIT2") out.title = decodeText(data);
    else if (id === "TPE1") out.artist = decodeText(data);
    else if (id === "TALB") out.album = decodeText(data);
    else if (id === "TCON") out.genre = cleanGenre(decodeText(data));
    else if (id === "USLT" && !out.lyrics) {
      try { out.lyrics = parseUslt(data); } catch { /* sin letra */ }
    }
    else if (id === "APIC" && !out.cover) {
      try { out.cover = parseApic(data); } catch { /* sin carátula */ }
    }
  }
  return out;
}

export function cleanYoutubeTitle(t) {
  return t
    .replace(/\s*[\(\[][^\)\]]*(official|oficial|video|vídeo|audio|lyric|letra|visualizer|hd|4k|remaster|mv)[^\)\]]*[\)\]]/gi, "")
    .replace(/\s*\|.*$/, "")
    .replace(/[_]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .replace(/^[-–—\s]+|[-–—\s]+$/g, "");
}

export function guessFromFilename(name) {
  let base = name.replace(/\.[a-z0-9]{2,5}$/i, "");
  base = base.replace(/^\d{1,3}[\s.\-_]+(?=\D)/, ""); // "01 - Canción"
  base = cleanYoutubeTitle(base);
  const parts = base.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) return { artist: parts[0].trim(), title: parts.slice(1).join(" - ").trim() };
  return { artist: "", title: base };
}

export function getDuration(blob) {
  return new Promise((resolve) => {
    const a = document.createElement("audio");
    const url = URL.createObjectURL(blob);
    const done = (d) => { URL.revokeObjectURL(url); a.removeAttribute("src"); resolve(d); };
    const timer = setTimeout(() => done(0), 8000);
    a.preload = "metadata";
    a.onloadedmetadata = () => { clearTimeout(timer); done(isFinite(a.duration) ? Math.round(a.duration) : 0); };
    a.onerror = () => { clearTimeout(timer); done(0); };
    a.src = url;
  });
}
