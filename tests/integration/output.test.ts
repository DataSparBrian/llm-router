// M8 exit proof (docs/plans/2026-12-30-m8-output-dlp.md, Task 4; ADR 0030): credentials made at run
// time do not reach the client or a log, and no fault of the router or the check lets them through.
import { createHash, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { importHmacKey, signAssertion } from "@llm-router/auth/assertion";
import { CHUNKS } from "@llm-router/mock-provider";
import { describe, expect, it } from "vitest";
import { SAMPLES } from "../../packages/output-check/test/samples.ts";
import {
  GATEWAY,
  MOCK,
  PROMPT_MARKER,
  ROOT,
  ROUTER_DECIDE,
  devKeys,
  eventually,
  logLines,
  metricValue,
  readLog,
  token,
} from "./stack.ts";
import { routerFetch } from "../support/router-fetch.ts";

const REMOVED = "[credential removed]";
// Every sample on its own line, after its format's name.
const LEAKED = SAMPLES.map(([format, value]) => `${format}: ${value};`).join("\n");
const CHECKED = SAMPLES.map(([format]) => `${format}: ${REMOVED};`).join("\n");
// The longest unbroken part of each value: enough to recognise it in a log.
const SECRET_PARTS = SAMPLES.map(
  ([, value]) =>
    (value.match(/[A-Za-z0-9]+/gu) ?? []).sort((a, b) => b.length - a.length)[0] ?? value,
);

type Chunk = {
  choices?: { delta?: { content?: string }; message?: { content?: string } }[];
  usage?: Record<string, number>;
};
type Answer = { status: number; tier: string | null; raw: string; text: string; usage: unknown };

async function armAnswer(chunks: string[], broken = false): Promise<void> {
  const response = await fetch(`${MOCK}/__control/next-answer`, {
    method: "POST",
    body: JSON.stringify({ chunks, broken }),
  });
  expect(response.status).toBe(204);
}

async function read(response: Response, stream: boolean): Promise<Answer> {
  const raw = await response.text();
  const parts = stream
    ? raw.split("\n").filter((line) => line.startsWith("data: {"))
    : [`data: ${raw}`];
  const chunks = parts.map((line) => JSON.parse(line.slice(6)) as Chunk);
  const text = chunks
    .map(({ choices }) => choices?.[0]?.delta?.content ?? choices?.[0]?.message?.content ?? "")
    .join("");
  const usage = chunks.find((chunk) => chunk.usage != null)?.usage;
  const tier = response.headers.get("x-llm-router-tier");
  return { status: response.status, tier, raw, text, usage };
}

// A complex request, which ranks the most capable tier first: large (OpenAI format) for
// dev-client-decide, frontier (Claude format) for dev-client-provider.
const PROVIDERS = [
  { format: "OpenAI", client: "dev-client-decide", tier: "large" },
  { format: "Claude", client: "dev-client-provider", tier: "frontier" },
];

async function ask(client: string, stream: boolean): Promise<Answer> {
  const content = `${PROMPT_MARKER}\n\`\`\`x\`\`\``;
  const response = await routerFetch(`${ROUTER_DECIDE}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${await token(client)}`,
      "x-request-id": `output-${randomUUID()}`,
    },
    body: JSON.stringify({
      messages: Array.from({ length: 6 }, () => ({ role: "user", content })),
      max_tokens: 16,
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
    }),
  });
  return read(response, stream);
}

function allLogs(): string {
  const files = readdirSync(join(ROOT, process.env.STACK_DIR ?? ".stack", "logs"));
  return files
    .filter((file) => file.endsWith(".log"))
    .map((file) => readLog(file.slice(0, -4)))
    .join("\n");
}

describe.each(PROVIDERS)("answers from the $format provider", ({ client, tier }) => {
  it.each([
    ["streamed one character at a time", true, LEAKED.split("")],
    ["complete", false, [LEAKED]],
  ])("lose every credential: %s", async (_, stream, chunks) => {
    await armAnswer(chunks);
    const answer = await ask(client, stream);
    expect(answer).toMatchObject({ status: 200, tier, text: CHECKED });
    for (const part of SECRET_PARTS) expect(answer.raw).not.toContain(part);
  });

  it.each([true, false])("arrive whole when they are clean (stream: %s)", async (stream) => {
    const answer = await ask(client, stream);
    expect(answer).toMatchObject({ status: 200, tier, text: CHUNKS.join("") });
    expect(answer.usage).toMatchObject({ completion_tokens: CHUNKS.length });
  });
});

