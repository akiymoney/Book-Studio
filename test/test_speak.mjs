// Read aloud, with a stand-in for Microsoft. Calls no real voice.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { handle } from "../src/index.js";

const MP3 = new Uint8Array([255, 251, 1, 2]), real = globalThis.fetch;
const env = { BOOKSTUDIO_KEY: "k", AZURE_SPEECH_KEY: "azure-secret", AZURE_SPEECH_REGION: "eastus" };
let calls = [];
const azure = (reply) => { calls = []; globalThis.fetch = async (u, o) => { calls.push([u, o]); return reply(); }; };
afterEach(() => { globalThis.fetch = real; });
const post = (b, key = "k", e = env) => handle(new Request("http://x/api/speak", {
  method: "POST", headers: { "X-Key": key }, body: JSON.stringify(b) }), e, null);

test("audio is passed on; text is escaped; only speak and voice tags", async () => {
  azure(() => new Response(MP3));
  const r = await post({ text: `Tom & "Ann" <b>'s\u0001`, voice: "Ava" });
  assert.equal(r.status, 200); assert.equal(r.headers.get("Content-Type"), "audio/mpeg");
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), MP3);
  assert.equal(calls[0][0], "https://eastus.tts.speech.microsoft.com/cognitiveservices/v1");
  assert.ok(calls[0][1].body.includes("en-US-AvaMultilingualNeural'>Tom &amp; &quot;Ann&quot; &lt;b&gt;&apos;s</voice>"));
  assert.equal(calls[0][1].body.match(/<\w+/g).length, 2);
});
test("bad requests never reach Microsoft", async () => {
  azure(() => new Response(MP3));
  assert.equal((await post({ text: "Hi", voice: "Ava" }, "no")).status, 401);
  assert.equal((await post({ text: " ", voice: "Ava" })).status, 400);
  assert.equal((await post({ text: "x".repeat(1501), voice: "Ava" })).status, 413);
  for (const voice of ["x'/>", "", undefined]) assert.equal((await post({ text: "Hi", voice })).status, 400);
  assert.equal((await post({ text: "Hi", voice: "Ava" }, "k", { BOOKSTUDIO_KEY: "k" })).status, 503);
  assert.equal(calls.length, 0);
});
test("limit is 429, a wrong Azure key is 502 and never logs Arnaud out, no secret leaks", async () => {
  for (const [from, to] of [[429, 429], [401, 502], [403, 502], [500, 502]]) {
    azure(() => new Response("azure-secret", { status: from }));
    const r = await post({ text: "Hi", voice: "Brian" });
    assert.equal(r.status, to); assert.ok(!(await r.text()).includes("secret"));
  }
  azure(() => { throw new Error("azure-secret"); });
  const r = await post({ text: "Hi", voice: "Brian" });
  assert.equal(r.status, 500); assert.ok(!(await r.text()).includes("secret"));
});

// The page's own way of cutting a chapter into parts
const js = fs.readFileSync("public/index.html", "utf8").match(/<script>([\s\S]*)<\/script>/)[1];
const app = {};
const ctx = { console, setTimeout, clearTimeout, localStorage: { getItem: () => null }, navigator: {},
  document: { querySelector: () => app, body: { classList: { toggle() {} } } }, window: { addEventListener() {} },
  Audio: class { pause() {} } };
vm.createContext(ctx); vm.runInContext(js, ctx);
const parts = (content, title = "") => JSON.parse(vm.runInContext(`JSON.stringify(parts(${JSON.stringify({ content, title })}))`, ctx));
const words = (s) => s.replace(/[^\p{L}\p{N}]+/gu, " ").trim();

