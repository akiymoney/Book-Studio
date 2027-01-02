// The voice route, with a made-up AI binding. Calls no real voice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { handle } from "../src/index.js";

const MP3 = new Uint8Array([255, 251, 1, 2]), WAV = Buffer.from("RIFFxxxx");
function env(reply) {
  const calls = [];
  return { calls, BOOKSTUDIO_KEY: "k", AI: { run: async (...a) => { calls.push(a); return reply(); } } };
}
const post = (e, b, key = "k") => handle(new Request("http://x/api/speak", {
  method: "POST", headers: { "X-Key": key }, body: JSON.stringify(b) }), e, null);

test("needs the key", async () => {
  const e = env(() => new Response(MP3));
  assert.equal((await post(e, { text: "Hi", voice: "melo" }, "no")).status, 401);
  assert.equal(e.calls.length, 0);
});
test("MeloTTS: base64 becomes audio, mp3 or wav", async () => {
  for (const [b, type] of [[MP3, "audio/mpeg"], [WAV, "audio/wav"]]) {
    const r = await post(env(() => ({ audio: Buffer.from(b).toString("base64") })), { text: " Hi ", voice: "melo" });
    assert.equal(r.status, 200); assert.equal(r.headers.get("Content-Type"), type);
    assert.deepEqual(new Uint8Array(await r.arrayBuffer()), new Uint8Array(b));
  }
});
test("Aura: response and stream are passed on, right model and speaker", async () => {
  for (const reply of [() => new Response(MP3), () => new Response(MP3).body]) {
    const e = env(reply), r = await post(e, { text: "Hi", voice: "aura2:luna" });
    assert.equal(r.status, 200); assert.deepEqual(new Uint8Array(await r.arrayBuffer()), MP3);
    assert.equal(e.calls[0][0], "@cf/deepgram/aura-2-en"); assert.equal(e.calls[0][1].speaker, "luna");
  }
});
test("bad input never reaches the voice", async () => {
  const e = env(() => new Response(MP3));
  assert.equal((await post(e, { text: "  ", voice: "melo" })).status, 400);
  assert.equal((await post(e, { text: "x".repeat(1501), voice: "melo" })).status, 413);
  for (const voice of ["nope", "aura2:nobody", "aura1", undefined]) assert.equal((await post(e, { text: "Hi", voice })).status, 400);
  assert.equal(e.calls.length, 0);
});
test("a failing voice gives 502", async () => {
  assert.equal((await post(env(() => { throw new Error("limit"); }), { text: "Hi", voice: "melo" })).status, 502);
  assert.equal((await post(env(() => new Response("x", { status: 429 })), { text: "Hi", voice: "aura1:orion" })).status, 502);
});
