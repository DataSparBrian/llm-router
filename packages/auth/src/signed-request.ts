// Builds the init for a JSON request signed with an ADR 0016 assertion: used by the router and the
// regional ledger to call a ledger, and by scripts/ledger-admin.ts.
import { ASSERTION_HEADER, HEADER } from "@llm-router/contracts";
import { sha256Base64url, signAssertion } from "./assertion.ts";

const encoder = new TextEncoder();

export type Signer = { kid: string; key: CryptoKey; audience: string; region: string };

export async function signedJson(
  method: "GET" | "POST" | "PUT",
  pathAndQuery: string,
  body: unknown,
  signer: Signer,
  requestId: string,
  nowMs: number,
): Promise<RequestInit> {
  const bytes = encoder.encode(body === undefined ? "" : JSON.stringify(body));
  const assertion = await signAssertion(
    {
      method,
      pathAndQuery,
      requestId,
      audience: signer.audience,
      region: signer.region,
      bodySha256: await sha256Base64url(bytes),
    },
    signer.kid,
    signer.key,
    Math.floor(nowMs / 1000),
  );
  const headers: Record<string, string> = {
    [HEADER.requestId]: requestId,
    [ASSERTION_HEADER]: assertion,
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  return body === undefined ? { method, headers } : { method, headers, body: bytes };
}
