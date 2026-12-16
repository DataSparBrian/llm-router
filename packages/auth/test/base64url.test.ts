import { expect, test } from "vitest";
import { decodeBase64url, encodeBase64url } from "../src/base64url.ts";

test("round-trips every length, without padding", () => {
  for (let n = 0; n < 70; n++) {
    const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) % 256);
    const text = encodeBase64url(bytes);
    expect(text).not.toMatch(/[=+/]/);
    expect(decodeBase64url(text)).toEqual(bytes);
  }
});

test.each(["a", "ab=c", "ab+c", "ab/c", "ab c", "ab.c", "QR", "QWF"])("refuses %j", (text) => {
  // "QR" and "QWF" have unused bits set, so they are not the canonical spelling of any bytes.
  expect(decodeBase64url(text)).toBeUndefined();
});
