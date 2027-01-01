// The promises that must hold after the load mix, whatever broke meanwhile (M10 plan, Task 3). Each
// check compares two records that were kept independently. scripts/audit.ts collects the evidence.
import type { MockRecord } from "../packages/mock-provider/src/record.ts";

// One line of tests/load/mix.k6.js: what the client sent and got.
export type ClientRecord = {
  id: string;
  requestId: string;
  at: number;
  ms: number;
  tenant: string;
  region: string;
  use: string;
  lane: string;
  bytes: number;
  stream: boolean;
  repeat: boolean;
  session: boolean;
  restricted: boolean;
  credentialGot: boolean;
  status: number;
  tier?: string;
  reason?: string;
  ending: "whole" | "error" | "cut";
};

// A router's last line for a request, or an edge's line for one that got no answer from a router.
export type FinalLine = { requestId: string; reason?: string; byEdge?: true };
export type SettledLine = { requestId: string; tenant: string; tier: string; costMicro: number };

// A tenant's month in one region's ledger. charged: what its reservations add up to, settled ones at
// their actual cost and expired ones in full. The run's own part is given apart.
export type Account = {
  tenant: string;
  lease: number;
  held: number;
  spent: number;
  charged: number;
  settledInRun: number;
};
export type Allowance = { tenant: string; allowance: number; granted: number };
export type Price = { price_in: number; price_out: number };

export type Evidence = {
  client: ClientRecord[];
  finals: FinalLine[];
  settled: SettledLine[];
  provider: MockRecord[]; // of every provider
  modelTier: Record<string, string>; // the tier each provider model belongs to
  prices: Record<string, Price>;
  accounts: Account[]; // of both regions
  allowances: Allowance[];
  grantedInRun: string[]; // the tenants that got a grant during the run
  openSlots: { key: string; count: number }[];
  leaks: string[]; // found by scanning logs and stores, already as sentences
  crashedAt?: number; // when one process was killed on purpose
  unreachable?: { region: string; from: number; to: number }; // a region stopped on purpose
  // Requests whose ledger call failed: the ledger may have done it all the same, and what stays
  // reserved is charged in full once it expires (M4 plan D7).
  unsettled: string[];
  // One entry per provider call that failed before its answer. The provider may finish and bill it
  // all the same, which the router logs as unbilledMicro (ADR 0026).
  failedAttempts: string[];
};

const RESTRICTED_TIER = "small"; // the only one the stack's class `restricted` allows
const ENOUGH = 5;
const SPARE_MS = 1_000; // between the client's clock and the moment of a crash

const sum = (numbers: number[]) => numbers.reduce((total, one) => total + one, 0);

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group === undefined) groups.set(keyOf(item), [item]);
    else group.push(item);
  }
  return groups;
}

// Rounded up, as the router does.
function costOf(price: Price, { inputTokens, outputTokens }: MockRecord): number {
  return Math.ceil((inputTokens * price.price_in + outputTokens * price.price_out) / 1_000_000);
}

function openDuring({ at, ms }: ClientRecord, from: number, to: number): boolean {
  return at <= to + SPARE_MS && at + ms >= from - SPARE_MS;
}

function sentToStoppedRegion(c: ClientRecord, { unreachable }: Evidence): boolean {
  if (unreachable?.region !== c.region) return false;
  return openDuring(c, unreachable.from, unreachable.to);
}

// Requests that were open when a process was killed, or sent to a stopped region, and that no router
// finished. Only these may lack a final line, be cut off, or be settled without a line.
function lostInCrash(evidence: Evidence, finals: Map<string, FinalLine[]>): Set<string> {
  const { client, crashedAt } = evidence;
  const open = client.filter((c) => {
    // The edge has a line of its own for an answer that stopped with its router.
    if (finals.get(c.requestId)?.some(({ byEdge }) => byEdge !== true) === true) return false;
    if (crashedAt !== undefined && openDuring(c, crashedAt, crashedAt)) return true;
    return sentToStoppedRegion(c, evidence);
  });
  return new Set(open.map(({ requestId }) => requestId));
}

function money(evidence: Evidence, lost: Set<string>): string[] {
  const { accounts, allowances, settled, client, provider, prices, modelTier } = evidence;
  const found: string[] = [];
  const unsure = new Set([...lost, ...evidence.unsettled]);
  const answers = groupBy(
    provider.filter(({ whole }) => whole),
    ({ id }) => id,
  );
  const costAt = ({ id, tier }: ClientRecord): number | undefined => {
    const whole = answers.get(id);
    const answer = whole?.find(({ model }) => modelTier[model] === tier) ?? whole?.at(-1);
    const price = prices[modelTier[answer?.model ?? ""] ?? ""];
    return answer === undefined || price === undefined ? undefined : costOf(price, answer);
  };

  for (const { tenant, held, spent, charged, settledInRun } of accounts) {
    if (held !== 0) found.push(`money: ${tenant} still has ${String(held)} reserved`);
    if (spent !== charged) {
      found.push(
        `money: ${tenant} is charged ${String(spent)}, its reservations add up to ${String(charged)}`,
      );
    }
    const logged = sum(settled.filter((l) => l.tenant === tenant).map((l) => l.costMicro));
    // A router killed between the settle and its log line leaves a settle without a line, and so
    // does a settle whose answer never came.
    const unlogged = sum(
      client
        .filter((c) => c.tenant === tenant && unsure.has(c.requestId))
        .map((c) => costAt(c) ?? 0),
    );
    if (settledInRun < logged || settledInRun > logged + unlogged) {
      found.push(
        `money: ${tenant} settled ${String(settledInRun)} in the ledger and ${String(logged)} in the routers' logs`,
      );
    }
  }
  for (const { tenant, allowance, granted } of allowances) {
    const leases = sum(accounts.filter((a) => a.tenant === tenant).map((a) => a.lease));
    if (granted > allowance) {
      found.push(`money: ${tenant} was granted ${String(granted)} of ${String(allowance)}`);
    }
    if (granted !== leases) {
      found.push(
        `money: ${tenant} was granted ${String(granted)}, its regions hold ${String(leases)}`,
      );
    }
  }
  const left = new Map(allowances.map((a) => [a.tenant, a.allowance - a.granted]));
  for (const { id, tenant, reason } of client) {
    const unspent = left.get(tenant) ?? 0;
    if (reason !== "BUDGET_EXHAUSTED" || unspent <= 0) continue;
    found.push(
      `money: ${id} was told its budget is used up, but ${tenant} has ${String(unspent)} left`,
    );
  }
  const costLogged = new Map(settled.map((line) => [line.requestId, line.costMicro]));
  for (const c of client) {
    const { id, requestId, ending, repeat } = c;
    const expected = costAt(c);
    if (ending !== "whole" || repeat || expected === undefined || expected === 0) continue;
    const paid = costLogged.get(requestId);
    if (paid !== expected && !unsure.has(requestId)) {
      found.push(
        `money: ${id} used ${String(expected)} at the provider and was charged ${String(paid ?? "nothing")}`,
      );
    }
  }
  return found;
}

