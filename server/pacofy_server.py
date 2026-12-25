"""Pacofy - servidor para el PC.

Hace dos cosas:
  1. Sirve la app (carpeta principal del proyecto) para abrirla desde el iPhone.
  2. Convierte vídeos de YouTube a mp3 (por enlace o buscando por nombre).

Uso:  python pacofy_server.py   (o doble clic en iniciar.bat)
"""

import hmac
import json
import secrets
import mimetypes
import os
import random
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import unicodedata
import uuid
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlencode, urlparse
from urllib.request import Request, urlopen

try:
    import yt_dlp
except ImportError:  # se avisa al arrancar
    yt_dlp = None

try:
    from mutagen.id3 import APIC, ID3, SYLT, TALB, TIT2, TPE1, TPE2, USLT, ID3NoHeaderError
except ImportError:  # sin mutagen no se escriben letra ni carátula dentro del mp3
    ID3 = None

BASE = Path(__file__).resolve().parent
WEB_DIR = BASE.parent.resolve()  # la app está en la raíz del proyecto
DATA_DIR = BASE / "descargas"
DATA_DIR.mkdir(exist_ok=True)
PORT = int(os.environ.get("PACOFY_PORT", "8765"))
MP3_QUALITY = os.environ.get("PACOFY_KBPS", "160")  # 160 kbps: buena calidad y poco peso
KEEP_SECONDS = 24 * 3600  # los mp3 se borran del PC al día siguiente
BACKUP_DIR = Path(os.environ.get("PACOFY_COPIA", str(BASE / "copia")))
(BACKUP_DIR / "audio").mkdir(parents=True, exist_ok=True)
(BACKUP_DIR / "covers").mkdir(parents=True, exist_ok=True)
SONG_ID = r"[A-Za-z0-9-]{1,64}"
NORM_SEM = threading.Semaphore(2)
LOUDNORM = "loudnorm=I=-14:TP=-1.5:LRA=11"  # mismo volumen para todas las canciones

USERS_FILE = Path(os.environ.get("PACOFY_USUARIOS", str(BASE / "usuarios.json")))
USERS_LOCK = threading.Lock()
NAME_RE = re.compile(r"^[A-Za-zÁÉÍÓÚÜÑáéíóúüñ][A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9 ]{0,29}$")
RESERVED = {"audio", "covers", "usuarios"}
ADMIN_NAME = "Paco"


def new_code():
    abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # sin letras que se confundan (O/0, I/1)
    return "".join(secrets.choice(abc) for _ in range(10))


