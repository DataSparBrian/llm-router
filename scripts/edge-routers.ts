// Writes the list of routers an edge shares requests over (ADR 0035). The edge reads the file again
// when it is replaced, without a restart.
//   node scripts/edge-routers.ts <file> [<host:port>[=draining]]...
// A draining router gets no new requests and finishes those it has. With an empty list the edge
// answers 503 SITE_UNAVAILABLE.
import { renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { address, typed } from "./gen-edge.ts";

export function routerList(entries: string[]) {
  const endpoints = entries.map((entry) => {
    const [target = "", state, ...rest] = entry.split("=");
    if (rest.length > 0 || (state !== undefined && state !== "draining")) {
      throw new Error(`not a host:port or host:port=draining: ${entry}`);
    }
    return {
      endpoint: { address: address(target) },
      ...(state === undefined ? {} : { health_status: "DRAINING" }),
    };
  });
  return {
    resources: [
      typed("config.endpoint.v3.ClusterLoadAssignment", {
        cluster_name: "router",
        endpoints: [{ lb_endpoints: endpoints }],
      }),
    ],
  };
}

// Envoy notices a file that is moved into place, and never reads a half-written one that way.
export function writeRouterList(file: string, entries: string[]): void {
  const next = `${file}.next`;
  writeFileSync(next, `${JSON.stringify(routerList(entries), null, 2)}\n`, { mode: 0o644 });
  renameSync(next, file);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, ...entries] = process.argv.slice(2);
  if (file === undefined) {
    console.error("usage: edge-routers.ts <file> [<host:port>[=draining]]...");
    process.exit(2);
  }
  writeRouterList(file, entries);
}
