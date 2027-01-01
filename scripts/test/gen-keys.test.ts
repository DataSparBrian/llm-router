import { TABLE_TENANT } from "../../packages/detect/test/fixtures.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parseIssuerConfig, parseRouterConfig } from "../../packages/contracts/src/config.ts";
import { JwkSchema } from "../../packages/contracts/src/auth.ts";
import {
  CLIENTS,
  DECIDE_TENANTS,
  PROVIDER_TENANTS,
  LEDGER_DB_ROLES,
  redisAcl,
  regionKeys,
  signingKey,
  LEDGER_TEST_TENANTS,
  MIX_TENANTS,
  devHostLabel,
  secretFiles,
  stackConfig,
} from "../gen-keys.ts";
import { splitConfig } from "../gen-config.ts";

const example = readFileSync(new URL("../../config/example.yaml", import.meta.url), "utf8");

test("the stack config replaces the clients, storing only secret hashes", () => {
  const secrets = { "dev-client-a": "secret-a", "dev-client-b": "secret-b" };
  const text = stackConfig(example, secrets);
  expect(text).not.toContain("secret-a");
  const issuer = parseIssuerConfig(text);
  const generated = new Set([...LEDGER_TEST_TENANTS, ...MIX_TENANTS.map(({ tenant }) => tenant)]);
  const ids = Object.keys(issuer.clients).filter((id) => !generated.has(id));
  expect(ids).toEqual([
    "dev-client-a",
    "dev-client-b",
    "dev-client-std",
    "dev-client-flex",
    "dev-client-burst",
    "dev-client-load",
    "dev-client-table",
    "dev-client-open",
    "dev-client-free",
    "dev-client-internal",
    "dev-client-thrifty",
    "dev-client-decide",
    "dev-client-cheaper",
    "dev-client-provider",
    "dev-client-load-free",
    "dev-client-load-down",
  ]);
  expect(ids).toEqual(Object.keys(CLIENTS));
  expect(issuer.clients["dev-client-b"]).toMatchObject({
    region: "region-b",
    secret_sha256: createHash("sha256").update("secret-b").digest("hex"),
  });
});

test("a generated signing key has a valid public JWK and a private member only in the private JWK", () => {
  const key = signingKey("kid-1");
  expect(JwkSchema.parse(key.publicJwk).kid).toBe("kid-1");
  expect(key.privateJwk).toHaveProperty("d");
  expect(key.publicJwk).not.toHaveProperty("d");
});

test("the stack config lists the current key as previous, so it outlives a rotation drill", () => {
  const key = signingKey("kid-1");
  const issuer = parseIssuerConfig(
    stackConfig(example, {}, [{ region: "region-a", ...key.publicJwk }]),
  );
  expect(issuer.previous_public_keys.map((jwk) => jwk.kid)).toEqual(["kid-1"]);
});

// Parsing the whole config takes 2 s here and took more than vitest's 5 s on a slow CI runner.
test("dev clients hold the lane scopes the quota tests need, and the burst tenant has a low limit", () => {
  const text = stackConfig(example, {});
  const issuer = parseIssuerConfig(text);
  const scopes = Object.fromEntries(
    Object.entries(issuer.clients)
      .filter(([id]) => Object.hasOwn(CLIENTS, id))
      .map(([id, client]) => [id, client.scopes.join(" ")]),
  );
  expect(scopes).toEqual({
    "dev-client-a": "chat lane:priority",
    "dev-client-b": "chat",
    "dev-client-std": "chat",
    "dev-client-flex": "chat lane:flex",
    "dev-client-burst": "chat",
    "dev-client-load": "chat",
    "dev-client-table": "chat",
    "dev-client-open": "chat",
    "dev-client-free": "chat",
    "dev-client-internal": "chat",
    "dev-client-thrifty": "chat",
    "dev-client-decide": "chat lane:reserved lane:priority lane:flex",
    "dev-client-cheaper": "chat",
    "dev-client-provider": "chat",
    "dev-client-load-free": "chat",
    "dev-client-load-down": "chat",
  });
  expect(issuer.clients["dev-client-burst"]?.tenant).toBe("dev-tenant-burst");
  const tenants = parseRouterConfig(text).tenants;
  // Every dev tenant is there, because each needs a hostname (ADR 0031).
  const clientTenants = Object.values(issuer.clients).map((client) => client.tenant);
  expect(Object.keys(tenants).sort()).toEqual([...new Set(clientTenants)].sort());
  expect(tenants["ledger-test-01"]?.regions).toEqual(["region-a", "region-b"]);
  expect(tenants["dev-tenant-b"]?.regions).toEqual(["region-b"]);
  expect(tenants["dev-tenant-b"]?.host_label).toBe(devHostLabel("dev-tenant-b"));
  expect(tenants).toMatchObject({
    "dev-tenant-burst": { requests_per_minute: 5 },
    "dev-tenant-load": { requests_per_minute: 1_000_000, tokens_per_minute: 1_000_000_000 },
  });
  expect(() => splitConfig(text)).not.toThrow();
}, 20_000);

