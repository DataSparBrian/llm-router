// A walk through the router's promises on the running local stack: what is sent, what the answer's
// headers say, and why. Every step checks its result, and CI runs it, so it cannot go stale.
// Run it with scripts/demo.sh.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { openSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { devHostLabel } from "./gen-keys.ts";

const ROOT = join(import.meta.dirname, "..");
const STACK = join(ROOT, process.env.STACK_DIR ?? ".stack");
const DOMAIN = process.env.HOST_DOMAIN ?? "example.com";
const port = (name: string): number => {
  const value = Number(process.env[name]);
  if (!value) throw new Error(`${name} is not set: run scripts/demo.sh`);
  return value;
};
const EDGE = { "region-a": port("EDGE_A_PORT"), "region-b": port("EDGE_B_PORT") };
type Region = keyof typeof EDGE;
const SMALL_PROVIDER = `http://127.0.0.1:${String(port("PROVIDER_SMALL_PORT"))}/__control/stats`;

type Answer = { status: number; headers: Record<string, string>; text: string };
type Question = { client: string; tenant: string; region?: Region; prompt: string; turns?: number };

// A request through an edge, with the name a client would use; only the address is this machine's.
function post(
  edge: number,
  name: string,
  path: string,
  headers: Record<string, string>,
  body: string,
): Promise<Answer> {
  const options = {
    ...{ host: "127.0.0.1", port: edge, servername: name, agent: false, method: "POST", path },
    ca: readFileSync(join(STACK, "edge/ca.pem"), "utf8"),
    headers: { ...headers, host: name },
  };
  return new Promise((done, fail) => {
    const outgoing = httpsRequest(options, (incoming) => {
      let text = "";
      incoming.setEncoding("utf8");
      incoming.on("data", (piece: string) => (text += piece));
      incoming.on("error", fail);
      incoming.on("end", () => {
        const all = Object.entries(incoming.headers).map(
          ([key, value]) => [key, String(value)] as const,
        );
        const plain: Record<string, string> = Object.fromEntries(all);
        done({ status: incoming.statusCode ?? 0, headers: plain, text });
      });
    });
    outgoing.on("error", fail);
    outgoing.end(body);
  });
}

const secrets = JSON.parse(readFileSync(join(STACK, "keys/clients.json"), "utf8")) as Record<
  string,
  string