function answers(evidence: Evidence, lost: Set<string>): string[] {
  const sent = groupBy(evidence.provider, ({ id }) => id);
  return evidence.client.flatMap((c) => {
    const found: string[] = [];
    const whole = (sent.get(c.id) ?? []).filter((record) => record.whole).length;
    if (c.credentialGot) found.push(`answers: ${c.id} got a credential`);
    // A stopped edge also cuts off an answer that its router has finished.
    const mayBeCut = lost.has(c.requestId) || sentToStoppedRegion(c, evidence);
    if (c.ending === "cut" && !mayBeCut) {
      found.push(`answers: ${c.id} was cut off without an error event`);
    }
    if (c.ending === "whole" && !c.repeat && whole === 0) {
      found.push(`answers: ${c.id} got a whole answer that no provider finished`);
    }
    if (c.repeat && c.status === 200) found.push(`answers: ${c.id} was answered twice`);
    const failed = evidence.failedAttempts.filter((requestId) => requestId === c.requestId).length;
    if (!c.repeat && whole > 1 + failed) {
      found.push(`answers: ${c.id} was bought ${String(whole)} times`);
    }
    return found;
  });
}

function dataClass({ client, provider, modelTier }: Evidence): string[] {
  const restricted = new Set(client.filter((c) => c.restricted).map(({ id }) => id));
  return provider
    .filter(({ id, model }) => restricted.has(id) && modelTier[model] !== RESTRICTED_TIER)
    .map(({ id, model }) => `data class: ${id} is restricted and went to ${model}`);
}

function finalLines({ client }: Evidence, finals: Map<string, FinalLine[]>, lost: Set<string>) {
  return client.flatMap((c) => {
    const lines = finals.get(c.requestId) ?? [];
    if (lines.length !== 1) {
      const allowed = lines.length === 0 && lost.has(c.requestId);
      return allowed ? [] : [`logs: ${c.requestId} has ${String(lines.length)} final lines`];
    }
    if (c.status === 200 || c.status === 0) return [];
    if (c.reason === undefined) return [`logs: ${c.requestId} was refused without a reason`];
    return lines[0]?.reason === c.reason
      ? []
      : [`logs: ${c.requestId} got ${c.reason}, the log says ${String(lines[0]?.reason)}`];
  });
}

function enoughSamples({ client, provider, grantedInRun, accounts }: Evidence): string[] {
  const classes: Record<string, number> = {
    repeats: client.filter((c) => c.repeat).length,
    "in a session": client.filter((c) => c.session).length,
    restricted: client.filter((c) => c.restricted).length,
    "answers with a credential": provider.filter((p) => p.credential && p.whole).length,
  };
  const count = (group: string, values: (string | number | boolean)[], of: keyof ClientRecord) => {
    for (const value of values) {
      classes[`${group} ${String(value)}`] = client.filter((c) => c[of] === value).length;
    }
  };
  count("size", [1024, 16_384, 65_536], "bytes");
  count("lane", ["reserved", "priority", "standard", "flex", "batch"], "lane");
  count("tenants on", ["small-budget", "small", "large", "frontier", "free"], "use");
  count("region", ["region-a", "region-b"], "region");
  count("streamed", [true, false], "stream");
  const found = Object.entries(classes)
    .filter(([, n]) => n < ENOUGH)
    .map(([name, n]) => `samples: only ${String(n)} requests of "${name}"`);
  const asked = new Set(grantedInRun);
  const paying = new Set(accounts.map(({ tenant }) => tenant));
  if (asked.size < 2) found.push("samples: fewer than two tenants needed a grant");
  if ([...paying].filter((tenant) => !asked.has(tenant)).length < 2) {
    found.push("samples: fewer than two paying tenants did without a grant");
  }
  return found;
}

// One line per broken promise; none if all hold.
export function auditFindings(evidence: Evidence): string[] {
  const finals = groupBy(evidence.finals, ({ requestId }) => requestId);
  const lost = lostInCrash(evidence, finals);
  return [
    ...money(evidence, lost),
    ...evidence.openSlots.map(({ key, count }) => `slots: ${key} still counts ${String(count)}`),
    ...dataClass(evidence),
    ...answers(evidence, lost),
    ...evidence.leaks,
    ...finalLines(evidence, finals, lost),
    ...enoughSamples(evidence),
  ];
}
