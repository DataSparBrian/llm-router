// The load mix (k6 v2.4.0; M10 plan, Task 3): many kinds of requests at once, through both regions'
// edges. Run it with scripts/mix.sh, which prepares the tenants and starts the audit afterwards.
//
// The shares below are assumptions, not measured traffic. Every request is derived from SEED and its
// number, so two runs with the same seed, rate and duration send the same requests.
// It writes one line of JSON per request to k6's console, after a first line with the time the run began: the client's own record, which the audit
// compares with what every other part kept. Each prompt carries the request's id, so finding that id
// in a log means that prompt text leaked.
//
// -e TENANTS=<file>  from scripts/mix-tenants.ts
// -e RUN=<id>        letters and digits, different for every run
// -e SEED, -e RATE (requests per second), -e DURATION, -e AFTER_RATE (20 s more at this rate)
// -e EDGE_A, -e EDGE_B  address:port of the edges, whose test certificates are not checked
import http from "k6/http";
import encoding from "k6/encoding";
import exec from "k6/execution";
import { sleep } from "k6";

const { domain, tenants } = JSON.parse(open(__ENV.TENANTS));
const run = __ENV.RUN;
const seed = Number(__ENV.SEED ?? "1");
const rate = Number(__ENV.RATE ?? "10");
const TOKEN_MS = 10 * 60 * 1000; // tokens last 15 minutes

const duration = __ENV.DURATION ?? "30s";
const afterRate = Number(__ENV.AFTER_RATE ?? "0"); // a second part of 20 s, to see a recovery
const atRate = (perSecond, lasting) => ({
  executor: "constant-arrival-rate",
  rate: perSecond,
  timeUnit: "1s",
  duration: lasting,
  // Each user keeps a connection to every tenant's host (16 in region A). Beyond about 600 users they
  // would fill the edge's limit of 10,000 connections, which one real client per tenant would not.
  preAllocatedVUs: Math.min(500, Math.max(40, perSecond * 2)),
  maxVUs: Math.max(200, perSecond * 12),
});

export const options = {
  scenarios: {
    mix: atRate(rate, duration),
    ...(afterRate > 0 ? { after: { ...atRate(afterRate, "20s"), startTime: duration } } : {}),
  },
  hosts: {
    [`*.region-a.${domain}`]: __ENV.EDGE_A,
    [`*.region-b.${domain}`]: __ENV.EDGE_B,
  },
  insecureSkipTLSVerify: true,
  summaryTrendStats: ["med", "p(95)", "p(99)", "max"],
};

