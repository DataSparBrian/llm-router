// fetch for a router's chat endpoint, with the hostname of the token's tenant (ADR 0031). The routers
// in the tests listen on 127.0.0.1, and Node's fetch does not let a caller set the Host header, so
// this uses node:http.
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { devHostLabel } from "../../scripts/gen-keys.ts";

export const HOST_DOMAIN = process.env.HOST_DOMAIN ?? "example.com";
const ROUTER_B_PORT = process.env.ROUTER_B_PORT ?? "3010";

export type RouterRequest = {
  method: "POST";
  headers?: Record<string, string>;
  body: string;
  signal?: AbortSignal;
  host?: string; // instead of the tenant's own
};

// The tenant a token names, verified or not; dev-tenant-a when there is no readable token.
function tenantOf(authorization: string | undefined): string {
  const payload = authorization?.split(".")[1];
  if (payload === undefined) return "dev-tenant-a";
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
    tenant?: string;
  };
  return claims.tenant ?? "dev-tenant-a";
}

export function tenantHost(tenant: string, region = "region-a"): string {
  return `${devHostLabel(tenant)}.${region}.${HOST_DOMAIN}`;
}

// Sends the request that `open` starts and turns node:http's answer into a fetch Response.
export function responseTo(
  open: (onAnswer: (incoming: IncomingMessage) => void) => ClientRequest,
  body: string,
): Promise<Response> {
  return new Promise((done, fail) => {
    const outgoing = open((incoming) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (value !== undefined) headers.set(name, String(value));
      }
      const stream = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
      const status = incoming.statusCode ?? 0;
      done(new Response(stream as unknown as BodyInit, { status, headers }));
    });
    outgoing.on("error", fail);
    outgoing.end(body);
  });
}

export function routerFetch(url: string, init: RouterRequest): Promise<Response> {
  const region = new URL(url).port === ROUTER_B_PORT ? "region-b" : "region-a";
  const host = init.host ?? tenantHost(tenantOf(init.headers?.authorization), region);
  const { method, signal } = init;
  const headers = { ...init.headers, host };
  const options = { method, headers, ...(signal ? { signal } : {}) };
  return responseTo((onAnswer) => httpRequest(url, options, onAnswer), init.body);
}