test("parts: every word once and in order, title first, no rulers, entities read as text", () => {
  const html = "First line<div>Tom &amp; Ann&nbsp;said <b>no</b>.</div><div><br></div><div>=====</div><h2>Two</h2><div>a<br>b</div>";
  const p = parts(html, "The Start");
  assert.equal(p[0].t, "The Start.");
  assert.equal(words(p.slice(1).map((x) => x.t).join(" ")), "First line Tom Ann said no Two a b");
  assert.deepEqual(parts("<div><br></div>"), []);
});
test("parts: never longer than the server takes, also for endless text", () => {
  for (const html of ["word ".repeat(3000), "x".repeat(5000), "Yes. ".repeat(2000), "<div>I</div>".repeat(900), "A sentence here! ".repeat(400)]) {
    const p = parts(html);
    assert.ok(p.every((x) => x.t.length <= 1500 && x.t.trim()), String(Math.max(...p.map((x) => x.t.length))));
    assert.equal(words(p.map((x) => x.t).join(" ")).replace(/ /g, ""), words(html.replace(/<[^>]+>/g, " ")).replace(/ /g, ""));
  }
});
test("parts: changing one paragraph keeps nearly all other parts the same", () => {
  const ps = Array.from({ length: 200 }, (_, i) => `Paragraph ${i} ${"tells a little more of it ".repeat(1 + (i * 7) % 9)}`);
  const html = (a) => a.map((x) => `<div>${x}</div>`).join("");
  const before = new Set(parts(html(ps)).map((x) => x.t)); ps[60] += "with a new ending";
  const fresh = parts(html(ps)).filter((x) => !before.has(x.t)).length;
  assert.ok(fresh >= 1 && fresh <= 6, `${fresh} of ${before.size} parts are new`);
});

// The bookmark: one per book, in the browser
const store = new Map();
ctx.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
const run = (c) => vm.runInContext(c, ctx);
const para = (i) => `<div>Paragraph ${i} ${"goes on and on along the quay ".repeat(5)}</div>`;
const book = (ps) => run(`S.book=${JSON.stringify({ id: "b", chapters: [
  { id: "one", title: "One", content: "<div>Short.</div>" },
  { id: "two", title: "Two", content: ps.map(para).join("") }] })}`);

test("bookmark: same place after a reload, also when earlier text was added", () => {
  const ps = Array.from({ length: 30 }, (_, i) => i);
  book(ps);
  run(`P.on=true;P.id='two';P.i=9;P.t=parts(S.book.chapters[1])[9].t;P.ready=true;A.duration=20;A.currentTime=5;mark()`);
  const t = run("P.t");
  run("P.on=false;P.id=null;P.t=''");
  assert.deepEqual(JSON.parse(run("JSON.stringify(marked())")), { id: "two", i: 9, f: 0.25 });
  book([100, 101, 102, 103, 104, 105, ...ps]);
  const m = JSON.parse(run("JSON.stringify(marked())"));
  assert.equal(run(`parts(S.book.chapters[1])[${m.i}].t`), t); assert.equal(m.f, 0.25); assert.notEqual(m.i, 9);
});
test("bookmark: text gone, chapter gone or damaged note never breaks listening", () => {
  book([1, 2]);
  const m = JSON.parse(run("JSON.stringify(marked())"));
  assert.ok(m.i < run("parts(S.book.chapters[1]).length")); assert.equal(m.f, 0);
  run("S.book.chapters.pop()"); assert.equal(run("marked()"), null);
  store.set("m_b", "{broken"); assert.equal(run("marked()"), null);
});

test("stars: italics and bold in the Read view, silent for the voice, scene breaks and sums stay", () => {
  const html = (t) => run(`stars(${JSON.stringify(t)},'<b>$1</b>','<i>$1</i>')`);
  assert.equal(html("She saw *In progress* and **No**, *a*."), "She saw <i>In progress</i> and <b>No</b>, <i>a</i>.");
  for (const t of ["* * *", "***", "2 * 3 * 4", "a lone * star", "<div>*one</div><div>two*</div>"]) assert.equal(html(t), t);
  assert.equal(parts("<div>She saw *In progress* there.</div><div>* * *</div><div>**No**</div>")[0].t, "She saw In progress there.\nNo.");
  const c = "<div>*a* b</div>"; book([1]);
  run(`S.book.chapters[0].content=${JSON.stringify(c)};S.book.chapters[0].title='T';parts(S.book.chapters[0])`);
  assert.equal(run("S.book.chapters[0].content"), c);
});
