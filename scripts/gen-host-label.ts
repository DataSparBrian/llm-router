// Prints a new host_label for a tenant (ADR 0031): node scripts/gen-host-label.ts
import { randomBytes } from "node:crypto";

console.log(`t-${randomBytes(6).toString("hex")}`);
