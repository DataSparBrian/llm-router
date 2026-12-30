// The first use of each kind of key costs an instance about 1 ms, while the crypto library sets
// itself up. Run at the top of an app's entry module, this happens once, when the component is
// built and its memory is saved (ADR 0014), and no request pays for it.
//
// Only steps that need no random numbers may be here: a random state saved in the build would be
// the same in every instance. Every value is public or zero, so nothing secret is saved either.
import { decodeBase64url } from "./base64url.ts";

// RFC 8032, section 7.1, test 1: the signature of an empty message.
const PUBLIC_KEY = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo";
const SIGNATURE =
  "5VZDAMNgrHKQhuLMgG6CioSHfx645dl02HPgZSJJAVVfuIIVkKM7rMYeOXAc-bRr0lv18FlbviRlUUFDjnoQCw";
const HMAC = { name: "HMAC", hash: "SHA-256" } as const;

export async function warmCrypto(): Promise<void> {
  const publicKey = decodeBase64url(PUBLIC_KEY);
  const signature = decodeBase64url(SIGNATURE);
  if (publicKey === undefined || signature === undefined) throw new Error("bad test vector");
  const verifyKey = await crypto.subtle.importKey("raw", publicKey, "Ed25519", false, ["verify"]);
  if (!(await crypto.subtle.verify("Ed25519", verifyKey, signature, new Uint8Array()))) {
    throw new Error("Ed25519 test vector refused");
  }
  const hmacKey = await crypto.subtle.importKey("raw", new Uint8Array(32), HMAC, false, ["sign"]);
  await crypto.subtle.sign(HMAC, hmacKey, new Uint8Array());
}
