// Requests through the edges of the running stack (ADR 0031): the edge's own behaviour is tested in
// tests/edge; this checks that it, the router and the issuer fit together.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EDGE_A, EDGE_B, chatThroughEdge, tokenFromEdge } from "../support/edge-client.ts";
import { tenantHost } from "../support/router-fetch.ts";
import { PROMPT_MARKER, eventually, logLines } from "./stack.ts";

const inA = tenantHost("dev-tenant-a");
const chat = (port: number, name: string, token: string, requestId: string) =>
  chatThroughEdge(port, name, {
    token,
    prompt: PROMPT_MARKER,
    headers: { "x-request-id": requestId },
  });

describe("through the edge", () => {
  it.each([
    ["region A's edge", EDGE_A],
    ["region B's edge, which passes the connection on", EDGE_B],
  ])("a region A client gets a token and a streamed answer: %s", async (_, port) => {
    const token = await tokenFromEdge();
    const requestId = randomUUID();
    const response = await chat(port, inA, token, requestId);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe(requestId);
    expect((await response.text()).trimEnd().endsWith("data: [DONE]")).toBe(true);
    const logged = await eventually(
      () => Promise.resolve(logLines("router").some((line) => line.requestId === requestId)),
      5_000,
    );
    expect(logged, "region A's router logged the client's request id").toBe(true);
    expect(logLines("router-b").some((line) => line.requestId === requestId)).toBe(false);
  });

  it("a region B client gets its token from region B's own issuer, and an answer", async () => {
    const token = await tokenFromEdge(EDGE_B, "dev-client-b", "region-b");
    const response = await chat(
      EDGE_B,
      tenantHost("dev-tenant-b", "region-b"),
      token,
      randomUUID(),
    );
    expect(response.status).toBe(200);
    await response.text();
  });

  it("another tenant's hostname is refused by the router", async () => {
    const other = tenantHost("dev-tenant-std");
    const response = await chat(EDGE_A, other, await tokenFromEdge(), randomUUID());
    expect(response.status).toBe(421);
    expect(response.headers.get("x-llm-router-reason")).toBe("MISDIRECTED_REQUEST");
    await response.text();
  });
});
