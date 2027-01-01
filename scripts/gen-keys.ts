// Generates development and CI key material. Nothing it writes is committed (.stack is ignored).
//   .stack/keys/clients.json    the dev clients (CLIENTS below) and their secrets
//   .stack/keys/ledger-db.json  the ledger databases' passwords: { <role>: password }
//   .stack/keys/<region>/       what only that region has (regionKeys below), keys as { kid: base64url }:
//     signing.json              its issuer's signing key: { kid, privateJwk, publicJwk }
//     next.json                 the next one, same shape (for rotation tests)
//     assertion.json            two router-to-gateway HMAC keys
//     classifier.json           two router-to-classifier HMAC keys (ADR 0021)
//     ledger.json               budget ledger (ADR 0019): two HMAC keys for each assertion audience,
//                               { ledger, ledger-global, ledger-admin }
//     quota.json                quota store passwords: { proxy, redisRouter, redisAdmin }
//   .stack/keys/global/ledger.json
//                               the global ledger's own: { ledger-admin }
//   .stack/secrets/<region>/<service>/<Spin variable>
//                               what each service reads at start (scripts/with-secrets.sh), from the
//                               values above; global/ledger is the global ledger's, and issuer-next
//                               signs with next.json
//   .stack/redis/<region>/users.acl
//                               Redis users for the region's quota store (hashes only)
//   .stack/proxy/<region>/proxy-password, redis-password
//                               the proxy's two passwords (deploy/local/compose.yaml mounts
//                               these directories; readable by the containers' users)
//   .stack/postgres/<place>/    PostgreSQL passwords of a region's server or the global ledger's:
//                               superuser and the place's login role, one file each, read by deploy/local/postgres-reset.sh in the container
//   .stack/edge/ca.pem, <region>/tls.pem, tls.key
//                               test certificates for the edges (scripts/gen-certs.ts)
//   .stack/config.yaml          config/example.yaml with those clients' secret hashes, the dev
//                               tenant limits, and each region's signing key's public JWK under
//                               previous_public_keys, so it stays published after a rotation drill
//                               switches signing to next.json (the issuer publishes each kid once)
// Usage: node scripts/gen-keys.ts && node scripts/gen-config.ts .stack/config.yaml
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { parseGatewayConfig } from "../packages/contracts/src/config.ts";
import { writeEdgeCertificates } from "./gen-certs.ts";
import { TABLE_TENANT } from "../packages/detect/test/fixtures.ts";

const root = new URL("../", import.meta.url);
const path = (relative: string) => fileURLToPath(new URL(relative, root));

export function signingKey(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privateJwk = privateKey.export({ format: "jwk" });
  const publicJwk = { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "EdDSA" };
  return { kid, privateJwk, publicJwk };
}

// dev-client-b is in another region, for the residency tests; the rest are for the quota tests.
export const CLIENTS = {
  "dev-client-a": { tenant: "dev-tenant-a", region: "region-a", scopes: ["chat", "lane:priority"] },
  "dev-client-b": { tenant: "dev-tenant-b", region: "region-b", scopes: ["chat"] },
  "dev-client-std": { tenant: "dev-tenant-std", region: "region-a", scopes: ["chat"] },
  "dev-client-flex": {
    tenant: "dev-tenant-flex",
    region: "region-a",
    scopes: ["chat", "lane:flex"],
  },
  "dev-client-burst": { tenant: "dev-tenant-burst", region: "region-a", scopes: ["chat"] },
  "dev-client-load": { tenant: "dev-tenant-load", region: "region-a", scopes: ["chat"] },
  "dev-client-table": { tenant: "dev-tenant-table", region: "region-a", scopes: ["chat"] },
  // M5 exit proof and drills (plan Task 6): baselines open, free_first and internal.
  "dev-client-open": { tenant: "dev-tenant-open", region: "region-a", scopes: ["chat"] },
  "dev-client-free": { tenant: "dev-tenant-free", region: "region-a", scopes: ["chat"] },
  "dev-client-internal": { tenant: "dev-tenant-internal", region: "region-a", scopes: ["chat"] },
  "dev-client-thrifty": { tenant: "dev-tenant-thrifty", region: "region-a", scopes: ["chat"] },
  // M6 exit proof (plan Task 6): every lane it tests, on the default tier order.
  "dev-client-decide": {
    tenant: "dev-tenant-decide",
    region: "region-a",
    scopes: ["chat", "lane:reserved", "lane:priority", "lane:flex"],
  },
  "dev-client-cheaper": { tenant: "dev-tenant-cheaper", region: "region-a", scopes: ["chat"] },
  // M7 exit proof (plan Task 6): may use every tier, so a complex request goes to the Claude tier.
  "dev-client-provider": { tenant: "dev-tenant-provider", region: "region-a", scopes: ["chat"] },
  // Load tests on a free tier (M5 Task 7): baseline free_first, otherwise like dev-client-load.
  "dev-client-load-free": { tenant: "dev-tenant-load-free", region: "region-a", scopes: ["chat"] },
  // The downgrade load run (M6 Task 7): large first, over budget there, then small.
  "dev-client-load-down": { tenant: "dev-tenant-load-down", region: "region-a", scopes: ["chat"] },
} as const;

