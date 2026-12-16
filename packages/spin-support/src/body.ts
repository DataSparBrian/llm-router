export type BodyResult =
  { ok: true; text: string } | { ok: false; problem: "too_large" | "invalid_utf8" };

// Reads a request body as UTF-8 text, stopping as soon as it passes maxBytes, so an oversized
// body is never buffered. A Content-Length over the limit is refused without reading at all.
// Invalid UTF-8 is refused rather than replaced, so the text cannot grow when re-encoded.
export async function readBodyText(
  request: Pick<Request, "headers" | "body">,
  maxBytes: number,
): Promise<BodyResult> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await request.body?.cancel().catch(() => undefined);
    return { ok: false, problem: "too_large" };
  }
  if (request.body === null) return { ok: true, text: "" };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, problem: "too_large" };
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false, problem: "invalid_utf8" };
  }
}
