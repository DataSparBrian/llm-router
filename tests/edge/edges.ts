// Two real edges, each in front of two stand-in routers and an issuer. Region A closes connections for
// another region; region B passes them on.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { TLSSocket, connect as tlsConnect } from "node:tls";
import { writeEdgeCertificates } from "../../scripts/gen-certs.ts";
import { writeRouterList } from "../../scripts/edge-routers.ts";
import { edgeConfig } from "../../scripts/gen-edge.ts";
import { ROOT, freePort } from "../spin-smoke/spin.ts";

export const DOMAIN = "example.com";
export type Region = "region-a" | "region-b";
export const nameIn = (region: string) => `t-00000000000a.${region}.${DOMAIN}`;

type App = {
  server: Server;
  port: number;
  ready: boolean; // what it answers the edge's question
  seen: string[]; // the paths it was asked for
};
export type Edge = { container: string; port: number; peerPort: number; adminPort: number };

export const MAX_REQUESTS = 20; // open at once, for each edge

const SLOW_CHUNKS = 17; // one a second: longer than Envoy's default limit of 15 s

// Answers every request with its own name and the headers it received. /slow streams, /held answers
// after 2 s, and /broken ends the connection.
async function startApp(name: string): Promise<App> {
  const state = { ready: true, seen: [] as string[] };
  const server = createServer((request, response) => {
    if (request.url === "/readyz") {
      response.writeHead(state.ready ? 200 : 503).end();
      return;
    }
    state.seen.push(request.url ?? "");
    if (request.url === "/refused") {
      response.writeHead(503, { "x-llm-router-reason": "BUDGET_UNAVAILABLE" }).end("{}");
      return;
    }
    if (request.url === "/broken") {
      request.socket.destroy();
      return;
    }
    if (request.url === "/held") {
      setTimeout(() => response.end(JSON.stringify({ app: name, headers: {} })), 2_000);
      return;
    }
    if (request.url !== "/slow") {
      request.resume();
      response.end(JSON.stringify({ app: name, headers: request.headers }));
      return;
    }
    let sent = 0;
    const timer = setInterval(() => {
      response.write(`chunk ${String(sent)}\n`);
      sent += 1;
      if (sent < SLOW_CHUNKS) return;
      clearInterval(timer);
      response.end();
    }, 1000);
  });
  const port = await freePort();
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  return Object.assign(state, { server, port });
}

function envoyImage(): string {
  const compose = readFileSync(join(ROOT, "deploy/local/compose.yaml"), "utf8");
  const image = /envoyproxy\/envoy@sha256:[0-9a-f]{64}/.exec(compose)?.[0];
  if (image === undefined) throw new Error("no pinned Envoy image in deploy/local/compose.yaml");
  return image;
}

