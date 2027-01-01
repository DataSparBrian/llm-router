// Writes the Envoy configuration of one region's edge (ADR 0031). The edge decrypts names of its own
// region, and closes or passes on, still encrypted, a connection for another one.
//   node scripts/gen-edge.ts --config config/local.yaml --region region-a --domain example.com \
//     --listen 0.0.0.0:443 --admin 127.0.0.1:9903 --issuer 127.0.0.1:3004 \
//     --routers-file /etc/envoy/edge/routers.json --max-requests 400 --certificates /etc/envoy/edge --out envoy.json \
//     [--collector 127.0.0.1:4318] [--peer-listen 0.0.0.0:8445] [--peer region-b=edge-b.internal.example.com:8445]...
// --routers-file: the list of routers to share requests over (ADR 0035), as Envoy sees it. Write it
// with scripts/edge-routers.ts, also to change it while the edge runs.
// --max-requests: how many requests to the routers together may be open at once (ADR 0034). Set it from the
// memory of the machines behind this edge, and above the router's site_max_in_flight.
// --collector: the region's OpenTelemetry Collector (OTLP over HTTP), for the edge's counters.
// --certificates: the directory with tls.pem and tls.key, as Envoy sees it.
// --peer-listen: where other regions' edges pass connections on to. Only they should reach it.
// --peer: another region's --peer-listen address; needed for every other region when this region's
// wrong_region is forward, and refused when it is close.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseRegionsConfig, type RegionsConfig } from "../packages/contracts/src/config.ts";
import {
  HEADER,
  REASONS,
  REQUEST_ID_PATTERN,
  type ErrorReason,
} from "../packages/contracts/src/codes.ts";
import { REGION_NAME } from "../packages/contracts/src/regions.ts";

export type EdgeOptions = {
  region: string;
  domain: string;
  regions: RegionsConfig;
  listen: string;
  peerListen?: string;
  admin: string;
  routersFile: string;
  issuer: string;
  maxRequests: number;
  collector?: string;
  peers: Record<string, string>;
  certificates: string;
};

// Time limits. The router's own limits are shorter wherever both apply (ADR 0012).
const START_TIMEOUT = "5s"; // to send the TLS name, and again to finish the TLS handshake
const HEADERS_TIMEOUT = "10s";
const REQUEST_TIMEOUT = "60s"; // to send a whole request (at most 1 MiB)
const ANSWER_TIMEOUT = "630s"; // above stream_total_timeout_ms; Envoy's default is 15 s
const IDLE_TIMEOUT = "300s"; // a connection without traffic
const MAX_CONNECTIONS = 10_000; // of the whole edge
const MAX_ISSUER_REQUESTS = 100; // open at once; kept apart, so token requests cannot use up the router's
const UNLIMITED = 1_000_000; // for Envoy's other limits, which queue requests or refuse too early
const READY_PATH = "/readyz";
const RETRY_AFTER_S = "2";
const MAX_PASSED_ON = 1_000; // to each other region, so they cannot use up the edge
const BUFFER_BYTES = 32_768; // per connection
const MAX_RETRY_BODY = 1_114_112; // a whole request (1 MiB and some), kept until a router has taken it
// The edge's counters that go to the collector; Envoy has hundreds.
const COUNTERS =
  "(cluster\\.(router|issuer)\\.(upstream_rq_(active|total|active_overflow|retry)|upstream_cx_connect_fail|membership_(healthy|total))|http\\.edge\\.downstream_rq_(active|[1-5]xx)|listener\\..*\\.no_filter_chain_match)";

export const typed = (type: string, fields: object = {}) => ({
  "@type": `type.googleapis.com/envoy.${type}`,
  ...fields,
});

export function address(text: string) {
  const match = /^([A-Za-z0-9.-]+):([0-9]{1,5})$/.exec(text);
  const port = Number(match?.[2]);
  if (match === null || port < 1 || port > 65_535) throw new Error(`not a host:port: ${text}`);
  return { socket_address: { address: match[1], port_value: port } };
}