// Each dev tenant's label, the same on every run so the tests can compute it. A real label must be
// random: anyone can hash a name they guess.
export function devHostLabel(tenant: string): string {
  return `t-${createHash("sha256").update(tenant).digest("hex").slice(0, 12)}`;
}

// The load mix's tenants (M10 plan, Task 3): 80% in region A; of each region's, 60% on a priced tier.
// Their names carry the region, so the audit can look for a region A tenant in region B.
const ALL_LANES = ["chat", "lane:reserved", "lane:priority", "lane:flex", "lane:batch"];
// What the tenant mostly uses; small-budget is on small too, and asks for new grants all the time.
export type MixUse = "small-budget" | "small" | "large" | "frontier" | "free";
export const MIX_TENANTS: { tenant: string; region: string; use: MixUse }[] = [
  ...mixTenants("a", ["small-budget", "small-budget", "small-budget", "small", "small"]),
  ...mixTenants("a", ["small", "large", "large", "frontier", "frontier"], 5),
  ...mixTenants("a", ["free", "free", "free", "free", "free", "free"], 10),
  ...mixTenants("b", ["small-budget", "small", "free", "free"]),
];
function mixTenants(region: string, uses: MixUse[], after = 0) {
  return uses.map((use, i) => ({
    tenant: `mix-${region}-${String(after + i + 1).padStart(2, "0")}`,
    region: `region-${region}`,
    use,
  }));
}

// Tenants for the budget tests, each used once and served in both regions. The tests sign their own
// tokens, so each has a client only because gen-config wants one, with a secret nobody has.
export const LEDGER_TEST_TENANTS = Array.from(
  { length: 60 },
  (_, i) => `ledger-test-${String(i + 1).padStart(2, "0")}`,
);

// Every tenant of CLIENTS with its label and regions, and the settings it has, if any.
function withHosts(settings: Record<string, TenantSettings>): Record<string, TenantSettings> {
  const tenants: Record<string, TenantSettings> = {};
  for (const { tenant, region } of Object.values(CLIENTS)) {
    tenants[tenant] = {
      host_label: devHostLabel(tenant),
      regions: [region],
      ...settings[tenant],
    };
  }
  for (const tenant of LEDGER_TEST_TENANTS) {
    tenants[tenant] = { host_label: devHostLabel(tenant), regions: ["region-a", "region-b"] };
  }
  for (const { tenant, region, use } of MIX_TENANTS) {
    tenants[tenant] = {
      ...LOAD_LIMITS,
      host_label: devHostLabel(tenant),
      regions: [region],
      detectors: [restrictedDetector],
      ...MIX_SETTINGS[use],
    };
  }
  return tenants;
}

// A low limit so the end-to-end tests can reach it in a few requests, and limits the load tests
// never reach, so they measure what admission costs rather than refusals.
const LOAD_LIMITS = { requests_per_minute: 1_000_000, tokens_per_minute: 1_000_000_000 };
export const TENANT_LIMITS = {
  "dev-tenant-burst": { requests_per_minute: 5 },
  "dev-tenant-load": LOAD_LIMITS,
};

