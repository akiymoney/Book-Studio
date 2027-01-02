import { neon } from "@neondatabase/serverless";
import { Buffer } from "node:buffer";
import { clean } from "./clean.js";
import { speak, MAX_TEXT, VOICES } from "./speak.js";
import {
  LIST, CREATE, BOOK, BACKUP, ADD_CHAPTER, SAVE, ORDER,
  VERSIONS, VERSION, ADD_VERSION,
  IMPORT, IMPORT_MORE, SET_COVER, GET_COVER,
} from "./queries.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PATCH = "update book_books set title=$1, subtitle=$2, author=$3, updated_at=now() where id=$4::uuid";
const DELETE_BOOK = "delete from book_books where id=$1::uuid";
const DELETE_CHAPTER = "delete from book_chapters where id=$1::uuid";

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
// Postgres built the JSON; pass its text on without parsing it (10 ms CPU limit).
const rawJson = (text) =>
  new Response(text, { headers: { "Content-Type": "application/json" } });
const fail = (status, text) => new Response(text, { status });

const str = (v, dflt) => (v === undefined || v === null ? dflt : String(v));

async function body(req) {
  try {
    return (await req.json()) ?? {};
  } catch {
    return null;
  }
}

function chaptersOf(d) {
  const list = Array.isArray(d.chapters) ? d.chapters : [];
  return JSON.stringify(list.map((c) => ({
    title: str(c && c.title, "Untitled"),
    content: clean(c && c.content),
  })));
}

