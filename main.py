import base64, hashlib, html, json, os, re, shutil, threading, urllib.error, urllib.request
from concurrent.futures import Future, TimeoutError as FutureTimeout
from pathlib import Path

import nh3
import psycopg
from fastapi import APIRouter, Depends, FastAPI, Header, HTTPException, Request, Response
from fastapi.staticfiles import StaticFiles
from psycopg.rows import dict_row
from pydantic import BaseModel

DB = os.environ["DATABASE_URL"]
KEY = os.environ.get("BOOKSTUDIO_KEY", "")
TAGS = {"b", "i", "u", "em", "strong", "h2", "p", "br", "div"}

# ---------------------------------------------------------------------------
# Narrator.  Default engine: Kokoro-82M (open model, runs on this server, no API key, no per-character cost).
# Optional extra: Google Cloud TTS (Chirp 3: HD) voices appear too, but only if GOOGLE_TTS_KEY is set.
# ---------------------------------------------------------------------------
GKEY = os.environ.get("GOOGLE_TTS_KEY", "")

KOKORO_VOICES = {
    "af_heart": "Heart (warm, female)",
    "af_bella": "Bella (expressive, female)",
    "af_nicole": "Nicole (soft, female)",
    "af_sarah": "Sarah (natural, female)",
    "bf_emma": "Emma (British, female)",
    "bf_isabella": "Isabella (British, female)",
    "am_michael": "Michael (clear, male)",
    "am_fenrir": "Fenrir (deep, male)",
    "am_puck": "Puck (lively, male)",
    "bm_george": "George (British, male)",
    "bm_fable": "Fable (British storyteller, male)",
    "bm_lewis": "Lewis (British, male)",
}
GOOGLE_VOICES = {
    "en-US-Chirp3-HD-Charon": "Google Charon (informative, male)",
    "en-US-Chirp3-HD-Algieba": "Google Algieba (smooth, male)",
    "en-US-Chirp3-HD-Achird": "Google Achird (friendly, male)",
    "en-US-Chirp3-HD-Sulafat": "Google Sulafat (warm, female)",
    "en-US-Chirp3-HD-Aoede": "Google Aoede (breezy, female)",
    "en-US-Chirp3-HD-Gacrux": "Google Gacrux (mature, female)",
}
DEFAULT_VOICE = os.environ.get("TTS_DEFAULT_VOICE", "af_heart")
if DEFAULT_VOICE not in KOKORO_VOICES and DEFAULT_VOICE not in GOOGLE_VOICES:
    DEFAULT_VOICE = "af_heart"

TTS_MAX = 4500        # characters per request (the reader sends ~1800)
CACHE_ROWS = int(os.environ.get("TTS_CACHE_ROWS", "120"))   # recent audio chunks kept so re-listening costs nothing

# Kokoro model files are downloaded once into KOKORO_DIR (Render's disk is wiped on redeploy unless you attach one).
KOKORO_DIR = Path(os.environ.get("KOKORO_DIR", "/tmp/kokoro"))
KOKORO_MODEL = os.environ.get("KOKORO_MODEL", "kokoro-v1.0.int8.onnx")   # or kokoro-v1.0.fp16.onnx (better, needs more RAM)
KOKORO_VOICES_FILE = "voices-v1.0.bin"
KOKORO_BASE_URL = os.environ.get(
    "KOKORO_BASE_URL", "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0"
)
KOKORO_SPEED = float(os.environ.get("KOKORO_SPEED", "1.0"))
KOKORO_PRELOAD = os.environ.get("KOKORO_PRELOAD", "1") != "0"   # set 0 to load the model on the first request instead

SCHEMA = """
create table if not exists book_books(
 id uuid primary key default gen_random_uuid(),
 title text not null, subtitle text not null default '', author text not null default '',
 cover bytea, cover_type text,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create table if not exists book_chapters(
 id uuid primary key default gen_random_uuid(),
 book_id uuid not null references book_books(id) on delete cascade,
 title text not null default 'Untitled', position int not null,
 content text not null default '', version int not null default 1,
 updated_at timestamptz not null default now(),
 unique(book_id, position) deferrable initially deferred);
create table if not exists book_revisions(
 id bigserial primary key,
 chapter_id uuid not null references book_chapters(id) on delete cascade,
 version int not null, title text not null, content text not null,
 created_at timestamptz not null default now());
create table if not exists book_tts_cache(
 h text primary key, voice text not null, audio bytea not null,
 created_at timestamptz not null default now());
"""


