"""Pacofy - servidor para el PC.

Hace dos cosas:
  1. Sirve la app (carpeta principal del proyecto) para abrirla desde el iPhone.
  2. Convierte vídeos de YouTube a mp3 (por enlace o buscando por nombre).

Uso:  python pacofy_server.py   (o doble clic en iniciar.bat)
"""

import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import uuid
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlencode, urlparse
from urllib.request import Request, urlopen

try:
    import yt_dlp
except ImportError:  # se avisa al arrancar
    yt_dlp = None

try:
    import anthropic
except ImportError:
    anthropic = None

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

mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("text/javascript", ".js")

JOBS = {}
JOBS_LOCK = threading.Lock()
WORK_SEM = threading.Semaphore(2)  # como mucho 2 conversiones a la vez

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



# ---------- Sugerencias con IA (Claude) ----------
AI_MODEL = os.environ.get("PACOFY_MODEL", "claude-opus-5-5")
KEY_FILE = BASE / "clave_claude.txt"

AI_SCHEMA = {
    "type": "object",
    "properties": {
        "songs": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "artist": {"type": "string"},
                    "title": {"type": "string"},
                    "year": {"type": "integer"},
                    "why": {"type": "string"},
                },
                "required": ["artist", "title", "year", "why"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["songs"],
    "additionalProperties": False,
}

AI_SYSTEM = (
    "Eres el asistente musical de Pacofy, el reproductor personal de Francisco (España). "
    "Devuelves canciones reales y conocidas, con el artista y el título exactos tal como aparecen en YouTube, "
    "para poder buscarlas y descargarlas. Nunca inventes canciones. No repitas canciones que ya tiene. "
    "Devuelve como mucho el número de canciones que se pida (máximo 10). "
    "En 'why' explica en una frase corta, en español, por qué la eliges. "
    "Si la petición habla de listas de éxitos (por ejemplo número 1 en Los 40 Principales), "
    "elige solo canciones de las que estés seguro de que cumplen el criterio."
)


def ai_key():
    if os.environ.get("ANTHROPIC_API_KEY"):
        return os.environ["ANTHROPIC_API_KEY"].strip()
    if KEY_FILE.exists():
        return KEY_FILE.read_text(encoding="utf-8").strip()
    return ""


def ai_songs(mode, request_text, library):
    if anthropic is None:
        raise RuntimeError("Falta la librería de Claude en el PC. Cierra la ventana y abre iniciar.bat otra vez.")
    key = ai_key()
    if not key:
        raise RuntimeError("Falta la clave de Claude en el PC (archivo clave_claude.txt). Mira el LEEME.")
    lib = "\n".join(f"- {s.get('a') or '?'} - {s.get('t') or '?'}" + (f" ({s['g']})" if s.get("g") else "")
                     for s in library[:400])
    if mode == "suggest":
        ask = ("Mira la música que tengo y sugiéreme 10 canciones que no tenga y que creas que me van a gustar. "
               "Mezcla artistas que ya tengo con otros parecidos.")
    else:
        ask = f"Mi petición: {request_text.strip()[:500]}\nSi no digo cuántas, pon 10. Nunca más de 10."
    content = f"Música que ya tengo en Pacofy:\n{lib or '(todavía nada)'}\n\n{ask}"
    client = anthropic.Anthropic(api_key=key)
    try:
        resp = client.beta.messages.create(
            model=AI_MODEL,
            max_tokens=16000,
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
            system=AI_SYSTEM,
            output_config={"effort": "low", "format": {"type": "json_schema", "schema": AI_SCHEMA}},
            messages=[{"role": "user", "content": content}],
        )
    except anthropic.AuthenticationError:
        raise RuntimeError("La clave de Claude no es válida. Revisa clave_claude.txt.")
    except anthropic.PermissionDeniedError:
        raise RuntimeError("La clave de Claude no tiene permiso. Revisa tu cuenta en console.anthropic.com.")
    except anthropic.RateLimitError:
        raise RuntimeError("Demasiadas peticiones seguidas. Espera un minuto.")
    except anthropic.BadRequestError as e:
        if "credit" in str(e).lower() or "balance" in str(e).lower():
            raise RuntimeError("No queda saldo en tu cuenta de Claude. Recárgala en console.anthropic.com.")
        raise RuntimeError(f"Claude no ha aceptado la petición: {e.message}")
    except anthropic.APIStatusError as e:
        raise RuntimeError(f"Claude ha fallado ({e.status_code}). Prueba otra vez en un rato.")
    except anthropic.APIConnectionError:
        raise RuntimeError("El PC no puede conectar con Claude. ¿Tiene internet?")
    if resp.stop_reason == "refusal":
        raise RuntimeError("Claude no ha querido responder a esa petición. Prueba a decirlo de otra forma.")
    text = next((b.text for b in resp.content if b.type == "text"), "")
    songs = json.loads(text).get("songs", [])[:10]
    have = {(str(s.get("a", "")).lower(), str(s.get("t", "")).lower()) for s in library}
    return [s for s in songs if (s["artist"].lower(), s["title"].lower()) not in have]


def new_job(kind, value, title_hint=None):
    job_id = uuid.uuid4().hex[:12]
    job = {
        "id": job_id,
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
        "created": time.time(),
    }
    with JOBS_LOCK:
        JOBS[job_id] = job
    threading.Thread(target=run_job, args=(job_id,), daemon=True).start()
    return job


def update(job_id, **kw):
    with JOBS_LOCK:
        JOBS[job_id].update(kw)


def run_job(job_id):
    with WORK_SEM:
        job = JOBS[job_id]
        try:
            if yt_dlp is None:
                raise RuntimeError("Falta yt-dlp en el PC. Ejecuta iniciar.bat otra vez.")
            if not ffmpeg_available():
                raise RuntimeError("Falta ffmpeg en el PC (mira las instrucciones).")
            target = job["input"] if job["kind"] == "url" else f"ytsearch1:{job['input']}"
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
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(target, download=True)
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
        except Exception as e:  # noqa: BLE001
            msg = str(e)
            msg = re.sub(r"\x1b\[[0-9;]*m", "", msg).replace("ERROR: ", "")
            traceback.print_exc()
            update(job_id, status="error", error=msg[:300])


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
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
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

    def do_OPTIONS(self):
        self.send_response(HTTPStatus.NO_CONTENT)
        self.end_headers()

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/status":
            return self.send_json({"ok": True, "ytdlp": yt_dlp is not None, "ffmpeg": ffmpeg_available(),
                                   "version": yt_dlp.version.__version__ if yt_dlp else None, "mutagen": ID3 is not None, "ai": bool(anthropic and ai_key())})
        m = re.fullmatch(r"/api/jobs/([0-9a-f]{12})", path)
        if m:
            job = JOBS.get(m.group(1))
            return self.send_json(job) if job else self.send_json({"error": "No existe"}, 404)
        m = re.fullmatch(r"/api/files/([0-9a-f]{12})\.(mp3|jpg)", path)
        if m:
            f = DATA_DIR / f"{m.group(1)}.{m.group(2)}"
            if not f.exists():
                return self.send_json({"error": "No existe"}, 404)
            data = f.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg" if m.group(2) == "mp3" else "image/jpeg")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        return super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/api/ai":
            return self.handle_ai()
        if path != "/api/jobs":
            return self.send_json({"error": "No existe"}, 404)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length > 200_000:
                return self.send_json({"error": "Demasiado grande"}, 413)
            payload = json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, json.JSONDecodeError):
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
                jobs.append(new_job("url", text))
            else:
                jobs.append(new_job("search", text[:200]))
        return self.send_json({"jobs": jobs})

    def handle_ai(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length > 500_000:
                return self.send_json({"error": "Demasiado grande"}, 413)
            payload = json.loads(self.rfile.read(length) or b"{}")
            mode = payload.get("mode")
            if mode not in ("suggest", "params"):
                return self.send_json({"error": "Modo no válido"}, 400)
            if mode == "params" and not str(payload.get("request", "")).strip():
                return self.send_json({"error": "Dime qué canciones quieres"}, 400)
            library = [x for x in (payload.get("library") or []) if isinstance(x, dict)]
            songs = ai_songs(mode, str(payload.get("request", "")), library)
            return self.send_json({"songs": songs})
        except RuntimeError as e:
            return self.send_json({"error": str(e)}, 502)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            return self.send_json({"error": f"Error inesperado: {e}"}, 500)


def main():
    print("=" * 52)
    print("  Pacofy - servidor del PC")
    print("=" * 52)
    if yt_dlp is None:
        print("! Falta yt-dlp. Ejecuta: pip install -U yt-dlp")
    else:
        print(f"  yt-dlp {yt_dlp.version.__version__}")
    print("  mutagen (letras y carátula en el mp3):", "OK" if ID3 else "NO (ejecuta iniciar.bat)")
    print("  Sugerencias con IA:", "OK" if (anthropic and ai_key()) else "sin clave (mira LEEME)")
    print("  ffmpeg:", "OK" if ffmpeg_available() else "NO ENCONTRADO (instálalo, mira LEEME)")
    print(f"  App en:  http://localhost:{PORT}")
    print("  Deja esta ventana abierta mientras conviertes.")
    print("=" * 52)
    threading.Thread(target=cleanup_loop, daemon=True).start()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
