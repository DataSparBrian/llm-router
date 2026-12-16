// Issuer load test (k6 v2.4.0): a constant 20 token requests per second for 60 s.
//
//   k6 run -e ISSUER_URL=http://127.0.0.1:3004 -e CLIENT_ID=dev-client-a \
//          -e CLIENT_SECRET=<from .stack/keys/clients.json> tests/load/issuer.k6.js
//
// Clients keep a token for its lifetime, so token traffic is low; 20 req/s is generous. Fails if
// p95 of the whole request (http_req_duration) reaches 50 ms (provisional target, M2 plan), if
// more than 1% of requests fail or answer without a token, or if k6 drops iterations.
// With -e SUMMARY_FILE=<path>, the end-of-test summary is also written there as JSON.
import http from "k6/http";
import encoding from "k6/encoding";
import { check } from "k6";

const issuer = __ENV.ISSUER_URL;
if (!issuer) throw new Error("set ISSUER_URL");
const target = Number(__ENV.TARGET_MS ?? "50");

export const options = {
  scenarios: {
    tokens: {
      executor: "constant-arrival-rate",
      rate: 20,
      timeUnit: "1s",
      duration: "60s",
      preAllocatedVUs: 20,
      maxVUs: 100,
    },
  },
  thresholds: {
    http_req_duration: [`p(95)<${String(target)}`],
    http_req_failed: ["rate<0.01"],
    checks: ["rate>0.99"],
    dropped_iterations: ["count==0"],
  },
  summaryTrendStats: ["med", "p(90)", "p(95)", "p(99)", "max"],
};

const params = {
  headers: {
    authorization: `Basic ${encoding.b64encode(`${__ENV.CLIENT_ID}:${__ENV.CLIENT_SECRET}`)}`,
    "content-type": "application/x-www-form-urlencoded",
  },
};

export default function () {
  const response = http.post(`${issuer}/oauth/token`, "grant_type=client_credentials", params);
  check(response, {
    "status 200": (r) => r.status === 200,
    "has a token": (r) => r.status === 200 && typeof r.json("access_token") === "string",
  });
}

export function handleSummary(data) {
  const duration = data.metrics.http_req_duration.values;
  const lines = [
    `requests: ${String(data.metrics.http_reqs.values.count)}`,
    `duration ms: median ${duration.med.toFixed(2)}, p95 ${duration["p(95)"].toFixed(2)}, p99 ${duration["p(99)"].toFixed(2)}, max ${duration.max.toFixed(2)}`,
    `failed: ${(data.metrics.http_req_failed.values.rate * 100).toFixed(2)}%`,
    `checks passed: ${(data.metrics.checks.values.rate * 100).toFixed(2)}%`,
    `dropped iterations: ${String(data.metrics.dropped_iterations?.values.count ?? 0)}`,
  ];
  const outputs = { stdout: `${lines.join("\n")}\n` };
  if (__ENV.SUMMARY_FILE) outputs[__ENV.SUMMARY_FILE] = JSON.stringify(data, null, 2);
  return outputs;
}
