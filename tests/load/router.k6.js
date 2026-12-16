// Load test for M1 (k6 v2.4.0): a constant 50 streaming requests per second for 60 s.
//
//   1. Baseline, straight to the mock provider:
//        k6 run -e TARGET_URL=http://127.0.0.1:8090/v1/chat/completions tests/load/router.k6.js
//   2. Through the router, with the baseline p95 and the target added by the router:
//        k6 run -e TARGET_URL=http://127.0.0.1:3000/v1/chat/completions \
//               -e BASE_P95_MS=<from run 1> -e TARGET_MS=25 tests/load/router.k6.js
// scripts/bench.sh runs both. Use the stack with production timeouts (STACK_TIMEOUTS=production).
//
// Time to first byte is k6's http_req_waiting. Run 2 fails if its p95 exceeds
// BASE_P95_MS + TARGET_MS. Every run fails if more than 1% of requests fail, if more than 1% of
// streams do not end with [DONE] (an error event inside a 200 counts as a failure), or if k6
// could not keep the arrival rate (dropped iterations). k6 then exits non-zero.
// With -e SUMMARY_FILE=<path>, the end-of-test summary is also written there as JSON.
import http from "k6/http";
import { check } from "k6";

const url = __ENV.TARGET_URL;
if (!url) throw new Error("set TARGET_URL");
const base = Number(__ENV.BASE_P95_MS);
const target = Number(__ENV.TARGET_MS);

const thresholds = {
  http_req_failed: ["rate<0.01"],
  checks: ["rate>0.99"],
  dropped_iterations: ["count==0"],
};
if (Number.isFinite(base) && Number.isFinite(target)) {
  thresholds.http_req_waiting = [`p(95)<${String(base + target)}`];
}

export const options = {
  scenarios: {
    streaming: {
      executor: "constant-arrival-rate",
      rate: 50,
      timeUnit: "1s",
      duration: "60s",
      preAllocatedVUs: 50,
      maxVUs: 200,
    },
  },
  thresholds,
  summaryTrendStats: ["med", "p(90)", "p(95)", "p(99)", "max"],
};

const body = JSON.stringify({
  messages: [{ role: "user", content: "load test" }],
  stream: true,
});

export default function () {
  const response = http.post(url, body, { headers: { "content-type": "application/json" } });
  check(response, {
    "status 200": (r) => r.status === 200,
    "ends with [DONE]": (r) =>
      typeof r.body === "string" && r.body.trimEnd().endsWith("data: [DONE]"),
  });
}

export function handleSummary(data) {
  const ttfb = data.metrics.http_req_waiting.values;
  const failed = data.metrics.http_req_failed.values.rate;
  const lines = [
    `requests: ${String(data.metrics.http_reqs.values.count)}`,
    `time to first byte ms: median ${ttfb.med.toFixed(2)}, p95 ${ttfb["p(95)"].toFixed(2)}, p99 ${ttfb["p(99)"].toFixed(2)}, max ${ttfb.max.toFixed(2)}`,
    `failed: ${(failed * 100).toFixed(2)}%`,
    `checks passed: ${(data.metrics.checks.values.rate * 100).toFixed(2)}%`,
    `dropped iterations: ${String(data.metrics.dropped_iterations?.values.count ?? 0)}`,
  ];
  const outputs = { stdout: `${lines.join("\n")}\n` };
  if (__ENV.SUMMARY_FILE) outputs[__ENV.SUMMARY_FILE] = JSON.stringify(data, null, 2);
  return outputs;
}