// The load tenants carry the most detectors a tenant may have (M5 Task 7: "64 detectors per
// tenant written to D8's rule"): 52 keyword detectors of 256 two-word phrases, at most 32 under one
// first word; 8 patterns; the 4 builtins. Fixed words, so every run scans the same set.
const LOAD_WORDS = Array.from({ length: 64 }, (_, i) => `term${String(i)}`);
export function loadDetectors(): Record<string, unknown>[] {
  const detectors: Record<string, unknown>[] = [];
  for (let d = 0; d < 52; d += 1) {
    const keywords = Array.from(
      { length: 256 },
      (_, i) => `code${String(d)}w${String(Math.floor(i / 32))} ${LOAD_WORDS[i % 64] ?? ""}`,
    );
    detectors.push({ name: `keywords_${String(d)}`, keywords, data_class: "restricted" });
  }
  const patterns = [
    "EMP-[0-9]{6}",
    "ACCT[ _-]?[0-9]{8,12}",
    "[A-Z]{2}[0-9]{6}[A-Z]",
    "case ref [a-z]{3}-[0-9]{4}",
    "badge [0-9]{5}",
    "INV-[0-9]{4}-[0-9]{6}",
    "proj(?:ect)? [a-z]{4,12} phase [0-9]",
    "ssn [0-9]{3}-[0-9]{2}-[0-9]{4}",
  ];
  patterns.forEach((pattern, index) => {
    detectors.push({ name: `pattern_${String(index)}`, pattern, data_class: "restricted" });
  });
  for (const builtin of ["payment_card", "iban", "private_key", "email"]) {
    detectors.push({ name: `builtin_${builtin}`, builtin, data_class: "restricted" });
  }
  return detectors;
}

// Commands the router's Redis user may run: EVAL, and what the admission and release scripts call
// (packages/quota/src/script.ts). Inside a script, Redis checks each command against the same ACL.
export const ROUTER_REDIS_COMMANDS = [
  "eval",
  "zrem",
  "time",
  "hmget",
  "hset",
  "pexpire",
  "zadd",
  "zcard",
  "zremrangebyscore",
  "pttl",
] as const;

// A Redis ACL file (ADR 0018): the default user is disabled, the router may touch only quota keys
// session pins and idempotency keys (q:, site:, pin:, idem:; ADRs 0024 and 0028), and an admin user exists for tests and operators.
// Passwords are stored as SHA-256 hashes.
export function redisAcl(passwords: { router: string; admin: string }): string {
  const hash = (value: string) => `#${createHash("sha256").update(value).digest("hex")}`;
  const commands = ROUTER_REDIS_COMMANDS.map((command) => `+${command}`).join(" ");
  return [
    "user default off resetpass -@all",
    `user router on ${hash(passwords.router)} resetkeys ~q:* ~site:* ~pin:* ~idem:* resetchannels -@all ${commands}`,
    `user admin on ${hash(passwords.admin)} ~* &* +@all`,
    "",
  ].join("\n");
}

// The regions of the local stack.
const REGIONS = ["region-a", "region-b"];

// The login role of each place's ledger database (deploy/local/postgres-reset.sh).
export const LEDGER_DB_ROLES = {
  global: "ledger_global_app",
  "region-a": "ledger_region_a_app",
  "region-b": "ledger_region_b_app",
} as const;

const secret = () => randomBytes(32).toString("base64url");

type KeySet = Record<string, string>; // kid to key

// Two keys per audience, so a rotation can be drilled. Kids name the audience and the region, for
// readability.
const keyPair = (audience: string, stamp: string): KeySet => ({
  [`${audience}-${stamp}-1`]: secret(),
  [`${audience}-${stamp}-2`]: secret(),
});

// Everything one region signs with or checks calls against. No other region has any of it, so a
// key stolen in one region is worth nothing in another (M9 plan D5 and D13).
export function regionKeys(region: string, stamp: string) {
  const pair = (audience: string) => keyPair(`${audience}-${region}`, stamp);
  return {
    signing: signingKey(`dev-${region}-${stamp}-1`),
    next: signingKey(`dev-${region}-${stamp}-2`),
    assertion: pair("hmac"),
    classifier: pair("classifier"),
    ledger: {
      ledger: pair("ledger"),
      "ledger-global": pair("ledger-global"),
      "ledger-admin": pair("ledger-admin"),
    },
    quota: { proxy: secret(), redisRouter: secret(), redisAdmin: secret() },
  };
}
export type RegionKeys = ReturnType<typeof regionKeys>;

const accepted = (keys: KeySet) =>
  Object.entries(keys)
    .map(([kid, key]) => `${kid}:${key}`)
    .join(",");
