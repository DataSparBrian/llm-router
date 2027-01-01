// Requests through the edges of the running stack, over TLS with the tenant's own hostname.
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { ROOT, devKeys } from "../integration/stack.ts";
import { HOST_DOMAIN, responseTo } from "./router-fetch.ts";

export const EDGE_A = Number(process.env.EDGE_A_PORT ?? "8443");
export const EDGE_B = Number(process.env.EDGE_B_PORT ?? "8444");

function post(
  port: number,
  name: string,
  path: string,
  headers: Record<string, string>,
  body: string,
): Promise<Response> {
  const ca = readFileSync(join(ROOT, ".stack/edge/ca.pem"), "utf8");
  const to = { host: "127.0.0.1", port, servername: name, ca, agent: false };
  const options = { ...to, method: "POST", path, headers: { ...headers, host: name } };
  return responseTo((onAnswer) => httpsRequest(options, onAnswer), body);
}

export async function tokenFromEdge(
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
  if (response.status !== 200) throw new Error(`no token: ${response.status.toString()}`);
  return ((await response.json()) as { access_token: string }).access_token;
}

export function chatThroughEdge(
  port: number,
  name: string,
  request: { token: string; prompt: string; headers: Record<string, string> },
): Promise<Response> {
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${request.token}`,
    ...request.headers,
  };
  const messages = [{ role: "user", content: request.prompt }];
  const body = JSON.stringify({ messages, stream: true });
  return post(port, name, "/v1/chat/completions", headers, body);
}
