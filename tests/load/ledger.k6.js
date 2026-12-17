// Regional ledger load test (k6 v2.4.0): what the router asks of its region's ledger for each
// paid request, a reserve then its settle, at a constant 50 per second for 60 s (-e RATE and
// -e DURATION change both). Each request is signed as the router signs it (ADR 0016 assertion,
// audience `ledger`), with the key from -e LEDGER_KID and -e LEDGER_KEY (base64url).
//
//   k6 run -e LEDGER_URL=http://127.0.0.1:3006 -e LEDGER_KID=<kid> -e LEDGER_KEY=<key> \
//          -e TARGET_MS=13 tests/load/ledger.k6.js
//
// scripts/bench.sh runs it against the region-a ledger. The tenant (-e TENANT, default
// dev-tenant-load) needs a budget; with -e TENANT_COUNT=<n> the calls spread over the tenants
// <TENANT>-0 .. <TENANT>-<n-1> instead, each of which needs a budget; reserves are -e AMOUNT_MICRO (default 700, about a `small`
// request's worst case) and settle at -e ACTUAL_MICRO (default 4). A run with ACTUAL_MICRO equal
// to AMOUNT_MICRO and the global ledger's lease_chunk_share small enough that one grant covers one
// reserve makes every reserve ask the global ledger for more (the refill path).
//
// The reserve's time is http_req_duration{op:reserve}; with -e TARGET_MS its p95 must stay under
// it. Every run fails if more than 1% of calls fail or k6 could not keep the arrival rate.
// With -e SUMMARY_FILE=<path>, the end-of-test summary is also written there as JSON.
import http from "k6/http";
import crypto from "k6/crypto";
import encoding from "k6/encoding";
import { check } from "k6";

const base = __ENV.LEDGER_URL;
if (!base) throw new Error("set LEDGER_URL");
const kid = __ENV.LEDGER_KID;
if (!kid || !__ENV.LEDGER_KEY) throw new Error("set LEDGER_KID and LEDGER_KEY");
const key = encoding.b64decode(__ENV.LEDGER_KEY, "rawurl");
const region = __ENV.REGION ?? "region-a";
const tenantBase = __ENV.TENANT ?? "dev-tenant-load";
const tenantCount = Number(__ENV.TENANT_COUNT ?? "0");
const pickTenant = () =>
  tenantCount > 0 ? `${tenantBase}-${String(Math.floor(Math.random() * tenantCount))}` : tenantBase;
const amountMicro = Number(__ENV.AMOUNT_MICRO ?? "700");
const actualMicro = Number(__ENV.ACTUAL_MICRO ?? "4");
const rate = Number(__ENV.RATE ?? "50");
const target = Number(__ENV.TARGET_MS);

const thresholds = {
  http_req_failed: ["rate<0.01"],
  checks: ["rate>0.99"],
  dropped_iterations: ["count==0"],
};
// Both submetrics need a threshold to appear in the summary; settle's never fails a run.
thresholds["http_req_duration{op:reserve}"] = [
  Number.isFinite(target) ? `p(95)<${String(target)}` : "p(95)>=0",
];
thresholds["http_req_duration{op:settle}"] = ["p(95)>=0"];

export const options = {
  scenarios: {
    reserve_settle: {
      executor: "constant-arrival-rate",
      rate,
      timeUnit: "1s",
      duration: __ENV.DURATION ?? "60s",
      preAllocatedVUs: Math.max(20, Math.ceil(rate / 2)),
      maxVUs: Math.max(100, rate * 2),
    },
  },
  thresholds,
  summaryTrendStats: ["med", "p(90)", "p(95)", "p(99)", "max"],
};

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

// A lower-case version 4 UUID, the form the router's reservation keys take.
function uuid() {
  const b = new Uint8Array(crypto.randomBytes(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = hex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// The headers of a request signed as packages/auth/src/assertion.ts signs it.
function signed(path, body) {
  const requestId = uuid();
  const ts = Math.floor(Date.now() / 1000);
  const input = [
    "v1",
    "POST",
    path,
    requestId,
    String(ts),
    "ledger",
    region,
    crypto.sha256(body, "base64rawurl"),
  ].join("\n");
  const sig = crypto.hmac("sha256", key, input, "base64rawurl");
  return {
    "content-type": "application/json",
    "x-request-id": requestId,
    "x-llm-router-assertion": `v1;kid=${kid};ts=${String(ts)};sig=${sig}`,
  };
}

export default function () {
  const tenant = pickTenant();
  const reservationKey = uuid();
  const reservePath = "/v1/reservations";
  const reserveBody = JSON.stringify({ reservationKey, tenant, amountMicro, holdMs: 60000 });
  const reserved = http.post(`${base}${reservePath}`, reserveBody, {
    headers: signed(reservePath, reserveBody),
    tags: { op: "reserve" },
  });
  check(reserved, {
    reserved: (r) => r.status === 201,
  });
  const settlePath = `/v1/reservations/${reservationKey}/settle`;
  const settleBody = JSON.stringify({ tenant, actualMicro });
  const settled = http.post(`${base}${settlePath}`, settleBody, {
    headers: signed(settlePath, settleBody),
    tags: { op: "settle" },
  });
  check(settled, { settled: (r) => r.status === 200 });
}

export function handleSummary(data) {
  const line = (op) => {
    const v = data.metrics[`http_req_duration{op:${op}}`].values;
    return `${op} ms: median ${v.med.toFixed(2)}, p95 ${v["p(95)"].toFixed(2)}, p99 ${v["p(99)"].toFixed(2)}, max ${v.max.toFixed(2)}`;
  };
  const lines = [
    `reserve + settle pairs: ${String(data.metrics.iterations.values.count)}`,
    line("reserve"),
    line("settle"),
    `failed: ${(data.metrics.http_req_failed.values.rate * 100).toFixed(2)}%`,
    `checks passed: ${(data.metrics.checks.values.rate * 100).toFixed(2)}%`,
    `dropped iterations: ${String(data.metrics.dropped_iterations?.values.count ?? 0)}`,
  ];
  const outputs = { stdout: `${lines.join("\n")}\n` };
  if (__ENV.SUMMARY_FILE) outputs[__ENV.SUMMARY_FILE] = JSON.stringify(data, null, 2);
  return outputs;
}