const signing = (keys: KeySet) => Object.values(keys)[0] ?? ""; // callers sign with the first

// What the global ledger accepts: every region's keys, each marked with its region.
const acceptedFromRegions = (regions: Record<string, RegionKeys>) =>
  Object.entries(regions)
    .flatMap(([region, { ledger }]) =>
      Object.entries(ledger["ledger-global"]).map(([kid, key]) => `${region}/${kid}:${key}`),
    )
    .join(",");

// The secret files of each service (ADR 0032): a directory per region and service, a file per Spin
// variable marked secret in the service's spin.toml.
export function secretFiles(material: {
  regions: Record<string, RegionKeys>;
  globalAdmin: KeySet;
  databases: Record<string, string>; // role to password
}): Record<string, Record<string, string>> {
  const files: Record<string, Record<string, string>> = {
    "global/ledger": {
      caller_keys: acceptedFromRegions(material.regions),
      admin_keys: accepted(material.globalAdmin),
      db_password: material.databases.ledger_global_app ?? "",
    },
  };
  for (const [region, keys] of Object.entries(material.regions)) {
    files[`${region}/issuer`] = { signing_key: JSON.stringify(keys.signing.privateJwk) };
    files[`${region}/issuer-next`] = { signing_key: JSON.stringify(keys.next.privateJwk) };
    files[`${region}/router`] = {
      assertion_key: signing(keys.assertion),
      classifier_key: signing(keys.classifier),
      ledger_key: signing(keys.ledger.ledger),
      quota_store_password: keys.quota.proxy,
    };
    files[`${region}/gateway`] = {
      assertion_keys: accepted(keys.assertion),
      tier_frontier_key: secret(), // the mock provider accepts any
    };
    files[`${region}/classifier`] = { assertion_keys: accepted(keys.classifier) };
    files[`${region}/ledger`] = {
      caller_keys: accepted(keys.ledger.ledger),
      admin_keys: accepted(keys.ledger["ledger-admin"]),
      db_password: material.databases[`ledger_${region.replace("-", "_")}_app`] ?? "",
      global_key: signing(keys.ledger["ledger-global"]),
    };
  }
  return files;
}

// The Spin smoke test runs the detector table (packages/detect/test/fixtures.ts) through the built
// router as this tenant: every table detector raises one safety category and the tenant blocks,
// so a row that matches is refused 403 and a row that does not is served (M5 Task 4).
export const TABLE_CATEGORY = "table_hit";
export const TABLE_TENANT_SETTINGS = {
  safety_action: "block",
  detectors: TABLE_TENANT.detectors.map((detector) => {
    const kind: Record<string, unknown> = { ...detector };
    delete kind.data_class;
    delete kind.safety;
    return { ...kind, safety: TABLE_CATEGORY };
  }),
};

// The stack's classes (M5 plan, Task 6). With the example's classes the exit proof could not fail:
// every class starts with small and contains economy. Here a restricted request must avoid both an
// open tenant's first choice (large) and the free tier a downgrade would pick (economy). The
// fallback (restricted) stays within every class (ADR 0013).
export const STACK_DATA_CLASSES = {
  public: ["small", "large", "frontier", "economy"],
  internal: ["small", "large", "economy"],
  restricted: ["small"],
  open: ["large", "economy", "small"],
  free_first: ["economy", "small"],
};
// Text containing this pattern is restricted for the M5 tenants below.
export const RESTRICTED_PATTERN = "RSTR-[0-9]{6}";
const restrictedDetector = {
  name: "case_ref",
  pattern: RESTRICTED_PATTERN,
  data_class: "restricted",
};
export const SCREENED_TENANTS = {
  "dev-tenant-open": { baseline_data_class: "open", detectors: [restrictedDetector] },
  "dev-tenant-free": { baseline_data_class: "free_first", detectors: [restrictedDetector] },
  // The exit proof's downgrade route: budget 0 from its first request, so it never holds a slice.
  "dev-tenant-thrifty": { baseline_data_class: "open", detectors: [restrictedDetector] },
  // For M4's downgrade test, which needs the free tier the fallback no longer allows (D2).
  "dev-tenant-internal": { baseline_data_class: "internal", detectors: [restrictedDetector] },
};

