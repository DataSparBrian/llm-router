// 50 req/s for 60 s against /noop or /auth (PATH_UNDER_TEST), 1 KB body.
import http from "k6/http";
import { check } from "k6";
const TOKEN = JSON.parse(open(__ENV.TOKEN_FILE)).token;
const BODY = "a".repeat(1024);
export const options = {
  scenarios: {
    load: {
      executor: "constant-arrival-rate",
      rate: 50,
      timeUnit: "1s",
      duration: "60s",
      preAllocatedVUs: 50,
    },
  },
  summaryTrendStats: ["med", "p(95)", "p(99)", "max"],
};
export default function () {
  const r = http.post(`${__ENV.BASE}${__ENV.PATH_UNDER_TEST}`, BODY, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  check(r, { ok: (res) => res.status === 200 });
}
