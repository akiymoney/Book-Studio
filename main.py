import base64, hashlib, html, json, os, re, urllib.error, urllib.request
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

# Premium narrator (Google Cloud Text-to-Speech, Chirp 3: HD). Set GOOGLE_TTS_KEY on the server to turn it on.
GKEY = os.environ.get("GOOGLE_TTS_KEY", "")
VOICES = {
    "en-US-Chirp3-HD-Charon": "Charon (informative, male)",
    "en-US-Chirp3-HD-Algieba": "Algieba (smooth, male)",
    "en-US-Chirp3-HD-Achird": "Achird (friendly, male)",
    "en-US-Chirp3-HD-Sulafat": "Sulafat (warm, female)",
    "en-US-Chirp3-HD-Aoede": "Aoede (breezy, female)",
    "en-US-Chirp3-HD-Gacrux": "Gacrux (mature, female)",
}
DEFAULT_VOICE = "en-US-Chirp3-HD-Charon"
TTS_MAX = 4500        # characters per request (Google's limit is 5000 bytes)
CACHE_ROWS = 120      # recent audio chunks kept so re-listening costs nothing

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
    with db() as c:
        c.execute(SCHEMA)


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


@api.get("/tts/voices")
def tts_voices():
    return {
        "enabled": bool(GKEY),
        "default": DEFAULT_VOICE,
        "voices": [{"id": k, "label": v} for k, v in VOICES.items()],
    }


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


@api.post("/tts")
def tts(t: TtsIn):
    if not GKEY:
        raise HTTPException(503, "Premium voice is not set up (GOOGLE_TTS_KEY missing)")
    if t.voice not in VOICES:
        raise HTTPException(400, "Unknown voice")
    text = t.text.strip()
    if not text:
        raise HTTPException(400, "No text")
    if len(text) > TTS_MAX:
        raise HTTPException(413, "Text too long")
    h = hashlib.sha256((t.voice + "\n" + text).encode()).hexdigest()
    with db() as c:
        r = c.execute("select audio from book_tts_cache where h=%s", (h,)).fetchone()
    if r:
        return Response(bytes(r["audio"]), media_type="audio/mpeg")
    audio = google_tts(text, t.voice)
    with db() as c:
        c.execute(
            "insert into book_tts_cache(h,voice,audio) values(%s,%s,%s) on conflict do nothing",
            (h, t.voice, audio),
        )
        c.execute(
            "delete from book_tts_cache where h not in "
            "(select h from book_tts_cache order by created_at desc limit %s)",
            (CACHE_ROWS,),
        )
    return Response(audio, media_type="audio/mpeg")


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
