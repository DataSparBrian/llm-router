// Requests through the edges of the running stack (ADR 0031): the edge's own behaviour is tested in
// tests/edge; this checks that it, the router and the issuer fit together.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HOST_DOMAIN, responseTo, tenantHost } from "../support/router-fetch.ts";
import { PROMPT_MARKER, ROOT, devKeys, eventually, logLines } from "./stack.ts";

const EDGE_A = Number(process.env.EDGE_A_PORT ?? "8443");
const EDGE_B = Number(process.env.EDGE_B_PORT ?? "8444");
const ca = readFileSync(join(ROOT, ".stack/edge/ca.pem"), "utf8");
const inA = tenantHost("dev-tenant-a");

function post(
  port: number,
  name: string,
  path: string,
  headers: Record<string, string>,
  body: string,
): Promise<Response> {
  const to = { host: "127.0.0.1", port, servername: name, ca, agent: false };
  const options = { ...to, method: "POST", path, headers: { ...headers, host: name } };
  return responseTo((onAnswer) => httpsRequest(options, onAnswer), body);
}

async function tokenFromEdge(
  port = EDGE_A,
  client = "dev-client-a",
  region = "region-a",
): Promise<string> {
  const secret = (devKeys("clients.json") as Record<string, string>)[client] ?? "";
  const headers = {
    authorization: `Basic ${btoa(`${client}:${secret}`)}`,
    "content-type": "application/x-www-form-urlencoded",
  };
  const name = `auth.${region}.${HOST_DOMAIN}`;
  const response = await post(port, name, "/oauth/token", headers, "grant_type=client_credentials");
  expect(response.status).toBe(200);
  return ((await response.json()) as { access_token: string }).access_token;
}

async function chat(port: number, name: string, token: string, requestId: string) {
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
    "x-request-id": requestId,
  };
  const messages = [{ role: "user", content: PROMPT_MARKER }];
  const body = JSON.stringify({ messages, stream: true });
  return post(port, name, "/v1/chat/completions", headers, body);
}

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
