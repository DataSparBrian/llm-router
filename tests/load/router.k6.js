// Router load test (k6 v2.4.0): a constant 50 streaming requests per second for 60 s
// (-e RATE and -e DURATION change both; CI runs 20 per second for 10 s).
//
//   1. Baseline, straight to the mock provider:
//        k6 run -e TARGET_URL=http://127.0.0.1:8090/v1/chat/completions tests/load/router.k6.js
//   2. Through the router, with the baseline p95 and the target added by the router:
//        k6 run -e TARGET_URL=http://127.0.0.1:3000/v1/chat/completions \
//               -e BASE_P95_MS=<from run 1> -e TARGET_MS=25 tests/load/router.k6.js
// scripts/bench.sh runs both. Use the stack with production timeouts (STACK_TIMEOUTS=production).
//
// With -e ISSUER_URL, -e CLIENT_ID and -e CLIENT_SECRET, setup() fetches one token and every
// request carries it, as a client would for the token's lifetime (15 min, longer than the run).
// bench.sh sends it on both runs; the mock ignores it, so the baseline is unchanged. setup()
// also sends one untimed request first, to fill the router's key cache.
//
// Time to first byte is k6's http_req_waiting. Run 2 fails if its p95 exceeds
// BASE_P95_MS + TARGET_MS. Every run fails if more than 1% of requests fail, if more than 1% of
// streams do not end with [DONE] (an error event inside a 200 counts as a failure), or if k6
// could not keep the arrival rate (dropped iterations). k6 then exits non-zero.
// -e MAX_FAILED=<share> allows more of both failures than 1% (scripts/bench-m6.sh, a tier down).
// With -e SUMMARY_FILE=<path>, the end-of-test summary is also written there as JSON.
// -e PROMPT_BYTES=<n> sends a prompt of n bytes of ordinary prose instead of "load test" (M5: the
// router scans it). The summary also prints the time to the end of the answer (http_req_duration),
// which the model check can delay (ADR 0022).
// -e TARGET_HOST=<name> is the hostname to ask for, which must be the client's tenant's (ADR 0031);
// scripts/dev-host.ts prints it. The mock ignores it.
// -e EDGE=<address:port> sends TARGET_URL's https hostname there, a region's edge (M9, ADR 0031). Its
// test certificate is not checked. Time to first byte leaves out the TLS handshake, which a client
// makes once per connection; every user of the run keeps one connection.
// -e NEW_CONNECTIONS=1 opens a connection for every request instead (M10).
// -e IDEMPOTENCY=1 gives every request an idempotency key of its own (M7, ADR 0028).
import http from "k6/http";
import encoding from "k6/encoding";
import { check } from "k6";

const url = __ENV.TARGET_URL;
if (!url) throw new Error("set TARGET_URL");
const base = Number(__ENV.BASE_P95_MS);
const rate = Number(__ENV.RATE ?? "50");
const target = Number(__ENV.TARGET_MS);
const maxFailed = Number(__ENV.MAX_FAILED ?? "0.01");

const thresholds = {
  http_req_failed: [`rate<${String(maxFailed)}`],
  checks: [`rate>${String(1 - maxFailed)}`],
  dropped_iterations: ["count==0"],
};
if (Number.isFinite(base) && Number.isFinite(target)) {
  thresholds.http_req_waiting = [`p(95)<${String(base + target)}`];
}