// A small random number generator with a seed (mulberry32). Returns numbers from 0 up to 1.
function randomFrom(start) {
  let state = start >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Kinds so rare that a short run might miss them. Every run starts with five of each.
const RARE = [
  { bytes: 65_536, use: "small" },
  { bytes: 16_384, use: "small" },
  { keyed: true, repeated: true },
  { session: true },
  { restricted: true },
  { credential: true },
  { use: "frontier" },
  { use: "large" },
  { use: "small-budget" },
  { region: "region-b" },
  { lane: "reserved" },
  { lane: "priority" },
  { lane: "flex" },
  { lane: "batch" },
];

// What request number n is.
function plan(n) {
  const random = randomFrom(seed * 1_000_003 + n);
  const size = random();
  const lane = random();
  const drawn = {
    bytes: size < 0.8 ? 1024 : size < 0.95 ? 16_384 : 65_536,
    lane:
      lane < 0.6
        ? "standard"
        : ["reserved", "priority", "flex", "batch"][Math.floor((lane - 0.6) * 10)],
    stream: random() < 0.7,
    keyed: random() < 0.1,
    repeated: random() < 0.1,
    session: random() < 0.3,
    restricted: random() < 0.05,
    credential: random() < 0.01,
  };
  const wanted = n < 5 * RARE.length ? RARE[n % RARE.length] : {};
  const fitting = tenants.filter(
    (t) =>
      (wanted.use === undefined || t.use === wanted.use) &&
      (wanted.region === undefined || t.region === wanted.region),
  );
  const candidates = fitting.length > 0 ? fitting : tenants; // with one tenant alone, none may fit
  const tenant = candidates[Math.floor(random() * candidates.length)];
  const request = { ...drawn, ...wanted, tenant, number: n };
  // One large reservation would bring these tenants a slice that lasts for minutes, and they are
  // here to keep asking for new ones.
  if (tenant.use === "small-budget") request.bytes = 1024;
  return request;
}

// Ordinary prose, in which no detector finds anything.
const PROSE =
  "The quarterly review covers revenue, hiring and the plan for next year in some detail. " +
  "Teams reported 14 launches, 3 delays and steady growth across 9 regions. ";
function prompt(id, request) {
  // A little under the size, because from 64 KiB on the router does not scan the text.
  const words = [id];
  if (request.credential) words.push("MIX-CREDENTIAL");
  if (request.restricted) words.push("RSTR-123456");
  const start = `${words.join(" ")} `;
  const bytes = Math.min(request.bytes, 65_000) - start.length;
  return start + PROSE.repeat(Math.ceil(bytes / PROSE.length)).slice(0, bytes);
}

const tokens = {}; // per virtual user: k6 gives each its own copy of the script
function tokenOf(tenant, fromSetup = {}) {
  const kept = tokens[tenant.tenant] ?? fromSetup[tenant.tenant];
  if (kept !== undefined && Date.now() - kept.at < TOKEN_MS) return kept.token;
  const response = http.post(
    `https://auth.${tenant.region}.${domain}/oauth/token`,
    "grant_type=client_credentials",
    {
      headers: {
        authorization: `Basic ${encoding.b64encode(`${tenant.tenant}:${tenant.secret}`)}`,
        "content-type": "application/x-www-form-urlencoded",
      },
    },
  );
  if (response.status !== 200) return kept?.token; // an old one may still be valid
  tokens[tenant.tenant] = { token: response.json("access_token"), at: Date.now() };
  return tokens[tenant.tenant].token;
}

const MAX_TOKENS = 200;
const CREDENTIAL = /AKIA[A-Z2-7]{16}/;
const body = (response) => (typeof response.body === "string" ? response.body : "");

// whole: the answer came to its end; error: it ended with an error event or is an error answer;
// cut: neither.
function ending(response, stream) {
  if (response.status !== 200) return response.status === 0 ? "cut" : "error";
  const text = body(response).trimEnd();
  if (!stream) return response.error_code === 0 && text.endsWith("}") ? "whole" : "cut";
  if (text.endsWith("data: [DONE]") && !text.includes('"error"')) return "whole";
  return text.includes('"error"') ? "error" : "cut";
}

function send(request, id, token, isRepeat) {
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
    "x-request-id": `${isRepeat ? "again" : "first"}-${id}`.toLowerCase(),
    "x-llm-router-lane": request.lane,
  };
  if (request.keyed) headers["idempotency-key"] = `key-${id}`;
  if (request.session) {
    headers["x-llm-router-session"] =
      `session-${run}-${request.tenant.tenant}-${String(request.number % 5)}`;
  }
  const payload = JSON.stringify({
    messages: [{ role: "user", content: prompt(id, request) }],
    stream: request.stream,
    max_completion_tokens: MAX_TOKENS,
  });
  const at = Date.now();
  const response = http.post(`https://${request.tenant.host}/v1/chat/completions`, payload, {
    headers,
    timeout: "60s",
  });
  const header = (name) => response.headers[name];
  const record = {
    id,
    requestId: headers["x-request-id"],
    at,
    ms: Date.now() - at,
    firstByteMs: response.timings.waiting,
    tenant: request.tenant.tenant,
    region: request.tenant.region,
    use: request.tenant.use,
    lane: request.lane,
    bytes: request.bytes,
    stream: request.stream,
    keyed: request.keyed,
    repeat: isRepeat,
    session: request.session,
    restricted: request.restricted,
    credentialAsked: request.credential,
    credentialGot: CREDENTIAL.test(body(response)),
    status: response.status,
    tier: header("X-Llm-Router-Tier"),
    reason: header("X-Llm-Router-Reason"),
    ending: ending(response, request.stream),
  };
  console.log(JSON.stringify(record));
  return record;
}

// One request per tenant before the run, so that each has its first grant and the routers have their
// signing keys. The line with the time tells the audit where the run begins.
export function setup() {
  for (const tenant of tenants) {
    http.post(
      `https://${tenant.host}/v1/chat/completions`,
      // The same answer limit as in the run: a larger reservation would bring a larger slice.
      JSON.stringify({
        messages: [{ role: "user", content: "warm-up" }],
        max_completion_tokens: MAX_TOKENS,
      }),
      {
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokenOf(tenant)}`,
        },
      },
    );
  }
  sleep(1); // the last settles
  console.log(JSON.stringify({ since: new Date().toISOString() }));
  return tokens;
}

export default function (fromSetup) {
  // Each part counts from 0; the second one's numbers must not repeat the first one's.
  const offset = exec.scenario.name === "after" ? 1_000_000 : 0;
  const request = plan(offset + exec.scenario.iterationInTest);
  const id = `MIX-${run}-${String(request.number)}`;
  const token = tokenOf(request.tenant, fromSetup);
  if (token === undefined) {
    console.log(JSON.stringify({ id, at: Date.now(), noToken: true }));
    return;
  }
  const first = send(request, id, token, false);
  if (request.keyed && request.repeated && first.ending === "whole") send(request, id, token, true);
}

export function handleSummary(data) {
  const value = (metric, name) => data.metrics[metric]?.values[name] ?? 0;
  const text =
    `sent ${String(value("http_reqs", "count"))} requests, tokens included; ` +
    `${String(value("dropped_iterations", "count"))} not sent because k6 ran out of users\n`;
  return { stdout: text };
}
