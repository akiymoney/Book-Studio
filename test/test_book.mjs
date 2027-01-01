// Tests against a throwaway Postgres (PGlite, in memory). Never the live database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { PGlite } from "@electric-sql/pglite";
import { handle } from "../src/index.js";
import { clean } from "../src/clean.js";

const KEY = "test-key";
const env = { BOOKSTUDIO_KEY: KEY };
const UNKNOWN = "00000000-0000-4000-8000-000000000000";
let db, sql;

before(async () => {
  db = new PGlite();
  await db.exec(fs.readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  sql = { query: async (t, p) => (await db.query(t, p)).rows };
});
after(async () => { await db.close(); });

async function call(method, path, body, headers = {}) {
  const h = { "X-Key": KEY, ...headers };
  if (h["X-Key"] === null) delete h["X-Key"];
  let payload;
  if (body !== undefined) {
    if (body instanceof Uint8Array) payload = body;
    else { h["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  }
  const r = await handle(new Request("http://x" + path, { method, headers: h, body: payload }), env, sql);
  const text = await r.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: r.status, headers: r.headers, text, json: parsed };
}

// The real page script, run with stubs, its fetch wired to the Worker handler.
function loadPage(extraFetch) {
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const js = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const app = { innerHTML: "", textContent: "" };
  const alerts = [];
  const ctx = {
    console, setTimeout, clearTimeout, TextEncoder, URL, Blob,
    localStorage: { getItem: () => KEY, setItem() {}, removeItem() {} },
    document: { querySelector: () => app, createElement: () => ({ click() {} }) },
    window: { addEventListener() {} },
    alert: (m) => alerts.push(m),
    prompt: () => null, confirm: () => true, scrollTo() {},
    fetch: async (url, o = {}) => {
      if (extraFetch) {
        const r = await extraFetch(url, o);
        if (r) return r;
      }
      return handle(new Request("http://x" + url, o), env, sql);
    },
  };
  vm.createContext(ctx);
  vm.runInContext(js, ctx);
  return { ctx, alerts };
}

test("cleaner: normal text unchanged, scripts/attributes/broken tags harmless", () => {
  assert.equal(clean("<p>Café&nbsp;— &lt;tag&gt; 😀 <b>bold</b></p>"),
    "<p>Café&nbsp;— &lt;tag&gt; 😀 <b>bold</b></p>");
  assert.equal(clean('<p onclick="x()">a</p><script>alert(1)</script><style>p{}</style>'), "<p>a</p>");
  assert.equal(clean('<a href="https://x">link</a> <span style="color:red">s</span>'), "link s");
  assert.equal(clean("a < b and <div class=x>keep</div> <unknown>u</unknown>"), "a &lt; b and <div>keep</div> u");
  assert.equal(clean("<!-- note --><BR><H2>Head</H2>"), "<br><h2>Head</h2>");
  assert.equal(clean(null), "");
});

test("auth, unknown ids and non-UUID ids", async () => {
  assert.equal((await call("GET", "/api/books", undefined, { "X-Key": "wrong" })).status, 401);
  assert.equal((await call("GET", "/api/books", undefined, { "X-Key": null })).status, 401);
  const noSecret = await handle(
    new Request("http://x/api/books", { headers: { "X-Key": KEY } }), {}, sql);
  assert.equal(noSecret.status, 401);
  for (const [m, p, b] of [
    ["GET", `/api/books/${UNKNOWN}`], ["GET", `/api/books/${UNKNOWN}/export?fmt=json`],
    ["GET", `/cover/${UNKNOWN}`, undefined, { "X-Key": null }],
    ["GET", "/api/books/not-a-uuid"], ["PATCH", "/api/books/nope", { title: "x" }],
    ["DELETE", "/api/books/nope"], ["POST", "/api/books/nope/chapters"],
    ["PUT", "/api/books/nope/order", { ids: [] }],
    ["PUT", "/api/books/nope/cover", new Uint8Array([1])],
    ["POST", "/api/books/nope/import", { chapters: [] }],
    ["PUT", "/api/chapters/nope", { title: "x", content: "", version: 1 }],
    ["DELETE", "/api/chapters/nope"], ["GET", "/cover/nope", undefined, { "X-Key": null }],
    ["POST", "/api/tts", { text: "hi" }], ["GET", "/api/books/x/export?fmt=md"],
  ]) {
    assert.equal((await call(m, p, b)).status, 404, `${m} ${p}`);
  }
});

test("every route: create, list, get, patch, chapters, save, order, cover, export, delete", async () => {
  const made = await call("POST", "/api/books", {});
  assert.equal(made.status, 200);
  assert.match(made.headers.get("content-type"), /application\/json/);
  const id = made.json.id;

  const list = await call("GET", "/api/books");
  assert.equal(list.status, 200);
  assert.match(list.headers.get("content-type"), /application\/json/);
  const listed = list.json.find((b) => b.id === id);
  assert.deepEqual([listed.title, listed.subtitle, listed.author, listed.has_cover, listed.chapters],
    ["Untitled", "", "", false, 1]);

  let book = (await call("GET", `/api/books/${id}`)).json;
  assert.equal(book.chapters[0].title, "Chapter One");
  const ch1 = book.chapters[0];

  assert.deepEqual((await call("PATCH", `/api/books/${id}`,
    { title: "My Book", subtitle: "Sub", author: "Arnaud" })).json, { ok: true });

  const added = await call("POST", `/api/books/${id}/chapters`);
  assert.equal(added.json.title, "New chapter");
  assert.equal(added.json.position, 2);
  const ch2 = added.json;

  const saved = await call("PUT", `/api/chapters/${ch1.id}`, {
    title: "Start", content: '<p onclick="x">Hello <b>world</b></p><script>bad()</script>',
    version: ch1.version,
  });
  assert.deepEqual(saved.json, { version: ch1.version + 1 });

  // Same version again: 409, and nothing changes.
  const stale = await call("PUT", `/api/chapters/${ch1.id}`, {
    title: "Stale", content: "<p>stale</p>", version: ch1.version,
  });
  assert.equal(stale.status, 409);
  book = (await call("GET", `/api/books/${id}`)).json;
  assert.equal(book.title, "My Book");
  assert.equal(book.chapters[0].title, "Start");
  assert.equal(book.chapters[0].content, "<p>Hello <b>world</b></p>");

  assert.deepEqual((await call("PUT", `/api/books/${id}/order`,
    { ids: [ch2.id, ch1.id] })).json, { ok: true });
  book = (await call("GET", `/api/books/${id}`)).json;
  assert.deepEqual(book.chapters.map((c) => c.id), [ch2.id, ch1.id]);

  const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  assert.equal((await call("PUT", `/api/books/${id}/cover`, png,
    { "Content-Type": "image/png" })).status, 200);
  const cover = await handle(new Request(`http://x/cover/${id}`), env, sql);
  assert.equal(cover.status, 200);
  assert.equal(cover.headers.get("content-type"), "image/png");
  assert.equal(cover.headers.get("cache-control"), "max-age=3600");
  assert.deepEqual(new Uint8Array(await cover.arrayBuffer()), png);

  assert.equal((await call("PUT", `/api/books/${id}/cover`,
    new Uint8Array(2_000_001), { "Content-Type": "image/png" })).status, 413);

  const backup = await call("GET", `/api/books/${id}/export?fmt=json`);
  assert.equal(backup.status, 200);
  assert.match(backup.headers.get("content-type"), /text\/plain; charset=utf-8/);
  assert.equal(backup.json.cover_b64, Buffer.from(png).toString("base64"));
  assert.equal(backup.json.cover_type, "image/png");
  assert.equal(backup.json.chapters.length, 2);

  assert.deepEqual((await call("DELETE", `/api/chapters/${ch2.id}`)).json, { ok: true });
  assert.deepEqual((await call("DELETE", `/api/books/${id}`)).json, { ok: true });
  assert.equal((await call("GET", `/api/books/${id}`)).status, 404);
});

test("35 snapshot saves leave exactly the newest 30 versions", async () => {
  const id = (await call("POST", "/api/books", { title: "Versions" })).json.id;
  const ch = (await call("GET", `/api/books/${id}`)).json.chapters[0];
  let version = ch.version;
  for (let i = 0; i < 35; i++) {
    const r = await call("PUT", `/api/chapters/${ch.id}`,
      { title: "C", content: `<p>draft ${i}</p>`, version, snap: true });
    assert.equal(r.status, 200);
    version = r.json.version;
  }
  const rows = (await db.query(
    "select version from book_revisions where chapter_id=$1 order by version", [ch.id])).rows;
  assert.equal(rows.length, 30);
  assert.equal(rows[0].version, version - 29);
  assert.equal(rows[29].version, version);
  // A plain save adds no revision.
  await call("PUT", `/api/chapters/${ch.id}`,
    { title: "C", content: "<p>plain</p>", version, snap: false });
  const n = (await db.query(
    "select count(*)::int as n from book_revisions where chapter_id=$1", [ch.id])).rows[0].n;
  assert.equal(n, 30);
});

test("import defaults and import-more positions", async () => {
  const id = (await call("POST", "/api/import", {})).json.id;
  let book = (await call("GET", `/api/books/${id}`)).json;
  assert.equal(book.title, "Imported");
  assert.deepEqual(book.chapters, []);
  await call("POST", `/api/books/${id}/import`,
    { chapters: [{ content: "<p>one</p>" }, { title: "Two", content: "<p>two</p>" }] });
  await call("POST", `/api/books/${id}/import`,
    { chapters: [{ title: "Three", content: "<p>three</p>" }] });
  book = (await call("GET", `/api/books/${id}`)).json;
  assert.deepEqual(book.chapters.map((c) => [c.title, c.position]),
    [["Untitled", 1], ["Two", 2], ["Three", 3]]);
});

test("Markdown and TXT in the browser match the old Python export", async (t) => {
  const sample = {
    title: "The Test Book", subtitle: "A subtitle", author: "Arnaud",
    chapters: [
      { title: "Opening", content: "<p>First&nbsp;line &lt;here&gt; &amp; there.</p><h2>A heading</h2><p>Some <b>bold</b>, <strong>strong</strong>, <i>italic</i>, <em>emphasis</em>.</p><div>Div line<br>break</div>" },
      { title: "Café 😀", content: "<p>Accents café, naïve, &quot;quotes&quot; &#8212; dash &#x2019;s.</p><p>Last.</p>" },
    ],
  };
  const { ctx } = loadPage();
  const jsMd = ctx.bookExport(sample, true);
  const jsTxt = ctx.bookExport(sample, false);

  const py = `
import ast, html, json, re, sys
src = open("main.py").read()
tree = ast.parse(src)
want = {"to_text", "export"}
code = "\\n\\n".join(ast.get_source_segment(src, n) for n in tree.body
                     if isinstance(n, ast.FunctionDef) and n.name in want)
sample = json.load(sys.stdin)
class Response:
    def __init__(self, body, media_type=None): self.body = body
g = {"re": re, "html": html, "json": json, "Response": Response,
     "get_book": lambda bid: sample, "db": None, "base64": __import__("base64")}
exec(code, g)
print(json.dumps({"md": g["export"]("x", "md").body, "txt": g["export"]("x", "txt").body}))
`;
  let out;
  try {
    out = execFileSync("python3", ["-c", py], {
      input: JSON.stringify(sample),
      cwd: new URL("..", import.meta.url).pathname, encoding: "utf8",
    });
  } catch {
    t.skip("python3 not available");
    return;
  }
  const old = JSON.parse(out);
  assert.equal(jsMd, old.md);
  assert.equal(jsTxt, old.txt);
});

test("backup then chunked import: cover and over 400 KB of text survive", async () => {
  const png = Buffer.from([137, 80, 78, 71, 9, 8, 7, 6]);
  const chapters = Array.from({ length: 5 }, (_, i) => ({
    title: `Part ${i + 1}`,
    content: `<p>${`chapter ${i + 1} words `.repeat(6000)}</p>`, // ~90 KB each
  }));
  const total = chapters.reduce((n, c) => n + c.content.length, 0);
  assert.ok(total > 400_000, `total ${total}`);
  const backup = {
    title: "Big Book", subtitle: "Sub", author: "Arnaud",
    cover_b64: png.toString("base64"), cover_type: "image/png", chapters,
  };
  const { ctx, alerts } = loadPage();
  let opened = null;
  ctx.openBook = (id) => { opened = id; };
  await ctx.imp({ files: [{ text: async () => JSON.stringify(backup) }] });
  assert.deepEqual(alerts, []);
  assert.ok(opened);

  const book = (await call("GET", `/api/books/${opened}`)).json;
  assert.deepEqual([book.title, book.subtitle, book.author, book.has_cover],
    ["Big Book", "Sub", "Arnaud", true]);
  assert.deepEqual(book.chapters.map((c) => c.title), chapters.map((c) => c.title));
  assert.deepEqual(book.chapters.map((c) => c.content), chapters.map((c) => c.content));

  const again = (await call("GET", `/api/books/${opened}/export?fmt=json`)).json;
  assert.equal(again.cover_b64, backup.cover_b64);
  assert.equal(again.cover_type, "image/png");
  assert.deepEqual(again.chapters.map((c) => c.content), chapters.map((c) => c.content));
});

test("an import that breaks in part 2 leaves no book behind", async () => {
  const before = (await call("GET", "/api/books")).json.length;
  const backup = {
    title: "Half Book",
    chapters: [
      { title: "One", content: `<p>${"x".repeat(90_000)}</p>` },
      { title: "Two", content: `<p>${"y".repeat(90_000)}</p>` },
    ],
  };
  const { ctx, alerts } = loadPage(async (url) =>
    /\/api\/books\/[^/]+\/import$/.test(url) ? new Response("boom", { status: 500 }) : null);
  ctx.openBook = () => { throw new Error("must not open"); };
  await ctx.imp({ files: [{ text: async () => JSON.stringify(backup) }] });
  assert.deepEqual(alerts, ["Import failed"]);
  const books = (await call("GET", "/api/books")).json;
  assert.equal(books.length, before);
  assert.ok(!books.some((b) => b.title === "Half Book"));
});