def db():
    return psycopg.connect(DB, row_factory=dict_row)


def auth(x_key: str = Header("")):
    if not KEY or x_key != KEY:
        raise HTTPException(401, "Bad key")


app = FastAPI()
api = APIRouter(prefix="/api", dependencies=[Depends(auth)])


@app.on_event("startup")
def init():
    # one-time move to Book Studio's own database; does nothing unless
    # OLD_DATABASE_URL is set and the new database has no books yet.
    # A failure raises here, so the app does not start on empty books.
    from book_copy import copy_books
    copy_books(os.environ.get("OLD_DATABASE_URL", ""), DB, SCHEMA)
    with db() as c:
        c.execute(SCHEMA)
    if KOKORO_PRELOAD:
        threading.Thread(target=_warmup, daemon=True).start()   # never blocks or crashes startup


class BookIn(BaseModel):
    title: str = "Untitled"
    subtitle: str = ""
    author: str = ""


class ChapIn(BaseModel):
    title: str
    content: str
    version: int
    snap: bool = False


class Order(BaseModel):
    ids: list[str]


@api.get("/books")
def list_books():
    with db() as c:
        return c.execute(
            """select b.id::text, b.title, b.subtitle, b.author, b.updated_at,
               (b.cover is not null) as has_cover,
               (select count(*) from book_chapters where book_id=b.id) as chapters
               from book_books b order by b.updated_at desc"""
        ).fetchall()


@api.post("/books")
def create_book(b: BookIn):
    with db() as c:
        bid = c.execute(
            "insert into book_books(title,subtitle,author) values(%s,%s,%s) returning id::text",
            (b.title, b.subtitle, b.author),
        ).fetchone()["id"]
        c.execute("insert into book_chapters(book_id,title,position) values(%s,'Chapter One',1)", (bid,))
    return {"id": bid}


@api.get("/books/{bid}")
def get_book(bid: str):
    with db() as c:
        b = c.execute(
            "select id::text, title, subtitle, author, (cover is not null) as has_cover from book_books where id=%s",
            (bid,),
        ).fetchone()
        if not b:
            raise HTTPException(404)
        b["chapters"] = c.execute(
            "select id::text, title, position, content, version from book_chapters where book_id=%s order by position",
            (bid,),
        ).fetchall()
    return b


@api.patch("/books/{bid}")
def patch_book(bid: str, b: BookIn):
    with db() as c:
        c.execute(
            "update book_books set title=%s, subtitle=%s, author=%s, updated_at=now() where id=%s",
            (b.title, b.subtitle, b.author, bid),
        )
    return {"ok": True}


@api.delete("/books/{bid}")
def delete_book(bid: str):
    with db() as c:
        c.execute("delete from book_books where id=%s", (bid,))
    return {"ok": True}


@api.post("/books/{bid}/chapters")
def add_chapter(bid: str):
    with db() as c:
        return c.execute(
            """insert into book_chapters(book_id,title,position)
               select %s,'New chapter',coalesce(max(position),0)+1 from book_chapters where book_id=%s
               returning id::text, title, position, content, version""",
            (bid, bid),
        ).fetchone()


@api.put("/chapters/{cid}")
def save_chapter(cid: str, ch: ChapIn):
    content = nh3.clean(ch.content, tags=TAGS)
    with db() as c:
        r = c.execute(
            """update book_chapters set title=%s, content=%s, version=version+1, updated_at=now()
               where id=%s and version=%s returning version, book_id""",
            (ch.title, content, cid, ch.version),
        ).fetchone()
        if not r:
            raise HTTPException(409, "Chapter changed elsewhere")
        if ch.snap:
            c.execute(
                "insert into book_revisions(chapter_id,version,title,content) values(%s,%s,%s,%s)",
                (cid, r["version"], ch.title, content),
            )
            c.execute(
                """delete from book_revisions where chapter_id=%s and id not in
                   (select id from book_revisions where chapter_id=%s order by id desc limit 30)""",
                (cid, cid),
            )
        c.execute("update book_books set updated_at=now() where id=%s", (r["book_id"],))
    return {"version": r["version"]}


