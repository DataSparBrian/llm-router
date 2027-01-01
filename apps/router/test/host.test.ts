import { describe, expect, test } from "vitest";
import { handleRequest } from "../src/handler.ts";
import { regionDomain, regionLabel } from "../src/host.ts";
import { PROMPT, VALID, setup } from "./harness.ts";
import { TOKEN, routerConfig } from "./helpers.ts";

const LABEL = "t-00000000000a"; // tenant-a's, the tenant of TOKEN
const OTHER = "t-00000000000b"; // tenant-b's
const DOMAIN = "region-a.example.com";

describe("regionLabel", () => {
  const label = (host: string) => regionLabel(`http://${host}/v1/chat/completions`, DOMAIN);

  test("accepts a label of this region, in any case and with any port", () => {
    expect(label(`${LABEL}.${DOMAIN}`)).toBe(LABEL);
    expect(label(`${LABEL.toUpperCase()}.REGION-A.Example.com`)).toBe(LABEL);
    expect(label(`${LABEL}.${DOMAIN}:8443`)).toBe(LABEL);
  });

  test.each([
    `${LABEL}.region-b.example.com`,
    `${LABEL}.${DOMAIN}.evil.example`,
    `${LABEL}.${DOMAIN}.`,
    `x.${LABEL}.${DOMAIN}`,
    `${LABEL}-${DOMAIN}`,
    `${LABEL}.xregion-a.example.com`,
    `evil.example@${LABEL}.${DOMAIN}`,
    `${LABEL}.${DOMAIN}@evil.example`,
    `auth.${DOMAIN}`,
    DOMAIN,
    "127.0.0.1:3000",
    "localhost",
  ])("refuses %s", (host) => {
    expect(label(host)).toBeUndefined();
  });
});

test("regionDomain refuses settings that cannot be part of a hostname", () => {
  expect(regionDomain("region-a", "example.com")).toBe(DOMAIN);
  for (const [region, domain] of [
    ["region-a", ""],
    ["region-a", ".example.com"],
    ["region-a", "Example.com"],
    ["region-a", "example.com:443"],
    ["Region_A", "example.com"],
  ] as const) {
    expect(regionDomain(region, domain), `${region} ${domain}`).toBeUndefined();
  }
});

describe("the name check in the router", () => {
  const tenants = { "tenant-b": { host_label: OTHER }, "tenant-a": { host_label: LABEL } };
  const config = routerConfig({ tenants });
  const send = async (host: string, headers: Record<string, string> = {}) => {
    const run = setup({ config });
    const request = new Request(`http://${host}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(VALID),
    });
    const response = await handleRequest(request, run.deps);
    await response.text();
    return { ...run, status: response.status, reason: response.headers.get("x-llm-router-reason") };
  };
  const signedIn = { authorization: `Bearer ${TOKEN}` };

  test("the tenant's own hostname is served", async () => {
    expect((await send(`${LABEL}.${DOMAIN}`, signedIn)).status).toBe(200);
  });

  test("another region's hostname is 421 before the token is checked", async () => {
    const sent = await send(`${LABEL}.region-b.example.com`);
    expect(sent).toMatchObject({ status: 421, reason: "MISDIRECTED_REQUEST" });
    expect(sent.fetchStub).not.toHaveBeenCalled();
  });

  test("another tenant's hostname is 421 with a valid token, and uses no quota", async () => {
    const sent = await send(`${OTHER}.${DOMAIN}`, signedIn);
    expect(sent).toMatchObject({ status: 421, reason: "MISDIRECTED_REQUEST" });
    expect(sent.redis.urls).toEqual([]);
    expect(sent.calls).toEqual([]);
    expect(sent.ledgerCalls).toEqual([]);
  });

  test("without a valid token, a label that exists and one that does not look the same", async () => {
    for (const label of [LABEL, OTHER, "t-0000000000ff"]) {
      expect(await send(`${label}.${DOMAIN}`)).toMatchObject({
        status: 401,
        reason: "AUTH_REQUIRED",
      });
    }
  });

  test("a tenant without a label is refused on every hostname", async () => {
    const run = setup({ config: routerConfig({ tenants: {} }) });
    delete run.deps.config.tenants["tenant-a"];
    const request = new Request(`http://${LABEL}.${DOMAIN}/v1/chat/completions`, {
      method: "POST",
      headers: signedIn,
      body: JSON.stringify(VALID),
    });
    expect((await handleRequest(request, run.deps)).status).toBe(421);
  });

  test("the log has the reason and not the hostname", async () => {
    const sent = await send(`${OTHER}.${DOMAIN}`, signedIn);
    const refused = sent.events().find((line) => line.event === "request_failed");
    expect(refused).toMatchObject({ reason: "MISDIRECTED_REQUEST", tenant: "tenant-a" });
    expect(sent.lines.join("\n")).not.toContain(OTHER);
    expect(sent.lines.join("\n")).not.toContain(PROMPT);
  });

  test("/healthz answers on any hostname", async () => {
    const { deps } = setup({ config });
    expect((await handleRequest(new Request("http://127.0.0.1/healthz"), deps)).status).toBe(200);
  });

  test("a request passed on from TLS early data is 425", async () => {
    const sent = await send(`${LABEL}.${DOMAIN}`, { ...signedIn, "early-data": "1" });
    expect(sent).toMatchObject({ status: 425, reason: "EARLY_DATA_REFUSED" });
    expect(sent.fetchStub).not.toHaveBeenCalled();
  });

  test("a missing host_domain is CONFIG_INVALID", async () => {
    const run = setup({ config, variables: { host_domain: "" } });
    const request = new Request(`http://${LABEL}.${DOMAIN}/v1/chat/completions`, {
      method: "POST",
      body: "{}",
    });
    expect((await handleRequest(request, run.deps)).status).toBe(500);
  });
});