function cluster(name: string, target: string, settings: object = {}) {
  return {
    name,
    type: "STRICT_DNS",
    connect_timeout: "2s",
    load_assignment: {
      cluster_name: name,
      endpoints: [{ lb_endpoints: [{ endpoint: { address: address(target) } }] }],
    },
    ...settings,
  };
}

// Our own apps run under Spin, which makes the second small write on a reused connection wait about
// 40 ms (apps/router/runtime-config.toml), so each request gets a connection of its own.
const ONE_REQUEST_PER_CONNECTION = {
  typed_extension_protocol_options: {
    "envoy.extensions.upstreams.http.v3.HttpProtocolOptions": typed(
      "extensions.upstreams.http.v3.HttpProtocolOptions",
      {
        common_http_protocol_options: { max_requests_per_connection: 1 },
        explicit_http_config: { http_protocol_options: {} },
      },
    ),
  },
};

// Only max_requests refuses a request at the limit, with 503 and the flag UO. Envoy counts per
// worker thread without a lock, so a few more than this can get through at the same moment.
const openRequests = (limit: number) => ({
  circuit_breakers: {
    thresholds: [
      {
        max_requests: limit,
        max_connections: UNLIMITED,
        max_pending_requests: UNLIMITED,
        max_retries: limit,
      },
    ],
  },
});

// The region's routers (ADR 0035). A new request goes to the one with the fewest open requests. Each
// is asked every second whether it is ready; one that is not gets no new requests, but keeps those it
// has. If none is ready, requests are sent anyway: under overload, slow answers to that question must
// not take the whole region out. Failed requests do not count against a router, because routers
// answer 503 on purpose, for example while a ledger is down.
function routersCluster({ routersFile, maxRequests }: EdgeOptions) {
  return {
    name: "router",
    type: "EDS",
    connect_timeout: "2s",
    eds_cluster_config: {
      eds_config: {
        path_config_source: {
          path: routersFile,
          watched_directory: { path: dirname(routersFile) },
        },
      },
    },
    lb_policy: "LEAST_REQUEST",
    // By default Envoy holds a change of health back for 1 s, and a draining router would still get
    // requests in that time.
    common_lb_config: { update_merge_window: "0s" },
    ignore_health_on_host_removal: true, // a router off the list gets nothing, ready or not
    health_checks: [
      {
        timeout: "1s",
        interval: "1s",
        no_traffic_interval: "1s", // the default, 60 s, would leave an idle region blind
        unhealthy_threshold: 2, // a 503 counts at once; this is for no answer
        healthy_threshold: 1,
        http_health_check: { path: READY_PATH },
      },
    ],
    ...ONE_REQUEST_PER_CONNECTION,
    ...openRequests(maxRequests),
  };
}

// Tries another router only if no connection was made, so no request reaches two (ADR 0026).
const NEXT_ROUTER = {
  retry_on: "connect-failure",
  num_retries: 3,
  retry_host_predicate: [
    {
      name: "envoy.retry_host_predicates.previous_hosts",
      typed_config: typed("extensions.retry.host.previous_hosts.v3.PreviousHostsPredicate"),
    },
  ],
  // How often it picks again when it picked a router already tried. A stopped router has no open
  // requests, so it is picked up to 3 times out of 4; with Envoy's usual handful of picks about 1 in
  // 200 requests never reached the working router. A pick costs nothing but a look at the list.
  host_selection_retry_max_attempts: 100,
};