export async function handle(req, env, sql) {
  const url = new URL(req.url);
  const path = url.pathname;
  const seg = path.split("/").filter(Boolean);
  try {
    // Covers are served without the key so <img> tags work; ids are unguessable UUIDs.
    if (seg[0] === "cover" && seg.length === 2 && req.method === "GET") {
      if (!UUID.test(seg[1])) return fail(404, "Not found");
      const rows = await sql.query(GET_COVER, [seg[1]]);
      const r = rows[0];
      if (!r || !r.cover) return fail(404, "Not found");
      return new Response(Buffer.from(r.cover, "base64"), {
        headers: {
          "Content-Type": r.cover_type || "image/jpeg",
          "Cache-Control": "max-age=3600",
        },
      });
    }

    if (seg[0] !== "api") return fail(404, "Not found");
    if (!env.BOOKSTUDIO_KEY || req.headers.get("X-Key") !== env.BOOKSTUDIO_KEY)
      return fail(401, "Bad key");

    const id = seg[2];
    const idOk = id === undefined || UUID.test(id);

    if (seg[1] === "books" && seg.length === 2) {
      if (req.method === "GET") {
        const rows = await sql.query(LIST);
        return rawJson(rows[0].j);
      }
      if (req.method === "POST") {
        const d = await body(req);
        if (!d) return fail(400, "Bad request");
        const rows = await sql.query(CREATE, [
          str(d.title, "Untitled"), str(d.subtitle, ""), str(d.author, ""),
        ]);
        return json({ id: rows[0].id });
      }
    }

    if (seg[1] === "import" && seg.length === 2 && req.method === "POST") {
      const d = await body(req);
      if (!d) return fail(400, "Bad request");
      const rows = await sql.query(IMPORT, [
        str(d.title, "Imported"), str(d.subtitle, ""), str(d.author, ""),
        d.cover_b64 ? String(d.cover_b64) : null,
        d.cover_type ? String(d.cover_type) : null,
        chaptersOf(d),
      ]);
      return json({ id: rows[0].id });
    }

    if (seg[1] === "books" && seg.length >= 3) {
      if (!idOk) return fail(404, "Not found");
      if (seg.length === 3) {
        if (req.method === "GET") {
          const rows = await sql.query(BOOK, [id]);
          if (!rows[0]) return fail(404, "Not found");
          return rawJson(rows[0].j);
        }
        if (req.method === "PATCH") {
          const d = await body(req);
          if (!d) return fail(400, "Bad request");
          await sql.query(PATCH, [
            str(d.title, "Untitled"), str(d.subtitle, ""), str(d.author, ""), id,
          ]);
          return json({ ok: true });
        }
        if (req.method === "DELETE") {
          await sql.query(DELETE_BOOK, [id]);
          return json({ ok: true });
        }
      }
      if (seg.length === 4 && seg[3] === "chapters" && req.method === "POST") {
        const rows = await sql.query(ADD_CHAPTER, [id]);
        return json(rows[0]);
      }
      if (seg.length === 4 && seg[3] === "order" && req.method === "PUT") {
        const d = await body(req);
        if (!d || !Array.isArray(d.ids)) return fail(400, "Bad request");
        if (d.ids.some((x) => !UUID.test(String(x)))) return fail(404, "Not found");
        await sql.query(ORDER, [d.ids, id]);
        return json({ ok: true });
      }
      if (seg.length === 4 && seg[3] === "cover" && req.method === "PUT") {
        const data = await req.arrayBuffer();
        if (data.byteLength > 2_000_000) return fail(413, "Cover too large");
        await sql.query(SET_COVER, [
          Buffer.from(data).toString("base64"),
          req.headers.get("Content-Type") || "image/jpeg",
          id,
        ]);
        return json({ ok: true });
      }
      if (seg.length === 4 && seg[3] === "export" && req.method === "GET") {
        if (url.searchParams.get("fmt") !== "json") return fail(404, "Not found");
        const rows = await sql.query(BACKUP, [id]);
        if (!rows[0]) return fail(404, "Not found");
        return new Response(rows[0].j, {
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      if (seg.length === 4 && seg[3] === "import" && req.method === "POST") {
        const d = await body(req);
        if (!d) return fail(400, "Bad request");
        await sql.query(IMPORT_MORE, [id, chaptersOf(d)]);
        return json({ ok: true });
      }
    }

    if (seg[1] === "chapters" && seg.length === 3) {
      if (!idOk) return fail(404, "Not found");
      if (req.method === "PUT") {
        const d = await body(req);
        if (!d || !Number.isInteger(d.version)) return fail(400, "Bad request");
        const rows = await sql.query(SAVE, [
          str(d.title, "Untitled"), clean(d.content), id, d.version, d.keep === true,
        ]);
        if (!rows[0]) return fail(409, "Chapter changed elsewhere");
        return json({ version: rows[0].version });
      }
      if (req.method === "DELETE") {
        await sql.query(DELETE_CHAPTER, [id]);
        return json({ ok: true });
      }
    }

    if (seg[1] === "chapters" && seg.length === 4 && seg[3] === "versions") {
      if (!idOk) return fail(404, "Not found");
      if (req.method === "GET") return rawJson((await sql.query(VERSIONS, [id]))[0].j);
      if (req.method === "POST") {
        const d = await body(req);
        if (!d) return fail(400, "Bad request");
        const rows = await sql.query(ADD_VERSION, [id, str(d.title, "Untitled"), clean(d.content)]);
        return rows[0] ? json({ ok: true }) : fail(404, "Not found");
      }
    }

    if (seg[1] === "speak" && seg.length === 2 && req.method === "POST") {
      const d = await body(req);
      const text = d ? str(d.text, "").trim() : "";
      if (!text) return fail(400, "No text");
      if (text.length > MAX_TEXT) return fail(413, "Text too long");
      if (!VOICES.includes(d.voice)) return fail(400, "Unknown voice");
      if (!env.AZURE_SPEECH_KEY) return fail(503, "Voice not set up");
      const r = await speak(env, text, d.voice);
      if (r.ok) return new Response(r.body, { headers: { "Content-Type": "audio/mpeg" } });
      // 429: too fast or the free month is used up. 502 with the status for the rest (401: wrong key or region).
      return r.status === 429 ? fail(429, "Limit reached") : fail(502, "Voice error " + r.status);
    }

    if (seg[1] === "versions" && seg.length === 3 && req.method === "GET") {
      if (!/^\d{1,18}$/.test(id)) return fail(404, "Not found");
      const rows = await sql.query(VERSION, [id]);
      return rows[0] ? rawJson(rows[0].j) : fail(404, "Not found");
    }

    return fail(404, "Not found");
  } catch {
    // Never log or return a connection string, the key or book text.
    return fail(500, "Server error");
  }
}

export default {
  fetch(req, env) {
    let sql;
    try {
      sql = neon(env.DATABASE_URL);
    } catch {
      sql = { query: async () => { throw new Error("no database"); } };
    }
    return handle(req, env, sql);
  },
};
