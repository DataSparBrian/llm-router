// Spin entry point: wires the real host functions into the handler. Everything testable lives
// in handler.ts and forward.ts.
import { warmCrypto } from "@llm-router/auth/warm";
import { createLogger, parseGatewayConfig, warmValidators } from "@llm-router/contracts";
import { onFetch } from "@llm-router/spin-support/fetch-event";
import { outboundFetch } from "@llm-router/spin-support/outbound";
import { settingsReader } from "@llm-router/spin-support/settings";
import * as Variables from "@spinframework/spin-variables";
import { z } from "zod";
import configText from "../config/gateway.yaml";
import { handleRequest } from "./handler.ts";

// Wasm has no JIT, so zod must not try to generate code.
z.config({ jitless: true });

// Runs when the component is built: ComponentizeJS evaluates this module at build time and
// snapshots the result, so the config is parsed and validated once, not on every request, and
// an invalid config fails the build (ADR 0014). The file is written by `npm run gen:config`.
const config = parseGatewayConfig(configText);
warmValidators();
void warmCrypto();
const log = createLogger((line) => {
  console.log(line);
});

onFetch((request) =>
  handleRequest(request, {
    config,
    getVariable: settingsReader(() => Variables.get("settings")),
    fetch: outboundFetch((input, init) => fetch(input, init)),
    log,
    newId: () => crypto.randomUUID(),
    now: () => Date.now(),
  }),
);
