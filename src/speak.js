import { Buffer } from "node:buffer";

export const MAX_TEXT = 1500;
const AURA1 = ["asteria", "orion"];
const AURA2 = ["luna", "thalia", "apollo"];

// voice is "melo", "aura1:<speaker>" or "aura2:<speaker>"; an unknown voice gives null
export async function speak(ai, text, voice) {
  const [model, speaker] = String(voice).split(":");
  let r;
  if (voice === "melo") r = await ai.run("@cf/myshell-ai/melotts", { prompt: text, lang: "en" });
  else if (model === "aura1" && AURA1.includes(speaker))
    r = await ai.run("@cf/deepgram/aura-1", { text, speaker, encoding: "mp3" }, { returnRawResponse: true });
  else if (model === "aura2" && AURA2.includes(speaker))
    r = await ai.run("@cf/deepgram/aura-2-en", { text, speaker, encoding: "mp3" }, { returnRawResponse: true });
  else return null;

  if (r instanceof Response) {
    if (!r.ok) throw new Error("voice " + r.status);
    return audio(r.body);
  }
  if (r instanceof ReadableStream) return audio(r);
  const bytes = Buffer.from(r.audio, "base64");
  return audio(bytes, bytes.subarray(0, 4).toString("latin1") === "RIFF" ? "audio/wav" : "audio/mpeg");
}

const audio = (body, type = "audio/mpeg") => new Response(body, { headers: { "Content-Type": type } });