// The answers Envoy makes itself, in the API's error format (plan M10, D5). The first match wins.
// A request id is echoed only if it has the allowed shape (REQUEST_ID_PATTERN).
function ownAnswers() {
  const flags = (...names: string[]) => ({ response_flag_filter: { flags: names } });
  const status = (code: number, op: "GE" | "EQ" = "GE") => ({
    status_code_filter: {
      comparison: { op, value: { default_value: code, runtime_key: "edge.unused" } },
    },
  });
  const cases: { when: object; reason: ErrorReason; retry?: boolean }[] = [
    { when: flags("UO"), reason: "LOAD_SHED", retry: true },
    // No router to send to, or none that accepts a connection: the request reached nobody.
    { when: flags("UH", "UF"), reason: "SITE_UNAVAILABLE", retry: true },
    // The router got the request and stopped, or took too long. It may have been charged.
    { when: status(500), reason: "GATEWAY_UNAVAILABLE" },
    { when: status(404, "EQ"), reason: "NOT_FOUND" }, // READY_PATH, which is not for clients
    { when: status(400), reason: "INVALID_REQUEST" },
  ];
  const validId = {
    header_filter: {
      header: {
        name: HEADER.requestId,
        string_match: { safe_regex: { regex: REQUEST_ID_PATTERN.source } },
      },
    },
  };
  const answer = (one: (typeof cases)[number], filter: object, requestId: string) => ({
    filter,
    status_code: REASONS[one.reason].status,
    headers_to_add: Object.entries({
      [HEADER.requestId]: requestId,
      [HEADER.reason]: one.reason,
      ...(one.retry === true ? { "retry-after": RETRY_AFTER_S } : {}),
    }).map(([key, value]) => ({
      header: { key, value },
      append_action: "OVERWRITE_IF_EXISTS_OR_ADD",
    })),
    body_format_override: {
      json_format: {
        error: { code: one.reason, message: REASONS[one.reason].message, request_id: requestId },
      },
    },
  });
  return {
    mappers: cases.flatMap((one) => [
      answer(one, { and_filter: { filters: [one.when, validId] } }, "%REQ(X-REQUEST-ID)%"),
      answer(one, one.when, "invalid"),
    ]),
  };
}

function jsonLog(fields: Record<string, string>, filter?: object) {
  return {
    name: "stdout",
    ...(filter === undefined ? {} : { filter }),
    typed_config: typed("extensions.access_loggers.stream.v3.StdoutAccessLog", {
      log_format: { json_format: fields },
    }),
  };
}

// Router answers are logged by the router; this is for requests that never got one. No hostname and
// no client address, here or in the other log (plan D8).
function failureLog(region: string) {
  const fields = {
    event: "edge_failure",
    region,
    status: "%RESPONSE_CODE%",
    flags: "%RESPONSE_FLAGS%",
    reason: "%RESP(X-LLM-ROUTER-REASON)%",
    duration_ms: "%DURATION%",
    request_id: "%REQ(X-REQUEST-ID)%",
  };
  return jsonLog(fields, { response_flag_filter: {} });
}

function httpFilter({ region, domain }: EdgeOptions) {
  const everything = { prefix: "/" };
  const toIssuer = { route: { cluster: "issuer", timeout: ANSWER_TIMEOUT } };
  const toRouter = {
    route: { cluster: "router", timeout: ANSWER_TIMEOUT, retry_policy: NEXT_ROUTER },
    request_body_buffer_limit: MAX_RETRY_BODY,
  };
  return {
    name: "http",
    typed_config: typed(
      "extensions.filters.network.http_connection_manager.v3.HttpConnectionManager",
      {
        stat_prefix: "edge",
        access_log: [failureLog(region)],
        local_reply_config: ownAnswers(),
        // Clients are outside: their x-envoy-* headers are instructions we do not take.
        use_remote_address: true,
        skip_xff_append: true,
        // The router makes an id when the client sent none, and logs it either way.
        generate_request_id: false,
        preserve_external_request_id: true,
        request_headers_timeout: HEADERS_TIMEOUT,
        request_timeout: REQUEST_TIMEOUT,
        stream_idle_timeout: IDLE_TIMEOUT,
        common_http_protocol_options: { idle_timeout: IDLE_TIMEOUT },
        http2_protocol_options: {
          max_concurrent_streams: 100,
          initial_stream_window_size: 65_536,
          initial_connection_window_size: 1_048_576,
        },
        route_config: {
          ignore_port_in_host_matching: true,
          request_headers_to_remove: ["x-envoy-external-address", "x-forwarded-for"],
          virtual_hosts: [
            {
              name: "issuer",
              domains: [`auth.${region}.${domain}`],
              routes: [{ match: everything, ...toIssuer }],
            },
            // Every other name, also a wrong one: the router compares it (421).
            {
              name: "router",
              domains: ["*"],
              routes: [
                { match: { path: READY_PATH }, direct_response: { status: 404 } },
                { match: everything, ...toRouter },
              ],
            },
          ],
        },
        http_filters: [
          {
            name: "router",
            typed_config: typed("extensions.filters.http.router.v3.Router", {
              suppress_envoy_headers: true,
            }),
          },
        ],
      },
    ),
  };
}