test("the Redis ACL stores password hashes only and limits the router user to its keys", () => {
  const acl = redisAcl({ router: "router-pass", admin: "admin-pass" });
  expect(acl).not.toContain("router-pass");
  expect(acl).not.toContain("admin-pass");
  const lines = acl.trim().split("\n");
  expect(lines[0]).toBe("user default off resetpass -@all");
  const router = lines.find((line) => line.startsWith("user router "));
  expect(router).toContain(`#${createHash("sha256").update("router-pass").digest("hex")}`);
  expect(router).toContain("resetkeys ~q:* ~site:* ~pin:* ~idem:* resetchannels");
  expect(router).toContain("-@all");
  expect(router).not.toMatch(/[+]@all|~[*]/u);
  expect(lines.find((line) => line.startsWith("user admin "))).toContain("~* &* +@all");
});

test("a region's keys: two of 32 bytes per caller audience, their ids naming it and the region", () => {
  const keys = regionKeys("region-a", "abc");
  const pairs = { assertion: keys.assertion, classifier: keys.classifier, ...keys.ledger };
  expect(Object.keys(pairs)).toEqual([
    "assertion",
    "classifier",
    "ledger",
    "ledger-global",
    "ledger-admin",
  ]);
  const values = Object.values(pairs).flatMap((pair) => Object.values(pair));
  expect(new Set(values).size).toBe(10);
  for (const key of values) expect(Buffer.from(key, "base64url")).toHaveLength(32);
  expect(Object.keys(keys.ledger["ledger-admin"])).toEqual([
    "ledger-admin-region-a-abc-1",
    "ledger-admin-region-a-abc-2",
  ]);
  expect(keys.signing.kid).not.toBe(keys.next.kid);
});

test("the table tenant blocks on every table detector, each raising the table category", () => {
  const config = parseRouterConfig(stackConfig(example, {}));
  const table = config.tenants["dev-tenant-table"];
  expect(config.safety_categories).toContain("table_hit");
  expect(table?.safety_action).toBe("block");
  expect(table?.detectors.length).toBe(TABLE_TENANT.detectors.length);
  for (const detector of table?.detectors ?? []) {
    expect(detector.safety).toBe("table_hit");
    expect(detector.data_class).toBeUndefined();
  }
});

test("the stack's classes make a restricted request avoid an open tenant's first choice and free tier", () => {
  const config = parseRouterConfig(stackConfig(example, {}));
  expect(config.data_classes.restricted).toEqual(["small"]);
  expect(config.data_classes.open?.[0]).toBe("large");
  expect(config.data_classes.open).toContain("economy");
  expect(config.tenants["dev-tenant-open"]?.baseline_data_class).toBe("open");
  expect(config.tenants["dev-tenant-free"]?.baseline_data_class).toBe("free_first");
});

test("the load tenants carry 64 detectors within D8's limits", () => {
  const config = parseRouterConfig(stackConfig(example, {}));
  for (const tenant of ["dev-tenant-load", "dev-tenant-load-free"]) {
    expect(config.tenants[tenant]?.detectors).toHaveLength(64);
  }
  expect(config.tenants["dev-tenant-load-free"]?.baseline_data_class).toBe("free_first");
});