const MIX_SMALL = { baseline_data_class: "internal", prefer: ["small", "large", "economy"] };
const MIX_SETTINGS: Record<MixUse, TenantSettings> = {
  // Never a dearer tier: one reservation there would bring a slice that lasts for many runs.
  "small-budget": { baseline_data_class: "free_first", prefer: ["small", "economy"] },
  small: MIX_SMALL,
  large: { baseline_data_class: "open", prefer: ["large", "economy", "small"] },
  frontier: { baseline_data_class: "public", prefer: ["frontier", "large", "small", "economy"] },
  free: { baseline_data_class: "free_first", prefer: ["economy", "small"] },
};

// M6 exit proof (plan Task 6). decide has no prefer, so the default order by price and complexity
// applies; cheaper opts in to moving from a full tier to one that costs no more (ADR 0023).
export const DECIDE_TENANTS = {
  "dev-tenant-decide": { baseline_data_class: "internal", detectors: [restrictedDetector] },
  "dev-tenant-cheaper": {
    baseline_data_class: "internal",
    detectors: [restrictedDetector],
    prefer: ["large", "economy"],
    when_full: "cheaper",
  },
};

// M7 exit proof (plan Task 6): the default order over every tier, the Claude-format one included.
export const PROVIDER_TENANTS = {
  "dev-tenant-provider": { baseline_data_class: "public", detectors: [restrictedDetector] },
};

// Each tenant with a baseline class prefers that class's tiers in its order. By the default rule
// simple requests go to the free tier (ADR 0024), and the tenants that test budgets and the priced
// load runs would never reach the ledger.
type TenantSettings = { baseline_data_class?: string; [setting: string]: unknown };

function withTierOrder(tenants: Record<string, TenantSettings>): Record<string, TenantSettings> {
  const classes: Record<string, string[]> = STACK_DATA_CLASSES;
  return Object.fromEntries(
    Object.entries(tenants).map(([name, tenant]) => {
      const order = classes[tenant.baseline_data_class ?? ""];
      return [name, order === undefined ? tenant : { ...tenant, prefer: [...order] }];
    }),
  );
}

