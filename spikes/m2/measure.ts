// Sequential timing: time to first byte for /noop and /auth with a 1 KB body, and /auth with a 1 MiB body.
import { readFileSync } from "node:fs";
const [base, file] = process.argv.slice(2) as [string, string];
const { token, jwks } = JSON.parse(readFileSync(file, "utf8")) as { token: string; jwks: unknown };
await fetch(`${base}/seed`, { method: "POST", body: JSON.stringify(jwks) });
const small = "a".repeat(1024);
const big = "a".repeat(1048576);
async function run(path: string, body: string, n: number) {
  const ttfb: number[] = [];
  const inner: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    const r = await fetch(`${base}${path}`, {
      method: "POST",
      body,
      headers: { authorization: `Bearer ${token}` },
    });
    ttfb.push(performance.now() - t);
    const text = await r.text();
    if (path === "/auth") {
      const j = JSON.parse(text) as { good: boolean; routerMs: number; gatewayMs: number };
      if (!j.good) throw new Error("verification failed");
      inner.push(j.routerMs + j.gatewayMs);
    }
  }
  const pct = (a: number[], q: number) =>
    [...a].sort((x, y) => x - y)[Math.floor(a.length * q)]!.toFixed(2);
  console.log(
    `${path} ${body.length} B: TTFB median ${pct(ttfb, 0.5)} p95 ${pct(ttfb, 0.95)}` +
      (inner.length ? `; in-guest auth median ${pct(inner, 0.5)} p95 ${pct(inner, 0.95)}` : ""),
  );
}
await run("/noop", small, 300);
await run("/auth", small, 300);
await run("/auth", big, 50);