test("each dev tenant with a baseline class prefers that class's tiers, in its order", () => {
  // Otherwise the free tier ranks first for simple requests (ADR 0024), and the priced tenants
  // would stop exercising the ledger.
  const { tenants, data_classes: classes } = parseRouterConfig(stackConfig(example, {}));
  // The M6 proof's tenants test the order itself, so theirs is set apart (below). The downgrade
  // load run needs its dearest tier first.
  expect(tenants["dev-tenant-load-down"]?.prefer).toEqual(["large", "small", "economy"]);
  const ownOrder = [
    ...Object.keys({ ...DECIDE_TENANTS, ...PROVIDER_TENANTS }),
    "dev-tenant-load-down",
    ...MIX_TENANTS.map(({ tenant }) => tenant),
  ];
  const withBaseline = Object.entries(tenants)
    .filter(([name, t]) => t.baseline_data_class !== undefined && !ownOrder.includes(name))
    .map(([, t]) => t);
  expect(withBaseline.length).toBe(6);
  for (const tenant of withBaseline) {
    expect(tenant.prefer).toEqual(classes[tenant.baseline_data_class ?? ""]);
  }
});

test("the M6 proof's tenants use the default tier order, or move from a full tier by choice", () => {
  const { tenants } = parseRouterConfig(stackConfig(example, {}));
  expect(tenants["dev-tenant-decide"]).not.toHaveProperty("prefer");
  expect(tenants["dev-tenant-decide"]?.when_full).toBe("refuse");
  expect(tenants["dev-tenant-cheaper"]).toMatchObject({
    prefer: ["large", "economy"],
    when_full: "cheaper",
  });
});

const files = secretFiles({
  regions: { "region-a": regionKeys("region-a", "x"), "region-b": regionKeys("region-b", "x") },
  globalAdmin: { "admin-1": "a".repeat(43) },
  databases: Object.fromEntries(
    Object.values(LEDGER_DB_ROLES).map((role) => [role, `password of ${role}`]),
  ),
});

test("each service has a file for every variable its manifest marks secret, and no other", () => {
  expect(Object.keys(files)).toHaveLength(13);
  for (const [directory, values] of Object.entries(files)) {
    const [region, service = ""] = directory.split("/");
    const app = service.replace("-next", "");
    const manifest = readFileSync(new URL(`../../apps/${app}/spin.toml`, import.meta.url), "utf8");
    const secret = [...manifest.matchAll(/^(\w+) = \{.*secret = true/gm)].map((match) => match[1]);
    // The global ledger has no ledger above it to call.
    const expected = region === "global" ? secret.filter((name) => name !== "global_key") : secret;
    expect(Object.keys(values).sort(), directory).toEqual(expected.sort());
  }
});

test("two regions have no secret in common (M9 plan D13)", () => {
  // Each key of a kid:key list on its own, so a shared key shows under another id too.
  const secretsOf = (region: string) =>
    Object.entries(files)
      .filter(([directory]) => directory.startsWith(`${region}/`))
      .flatMap(([, values]) => Object.entries(values))
      .flatMap(([name, value]) =>
        name.endsWith("_keys") ? value.split(",").map((entry) => entry.split(":")[1]) : [value],
      );
  const inB = new Set(secretsOf("region-b"));
  expect(inB.size).toBeGreaterThan(10);
  expect(secretsOf("region-a").filter((value) => inB.has(value))).toEqual([]);
});

test("the global ledger knows each region by its own key", () => {
  const entries = (files["global/ledger"]?.caller_keys ?? "").split(",");
  expect(entries.map((entry) => entry.split("/")[0])).toEqual([
    "region-a",
    "region-a",
    "region-b",
    "region-b",
  ]);
  const signsWith = files["region-b/ledger"]?.global_key ?? "";
  expect(entries.find((entry) => entry.endsWith(signsWith))).toMatch(/^region-b\//);
});

test("the load mix: 20 tenants, 80% in region A, 60% of each region's on a priced tier", () => {
  const count = (region: string, free: boolean) =>
    MIX_TENANTS.filter((t) => t.region === region && (t.use === "free") === free).length;
  expect(new Set(MIX_TENANTS.map(({ tenant }) => tenant)).size).toBe(20);
  expect([count("region-a", false), count("region-a", true)]).toEqual([10, 6]);
  expect([count("region-b", false), count("region-b", true)]).toEqual([2, 2]);
});
