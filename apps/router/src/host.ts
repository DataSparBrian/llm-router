// The name check (ADR 0031): a request's hostname must belong to this region and to the token's
// tenant. The edge picks the region from the TLS name but does not compare it with the request's own
// hostname, and a client can send several hostnames on one connection, so this runs per request.
import { HOST_LABEL, REGION_NAME, type RouterConfig } from "@llm-router/contracts";

const MAX_DOMAIN_LENGTH = 180; // leaves room for the label and the region in 253 characters

// "<region>.<domain>", or undefined when either setting is not usable in a hostname.
export function regionDomain(region: string, domain: string): string | undefined {
  const labels = domain.split(".");
  if (!REGION_NAME.test(region) || domain.length > MAX_DOMAIN_LENGTH) return undefined;
  if (!labels.every((label) => REGION_NAME.test(label))) return undefined;
  return `${region}.${domain}`;
}

// The host label of a request's URL if its hostname is <host_label>.<region>.<domain>. Spin builds
// the URL from the Host header or the HTTP/2 authority and nothing else; do not read the
// spin-full-url header, which a client can add to. URL already lower-cases the name.
export function regionLabel(url: string, regionDomain: string): string | undefined {
  const { hostname, username, password } = new URL(url);
  if (username !== "" || password !== "") return undefined;
  const suffix = `.${regionDomain}`;
  if (!hostname.endsWith(suffix)) return undefined;
  const label = hostname.slice(0, -suffix.length);
  return HOST_LABEL.test(label) ? label : undefined;
}

// A tenant without a label has no hostname, so none of its requests pass.
export function isTenantLabel(config: RouterConfig, tenant: string, label: string): boolean {
  return Object.hasOwn(config.tenants, tenant) && config.tenants[tenant]?.host_label === label;
}
