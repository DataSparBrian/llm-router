// Base64url without padding (RFC 4648 section 5), as JWS uses it. Decoding is strict: any
// character outside the alphabet, or a length no encoder produces, is refused.
const ALPHABET = /^[A-Za-z0-9_-]*$/;

// The ES2026 built-ins. Spin's JavaScript engine has them and they are about 40 times faster there
// than the code below; Node.js 22 does not, so tests and scripts use the code below.
type NativeDecoder = (
  text: string,
  options: { alphabet: "base64url"; lastChunkHandling: "strict" },
) => Uint8Array<ArrayBuffer>;
type NativeEncoder = (options: { alphabet: "base64url"; omitPadding: true }) => string;

export function encodeBase64url(bytes: Uint8Array): string {
  const native = bytes as Uint8Array & { toBase64?: NativeEncoder };
  if (native.toBase64 !== undefined) {
    return native.toBase64({ alphabet: "base64url", omitPadding: true });
  }
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeBase64url(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!ALPHABET.test(text) || text.length % 4 === 1) return undefined;
  const padding = "==".slice(0, (4 - (text.length % 4)) % 4);
  const native = Uint8Array as typeof Uint8Array & { fromBase64?: NativeDecoder };
  try {
    // "strict" wants the padding, and refuses a non-canonical encoding as decodeInScript does.
    return native.fromBase64 === undefined
      ? decodeInScript(text, padding)
      : native.fromBase64(text + padding, { alphabet: "base64url", lastChunkHandling: "strict" });
  } catch {
    return undefined;
  }
}

function decodeInScript(text: string, padding: string): Uint8Array<ArrayBuffer> | undefined {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + padding);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  // Reject non-canonical encodings (unused trailing bits set), so one token has one spelling.
  return encodeBase64url(bytes) === text ? bytes : undefined;
}
