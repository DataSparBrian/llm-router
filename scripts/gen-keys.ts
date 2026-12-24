// Generates development and CI key material. Nothing it writes is committed (.stack is ignored).
//   .stack/keys/signing.json    current signing key: { kid, privateJwk, publicJwk }
//   .stack/keys/next.json       next signing key, same shape (for rotation tests)
//   .stack/keys/assertion.json  two router-to-gateway HMAC keys: { kid: base64url }
//   .stack/keys/clients.json    the dev clients (CLIENTS below) and their secrets
//   .stack/keys/quota.json      quota store passwords: { proxy, redisRouter, redisAdmin }
//   .stack/keys/ledger.json     budget ledger (ADR 0019): two HMAC keys per assertion audience
//                               { keys: { ledger, ledger-global, ledger-admin: { kid: base64url } },
//                                 db: { <role>: password } } for the ledger databases' login roles
//   .stack/keys/classifier.json router-to-classifier HMAC keys (ADR 0021), audience classifier:
//                               { kid: base64url }, two so a rotation can be drilled
//   .stack/redis/users.acl      Redis users for the local quota store (hashes only)
//   .stack/proxy/proxy-password, redis-password
//                               the proxy's two passwords (deploy/local/compose.yaml mounts
//                               these two directories; readable by the containers' users)
//   .stack/postgres/<role>      PostgreSQL passwords: superuser and LEDGER_DB_ROLES, one file
//                               each, read by deploy/local/postgres-reset.sh in the container
//   .stack/config.yaml          config/example.yaml with those clients' secret hashes, the dev
//                               tenant limits, and the current key's public JWK under
//                               previous_public_keys, so it stays published after a rotation drill
//                               switches signing to next.json (the issuer publishes each kid once)
// Usage: node scripts/gen-keys.ts && node scripts/gen-config.ts .stack/config.yaml
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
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
} as const;

// A low limit so the end-to-end tests can reach it in a few requests, and limits the load tests
// never reach, so they measure what admission costs rather than refusals.
export const TENANT_LIMITS = {
  "dev-tenant-burst": { requests_per_minute: 5 },
  "dev-tenant-load": { requests_per_minute: 1_000_000, tokens_per_minute: 1_000_000_000 },
};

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

// A Redis ACL file (ADR 0018): the default user is disabled, the router may touch only quota keys,
// and an admin user exists for tests and operators. Passwords are stored as SHA-256 hashes.
export function redisAcl(passwords: { router: string; admin: string }): string {
  const hash = (value: string) => `#${createHash("sha256").update(value).digest("hex")}`;
  const commands = ROUTER_REDIS_COMMANDS.map((command) => `+${command}`).join(" ");
  return [
    "user default off resetpass -@all",
    `user router on ${hash(passwords.router)} resetkeys ~q:* ~site:* resetchannels -@all ${commands}`,
    `user admin on ${hash(passwords.admin)} ~* &* +@all`,
    "",
  ].join("\n");
}

// The ledger databases' login roles (deploy/local/postgres-reset.sh), one per ledger.
export const LEDGER_DB_ROLES = [
  "ledger_global_app",
  "ledger_region_a_app",
  "ledger_region_b_app",
] as const;

const secret = () => randomBytes(32).toString("base64url");

// Two keys per audience, so a rotation can be drilled; kids carry the audience for readability.
export function ledgerKeys(stamp: string) {
  const pair = (prefix: string) => ({
    [`${prefix}-${stamp}-1`]: secret(),
    [`${prefix}-${stamp}-2`]: secret(),
  });
  return {
    keys: {
      ledger: pair("ledger"),
      "ledger-global": pair("ledger-global"),
      "ledger-admin": pair("ledger-admin"),
    },
    db: Object.fromEntries(LEDGER_DB_ROLES.map((role) => [role, secret()])),
  };
}

// The classifier service's assertion keys (ADR 0021): two, so a rotation can be drilled.
export function classifierKeys(stamp: string): Record<string, string> {
  return {
    [`classifier-${stamp}-1`]: secret(),
    [`classifier-${stamp}-2`]: secret(),
  };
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
  document.setIn(["issuer", "clients"], clients);
  document.setIn(["router", "tenants"], {
    ...TENANT_LIMITS,
    "dev-tenant-table": TABLE_TENANT_SETTINGS,
    ...SCREENED_TENANTS,
  });
  document.setIn(["router", "data_classes"], STACK_DATA_CLASSES);
  const categories =
    (
      document.getIn(["router", "safety_categories"]) as { toJSON(): string[] } | undefined
    )?.toJSON() ?? [];
  document.setIn(["router", "safety_categories"], [...categories, TABLE_CATEGORY]);
  // The model check on for every request, so the smoke and end-to-end tests exercise it (M5 Task 5).
  document.setIn(["router", "classifier"], { enabled: true, sample_rate: 1 });
  document.setIn(["issuer", "previous_public_keys"], previousPublicKeys);
  return document.toString();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(path(".stack/keys"), { recursive: true, mode: 0o700 });
  const write = (file: string, value: unknown) => {
    writeFileSync(path(file), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  };
  const stamp = Date.now().toString(36);
  const signing = signingKey(`dev-${stamp}-1`);
  write(".stack/keys/signing.json", signing);
  write(".stack/keys/next.json", signingKey(`dev-${stamp}-2`));
  write(".stack/keys/assertion.json", {
    [`hmac-${stamp}-1`]: randomBytes(32).toString("base64url"),
    [`hmac-${stamp}-2`]: randomBytes(32).toString("base64url"),
  });
  const secrets = Object.fromEntries(
    Object.keys(CLIENTS).map((id) => [id, randomBytes(32).toString("base64url")]),
  );
  write(".stack/keys/clients.json", secrets);
  const quota = {
    proxy: randomBytes(32).toString("base64url"),
    redisRouter: randomBytes(32).toString("base64url"),
    redisAdmin: randomBytes(32).toString("base64url"),
  };
  write(".stack/keys/quota.json", quota);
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
  shared(".stack/proxy/proxy-password", quota.proxy);
  shared(".stack/proxy/redis-password", quota.redisRouter);
  shared(
    ".stack/redis/users.acl",
    redisAcl({ router: quota.redisRouter, admin: quota.redisAdmin }),
  );
  const ledger = ledgerKeys(stamp);
  write(".stack/keys/ledger.json", ledger);
  write(".stack/keys/classifier.json", classifierKeys(stamp));
  shared(".stack/postgres/superuser", secret());
  for (const [role, password] of Object.entries(ledger.db)) {
    shared(`.stack/postgres/${role}`, password);
  }
  writeFileSync(
    path(".stack/config.yaml"),
    stackConfig(readFileSync(path("config/example.yaml"), "utf8"), secrets, [signing.publicJwk]),
  );
  console.log("wrote .stack/keys/* and .stack/config.yaml");
}