def load_users():
    if USERS_FILE.exists():
        try:
            return json.loads(USERS_FILE.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            print("! No se pudo leer", USERS_FILE)
            raise
    users = {ADMIN_NAME: {"code": new_code(), "admin": True, "active": True, "created": time.time(),
                          "conversions": 0, "last_seen": 0}}
    save_users(users)
    return users


def save_users(users):
    tmp = USERS_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(users, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(USERS_FILE)


USERS = load_users()


def find_user(name):
    for k in USERS:
        if k.lower() == (name or "").strip().lower():
            return k
    return None


def user_backup_dir(name):
    """Paco (el administrador) usa la carpeta de siempre; cada usuario, su subcarpeta."""
    d = BACKUP_DIR if USERS.get(name, {}).get("admin") else BACKUP_DIR / name
    (d / "audio").mkdir(parents=True, exist_ok=True)
    (d / "covers").mkdir(parents=True, exist_ok=True)
    return d


mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("text/javascript", ".js")

JOBS = {}
JOBS_LOCK = threading.Lock()
# Las canciones se convierten de una en una y con pausas: si se le piden muchas seguidas, YouTube frena al PC.
# Son los tiempos que recomienda yt-dlp (opción "-t sleep").
QUEUE = []  # ids en espera, por orden de llegada
QUEUE_COND = threading.Condition(JOBS_LOCK)
PAUSE_MIN = float(os.environ.get("PACOFY_PAUSA_MIN", "10"))  # segundos entre una canción y la siguiente
PAUSE_MAX = float(os.environ.get("PACOFY_PAUSA_MAX", "20"))
REQUEST_PAUSE = 0.75  # segundos entre las peticiones de una misma canción
MAX_ALTERNATIVES = 5  # si un vídeo no se deja descargar, cuántos vídeos más de la misma canción se prueban

BLOCK_RE = re.compile(r"not a bot|HTTP Error 429|too many requests|rate-limited|try again later", re.I)
FORBIDDEN_RE = re.compile(r"HTTP Error 403", re.I)
BLOCK_MSG = "YouTube ha frenado las descargas. Espera unas horas y pulsa «Reintentar»."
FORBIDDEN_MSG = "YouTube ha rechazado esta descarga. Prueba a reintentarla más tarde."

YOUTUBE_RE = re.compile(r"^https?://([a-z0-9-]+\.)*(youtube\.com|youtu\.be|youtube-nocookie\.com)/", re.I)


def ffmpeg_available():
    return shutil.which("ffmpeg") is not None


def clean_title(title, artist):
    """Quita adornos típicos de los títulos de YouTube."""
    t = title or ""
    t = re.sub(r"\s*[\(\[][^\)\]]*(official|oficial|video|vídeo|audio|lyric|letra|visualizer|hd|4k|remaster)[^\)\]]*[\)\]]", "", t, flags=re.I)
    t = re.sub(r"\s*\|.*$", "", t)
    t = t.strip(" -–—")
    if " - " in t:
        a, b = t.split(" - ", 1)
        if not artist or artist.lower() in a.lower() or a.lower() in (artist or "").lower():
            return a.strip(), b.strip()
    return (artist or "").strip(), t.strip()


# ---------- Letras (LRCLIB, gratis y sin cuenta) ----------
LRC_LINE = re.compile(r"^\[(\d+):(\d+(?:\.\d+)?)\]\s?(.*)$")


def http_json(url):
    req = Request(url, headers={"User-Agent": "Pacofy/1.1 (uso personal)"})
    with urlopen(req, timeout=12) as r:
        return json.loads(r.read().decode("utf-8"))


def fetch_lyrics(artist, title, duration=0):
    """Devuelve {"synced": "...lrc...", "plain": "..."} o None."""
    if not title:
        return None
    try:
        params = {"artist_name": artist or "", "track_name": title}
        if duration:
            params["duration"] = int(duration)
        try:
            hit = http_json("https://lrclib.net/api/get?" + urlencode(params))
            if hit and (hit.get("syncedLyrics") or hit.get("plainLyrics")):
                return {"synced": hit.get("syncedLyrics") or "", "plain": hit.get("plainLyrics") or ""}
        except Exception:  # noqa: BLE001 - 404 si no hay coincidencia exacta
            pass
        q = {"track_name": title}
        if artist:
            q["artist_name"] = artist
        results = http_json("https://lrclib.net/api/search?" + urlencode(q)) or []
        results = [r for r in results if r.get("syncedLyrics") or r.get("plainLyrics")]
        if not results:
            return None
        if duration:
            results.sort(key=lambda r: (not r.get("syncedLyrics"), abs((r.get("duration") or 0) - duration)))
            if abs((results[0].get("duration") or 0) - duration) > 15:
                results.sort(key=lambda r: not r.get("syncedLyrics"))
        best = results[0]
        return {"synced": best.get("syncedLyrics") or "", "plain": best.get("plainLyrics") or ""}
    except Exception:  # noqa: BLE001
        traceback.print_exc()
        return None


def lrc_to_sylt(lrc):
    out = []
    for line in (lrc or "").splitlines():
        m = LRC_LINE.match(line.strip())
        if m:
            ms = int((int(m.group(1)) * 60 + float(m.group(2))) * 1000)
            out.append((m.group(3), ms))
    return out


def square_cover(jpg):
    """Recorta la miniatura de YouTube (16:9) a cuadrado, como una carátula de disco."""
    if not jpg.exists():
        return
    tmp = jpg.with_name(jpg.stem + "_sq.jpg")
    cmd = ["ffmpeg", "-loglevel", "error", "-y", "-i", str(jpg),
           "-vf", "crop='min(iw,ih)':'min(iw,ih)',scale=600:600", "-q:v", "3", str(tmp)]
    if subprocess.run(cmd, check=False).returncode == 0 and tmp.exists():
        tmp.replace(jpg)


def write_tags(mp3, title, artist, album, jpg, lyrics):
    """Etiquetas ID3 v2.3: es la versión que mejor leen coches y equipos de música."""
    if ID3 is None:
        return
    try:
        tags = ID3(str(mp3))
    except ID3NoHeaderError:
        tags = ID3()
    tags.delall("APIC")
    tags.delall("USLT")
    tags.delall("SYLT")
    tags.add(TIT2(encoding=3, text=title))
    if artist:
        tags.add(TPE1(encoding=3, text=artist))
        tags.add(TPE2(encoding=3, text=artist))
    tags.add(TALB(encoding=3, text=album or title))
    if jpg.exists():
        tags.add(APIC(encoding=3, mime="image/jpeg", type=3, desc="Cover", data=jpg.read_bytes()))
    if lyrics:
        plain = lyrics.get("plain") or re.sub(r"^\[[^\]]*\]\s?", "", lyrics.get("synced") or "", flags=re.M)
        if plain:
            tags.add(USLT(encoding=3, lang="spa", desc="", text=plain))
        sylt = lrc_to_sylt(lyrics.get("synced"))
        if sylt:
            tags.add(SYLT(encoding=3, lang="spa", format=2, type=1, desc="", text=sylt))
    tags.save(str(mp3), v2_version=3)



def normalize_file(src, dst):
    """Iguala el volumen (y deja solo el audio, en mp3). Devuelve True si ha ido bien."""
    cmd = ["ffmpeg", "-loglevel", "error", "-y", "-i", str(src), "-vn", "-map", "0:a:0",
           "-af", LOUDNORM, "-ar", "44100", "-c:a", "libmp3lame", "-b:a", f"{MP3_QUALITY}k", str(dst)]
    return subprocess.run(cmd, check=False).returncode == 0 and Path(dst).exists()


def new_job(kind, value, owner, title_hint=None):
    job_id = uuid.uuid4().hex[:12]
    job = {
        "id": job_id,
        "owner": owner,
        "kind": kind,  # "url" o "search"
        "input": value,
        "status": "en_cola",  # en_cola, descargando, convirtiendo, listo, error
        "progress": 0,
        "error": None,
        "title": title_hint or value,
        "artist": "",
        "album": "",
        "duration": 0,
        "source_url": value if kind == "url" else "",
        "has_cover": False,
        "blocked": False,  # True si YouTube ha frenado al PC
        "alternative": 0,  # qué otro vídeo se está probando, y de cuántos
        "alternatives": 0,
        "created": time.time(),
    }
    with QUEUE_COND:
        JOBS[job_id] = job
        QUEUE.append(job_id)
        QUEUE_COND.notify()
    return dict(job)


LIVE_WORDS = re.compile(
    r"\b(live|en directo|directo|en vivo|vivo|concierto|concert|in concert|tour|gira|festival|unplugged|"
    r"full show|show completo|mtv|session|sessions|acústico|acustico|acoustic|karaoke|cover|instrumental|"
    r"reaction|reacción|8d|slowed|sped up|remix|bootleg|rehearsal|ensayo|medley|tribute|tributo)\b", re.I)
GOOD_WORDS = re.compile(r"official (audio|video|music video)|vídeo oficial|video oficial|audio oficial|remaster", re.I)


def words(text):
    """Palabras sin acentos ni mayúsculas, para comparar títulos."""
    t = unicodedata.normalize("NFD", text or "").encode("ascii", "ignore").decode().lower().replace("'", "")
    return set(re.findall(r"[a-z0-9]+", t))


def same_song(query, entry):
    """¿Es este vídeo la canción pedida? Para no guardar otra canción distinta como si fuera esta:
    el título tiene que estar entero, y del artista, al menos una palabra (en el título o en el canal)."""
    q = re.sub(r"^\s*\d{1,3}[.)]\s+", "", query)  # "43. Artista - Canción"
    q = re.sub(r"[\(\[][^\)\]]*[\)\]]", " ", q)  # "(2014)", "[Remastered]"
    parts = re.split(r"\s+[-–—]\s+", q.strip(), maxsplit=1)
    title = words(entry.get("title"))
    everything = title | words(entry.get("channel") or entry.get("uploader"))
    if len(parts) == 1:
        return bool(words(q)) and words(q) <= everything
    artist = words(parts[0]) - {"feat", "ft", "featuring", "the", "and", "y", "el", "la", "los", "las", "de"}
    song = words(re.sub(r"\b(feat|ft|featuring)\b.*$", "", parts[1], flags=re.I))
    # Los canales juntan las palabras: "MarkRonsonVEVO"
    by_artist = not artist or any(a == w or (len(a) > 3 and a in w) for a in artist for w in everything)
    return bool(song) and song <= title and by_artist


def find_videos(query):
    """Busca en YouTube y devuelve los vídeos que se pueden probar, el mejor primero: la versión de estudio
    u oficial, nada de directos ni conciertos (salvo que se pida expresamente, p. ej. «Estopa - La raja de
    tu falda en directo»). Es una sola búsqueda: los demás vídeos salen de los mismos resultados."""
    want_live = bool(LIVE_WORDS.search(query))
    opts = {"quiet": True, "no_warnings": True, "extract_flat": True, "noplaylist": True,
            "sleep_interval_requests": REQUEST_PAUSE}
    with yt_dlp.YoutubeDL(opts) as ydl:
        res = ydl.extract_info(f"ytsearch10:{query}", download=False) or {}
    entries = [e for e in res.get("entries") or [] if e and e.get("id")]
    if not entries:
        raise RuntimeError("No he encontrado nada en YouTube con ese nombre.")
    scored = []
    for i, e in enumerate(entries):
        title = e.get("title") or ""
        channel = e.get("channel") or e.get("uploader") or ""
        dur = e.get("duration") or 0
        live = bool(LIVE_WORDS.search(title)) or e.get("live_status") in ("is_live", "was_live", "post_live")
        if not want_live and live:
            continue
        if dur and (dur > 600 or dur < 60):  # ni conciertos enteros ni trocitos
            continue
        score = -i  # en igualdad, lo que YouTube pone primero
        if want_live and live:
            score += 10
        if channel.endswith(" - Topic"):
            score += 6  # audio de estudio subido por la discográfica
        if GOOD_WORDS.search(title):
            score += 4
        if "vevo" in channel.lower():
            score += 3
        scored.append((score, e))
    ranked = [e for _, e in sorted(scored, key=lambda x: -x[0])] or entries[:1]
    others = [e for e in ranked[1:] if same_song(query, e)][:MAX_ALTERNATIVES]
    return [f"https://www.youtube.com/watch?v={e['id']}" for e in ranked[:1] + others]


def update(job_id, **kw):
    with JOBS_LOCK:
        JOBS[job_id].update(kw)


def next_job(last_owner):
    """Saca de la cola la siguiente canción. Si esperan varios usuarios, se van turnando."""
    with QUEUE_COND:
        while True:
            while not QUEUE:
                QUEUE_COND.wait()
            owners = list(dict.fromkeys(JOBS[k]["owner"] for k in QUEUE if k in JOBS))
            if not owners:  # ya se habían borrado por antiguas
                QUEUE.clear()
                continue
            # El dueño de la última canción pasa al final del turno.
            order = owners if last_owner not in owners else [o for o in owners if o != last_owner] + [last_owner]
            job_id = next(k for k in QUEUE if k in JOBS and JOBS[k]["owner"] == order[0])
            QUEUE.remove(job_id)
            return job_id


def stop_queue():
    """YouTube ha dicho basta: no se le pide nada más. Lo que esperaba queda para reintentar."""
    with QUEUE_COND:
        for k in QUEUE:
            if k in JOBS:
                JOBS[k].update(status="error", error=BLOCK_MSG, blocked=True)
        n = len(QUEUE)
        QUEUE.clear()
    print(f"! YouTube ha frenado las descargas. Cola parada ({n} canciones en espera). Prueba dentro de unas horas.")


youtube_done = None  # cuándo se terminó de usar YouTube por última vez


def pause():
    """Espera entre un vídeo y el siguiente, contando desde la última vez que se usó YouTube."""
    if youtube_done is not None:
        wait = youtube_done + random.uniform(PAUSE_MIN, PAUSE_MAX) - time.monotonic()
        if wait > 0:
            time.sleep(wait)


def work_loop():
    """Un solo trabajador: una canción, una pausa, la siguiente."""
    global youtube_done
    owner = None
    forbidden = 0  # canciones seguidas rechazadas (403)
    while True:
        job_id = next_job(owner)
        pause()
        owner = JOBS[job_id]["owner"] if job_id in JOBS else None
        try:
            result = run_job(job_id)
        except Exception:  # noqa: BLE001 - un fallo raro no puede dejar la cola parada para siempre
            traceback.print_exc()
            result = "error"
        youtube_done = time.monotonic()
        # Una canción rechazada puede ser cosa de sus vídeos; dos seguidas ya son un freno.
        forbidden = forbidden + 1 if result == "403" else 0
        if forbidden >= 2:
            update(job_id, error=BLOCK_MSG, blocked=True)
        if result == "frenado" or forbidden >= 2:
            forbidden = 0
            stop_queue()


def download_first(job_id, targets, opts):
    """Descarga el primer vídeo que se deje. Si uno falla, prueba el siguiente, con su pausa.
    Si YouTube frena al PC no se prueba ninguno más: solo serviría para alargar el freno."""
    global youtube_done
    for n, target in enumerate(targets):
        if n:
            print(f"  Ese vídeo no se puede descargar. Probando otro ({n} de {len(targets) - 1})...")
            update(job_id, status="descargando", progress=0, alternative=n, alternatives=len(targets) - 1)
            for f in DATA_DIR.glob(f"{job_id}.*"):  # restos del vídeo anterior
                f.unlink(missing_ok=True)
            pause()
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                return ydl.extract_info(target, download=True)
        except yt_dlp.utils.DownloadError as e:
            youtube_done = time.monotonic()
            if BLOCK_RE.search(str(e)) or n == len(targets) - 1:
                raise


def run_job(job_id):
    """Convierte una canción. Devuelve "listo", "frenado", "403" o "error"."""
    job = JOBS[job_id]
    try:
        if yt_dlp is None:
            raise RuntimeError("Falta yt-dlp en el PC. Ejecuta iniciar.bat otra vez.")
        if not ffmpeg_available():
            raise RuntimeError("Falta ffmpeg en el PC (mira las instrucciones).")
        # Con un enlace se baja justo ese vídeo; con un nombre hay varios candidatos.
        targets = [job["input"]] if job["kind"] == "url" else find_videos(job["input"])
        out_tmpl = str(DATA_DIR / f"{job_id}.%(ext)s")

        def hook(d):
            if d.get("status") == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                pct = int(d.get("downloaded_bytes", 0) * 90 / total) if total else 0
                update(job_id, status="descargando", progress=pct)
            elif d.get("status") == "finished":
                update(job_id, status="convirtiendo", progress=92)

        opts = {
            "format": "bestaudio/best",
            "outtmpl": out_tmpl,
            "noplaylist": True,
            "sleep_interval_requests": REQUEST_PAUSE,
            "quiet": True,
            "no_warnings": True,
            "writethumbnail": True,
            "progress_hooks": [hook],
            "postprocessors": [
                {"key": "FFmpegExtractAudio", "preferredcodec": "mp3", "preferredquality": MP3_QUALITY},
                {"key": "FFmpegThumbnailsConvertor", "format": "jpg"},
            ],
        }
        update(job_id, status="descargando")
        info = download_first(job_id, targets, opts)
        if info and info.get("entries"):
            entries = [e for e in info["entries"] if e]
            if not entries:
                raise RuntimeError("No he encontrado nada en YouTube con ese nombre.")
            info = entries[0]
        artist_guess = info.get("artist") or info.get("creator") or ""
        if not artist_guess:
            artist_guess = re.sub(r"\s*(- Topic|VEVO|Official)$", "", info.get("uploader") or info.get("channel") or "", flags=re.I)
        title = info.get("track") or info.get("title") or job["input"]
        if info.get("track"):
            artist = artist_guess
        else:
            artist, title = clean_title(title, artist_guess)
        if job["kind"] == "search" and not info.get("track") and " - " in job["input"]:
            # Si escribiste "Artista - Canción", eso manda
            a, t = job["input"].split(" - ", 1)
            artist, title = a.strip(), t.strip()
        mp3 = DATA_DIR / f"{job_id}.mp3"
        if not mp3.exists():
            raise RuntimeError("La conversión no ha generado el mp3.")
        update(job_id, status="convirtiendo", progress=95)
        jpg = DATA_DIR / f"{job_id}.jpg"
        square_cover(jpg)
        tmp = DATA_DIR / f"{job_id}_norm.mp3"
        with NORM_SEM:
            if normalize_file(mp3, tmp):
                tmp.replace(mp3)
        lyrics = fetch_lyrics(artist, title, int(info.get("duration") or 0))
        try:
            write_tags(mp3, title, artist, info.get("album") or "", jpg, lyrics)
        except Exception:  # noqa: BLE001 - las etiquetas no deben impedir tener la canción
            traceback.print_exc()
        update(
            job_id,
            status="listo",
            progress=100,
            title=title,
            artist=artist,
            album=info.get("album") or "",
            duration=int(info.get("duration") or 0),
            source_url=info.get("webpage_url") or job["source_url"],
            has_cover=(DATA_DIR / f"{job_id}.jpg").exists(),
            size=mp3.stat().st_size,
            lyrics_synced=(lyrics or {}).get("synced", ""),
            lyrics_plain=(lyrics or {}).get("plain", ""),
        )
        return "listo"
    except Exception as e:  # noqa: BLE001
        msg = str(e)
        msg = re.sub(r"\x1b\[[0-9;]*m", "", msg).replace("ERROR: ", "")
        traceback.print_exc()
        if BLOCK_RE.search(msg):
            update(job_id, status="error", error=BLOCK_MSG, blocked=True)
            return "frenado"
        tried = job["alternative"] + 1
        many = f"No se ha podido descargar ninguno de los {tried} vídeos que he probado." if tried > 1 else None
        if FORBIDDEN_RE.search(msg):
            update(job_id, status="error", error=many or FORBIDDEN_MSG)
            return "403"
        if many:
            msg = many
        update(job_id, status="error", error=msg[:300])
        return "error"


def cleanup_loop():
    while True:
        now = time.time()
        for f in DATA_DIR.iterdir():
            try:
                if now - f.stat().st_mtime > KEEP_SECONDS:
                    f.unlink()
            except OSError:
                pass
        with JOBS_LOCK:
            for k in [k for k, j in JOBS.items() if now - j["created"] > KEEP_SECONDS]:
                del JOBS[k]
        time.sleep(3600)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(WEB_DIR), **kw)

    def log_message(self, fmt, *args):
        if "/api/jobs/" in (self.path or "") and self.command == "GET":
            return  # no llenar la consola con las consultas de estado
        sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Pacofy-User, X-Pacofy-Code")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        if self.path.endswith(("sw.js", ".html", "/")) or self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def current_user(self):
        """Devuelve el nombre del usuario si su código es correcto (y no está desactivado)."""
        name = find_user(unquote(self.headers.get("X-Pacofy-User", "")))
        code = self.headers.get("X-Pacofy-Code", "").strip().upper()
        if not name or not code or not hmac.compare_digest(USERS[name]["code"], code):
            if self.headers.get("X-Pacofy-Code"):
                time.sleep(1)  # frena a quien intente adivinar códigos
            return None
        with USERS_LOCK:
            USERS[name]["last_seen"] = time.time()
        return name

    def require_user(self):
        name = self.current_user()
        if not name:
            self.send_json({"error": "Usuario o código incorrecto. Contacta con Paco."}, 401)
            return None
        if not USERS[name].get("active", True):
            self.send_json({"error": "Usuario desactivado. Contacta con Paco."}, 403)
            return None
        return name

    def read_json(self, limit=200_000):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length > limit:
                return None
            return json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, json.JSONDecodeError):
            return None

    def admin_users(self):
        out = []
        for n, u in USERS.items():
            d = BACKUP_DIR if u.get("admin") else BACKUP_DIR / n
            songs = len([f for f in (d / "audio").iterdir() if not f.name.endswith(".part")]) if (d / "audio").exists() else 0
            out.append({"name": n, "code": u["code"], "admin": bool(u.get("admin")), "active": u.get("active", True),
                        "conversions": u.get("conversions", 0), "last_seen": u.get("last_seen", 0),
                        "backup_songs": songs, "folder": str(d)})
        return out

    def read_body_to(self, dest, limit=2_000_000_000):
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > limit:
            return False
        tmp = Path(str(dest) + ".part")
        with open(tmp, "wb") as f:
            left = length
            while left > 0:
                chunk = self.rfile.read(min(1 << 20, left))
                if not chunk:
                    break
                f.write(chunk)
                left -= len(chunk)
        if left:
            tmp.unlink(missing_ok=True)
            return False
        tmp.replace(dest)
        return True

    def send_file(self, f, ctype):
        size = f.stat().st_size
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(size))
        self.end_headers()
        with open(f, "rb") as fh:
            shutil.copyfileobj(fh, self.wfile, 1 << 20)

    def do_OPTIONS(self):
        self.send_response(HTTPStatus.NO_CONTENT)
        self.end_headers()

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/status":
            name = self.current_user()
            return self.send_json({"ok": True, "ytdlp": yt_dlp is not None, "ffmpeg": ffmpeg_available(),
                                   "version": yt_dlp.version.__version__ if yt_dlp else None, "mutagen": ID3 is not None,
                                   "users": True, "user": name, "active": bool(name and USERS[name].get("active", True)),
                                   "admin": bool(name and USERS[name].get("admin"))})
        if path.startswith("/api/"):
            user = self.require_user()
            if not user:
                return
            if path == "/api/admin/users":
                if not USERS[user].get("admin"):
                    return self.send_json({"error": "Solo Paco"}, 403)
                return self.send_json({"users": self.admin_users()})
            bdir = user_backup_dir(user)
            if path == "/api/backup":
                meta_f = bdir / "pacofy.json"
                meta = json.loads(meta_f.read_text(encoding="utf-8")) if meta_f.exists() else None
                return self.send_json({
                    "meta": meta,
                    "audio": [f.name for f in (bdir / "audio").iterdir() if not f.name.endswith(".part")],
                    "covers": [f.name for f in (bdir / "covers").iterdir() if not f.name.endswith(".part")],
                    "folder": str(bdir),
                })
            m = re.fullmatch(rf"/api/backup/(audio|covers)/({SONG_ID})", path)
            if m:
                f = bdir / m.group(1) / m.group(2)
                if not f.exists():
                    return self.send_json({"error": "No existe"}, 404)
                return self.send_file(f, "application/octet-stream")
            m = re.fullmatch(r"/api/jobs/([0-9a-f]{12})", path)
            if m:
                job = JOBS.get(m.group(1))
                if not job or job.get("owner") != user:
                    return self.send_json({"error": "No existe"}, 404)
                return self.send_json(job)
            m = re.fullmatch(r"/api/files/([0-9a-f]{12})\.(mp3|jpg)", path)
            if m:
                job = JOBS.get(m.group(1))
                f = DATA_DIR / f"{m.group(1)}.{m.group(2)}"
                if not job or job.get("owner") != user or not f.exists():
                    return self.send_json({"error": "No existe"}, 404)
                return self.send_file(f, "audio/mpeg" if m.group(2) == "mp3" else "image/jpeg")
            return self.send_json({"error": "No existe"}, 404)
        # Solo se sirve la app: nunca la carpeta del servidor (copias, usuarios...) ni archivos ocultos.
        parts = [p for p in unquote(path).replace("\\", "/").split("/") if p]
        if parts and (parts[0].lower() == "server" or any(p.startswith(".") for p in parts)):
            return self.send_json({"error": "No existe"}, 404)
        return super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        user = self.require_user()
        if not user:
            return
        if path.startswith("/api/admin/"):
            if not USERS[user].get("admin"):
                return self.send_json({"error": "Solo Paco"}, 403)
            body = self.read_json()
            if body is None:
                return self.send_json({"error": "Petición no válida"}, 400)
            if path == "/api/admin/users":
                name = str(body.get("name", "")).strip()
                name = name[:1].upper() + name[1:]
                if not NAME_RE.match(name) or name.lower() in RESERVED:
                    return self.send_json({"error": "Nombre no válido (solo letras, números y espacios)"}, 400)
                if find_user(name):
                    return self.send_json({"error": "Ya existe ese usuario"}, 400)
                with USERS_LOCK:
                    USERS[name] = {"code": new_code(), "admin": False, "active": True, "created": time.time(),
                                   "conversions": 0, "last_seen": 0}
                    save_users(USERS)
                print(f"  Nuevo usuario: {name}")
                return self.send_json({"users": self.admin_users()})
            m = re.fullmatch(r"/api/admin/users/([^/]+)", path)
            name = find_user(unquote(m.group(1))) if m else None
            if not name:
                return self.send_json({"error": "No existe"}, 404)
            with USERS_LOCK:
                if "active" in body and not USERS[name].get("admin"):
                    USERS[name]["active"] = bool(body["active"])
                if body.get("new_code"):
                    USERS[name]["code"] = new_code()
                save_users(USERS)
            return self.send_json({"users": self.admin_users()})
        bdir = user_backup_dir(user)
        m = re.fullmatch(rf"/api/backup/(audio|covers)/({SONG_ID})", path)
        if m:
            ok = self.read_body_to(bdir / m.group(1) / m.group(2))
            return self.send_json({"ok": ok}, 200 if ok else 400)
        if path == "/api/backup/meta":
            dest = bdir / "pacofy.json"
            if not self.read_body_to(dest, 50_000_000):
                return self.send_json({"error": "Copia vacía"}, 400)
            stamp = time.strftime("%Y%m%d")
            shutil.copy(dest, bdir / f"pacofy-{stamp}.json")  # una copia de las listas por día
            return self.send_json({"ok": True})
        if path == "/api/normalize":
            src = DATA_DIR / f"norm_{uuid.uuid4().hex[:12]}.in"
            dst = src.with_suffix(".mp3")
            try:
                if not self.read_body_to(src, 1_000_000_000):
                    return self.send_json({"error": "Archivo vacío"}, 400)
                with NORM_SEM:
                    ok = normalize_file(src, dst)
                if not ok:
                    return self.send_json({"error": "No se pudo igualar el volumen"}, 500)
                return self.send_file(dst, "audio/mpeg")
            finally:
                src.unlink(missing_ok=True)
                dst.unlink(missing_ok=True)
        if path != "/api/jobs":
            return self.send_json({"error": "No existe"}, 404)
        payload = self.read_json()
        if payload is None:
            return self.send_json({"error": "Petición no válida"}, 400)
        items = payload.get("items") or []
        if not isinstance(items, list) or not items or len(items) > 200:
            return self.send_json({"error": "Manda entre 1 y 200 canciones"}, 400)
        jobs = []
        for raw in items:
            text = str(raw).strip()
            if not text:
                continue
            if text.lower().startswith("http"):
                if not YOUTUBE_RE.match(text):
                    jobs.append({"input": text, "status": "error", "error": "Solo acepto enlaces de YouTube"})
                    continue
                jobs.append(new_job("url", text, user))
            else:
                jobs.append(new_job("search", text[:200], user))
        with USERS_LOCK:
            USERS[user]["conversions"] = USERS[user].get("conversions", 0) + len(jobs)
            save_users(USERS)
        return self.send_json({"jobs": jobs})


def main():
    print("=" * 52)
    print("  Pacofy - servidor del PC")
    print("=" * 52)
    if yt_dlp is None:
        print("! Falta yt-dlp. Ejecuta: pip install -U yt-dlp")
    else:
        print(f"  yt-dlp {yt_dlp.version.__version__}")
    print("  mutagen (letras y carátula en el mp3):", "OK" if ID3 else "NO (ejecuta iniciar.bat)")
    print("  ffmpeg:", "OK" if ffmpeg_available() else "NO ENCONTRADO (instálalo, mira LEEME)")
    print(f"  App en:  http://localhost:{PORT}")
    print(f"  Copias de seguridad en: {BACKUP_DIR}")
    print(f"  Usuarios: {', '.join(USERS)}")
    adm = next((n for n, u in USERS.items() if u.get("admin")), None)
    if adm:
        print(f"  Código de administrador ({adm}): {USERS[adm]['code']}")
    print("  Deja esta ventana abierta mientras conviertes.")
    print("=" * 52)
    threading.Thread(target=cleanup_loop, daemon=True).start()
    threading.Thread(target=work_loop, daemon=True).start()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
