// The strings a request's detectors scan (M5 plan D9): every client-supplied string that is
// forwarded. The gateway overwrites model, so it is not scanned.
import type { ChatRequest } from "@llm-router/contracts";

// ChatRequest fields by whether they are scanned. A test fails if the schema gains a string
// field that is in neither list.
export const SCANNED_FIELDS = ["messages", "user", "stop"] as const;
export const UNSCANNED_FIELDS = [
  "model",
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "n",
  "temperature",
  "top_p",
] as const;

// UTF-8 length without encoding the string.
export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

export type ScannedTexts = { texts: string[]; bytes: number };

// All message contents joined by a newline (so a phrase split across messages is seen), then
// user, then each stop string. bytes is their total UTF-8 size, before folding.
export function scannedTexts(body: ChatRequest): ScannedTexts {
  const texts = [body.messages.map((message) => message.content).join("\n")];
  if (body.user !== undefined) texts.push(body.user);
  if (typeof body.stop === "string") texts.push(body.stop);
  else if (body.stop !== undefined) texts.push(...body.stop);
  let bytes = 0;
  for (const text of texts) bytes += utf8Bytes(text);
  return { texts, bytes };
}
