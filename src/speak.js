// Read aloud: Microsoft Azure Speech, free tier F0.
export const MAX_TEXT = 1500;
export const VOICES = ["Ava", "Andrew", "Emma", "Brian"];

const XML = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
const escapeXml = (s) =>
  s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "").replace(/[&<>"']/g, (c) => XML[c]);

// Only <speak> and <voice>: Microsoft counts every other tag as characters.
export function speak(env, text, voice) {
  return fetch(`https://${env.AZURE_SPEECH_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: "POST",
    headers: {
      "Ocp-Apim-Subscription-Key": env.AZURE_SPEECH_KEY,
      "Content-Type": "application/ssml+xml",
      "X-Microsoft-OutputFormat": "audio-24khz-48kbitrate-mono-mp3",
      "User-Agent": "book-studio",
    },
    body: `<speak version='1.0' xml:lang='en-US'><voice name='en-US-${voice}MultilingualNeural'>${escapeXml(text)}</voice></speak>`,
  });
}