@api.delete("/chapters/{cid}")
def delete_chapter(cid: str):
    with db() as c:
        c.execute("delete from book_chapters where id=%s", (cid,))
    return {"ok": True}


@api.put("/books/{bid}/order")
def reorder(bid: str, o: Order):
    with db() as c:
        for i, cid in enumerate(o.ids, 1):
            c.execute("update book_chapters set position=%s where id=%s and book_id=%s", (i, cid, bid))
    return {"ok": True}


@api.put("/books/{bid}/cover")
async def put_cover(bid: str, request: Request):
    data = await request.body()
    if len(data) > 2_000_000:
        raise HTTPException(413, "Cover too large")
    ct = request.headers.get("content-type", "image/jpeg")
    with db() as c:
        c.execute("update book_books set cover=%s, cover_type=%s, updated_at=now() where id=%s", (data, ct, bid))
    return {"ok": True}


def to_text(h: str, md: bool) -> str:
    h = re.sub(r"<h2>(.*?)</h2>", r"\n\n### \1\n\n" if md else r"\n\n\1\n\n", h, flags=re.S)
    if md:
        h = re.sub(r"<(b|strong)>(.*?)</\1>", r"**\2**", h, flags=re.S)
        h = re.sub(r"<(i|em)>(.*?)</\1>", r"*\2*", h, flags=re.S)
    h = re.sub(r"<br\s*/?>|</p>|</div>", "\n", h)
    return html.unescape(re.sub(r"<[^>]+>", "", h)).strip()


@api.get("/books/{bid}/export")
def export(bid: str, fmt: str = "md"):
    b = get_book(bid)
    if fmt == "json":
        with db() as c:
            r = c.execute("select cover, cover_type from book_books where id=%s", (bid,)).fetchone()
        b["cover_b64"] = base64.b64encode(bytes(r["cover"])).decode() if r["cover"] else None
        b["cover_type"] = r["cover_type"]
        body = json.dumps(b)
    else:
        md = fmt == "md"
        parts = [("# " if md else "") + b["title"]]
        if b["subtitle"]:
            parts.append(b["subtitle"])
        if b["author"]:
            parts.append("by " + b["author"])
        for i, ch in enumerate(b["chapters"], 1):
            parts.append(("## " if md else "") + f"Chapter {i}: {ch['title']}")
            parts.append(to_text(ch["content"], md))
        body = "\n\n".join(parts)
    return Response(body, media_type="text/plain; charset=utf-8")


@api.post("/import")
def import_book(d: dict):
    cov = base64.b64decode(d["cover_b64"]) if d.get("cover_b64") else None
    with db() as c:
        bid = c.execute(
            "insert into book_books(title,subtitle,author,cover,cover_type) values(%s,%s,%s,%s,%s) returning id::text",
            (d.get("title", "Imported"), d.get("subtitle", ""), d.get("author", ""), cov, d.get("cover_type")),
        ).fetchone()["id"]
        for i, ch in enumerate(d.get("chapters", []), 1):
            c.execute(
                "insert into book_chapters(book_id,title,position,content) values(%s,%s,%s,%s)",
                (bid, ch.get("title", "Untitled"), i, nh3.clean(ch.get("content", ""), tags=TAGS)),
            )
    return {"id": bid}


class TtsIn(BaseModel):
    text: str
    voice: str = DEFAULT_VOICE


# ---------- Kokoro engine (loaded once, shared, one synthesis at a time) ----------
_engine = None
_state = {"status": "idle", "error": ""}      # idle | loading | ready | error
_load_lock = threading.Lock()
_infer_lock = threading.Lock()
_inflight: dict = {}
_inflight_lock = threading.Lock()