// k6 has no URL class.
function hostOf(text) {
  return text.replace(/^https?:\/\//, "").replace(/[:/].*$/, "");
}

export const options = {
  scenarios: {
    streaming: {
      executor: "constant-arrival-rate",
      rate,
      timeUnit: "1s",
      duration: __ENV.DURATION ?? "60s",
      // A request takes about 0.1 s, so rate / 2 VUs leave room; k6 starting VUs mid-run drops
      // iterations.
      preAllocatedVUs: Math.max(50, Math.ceil(rate / 2)),
      maxVUs: Math.max(200, rate * 2),
    },
  },
  thresholds,
  ...(__ENV.EDGE ? { hosts: { [hostOf(url)]: __ENV.EDGE }, insecureSkipTLSVerify: true } : {}),
  noConnectionReuse: __ENV.NEW_CONNECTIONS === "1",
  summaryTrendStats: ["med", "p(90)", "p(95)", "p(99)", "max"],
};

// Ordinary prose with numbers and punctuation, so detectors see realistic words, none of which
// match the load tenants' detectors (scripts/gen-keys.ts).
const PROSE =
  "The quarterly review covers revenue, hiring and the plan for next year in some detail. " +
  "Teams reported 14 launches, 3 delays and steady growth across 9 regions. ";
function prompt() {
  const bytes = Number(__ENV.PROMPT_BYTES ?? "0");
  if (!(bytes > 0)) return "load test";
  return PROSE.repeat(Math.ceil(bytes / PROSE.length)).slice(0, bytes);
}

const body = JSON.stringify({
  messages: [{ role: "user", content: prompt() }],
  stream: true,
});

export function setup() {
  if (!__ENV.ISSUER_URL) return { headers: { "content-type": "application/json" } };
  const basic = encoding.b64encode(`${__ENV.CLIENT_ID}:${__ENV.CLIENT_SECRET}`);
  const response = http.post(`${__ENV.ISSUER_URL}/oauth/token`, "grant_type=client_credentials", {
    headers: {
      authorization: `Basic ${basic}`,
      "content-type": "application/x-www-form-urlencoded",
    },
  });
  if (response.status !== 200) throw new Error(`token request: ${String(response.status)}`);
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${response.json("access_token")}`,
    ...(__ENV.TARGET_HOST ? { Host: __ENV.TARGET_HOST } : {}),
  };
  // One request before the run, so the router has fetched the issuer's keys before load starts,
  // as the runbook says to do after a deploy. Without it, requests that arrive while the first
  // fetch is in flight get 503 AUTH_UNAVAILABLE.
  http.post(url, body, { headers });
  return { headers };
}

// Unique in a run by user and iteration, and between runs by the time.
function idempotencyKey() {
  return { "idempotency-key": `load-${String(Date.now())}-${String(__VU)}-${String(__ITER)}` };
}

export default function (data) {
  const headers = __ENV.IDEMPOTENCY ? { ...data.headers, ...idempotencyKey() } : data.headers;
  const response = http.post(url, body, { headers });
  check(response, {
    "status 200": (r) => r.status === 200,
    "ends with [DONE]": (r) =>
      typeof r.body === "string" && r.body.trimEnd().endsWith("data: [DONE]"),
  });
}

export function handleSummary(data) {
  const ttfb = data.metrics.http_req_waiting.values;
  const total = data.metrics.http_req_duration.values;
  const failed = data.metrics.http_req_failed.values.rate;
  const lines = [
    `requests: ${String(data.metrics.http_reqs.values.count)}`,
    `time to first byte ms: median ${ttfb.med.toFixed(2)}, p95 ${ttfb["p(95)"].toFixed(2)}, p99 ${ttfb["p(99)"].toFixed(2)}, max ${ttfb.max.toFixed(2)}`,
    `to the end of the answer ms: median ${total.med.toFixed(2)}, p95 ${total["p(95)"].toFixed(2)}`,
    `failed: ${(failed * 100).toFixed(2)}%`,
    `checks passed: ${(data.metrics.checks.values.rate * 100).toFixed(2)}%`,
    `dropped iterations: ${String(data.metrics.dropped_iterations?.values.count ?? 0)}`,
  ];
  const outputs = { stdout: `${lines.join("\n")}\n` };
  if (__ENV.SUMMARY_FILE) outputs[__ENV.SUMMARY_FILE] = JSON.stringify(data, null, 2);
  return outputs;
}
