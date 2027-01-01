// Burst load test (k6 v2.4.0): one tenant far over its rate limit. dev-client-burst's tenant
// allows 5 requests a minute (its bucket holds one), and this sends 20 a second for 10 s, so almost
// every request is refused. It checks that each answer is 200 or 429 `RATE_LIMITED` with a
// `Retry-After`, and that a refusal is cheap: p95 of the whole 429 response under TARGET_MS
// (default 25). A refusal costs the token check and one quota call; the gateway is never called.
//
//   k6 run -e TARGET_URL=http://127.0.0.1:3000/v1/chat/completions -e ISSUER_URL=... \
//          -e CLIENT_ID=dev-client-burst -e CLIENT_SECRET=... -e TARGET_HOST=... tests/load/burst.k6.js
//
// scripts/bench.sh runs it after the router run. With -e SUMMARY_FILE=<path>, the end-of-test
// summary is also written there as JSON.
import http from "k6/http";
import encoding from "k6/encoding";
import { check } from "k6";

const url = __ENV.TARGET_URL;
if (!url) throw new Error("set TARGET_URL");
const target = Number(__ENV.TARGET_MS ?? "25");

// A 429 is the expected answer here, not a failed request.
http.setResponseCallback(http.expectedStatuses(200, 429));

export const options = {
  scenarios: {
    burst: {
      executor: "constant-arrival-rate",
      rate: 20,
      timeUnit: "1s",
      duration: "10s",
      preAllocatedVUs: 20,
      maxVUs: 100,
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    checks: ["rate>0.99"],
    dropped_iterations: ["count==0"],
    "http_reqs{status:429}": ["count>100"],
    "http_req_duration{status:429}": [`p(95)<${String(target)}`],
  },
  summaryTrendStats: ["med", "p(90)", "p(95)", "p(99)", "max"],
};

const body = JSON.stringify({
  messages: [{ role: "user", content: "burst test" }],
  stream: true,
});

export function setup() {
  const basic = encoding.b64encode(`${__ENV.CLIENT_ID}:${__ENV.CLIENT_SECRET}`);
  const response = http.post(`${__ENV.ISSUER_URL}/oauth/token`, "grant_type=client_credentials", {
    headers: {
      authorization: `Basic ${basic}`,
      "content-type": "application/x-www-form-urlencoded",
    },
  });
  if (response.status !== 200) throw new Error(`token request: ${String(response.status)}`);
  return {
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${response.json("access_token")}`,
      ...(__ENV.TARGET_HOST ? { Host: __ENV.TARGET_HOST } : {}),
    },
  };
}

export default function (data) {
  const response = http.post(url, body, { headers: data.headers });
  check(response, {
    "200, or 429 RATE_LIMITED with Retry-After": (r) =>
      r.status === 200 ||
      (r.status === 429 &&
        Number(r.headers["Retry-After"]) >= 1 &&
        r.json("error.code") === "RATE_LIMITED"),
  });
}

export function handleSummary(data) {
  const refused = data.metrics["http_reqs{status:429}"]?.values.count ?? 0;
  const duration = data.metrics["http_req_duration{status:429}"]?.values;
  const lines = [
    `requests: ${String(data.metrics.http_reqs.values.count)}, refused 429: ${String(refused)}`,
    duration
      ? `429 response ms: median ${duration.med.toFixed(2)}, p95 ${duration["p(95)"].toFixed(2)}, p99 ${duration["p(99)"].toFixed(2)}, max ${duration.max.toFixed(2)}`
      : "429 response ms: none",
    `checks passed: ${(data.metrics.checks.values.rate * 100).toFixed(2)}%`,
    `dropped iterations: ${String(data.metrics.dropped_iterations?.values.count ?? 0)}`,
  ];
  const outputs = { stdout: `${lines.join("\n")}\n` };
  if (__ENV.SUMMARY_FILE) outputs[__ENV.SUMMARY_FILE] = JSON.stringify(data, null, 2);
  return outputs;
}