def _fetch(name: str) -> Path:
    dest = KOKORO_DIR / name
    if dest.exists() and dest.stat().st_size > 1_000_000:
        return dest
    KOKORO_DIR.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".part")
    try:
        with urllib.request.urlopen(KOKORO_BASE_URL + "/" + name, timeout=60) as r, open(tmp, "wb") as f:
            shutil.copyfileobj(r, f, 1 << 20)
        tmp.replace(dest)
    except Exception as e:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise RuntimeError(f"could not download {name}: {str(e)[:200]}")
    return dest


def _load_engine():
    global _engine
    with _load_lock:
        if _engine is not None:
            return _engine
        _state.update(status="loading", error="")
        try:
            import lameenc  # noqa: F401  (checked now so a missing package is reported clearly)
            from kokoro_onnx import Kokoro

            model = _fetch(KOKORO_MODEL)
            voices = _fetch(KOKORO_VOICES_FILE)
            _engine = Kokoro(str(model), str(voices))
            _state.update(status="ready", error="")
            return _engine
        except Exception as e:
            _state.update(status="error", error=f"{type(e).__name__}: {str(e)[:300]}")
            raise HTTPException(503, "Kokoro narrator is not available: " + _state["error"])


def _warmup():
    try:
        eng = _load_engine()
        with _infer_lock:
            eng.create("Hello.", voice=DEFAULT_VOICE if DEFAULT_VOICE in KOKORO_VOICES else "af_heart", speed=1.0, lang="en-us")
    except Exception as e:
        print("Kokoro warm-up failed:", repr(e))


_SENT = re.compile(r"(?<=[.!?\u2026])\s+|(?<=[.!?\u2026][\"'\u201d\u2019)])\s+")


def _hard_split(s: str, limit: int) -> list:
    out = []
    while len(s) > limit:
        cut = max(s.rfind(", ", 0, limit), s.rfind("; ", 0, limit))
        if cut < limit // 2:
            cut = s.rfind(" ", 0, limit)
        if cut <= 0:
            cut = limit - 1
        out.append(s[: cut + 1].strip())
        s = s[cut + 1 :].strip()
    if s:
        out.append(s)
    return out


def split_for_tts(text: str, limit: int = 380) -> list:
    """Break text into (piece, pause_seconds) so each Kokoro call is short and paragraphs get a natural pause."""
    pieces = []
    for para in re.split(r"\n\s*\n", text):
        para = " ".join(para.split())
        if not para:
            continue
        group = ""
        groups = []
        for sent in _SENT.split(para):
            for part in _hard_split(sent, limit):
                if group and len(group) + 1 + len(part) > limit:
                    groups.append(group)
                    group = part
                else:
                    group = (group + " " + part).strip()
        if group:
            groups.append(group)
        for i, g in enumerate(groups):
            pieces.append((g, 0.45 if i == len(groups) - 1 else 0.12))
    return pieces


def kokoro_tts(text: str, voice: str) -> bytes:
    eng = _load_engine()
    try:
        import numpy as np
        import lameenc

        lang = "en-gb" if voice.startswith("b") else "en-us"
        pieces = split_for_tts(text)
        if not pieces:
            raise ValueError("no speakable text")
        sr = 24000
        parts = []
        with _infer_lock:
            for piece, pause in pieces:
                samples, sr = eng.create(piece, voice=voice, speed=KOKORO_SPEED, lang=lang)
                parts.append(np.asarray(samples, dtype=np.float32).reshape(-1))
                parts.append(np.zeros(int(sr * pause), dtype=np.float32))
        pcm = (np.clip(np.concatenate(parts), -1.0, 1.0) * 32767).astype("<i2")
        enc = lameenc.Encoder()
        enc.set_bit_rate(64)
        enc.set_in_sample_rate(int(sr))
        enc.set_channel_count(1)
        enc.set_quality(2)
        return bytes(enc.encode(pcm.tobytes())) + bytes(enc.flush())
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, "Kokoro failed: " + f"{type(e).__name__}: {str(e)[:250]}")


