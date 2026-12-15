import { describe, expect, it } from "vitest";
import { readBodyText } from "../src/body.ts";

const LIMIT = 1000;

// A body that delivers the given chunks and counts how many bytes were pulled from it.
function countingRequest(chunks: Uint8Array[], headers: Record<string, string> = {}) {
  const state = { pulled: 0, cancelled: false };
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      index += 1;
      if (chunk === undefined) {
        controller.close();
        return;
      }
      state.pulled += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  const request = new Request("http://example.com/", {
    method: "POST",
    headers,
    body,
    duplex: "half",
  } as RequestInit);
  return { request, state };
}

const bytes = (length: number, fill = 0x20) => new Uint8Array(length).fill(fill);

describe("readBodyText", () => {
  it("accepts a body of exactly the limit", async () => {
    const { request } = countingRequest([bytes(600), bytes(400)]);
    const result = await readBodyText(request, LIMIT);
    expect(result).toEqual({ ok: true, text: " ".repeat(LIMIT) });
  });

  it("stops reading one chunk past the limit and cancels the body", async () => {
    const { request, state } = countingRequest([bytes(600), bytes(401), bytes(5000)]);
    expect(await readBodyText(request, LIMIT)).toEqual({ ok: false, problem: "too_large" });
    expect(state.pulled).toBeLessThanOrEqual(LIMIT + 401);
    expect(state.cancelled).toBe(true);
  });

  it("refuses a declared Content-Length over the limit without reading", async () => {
    const { request, state } = countingRequest([bytes(10)], { "content-length": "1001" });
    expect(await readBodyText(request, LIMIT)).toEqual({ ok: false, problem: "too_large" });
    expect(state.pulled).toBe(0);
  });

  it("does not trust a Content-Length that understates the body", async () => {
    const { request } = countingRequest([bytes(800), bytes(800)], { "content-length": "10" });
    expect(await readBodyText(request, LIMIT)).toEqual({ ok: false, problem: "too_large" });
  });

  it("refuses invalid UTF-8", async () => {
    const { request } = countingRequest([new Uint8Array([0x7b, 0xff, 0x7d])]);
    expect(await readBodyText(request, LIMIT)).toEqual({ ok: false, problem: "invalid_utf8" });
  });

  it("decodes a multibyte character split across chunks", async () => {
    const encoded = new TextEncoder().encode('{"c":"é"}');
    const split = encoded.indexOf(0xc3) + 1;
    const { request } = countingRequest([encoded.slice(0, split), encoded.slice(split)]);
    expect(await readBodyText(request, LIMIT)).toEqual({ ok: true, text: '{"c":"é"}' });
  });

  it("returns empty text for a request without a body", async () => {
    const request = new Request("http://example.com/", { method: "POST" });
    expect(await readBodyText(request, LIMIT)).toEqual({ ok: true, text: "" });
  });
});
