// Regions and hostnames (ADR 0031). A tenant's hostname in a region is
// <host_label>.<region>.<domain>; the domain is a deploy variable, never config (ADR 0014).

// One lower-case DNS label, because the name is part of every hostname in the region.
export const REGION_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// Random, so the name on the network does not say who the tenant is. The fixed shape also keeps a
// label from ever being "auth", the name of the region's issuer. scripts/gen-host-label.ts makes one.
export const HOST_LABEL = /^t-[0-9a-f]{12}$/;

// What an edge does with a connection that belongs to another region.
export const WRONG_REGION_ACTIONS = ["close", "forward"] as const;