def google_tts(text: str, voice: str) -> bytes:
    body = json.dumps(
        {
            "input": {"text": text},
            "voice": {"languageCode": "en-US", "name": voice},
            "audioConfig": {"audioEncoding": "MP3"},
        }
    ).encode()
    req = urllib.request.Request(
        "https://texttospeech.googleapis.com/v1/text:synthesize",
        data=body,
        headers={"Content-Type": "application/json", "x-goog-api-key": GKEY},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return base64.b64decode(json.loads(r.read())["audioContent"])
    except urllib.error.HTTPError as e:
        raise HTTPException(502, "Google TTS: " + e.read().decode("utf-8", "replace")[:300])
    except Exception as e:
        raise HTTPException(502, "Google TTS unreachable: " + str(e)[:200])


@api.get("/tts/voices")
def tts_voices():
    voices = [{"id": k, "label": v, "provider": "kokoro"} for k, v in KOKORO_VOICES.items()]
    if GKEY:
        voices += [{"id": k, "label": v, "provider": "google"} for k, v in GOOGLE_VOICES.items()]
    return {
        "enabled": True,
        "default": DEFAULT_VOICE,
        "voices": voices,
        "engine": {"name": "kokoro", "model": KOKORO_MODEL, "status": _state["status"], "error": _state["error"]},
    }


def _cache_get(h: str):
    with db() as c:
        r = c.execute("select audio from book_tts_cache where h=%s", (h,)).fetchone()
    return bytes(r["audio"]) if r else None


def _cache_put(h: str, voice: str, audio: bytes):
    try:
        with db() as c:
            c.execute(
                "insert into book_tts_cache(h,voice,audio) values(%s,%s,%s) on conflict do nothing",
                (h, voice, audio),
            )
            c.execute(
                "delete from book_tts_cache where h not in "
                "(select h from book_tts_cache order by created_at desc limit %s)",
                (CACHE_ROWS,),
            )
    except Exception as e:      # a cache problem must not lose audio that was already made
        print("TTS cache write failed:", repr(e))


@api.post("/tts")
def tts(t: TtsIn):
    google = t.voice in GOOGLE_VOICES
    if not google and t.voice not in KOKORO_VOICES:
        raise HTTPException(400, "Unknown voice")
    if google and not GKEY:
        raise HTTPException(503, "Google voice is not set up (GOOGLE_TTS_KEY missing)")
    text = t.text.strip()
    if not text:
        raise HTTPException(400, "No text")
    if len(text) > TTS_MAX:
        raise HTTPException(413, "Text too long")
    # Google keeps its original cache key; Kokoro's key also covers model + speed so changing them regenerates.
    keyvoice = t.voice if google else f"{t.voice}|{KOKORO_MODEL}|{KOKORO_SPEED}"
    h = hashlib.sha256((keyvoice + "\n" + text).encode()).hexdigest()
    hit = _cache_get(h)
    if hit:
        return Response(hit, media_type="audio/mpeg")
    with _inflight_lock:                  # the reader prefetches the next chunk: never generate the same chunk twice
        fut = _inflight.get(h)
        owner = fut is None
        if owner:
            fut = _inflight[h] = Future()
    if not owner:
        try:
            return Response(fut.result(timeout=900), media_type="audio/mpeg")
        except FutureTimeout:
            raise HTTPException(504, "Narration took too long")
    try:
        audio = _cache_get(h) or (google_tts(text, t.voice) if google else kokoro_tts(text, t.voice))
        _cache_put(h, t.voice, audio)
        fut.set_result(audio)
        return Response(audio, media_type="audio/mpeg")
    except BaseException as e:
        fut.set_exception(e)
        raise
    finally:
        with _inflight_lock:
            _inflight.pop(h, None)


app.include_router(api)


# Covers are served without the key so <img> tags work; ids are unguessable UUIDs.
@app.get("/cover/{bid}")
def cover(bid: str):
    with db() as c:
        r = c.execute("select cover, cover_type from book_books where id=%s", (bid,)).fetchone()
    if not r or not r["cover"]:
        raise HTTPException(404)
    return Response(bytes(r["cover"]), media_type=r["cover_type"], headers={"Cache-Control": "max-age=3600"})


app.mount("/", StaticFiles(directory=Path(__file__).parent / "static", html=True))