>;
async function tokenFor(client: string, region: Region): Promise<string> {
  const answer = await post(
    EDGE[region],
    `auth.${region}.${DOMAIN}`,
    "/oauth/token",
    {
      authorization: `Basic ${btoa(`${client}:${secrets[client] ?? ""}`)}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    "grant_type=client_credentials",
  );
  if (answer.status !== 200) throw new Error(`no token for ${client}: ${answer.text}`);
  return (JSON.parse(answer.text) as { access_token: string }).access_token;
}

const SHOWN = ["x-llm-router-tier", "x-llm-router-reason", "retry-after"];
function show(answer: Answer): void {
  const headers = SHOWN.filter((name) => answer.headers[name] !== undefined);
  const lines = headers.map((name) => `  ${name}: ${answer.headers[name] ?? ""}`);
  console.log([`  HTTP ${String(answer.status)}`, ...lines].join("\n"));
}

const tokens = new Map<string, string>();
async function ask(question: Question, extra: Record<string, string> = {}, edge?: number) {
  const { client, tenant, region = "region-a", prompt, turns = 1 } = question;
  const token = tokens.get(client) ?? (await tokenFor(client, region));
  tokens.set(client, token);
  const messages = Array.from({ length: turns }, () => ({ role: "user", content: prompt }));
  return post(
    edge ?? EDGE[region],
    `${devHostLabel(tenant)}.${region}.${DOMAIN}`,
    "/v1/chat/completions",
    {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      "x-request-id": `demo-${randomUUID()}`,
      ...extra,
    },
    JSON.stringify({ messages, max_completion_tokens: 100 }),
  );
}
async function askAndShow(question: Question, extra?: Record<string, string>): Promise<Answer> {
  const more = (question.turns ?? 1) > 1 ? ` (${String(question.turns)} messages like this)` : "";
  console.log(`  ask: ${JSON.stringify(question.prompt)}${more}`);
  const answer = await ask(question, extra);
  show(answer);
  return answer;
}

function check(holds: boolean, what: string): void {
  if (!holds) throw new Error(`not as promised: ${what}`);
}
const tierOf = (answer: Answer) => answer.headers["x-llm-router-tier"];
const reasonOf = (answer: Answer) => answer.headers["x-llm-router-reason"];
function why(text: string): void {
  console.log(`  why: ${text}`);
}

async function tiers() {
  const who = { client: "dev-client-decide", tenant: "dev-tenant-decide" };
  const simple = await askAndShow({ ...who, prompt: "What is the capital of France?" });
  const complex = await askAndShow({ ...who, prompt: "Fix this:\n```f(x)```", turns: 6 });
  check(simple.status === 200 && tierOf(simple) === "economy", "simple goes to the cheapest tier");
  check(complex.status === 200 && tierOf(complex) === "large", "complex goes to the most capable");
  why(
    "a short question goes to the cheapest allowed tier; a long one with code to the most capable.",
  );
}

async function restricted() {
  const who = { client: "dev-client-open", tenant: "dev-tenant-open" };
  const open = await askAndShow({ ...who, prompt: "Summarize the meeting." });
  const marked = await askAndShow({ ...who, prompt: "Summarize case RSTR-123456." });
  check(open.status === 200 && tierOf(open) !== "small", "open text goes to another tier");
  check(marked.status === 200 && tierOf(marked) === "small", "restricted text stays on small");
  why("this tenant's own detector knows the case number, and its class allows one tier only.");
}

async function burst() {
  const who = { client: "dev-client-burst", tenant: "dev-tenant-burst" };
  console.log("  ask: 10 requests at once from a tenant that may send 5 a minute");
  const answers = await Promise.all(
    Array.from({ length: 10 }, () => ask({ ...who, prompt: "hello" })),
  );
  const refused = answers.filter(({ status }) => status === 429);
  console.log(
    `  ${String(answers.length - refused.length)} answered, ${String(refused.length)} refused:`,
  );
  const [first] = refused;
  if (first === undefined) throw new Error("not as promised: the burst is refused");
  show(first);
  check(Number(first.headers["retry-after"]) > 0, "a refusal says when to come back");
  why("the limit is counted in the region's quota store before any model is called.");
}

const admin = (...args: string[]) =>
  JSON.parse(
    execFileSync("node", [join(ROOT, "scripts/ledger-admin.ts"), ...args], { encoding: "utf8" }),
  ) as { grantedMicro: number };

async function budget() {
  const tenant = "mix-a-01";
  const { grantedMicro } = admin("spend", tenant);
  admin("budget", tenant, String(grantedMicro + 1_000), "stop");
  console.log("  a tenant gets a small budget, and asks until it is used up");
  let answer = await ask({ client: tenant, tenant, prompt: "hello" });
  let served = 0;
  for (; answer.status === 200 && served < 500; served += 1) {
    answer = await ask({ client: tenant, tenant, prompt: "hello" });
  }
  console.log(`  ${String(served)} answered, then:`);
  show(answer);
  admin("budget", tenant, String(grantedMicro + 1_000_000), "stop");
  check(answer.status === 402 && reasonOf(answer) === "BUDGET_EXHAUSTED", "no money, no answer");
  why("each request reserves its worst case first, so a tenant can never spend more than it has.");
}

async function providerDown() {
  admin("budget", "mix-a-04", "1000000000000", "stop"); // on a new stack this tenant has none yet
  const pidFile = join(STACK, "pids/mock-small.pid");
  process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM");
  const gone = async () =>
    fetch(SMALL_PROVIDER).then(
      () => false,
      () => true,
    );
  for (let i = 0; i < 50 && !(await gone()); i += 1) await new Promise((r) => setTimeout(r, 50));
  console.log("  the provider of tier small is killed");
  let answer: Answer;
  try {
    answer = await askAndShow({ client: "mix-a-04", tenant: "mix-a-04", prompt: "hello" });
  } finally {
    const command = readFileSync(join(STACK, "run/mock-small.cmd"), "utf8");
    const log = openSync(join(STACK, "logs/mock-small.log"), "a");
    const options = {
      cwd: ROOT,
      detached: true,
      stdio: ["ignore", log, log] as ("ignore" | number)[],
    };
    const provider = spawn("bash", ["-c", `exec ${command}`], options);
    writeFileSync(pidFile, String(provider.pid));
    provider.unref();
  }
  for (let i = 0; i < 100 && (await gone()); i += 1) await new Promise((r) => setTimeout(r, 50));
  check(answer.status === 200 && tierOf(answer) !== "small", "another tier answers");
  check(reasonOf(answer) === "MOVED_AFTER_FAILURE", "the answer says so");
  why("the first tier failed before its answer began, so the client never saw it.");
}

async function credential() {
  const prompt = "MIX-CREDENTIAL (the fake model answers this with a made-up access key)";
  const answer = await askAndShow({ client: "dev-client-a", tenant: "dev-tenant-a", prompt });
  const body = JSON.parse(answer.text) as { choices: { message: { content: string } }[] };
  const content = body.choices[0]?.message.content ?? "";
  console.log(`  answer: ${JSON.stringify(content)}`);
  check(content.includes("[credential removed]"), "the key is replaced");
  check(!/AKIA[A-Z2-7]{16}/u.test(content), "no key gets through");
  why("every answer is checked on its way out, also when a key arrives in pieces.");
}

async function wrongRegion() {
  console.log("  ask: region B's tenant connects to region A's edge");
  const question = { client: "dev-client-b", tenant: "dev-tenant-b", region: "region-b" as const };
  const result = await ask({ ...question, prompt: "hello" }, {}, EDGE["region-a"]).then(
    (answer) => `HTTP ${String(answer.status)}`,
    (error: unknown) => `connection closed (${String((error as { code?: string }).code)})`,
  );
  console.log(`  ${result}`);
  check(result.startsWith("connection closed"), "region A does not answer for region B");
  const own = await askAndShow({ ...question, prompt: "hello" });
  check(own.status === 200, "its own region answers");
  why("region A has no key for that name, so it cannot read the request even by mistake.");
}

async function trace() {
  const id = randomBytes(16).toString("hex");
  const traceparent = `00-${id}-${randomBytes(8).toString("hex")}-01`;
  await askAndShow(
    { client: "dev-client-a", tenant: "dev-tenant-a", prompt: "hello" },
    { traceparent },
  );
  const url = `http://127.0.0.1:${String(port("JAEGER_QUERY_PORT"))}`;
  const services = new Set<string>();
  for (let i = 0; i < 40 && services.size < 3; i += 1) {
    await new Promise((done) => setTimeout(done, 500));
    const response = await fetch(`${url}/api/traces/${id}`);
    if (!response.ok) continue;
    const found = (await response.json()) as {
      data: { processes: Record<string, { serviceName: string }> }[];
    };
    for (const { processes } of found.data) {
      for (const { serviceName } of Object.values(processes)) services.add(serviceName);
    }
  }
  console.log(`  one trace, seen in: ${[...services].sort().join(", ")}`);
  console.log(`  open ${url}/trace/${id}`);
  check(services.size >= 3, "router, ledger and gateway are in one trace");
  why("one id follows the request through every service, and no span holds any text of it.");
}

const STEPS: [string, () => Promise<void>][] = [
  ["Two questions, two tiers", tiers],
  ["Restricted text stays where it is allowed", restricted],
  ["A burst is refused", burst],
  ["A budget is used up", budget],
  ["A provider dies, and the answer still comes", providerDown],
  ["A credential is removed from an answer", credential],
  ["The wrong region cannot read a request", wrongRegion],
  ["One request, followed through every service", trace],
];
for (const [i, [title, step]] of STEPS.entries()) {
  console.log(`\n${String(i + 1)}. ${title}`);
  await step();
}
console.log(`\nAll ${String(STEPS.length)} steps did what they promise.`);