// Decrypts the region's own names.
function ownChain(options: EdgeOptions) {
  const file = (name: string) => ({ filename: `${options.certificates}/${name}` });
  return {
    name: "own",
    filter_chain_match: { server_names: [`*.${options.region}.${options.domain}`] },
    transport_socket_connect_timeout: START_TIMEOUT,
    transport_socket: {
      name: "tls",
      typed_config: typed("extensions.transport_sockets.tls.v3.DownstreamTlsContext", {
        common_tls_context: {
          tls_params: { tls_minimum_protocol_version: "TLSv1_2" },
          alpn_protocols: ["h2", "http/1.1"],
          tls_certificates: [{ certificate_chain: file("tls.pem"), private_key: file("tls.key") }],
        },
      }),
    },
    filters: [httpFilter(options)],
  };
}

// Another region's names: no certificate here, so the bytes cannot be read. To close is to pass on
// to a cluster without a server, because that way the connection is logged.
function otherChain(options: EdgeOptions, target: string) {
  const action = actionOf(options);
  const fields = {
    event: "wrong_region",
    region: options.region,
    target,
    action,
    bytes_in: "%BYTES_RECEIVED%",
    bytes_out: "%BYTES_SENT%",
    duration_ms: "%DURATION%",
  };
  return {
    name: `other-${target}`,
    filter_chain_match: { server_names: [`*.${target}.${options.domain}`] },
    filters: [
      {
        name: "pass-on",
        typed_config: typed("extensions.filters.network.tcp_proxy.v3.TcpProxy", {
          stat_prefix: `wrong_region_${target}`,
          cluster: action === "forward" ? `peer-${target}` : "nowhere",
          idle_timeout: IDLE_TIMEOUT,
          access_log: [jsonLog(fields)],
        }),
      },
    ],
  };
}

function listener(name: string, at: string, filterChains: object[]) {
  return {
    name,
    address: address(at),
    per_connection_buffer_limit_bytes: BUFFER_BYTES,
    listener_filters_timeout: START_TIMEOUT,
    listener_filters: [
      {
        name: "tls_inspector",
        typed_config: typed("extensions.filters.listener.tls_inspector.v3.TlsInspector"),
      },
    ],
    // A connection that fits no chain is closed: an unknown name, none, or not TLS.
    filter_chains: filterChains,
  };
}

const otherRegions = ({ regions, region }: EdgeOptions) =>
  Object.keys(regions).filter((name) => name !== region);

const actionOf = ({ regions, region }: EdgeOptions) => regions[region]?.wrong_region ?? "close";

function check(options: EdgeOptions): void {
  const { region, domain, regions, peers, maxRequests } = options;
  if (!Object.hasOwn(regions, region)) throw new Error(`region ${region} is not in the config`);
  if (!domain.split(".").every((label) => REGION_NAME.test(label))) {
    throw new Error(`not a lower-case domain: ${domain}`);
  }
  if (!Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests >= UNLIMITED) {
    throw new Error(`--max-requests must be a whole number from 1: ${String(maxRequests)}`);
  }
  const needed = actionOf(options) === "forward" ? otherRegions(options) : [];
  for (const name of needed) {
    if (!Object.hasOwn(peers, name)) throw new Error(`forward needs --peer ${name}=host:port`);
  }
  for (const name of Object.keys(peers)) {
    if (!needed.includes(name)) throw new Error(`--peer ${name} is not used by region ${region}`);
  }
}