const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export async function startEdges() {
  const dir = mkdtempSync(join(tmpdir(), "llm-router-edge-"));
  writeEdgeCertificates(dir, ["region-a", "region-b"], DOMAIN);
  const ca = readFileSync(join(dir, "ca.pem"), "utf8");
  const apps: App[] = [];
  const routers = {} as Record<Region, [App, App]>;
  const edges = {
    "region-a": await ports("region-a"),
    "region-b": await ports("region-b"),
  };
  for (const region of ["region-a", "region-b"] as const) {
    // Both routers of a region answer alike; what each was asked is in its `seen`.
    const pair: [App, App] = [
      await startApp(`router ${region}`),
      await startApp(`router ${region}`),
    ];
    const issuer = await startApp(`issuer ${region}`);
    apps.push(...pair, issuer);
    routers[region] = pair;
    const edge = edges[region];
    const config = edgeConfig({
      region,
      domain: DOMAIN,
      regions: {
        "region-a": { wrong_region: "close" },
        "region-b": { wrong_region: "forward" },
      },
      listen: `127.0.0.1:${String(edge.port)}`,
      peerListen: `127.0.0.1:${String(edge.peerPort)}`,
      admin: `127.0.0.1:${String(edge.adminPort)}`,
      routersFile: "/etc/envoy/edge/routers.json",
      issuer: `127.0.0.1:${String(issuer.port)}`,
      maxRequests: MAX_REQUESTS,
      collector: `127.0.0.1:${String(issuer.port)}`, // any server: only the choice of counters matters
      peers:
        region === "region-b"
          ? { "region-a": `127.0.0.1:${String(edges["region-a"].peerPort)}` }
          : {},
      certificates: "/etc/envoy/edge",
    });
    mkdirSync(join(dir, region), { recursive: true });
    writeFileSync(join(dir, region, "envoy.json"), JSON.stringify(config));
    writeRouterList(join(dir, region, "routers.json"), pair.map(at));
    const mount = `${join(dir, region)}:/etc/envoy/edge:ro`;
    const command = ["envoy", "-c", "/etc/envoy/edge/envoy.json", "--disable-hot-restart"];
    docker(
      ...["run", "-d", "--name", edge.container, "--network", "host", "-v", mount],
      ...[envoyImage(), ...command, "--log-level", "warn"],
    );
  }
  for (const edge of Object.values(edges)) await ready(edge);
  return {
    ca,
    edges,
    logs: (region: Region) =>
      execFileSync("docker", ["logs", edges[region].container], { encoding: "utf8" }),
    routers,
    list: (region: Region, entries: string[]) => {
      writeRouterList(join(dir, region, "routers.json"), entries);
    },
    stopRouter: async ({ server }: App) => {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
    counter: async (region: Region, name: string) => {
      const admin = `http://127.0.0.1:${String(edges[region].adminPort)}`;
      const text = await (await fetch(`${admin}/stats`)).text();
      const line = text.split("\n").find((one) => one.startsWith(`${name}: `));
      return line === undefined ? undefined : Number(line.slice(name.length + 2));
    },
    stop: (region: Region) => docker("stop", "--time", "1", edges[region].container),
    close: () => {
      for (const edge of Object.values(edges)) docker("rm", "-f", edge.container);
      for (const app of apps) {
        app.server.close();
        app.server.closeAllConnections();
      }
    },
  };
}

export const at = (app: App) => `127.0.0.1:${String(app.port)}`;

async function ports(region: Region): Promise<Edge> {
  return {
    container: `llm-router-edge-test-${String(process.pid)}-${region}`,
    port: await freePort(),
    peerPort: await freePort(),
    adminPort: await freePort(),
  };
}

async function ready(edge: Edge): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${String(edge.adminPort)}/ready`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error(`${edge.container} is not ready; see: docker logs ${edge.container}`);
}

export type Answer = {
  status: number;
  app: string;
  received: IncomingHttpHeaders;
  certificateNames: string;
  refusal?: Refusal; // for any status but 200
  ms: number;
};

// What a client sees of a refusal, whoever made it.
export type Refusal = {
  reason: unknown;
  retryAfter: unknown;
  requestId: unknown;
  body: unknown;
};

// One HTTPS request on a new connection. serverName is the TLS name, host the Host header.
export function get(
  ca: string,
  port: number,
  serverName: string,
  options: { host?: string; path?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Answer> {
  const started = Date.now();
  return new Promise((done, fail) => {
    const outgoing = httpsRequest(
      {
        ...{ host: "127.0.0.1", port, servername: serverName, ca, agent: false },
        path: options.path ?? "/",
        method: options.body === undefined ? "GET" : "POST",
        headers: { ...options.headers, host: options.host ?? serverName },
      },
      (incoming) => {
        const { socket } = incoming;
        if (!(socket instanceof TLSSocket)) throw new Error("not a TLS connection");
        const certificate = socket.getPeerCertificate();
        let text = "";
        incoming.setEncoding("utf8");
        incoming.on("data", (chunk: string) => (text += chunk));
        incoming.on("end", () => {
          const fromApp = incoming.statusCode === 200;
          const body = (fromApp ? JSON.parse(text) : { app: "edge", headers: {} }) as {
            app: string;
            headers: IncomingHttpHeaders;
          };
          done({
            status: incoming.statusCode ?? 0,
            app: body.app,
            received: body.headers,
            certificateNames: certificate.subjectaltname ?? "",
            ms: Date.now() - started,
            ...(fromApp
              ? {}
              : {
                  refusal: {
                    reason: incoming.headers["x-llm-router-reason"],
                    retryAfter: incoming.headers["retry-after"],
                    requestId: incoming.headers["x-request-id"],
                    body: JSON.parse(text) as unknown,
                  },
                }),
          });
        });
      },
    );
    outgoing.on("error", fail);
    outgoing.end(options.body);
  });
}

// Opens a plain TCP connection, sends the bytes and returns what came back and how long it took
// until the other side closed it.
export function rawConnection(port: number, bytes: Buffer): Promise<{ text: string; ms: number }> {
  return new Promise((done) => {
    const started = Date.now();
    let text = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(bytes));
    socket.on("data", (chunk) => (text += chunk.toString("latin1")));
    socket.on("error", () => undefined); // a reset also ends in "close"
    socket.on("close", () => {
      done({ text, ms: Date.now() - started });
    });
  });
}

// A TLS connection that stays open, to see what happens to it.
export function openTls(ca: string, port: number, servername: string): Promise<TLSSocket> {
  return new Promise((done, fail) => {
    const socket = tlsConnect({ host: "127.0.0.1", port, servername, ca }, () => {
      done(socket);
    });
    socket.on("error", fail);
  });
}

// What `openssl s_client` prints about the session tickets the server sends after one request.
export function sessionTickets(port: number, servername: string): Promise<string> {
  const to = ["-connect", `127.0.0.1:${String(port)}`, "-servername", servername];
  // -ign_eof: stay until the server closes, which is after its tickets.
  const client = spawn("openssl", ["s_client", ...to, "-tls1_3", "-ign_eof"], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  client.stdin.end(`GET / HTTP/1.1\r\nHost: ${servername}\r\nConnection: close\r\n\r\n`);
  return new Promise((done) => {
    let text = "";
    client.stdout.on("data", (chunk: Buffer) => (text += chunk.toString()));
    client.on("close", () => {
      done(text);
    });
  });
}
