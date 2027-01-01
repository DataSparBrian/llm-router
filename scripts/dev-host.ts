// Prints the hostname of a dev client's tenant, for curl and the load scripts (ADR 0031):
//   node scripts/dev-host.ts dev-client-a
import { CLIENTS, devHostLabel } from "./gen-keys.ts";

const id = process.argv[2] ?? "";
const client = Object.hasOwn(CLIENTS, id) ? CLIENTS[id as keyof typeof CLIENTS] : undefined;
if (client === undefined) throw new Error("usage: dev-host.ts <dev client id>");
const domain = process.env.HOST_DOMAIN ?? "example.com";
console.log(`${devHostLabel(client.tenant)}.${client.region}.${domain}`);
