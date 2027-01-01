import { expect, test } from "vitest";
import { routerList } from "../edge-routers.ts";
import { edgeConfig, type EdgeOptions } from "../gen-edge.ts";

const options: EdgeOptions = {
  region: "region-a",
  domain: "example.com",
  regions: { "region-a": { wrong_region: "close" }, "region-b": { wrong_region: "close" } },
  listen: "127.0.0.1:8443",
  admin: "127.0.0.1:9903",
  routersFile: "/etc/envoy/edge/routers.json",
  issuer: "127.0.0.1:3004",
  maxRequests: 20,
  peers: {},
  certificates: "/etc/envoy/edge",
};
const forward: EdgeOptions["regions"] = {
  ...options.regions,
  "region-a": { wrong_region: "forward" },
};
const peers = { "region-b": "edge-b.example.com:8445" };

test("an edge that closes knows no address of another region", () => {
  expect(JSON.stringify(edgeConfig(options))).not.toContain("peer-");
});

test("an edge that forwards knows the other region's edge and nothing else of it", () => {
  const config = edgeConfig({ ...options, regions: forward, peers });
  const names = config.static_resources.clusters.map((cluster) => cluster.name);
  expect(names).toEqual(["router", "issuer", "nowhere", "peer-region-b"]);
});

test("only the port for passed-on connections is left out when it is not set", () => {
  const names = (one: EdgeOptions) =>
    edgeConfig(one).static_resources.listeners.map((listener) => listener.name);
  expect(names(options)).toEqual(["edge"]);
  expect(names({ ...options, peerListen: "127.0.0.1:8445" })).toEqual(["edge", "passed-on"]);
});

test.each<[string, Partial<EdgeOptions>, string]>([
  ["a region that is not configured", { region: "region-z" }, "region-z is not in the config"],
  ["a domain in upper case", { domain: "Example.com" }, "not a lower-case domain"],
  ["forward without the other edge's address", { regions: forward }, "needs --peer region-b"],
  ["an address that close never uses", { peers }, "--peer region-b is not used"],
  ["an issuer address without a port", { issuer: "127.0.0.1" }, "not a host:port"],
  ["no room for a single request", { maxRequests: 0 }, "--max-requests must be"],
  ["a limit that is not a number", { maxRequests: Number("many") }, "--max-requests must be"],
  ["a port out of range", { listen: "127.0.0.1:70000" }, "not a host:port"],
])("refuses %s", (_, change, message) => {
  expect(() => edgeConfig({ ...options, ...change })).toThrow(message);
});

test("the list of routers refuses what it does not understand", () => {
  expect(JSON.stringify(routerList(["127.0.0.1:3000", "127.0.0.1:3020=draining"]))).toContain(
    "DRAINING",
  );
  for (const entry of ["127.0.0.1", "127.0.0.1:3000=stopped", "127.0.0.1:3000=draining=x"]) {
    expect(() => routerList([entry]), entry).toThrow("not a host:port");
  }
});