describe("a router fault", () => {
  const PATH = "/v1/tiers/small/chat/completions";
  const { kid, key } = Object.entries(
    devKeys("region-a/assertion.json") as Record<string, string>,
  ).map(([id, raw]) => ({ kid: id, key: raw }))[0] ?? { kid: "", key: "" };

  // What a router with a fault could still send: a correctly signed request of its own making.
  async function signedHeaders(path: string, body: string, requestId: string) {
    const claims = {
      method: "POST",
      pathAndQuery: path,
      requestId,
      audience: process.env.GATEWAY_AUDIENCE ?? "llm-router-gateway",
      region: process.env.REGION ?? "region-a",
      bodySha256: createHash("sha256").update(body).digest("base64url"),
    };
    const hmac = await importHmacKey(new Uint8Array(Buffer.from(key, "base64url")), "sign");
    return {
      "content-type": "application/json",
      "x-request-id": requestId,
      "x-llm-router-assertion": await signAssertion(
        claims,
        kid,
        hmac,
        Math.floor(Date.now() / 1000),
      ),
    };
  }

  // fetch does not let a caller choose the Host header.
  function post(path: string, headers: Record<string, string>, body: string) {
    return new Promise<{ status: number; text: string }>((done) => {
      const request = httpRequest(`${GATEWAY}${path}`, { method: "POST", headers }, (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (text += chunk));
        response.on("end", () => {
          done({ status: response.statusCode ?? 0, text });
        });
      });
      request.on("error", () => {
        done({ status: 0, text: "" });
      });
      request.end(body);
    });
  }

  const body = JSON.stringify({ messages: [{ role: "user", content: PROMPT_MARKER }] });

  it("cannot get an unchecked answer from the gateway app", async () => {
    await armAnswer([LEAKED]);
    const requestId = `output-${randomUUID()}`;
    const answer = await post(PATH, await signedHeaders(PATH, body, requestId), body);
    expect(answer.status).toBe(200);
    expect(answer.text).toContain(REMOVED);
    for (const part of SECRET_PARTS) expect(answer.text).not.toContain(part);
  });

  it("finds no other way in, by host name or path", async () => {
    const paths = [
      PATH,
      `//gateway.spin.internal${PATH}`,
      `/gateway${PATH}`,
      `/output-check${PATH}`,
    ];
    const hosts = ["gateway.spin.internal", "output-check.spin.internal", "gateway", undefined];
    for (const path of paths) {
      for (const host of hosts) {
        await armAnswer([LEAKED]);
        const headers = await signedHeaders(path, body, `output-${randomUUID()}`);
        const answer = await post(path, { ...headers, ...(host && { host }) }, body);
        for (const part of SECRET_PARTS) {
          expect(answer.text, `${String(host)} ${path}`).not.toContain(part);
        }
      }
    }
    await fetch(`${MOCK}/__control/reset`, { method: "POST" });
  });
});

it("a check that fails gives an error, no text, and leaves the tier in use", async () => {
  // Three provider failures in a row would open the tier's breaker.
  for (let i = 0; i < 4; i += 1) {
    await armAnswer([LEAKED], true);
    const answer = await ask("dev-client-decide", true);
    expect(answer.status).toBe(502);
    expect(answer.raw).toContain('"code":"GATEWAY_ERROR"');
    for (const part of SECRET_PARTS) expect(answer.raw).not.toContain(part);
  }
  expect(await ask("dev-client-decide", true)).toMatchObject({ status: 200, tier: "large" });
});

it("counts what was removed, and no log holds a value", async () => {
  const counted = await eventually(
    async () =>
      (await metricValue("llm_router_credentials_removed_total", {
        credentialFormat: "github_token",
        tier: "frontier",
      })) >= 12,
    20_000,
  );
  expect(counted).toBe(true);
  expect(logLines("gateway").filter((line) => line.event === "output_redacted")).not.toEqual([]);
  const logs = allLogs();
  for (const part of SECRET_PARTS) expect(logs).not.toContain(part);
}, 60_000);