// Sends the counters to the region's collector every 5 s. Without one they stay on the admin port.
function countersTo({ collector }: EdgeOptions) {
  if (collector === undefined) return {};
  return {
    stats_config: {
      stats_matcher: { inclusion_list: { patterns: [{ safe_regex: { regex: COUNTERS } }] } },
    },
    stats_flush_interval: "5s",
    stats_sinks: [
      {
        name: "collector",
        typed_config: typed("extensions.stat_sinks.open_telemetry.v3.SinkConfig", {
          http_service: {
            http_uri: {
              uri: `http://${collector}/v1/metrics`,
              cluster: "collector",
              timeout: "2s",
            },
          },
          prefix: "llm_router_edge",
        }),
      },
    ],
  };
}

export function edgeConfig(options: EdgeOptions) {
  check(options);
  const own = ownChain(options);
  const others = otherRegions(options).map((name) => otherChain(options, name));
  const listeners = [listener("edge", options.listen, [own, ...others])];
  // Passed-on connections arrive here. It only decrypts or closes, so nothing can go round in a loop.
  if (options.peerListen !== undefined) {
    listeners.push(listener("passed-on", options.peerListen, [own]));
  }
  const limit = { circuit_breakers: { thresholds: [{ max_connections: MAX_PASSED_ON }] } };
  const peers = Object.entries(options.peers).map(([name, target]) =>
    cluster(`peer-${name}`, target, limit),
  );
  const collector =
    options.collector === undefined ? [] : [cluster("collector", options.collector)];
  return {
    node: { id: `edge-${options.region}`, cluster: "edge" },
    ...countersTo(options),
    // Envoy refuses regular expressions that compile to more than 100 steps. Ours are fixed and short.
    layered_runtime: {
      layers: [{ name: "fixed", static_layer: { "re2.max_program_size.error_level": 1_000 } }],
    },
    static_resources: {
      listeners,
      clusters: [
        routersCluster(options),
        cluster("issuer", options.issuer, {
          ...ONE_REQUEST_PER_CONNECTION,
          ...openRequests(MAX_ISSUER_REQUESTS),
        }),
        ...collector,
        { name: "nowhere", type: "STATIC", load_assignment: { cluster_name: "nowhere" } },
        ...peers,
      ],
    },
    overload_manager: {
      resource_monitors: [
        {
          name: "envoy.resource_monitors.global_downstream_max_connections",
          typed_config: typed(
            "extensions.resource_monitors.downstream_connections.v3.DownstreamConnectionsConfig",
            { max_active_downstream_connections: MAX_CONNECTIONS },
          ),
        },
      ],
    },
    // Readiness checks still answer at the limit.
    admin: { address: address(options.admin), ignore_global_conn_limit: true },
  };
}

function parsePeers(entries: string[]): Record<string, string> {
  return Object.fromEntries(
    entries.map((entry) => {
      const at = entry.indexOf("=");
      if (at < 1) throw new Error(`--peer must be <region>=host:port, not ${entry}`);
      return [entry.slice(0, at), entry.slice(at + 1)];
    }),
  );
}

function main(): void {
  const text = { type: "string" } as const;
  const { values } = parseArgs({
    options: {
      ...{ config: text, region: text, domain: text, listen: text, admin: text },
      ...{ issuer: text, certificates: text, out: text, "peer-listen": text },
      ...{ "routers-file": text, "max-requests": text, collector: text },
      peer: { type: "string", multiple: true },
    },
  });
  const need = (name: keyof typeof values): string => {
    const value = values[name];
    if (typeof value !== "string") throw new Error(`--${name} is missing (see this file's header)`);
    return value;
  };
  const peerListen = values["peer-listen"];
  const config = edgeConfig({
    region: need("region"),
    domain: need("domain"),
    regions: parseRegionsConfig(readFileSync(need("config"), "utf8")),
    listen: need("listen"),
    ...(peerListen === undefined ? {} : { peerListen }),
    admin: need("admin"),
    routersFile: need("routers-file"),
    issuer: need("issuer"),
    maxRequests: Number(need("max-requests")),
    ...(values.collector === undefined ? {} : { collector: values.collector }),
    peers: parsePeers(values.peer ?? []),
    certificates: need("certificates"),
  });
  const out = need("out");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o644 });
  console.log(`wrote ${out}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