export function stackConfig(
  exampleText: string,
  secrets: Record<string, string>,
  previousPublicKeys: object[] = [],
): string {
  const document = parseDocument(exampleText);
  const clients: Record<string, unknown> = {};
  for (const [id, client] of Object.entries(CLIENTS)) {
    const secret = secrets[id] ?? "";
    clients[id] = {
      secret_sha256: createHash("sha256").update(secret).digest("hex"),
      tenant: client.tenant,
      scopes: [...client.scopes],
      region: client.region,
    };
  }
  for (const { tenant, region } of MIX_TENANTS) {
    const secret_sha256 = createHash("sha256")
      .update(secrets[tenant] ?? "")
      .digest("hex");
    clients[tenant] = { secret_sha256, tenant, scopes: ALL_LANES, region };
  }
  for (const tenant of LEDGER_TEST_TENANTS) {
    const secret_sha256 = randomBytes(32).toString("hex");
    clients[tenant] = { secret_sha256, tenant, scopes: ["chat"], region: "region-a" };
  }
  document.setIn(["issuer", "clients"], clients);
  const tenants: Record<string, TenantSettings> = {
    ...TENANT_LIMITS,
    "dev-tenant-table": TABLE_TENANT_SETTINGS,
    ...SCREENED_TENANTS,
    "dev-tenant-load": {
      ...LOAD_LIMITS,
      baseline_data_class: "internal",
      detectors: loadDetectors(),
    },
    "dev-tenant-load-free": {
      ...LOAD_LIMITS,
      baseline_data_class: "free_first",
      detectors: loadDetectors(),
    },
  };
  // One detector, not 64: M4 measured a downgrade without screening, so the two results compare.
  const loadDown = {
    ...LOAD_LIMITS,
    baseline_data_class: "internal",
    detectors: [restrictedDetector],
    prefer: ["large", "small", "economy"],
  };
  const settings = {
    ...withTierOrder(tenants),
    ...DECIDE_TENANTS,
    ...PROVIDER_TENANTS,
    "dev-tenant-load-down": loadDown,
  };
  document.setIn(["router", "tenants"], withHosts(settings));
  // The mock provider stands in for a provider in each region.
  const regions = ["region-a", "region-b"];
  // One of each, so the tests see both: region A's edge closes wrong connections, B's passes them on.
  document.setIn(["regions"], {
    "region-a": { wrong_region: "close" },
    "region-b": { wrong_region: "forward" },
  });
  for (const tier of Object.keys(parseGatewayConfig(exampleText).tiers)) {
    document.setIn(["gateway", "tiers", tier, "regions"], regions);
  }
  document.setIn(["classifier", "model", "regions"], regions);
  document.setIn(["router", "data_classes"], STACK_DATA_CLASSES);
  const categories =
    (
      document.getIn(["router", "safety_categories"]) as { toJSON(): string[] } | undefined
    )?.toJSON() ?? [];
  document.setIn(["router", "safety_categories"], [...categories, TABLE_CATEGORY]);
  // The model check on for every request, so the smoke and end-to-end tests exercise it (M5 Task 5).
  // MODEL_SAMPLE_RATE overrides it (0 to 1) for load runs with the check off or sampled (Task 7).
  const rate = Number(process.env.MODEL_SAMPLE_RATE ?? "1");
  document.setIn(["router", "classifier"], { enabled: rate > 0, sample_rate: rate });
  document.setIn(["issuer", "previous_public_keys"], previousPublicKeys);
  return document.toString();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const write = (file: string, value: unknown) => {
    mkdirSync(dirname(path(file)), { recursive: true, mode: 0o700 });
    writeFileSync(path(file), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  };
  const stamp = Date.now().toString(36);
  const regions = Object.fromEntries(REGIONS.map((name) => [name, regionKeys(name, stamp)]));
  for (const [region, keys] of Object.entries(regions)) {
    for (const [name, value] of Object.entries(keys)) {
      write(`.stack/keys/${region}/${name}.json`, value);
    }
  }
  const globalAdmin = keyPair("ledger-admin-global", stamp);
  write(".stack/keys/global/ledger.json", { "ledger-admin": globalAdmin });
  const secrets = Object.fromEntries(
    [...Object.keys(CLIENTS), ...MIX_TENANTS.map(({ tenant }) => tenant)].map((id) => [
      id,
      randomBytes(32).toString("base64url"),
    ]),
  );
  write(".stack/keys/clients.json", secrets);
  // The containers run as their own users, so these files are world-readable, in directories of
  // their own (never .stack/keys). Each is replaced by a rename, not rewritten in place: Docker
  // Desktop can keep serving a bind-mounted file's old content after an in-place rewrite.
  // No trailing newline: Envoy reads the password files verbatim.
  const shared = (file: string, text: string) => {
    mkdirSync(dirname(path(file)), { recursive: true, mode: 0o755 });
    writeFileSync(path(`${file}.tmp`), text, { mode: 0o644 });
    chmodSync(path(`${file}.tmp`), 0o644);
    renameSync(path(`${file}.tmp`), path(file));
  };
  for (const [region, { quota }] of Object.entries(regions)) {
    shared(`.stack/proxy/${region}/proxy-password`, quota.proxy);
    shared(`.stack/proxy/${region}/redis-password`, quota.redisRouter);
    const acl = redisAcl({ router: quota.redisRouter, admin: quota.redisAdmin });
    shared(`.stack/redis/${region}/users.acl`, acl);
  }
  const databases = Object.fromEntries(
    Object.values(LEDGER_DB_ROLES).map((role) => [role, secret()]),
  );
  write(".stack/keys/ledger-db.json", databases);
  const files = secretFiles({ regions, globalAdmin, databases });
  for (const [service, values] of Object.entries(files)) {
    const dir = path(`.stack/secrets/${service}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const [name, value] of Object.entries(values)) {
      writeFileSync(`${dir}/${name}`, value, { mode: 0o600 });
    }
  }
  for (const [place, role] of Object.entries(LEDGER_DB_ROLES)) {
    shared(`.stack/postgres/${place}/superuser`, secret());
    shared(`.stack/postgres/${place}/${role}`, databases[role] ?? "");
  }
  const domain = process.env.HOST_DOMAIN ?? "example.com";
  writeEdgeCertificates(path(".stack/edge"), REGIONS, domain);
  const retired = Object.entries(regions).map(([region, { signing: key }]) => ({
    region,
    ...key.publicJwk,
  }));
  writeFileSync(
    path(".stack/config.yaml"),
    stackConfig(readFileSync(path("config/example.yaml"), "utf8"), secrets, retired),
  );
  console.log("wrote .stack/keys/*, .stack/secrets/*, .stack/edge/* and .stack/config.yaml");
}
