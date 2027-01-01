// The region rules of a config source (ADR 0031), and the part of it that one region's build gets.
import {
  ConfigError,
  parseRegionsConfig,
  type ClassifierConfig,
  type GatewayConfig,
  type IssuerConfig,
  type RouterConfig,
} from "../packages/contracts/src/config.ts";

export type SourceConfigs = {
  router: RouterConfig;
  gateway: GatewayConfig;
  issuer: IssuerConfig;
  classifier: ClassifierConfig | undefined;
};

// The regions a build is for: the one asked for, or every region in the source.
export function buildRegions(yamlText: string, region: string | undefined): string[] {
  const known = Object.keys(parseRegionsConfig(yamlText));
  if (region === undefined) return known;
  if (!known.includes(region)) {
    throw new ConfigError(`regions.${region}`, "no such region in the source");
  }
  return [region];
}

// Every rule is checked for the whole source, whatever region the build is for, except where a
// provider runs: a tier without a provider in region B is no reason to refuse region A's build.
export function checkRegions(yamlText: string, configs: SourceConfigs, building: string[]): void {
  const known = Object.keys(parseRegionsConfig(yamlText));
  checkTenants(configs.router, known);
  checkClients(configs.issuer, configs.router);
  checkRetiredKeys(configs.issuer, known);
  for (const tier of Object.keys(configs.router.tiers)) {
    checkProvider(`gateway.tiers.${tier}.regions`, configs.gateway.tiers[tier]?.regions, building);
  }
  if (configs.classifier !== undefined) {
    checkProvider("classifier.model.regions", configs.classifier.model.regions, building);
  }
}

function checkTenants(router: RouterConfig, known: string[]): void {
  const tenantOfLabel = new Map<string, string>();
  for (const [tenant, { host_label: label, regions }] of Object.entries(router.tenants)) {
    const path = `router.tenants.${tenant}`;
    if (label === undefined) {
      throw new ConfigError(`${path}.host_label`, "missing; scripts/gen-host-label.ts makes one");
    }
    const other = tenantOfLabel.get(label);
    if (other !== undefined) {
      throw new ConfigError(`${path}.host_label`, `is also "${other}"'s`);
    }
    tenantOfLabel.set(label, tenant);
    if (regions === undefined) {
      throw new ConfigError(`${path}.regions`, "missing: name the regions that serve this tenant");
    }
    const unknown = regions.find((region) => !known.includes(region));
    if (unknown !== undefined) {
      throw new ConfigError(`${path}.regions`, `unknown region "${unknown}"`);
    }
  }
}

function checkClients(issuer: IssuerConfig, router: RouterConfig): void {
  for (const [id, client] of Object.entries(issuer.clients)) {
    const tenant = Object.hasOwn(router.tenants, client.tenant)
      ? router.tenants[client.tenant]
      : undefined;
    if (tenant === undefined) {
      throw new ConfigError(
        `issuer.clients.${id}.tenant`,
        `"${client.tenant}" is not in router.tenants, so it has no host_label`,
      );
    }
    if (!tenant.regions?.includes(client.region)) {
      throw new ConfigError(
        `issuer.clients.${id}.region`,
        `"${client.region}" is not a region of tenant "${client.tenant}"`,
      );
    }
  }
}

function checkRetiredKeys(issuer: IssuerConfig, known: string[]): void {
  issuer.previous_public_keys.forEach(({ region }, index) => {
    if (known.includes(region)) return;
    const path = `issuer.previous_public_keys[${String(index)}].region`;
    throw new ConfigError(path, `unknown region "${region}"`);
  });
}

function checkProvider(path: string, declared: string[] | undefined, building: string[]): void {
  const missing = building.find((region) => !declared?.includes(region));
  if (missing !== undefined) {
    throw new ConfigError(path, `no provider is declared for region "${missing}"`);
  }
}

type Section = Record<string, unknown>;

// A router section with only the tenants the regions serve. Their own region lists are cut too, so
// a build does not say where else a tenant is served.
export function routerForRegions(section: Section, router: RouterConfig, building: string[]) {
  const source = section.tenants as Record<string, Section>;
  const tenants: Record<string, Section> = {};
  for (const [tenant, { regions }] of Object.entries(router.tenants)) {
    const served = building.filter((region) => regions?.includes(region));
    if (served.length > 0) tenants[tenant] = { ...source[tenant], regions: served };
  }
  return { ...section, tenants };
}

// An issuer section with only the clients and retired signing keys of the regions.
export function issuerForRegions(section: Section, issuer: IssuerConfig, building: string[]) {
  const source = section.clients as Record<string, unknown>;
  const clients: Record<string, unknown> = {};
  for (const [id, client] of Object.entries(issuer.clients)) {
    if (building.includes(client.region)) clients[id] = source[id];
  }
  const keys = issuer.previous_public_keys.filter(({ region }) => building.includes(region));
  return { ...section, previous_public_keys: keys, clients };
}
