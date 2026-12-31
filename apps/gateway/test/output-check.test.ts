import { MAX_REQUEST_BODY_BYTES } from "@llm-router/contracts";
import { describe, expect, it } from "vitest";
import { handleCheck } from "../src/output-check/handler.ts";
import { captureLog, sseResponse } from "./helpers.ts";

const URL_SMALL = "http://check.test/v1/tiers/small/chat/completions";
const REQUEST_ID = "req-12345678";
const TOKEN = `ghp_${"aB3".repeat(12)}`; // built here, so no token is in the file
const REMOVED = "[credential removed]";
const delta = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`;
const DONE = "data: [DONE]\n\n";

type Sent = { url: string; init: RequestInit };

function setup(answer: () => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const { log, events, lines } = captureLog();
  const send = (init: RequestInit = {}, url = URL_SMALL) =>
    handleCheck(
      new Request(url, {
        method: "POST",
        headers: { "x-request-id": REQUEST_ID, "x-llm-router-assertion": "v1;kid=a" },
        body: '{"stream":true}',
        ...init,
      }),
      {
        fetch: (input, options = {}) => {
          sent.push({ url: input as string, init: options });
          return Promise.resolve(answer());
        },
        log,
        newId: () => "generated-id-0001",
      },
    );
  return { send, sent, events, lines };
}

describe("the output check in front of the gateway (ADR 0030)", () => {
  it("passes method, path, query, headers and body bytes on unchanged", async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0xff, 0x7d]); // a BOM and invalid UTF-8
    const s = setup(() => Response.json({}));
    await s.send({ body: bytes }, `${URL_SMALL}?a=%2F`);
    const [call] = s.sent;
    expect(call?.url).toBe("http://gateway.spin.internal/v1/tiers/small/chat/completions?a=%2F");
    expect(call?.init.method).toBe("POST");
    expect(new Headers(call?.init.headers).get("x-llm-router-assertion")).toBe("v1;kid=a");
    expect(call?.init.body).toEqual(bytes);
  });

  it("sends no body for a request without one", async () => {
    const s = setup(() => Response.json({ status: "ok" }));
    const response = await handleHealth(s);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(s.sent[0]?.init).not.toHaveProperty("body");
  });

  it("refuses a body over the limit before the gateway is called", async () => {
    const s = setup(() => Response.json({}));
    const response = await s.send({ body: " ".repeat(MAX_REQUEST_BODY_BYTES + 1) });
    expect(response.status).toBe(413);
    expect(s.sent).toEqual([]);
  });

  it("checks a stream and logs what it removed, without the text", async () => {
    const { response } = sseResponse([
      delta(`a ${TOKEN.slice(0, 9)}`),
      delta(`${TOKEN.slice(9)} b`),
      DONE,
    ]);
    response.headers.set("x-llm-router-dropped", "temperature");
    const s = setup(() => response);
    const checked = await s.send();
    expect(checked.headers.get("x-llm-router-dropped")).toBe("temperature");
    expect(checked.headers.get("content-type")).toContain("text/event-stream");
    expect(await checked.text()).toBe(delta("a ") + delta(`${REMOVED} b`) + DONE);
    expect(s.events()).toMatchObject([
      {
        level: "warn",
        event: "output_redacted",
        requestId: REQUEST_ID,
        tier: "small",
        credentialFormat: "github_token",
        credentials: 1,
      },
    ]);
    expect(s.lines.join()).not.toContain(TOKEN.slice(0, 9));
  });

  it("checks a complete answer, whose length changes", async () => {
    const answer = JSON.stringify({ choices: [{ message: { content: TOKEN } }] });
    const headers = { "content-type": "application/json", "content-length": String(answer.length) };
    const s = setup(() => new Response(answer, { headers }));
    const response = await s.send();
    expect(response.headers.has("content-length")).toBe(false);
    expect(await response.json()).toEqual({ choices: [{ message: { content: REMOVED } }] });
    expect(s.events()).toMatchObject([{ event: "output_redacted", credentials: 1 }]);
  });

  it("passes the gateway's errors on with their headers", async () => {
    const headers = { "x-llm-router-reason": "UPSTREAM_ERROR", "x-llm-router-upstream": "rate" };
    const s = setup(() => new Response("{}", { status: 502, headers }));
    const response = await s.send();
    expect(response.status).toBe(502);
    expect(response.headers.get("x-llm-router-upstream")).toBe("rate");
  });

  it("sends nothing unchecked when the check cannot be made", async () => {
    const failures = [
      () => new Response(TOKEN, { headers: { "content-type": "application/json" } }),
      () => new Response(TOKEN, { headers: { "content-type": "text/plain" } }),
      () => Promise.reject(new Error("gone")),
    ];
    for (const failure of failures) {
      const s = setup(failure);
      const response = await s.send();
      expect(response.status).toBe(500);
      expect(response.headers.get("x-llm-router-reason")).toBe("INTERNAL_ERROR");
      expect(await response.text()).not.toContain(TOKEN);
      expect(s.events()).toMatchObject([{ event: "request_failed", reason: "INTERNAL_ERROR" }]);
    }
  });

  it("ends a stream it cannot check with an error event, and logs the failure", async () => {
    const s = setup(() => sseResponse([delta("a"), `data: ${TOKEN}\n\n`]).response);
    const text = await (await s.send()).text();
    expect(text).toContain('"code":"INTERNAL_ERROR"');
    expect(text).not.toContain(TOKEN);
    expect(s.events()).toMatchObject([{ event: "request_failed", status: 200 }]);
  });
});

function handleHealth(s: ReturnType<typeof setup>): Promise<Response> {
  return s.send({ method: "GET", body: null }, "http://check.test/healthz");
}
