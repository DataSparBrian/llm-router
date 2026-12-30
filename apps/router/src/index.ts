// Spin entry point: wires the real host functions into the handler. Everything testable lives
// in handler.ts, pipeline.ts, stages/ and serve.ts.
import { warmCrypto } from "@llm-router/auth/warm";
import { createLogger, parseRouterConfig, warmValidators } from "@llm-router/contracts";
import { compileDetectors } from "@llm-router/detect/detectors";
import { onFetch } from "@llm-router/spin-support/fetch-event";
import { outboundFetch } from "@llm-router/spin-support/outbound";
import { settingsReader } from "@llm-router/spin-support/settings";
import * as Kv from "@spinframework/spin-kv";
import * as Redis from "@spinframework/spin-redis";
import * as Variables from "@spinframework/spin-variables";
import { z } from "zod";
import configText from "../config/router.yaml";
import { randomUnit } from "./classifier.ts";
import { handleRequest } from "./handler.ts";
import { STORE_LABEL } from "./keys.ts";

const BREAKER_STORE = "breaker"; // node-local circuit breaker state (ADR 0018)

function keyStore(label: string) {
  const store = Kv.open(label);
  return {
    get: (key: string) => store.get(key),
    set: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

// Wasm has no JIT, so zod must not try to generate code.
z.config({ jitless: true });

// Runs when the component is built: ComponentizeJS evaluates this module at build time and
// snapshots the result, so the config is parsed and validated once, not on every request, and
// an invalid config fails the build (ADR 0014). The file is written by `npm run gen:config`.
// Tenant detectors are compiled here too, so no request pays for it (M5 plan D8).
const config = parseRouterConfig(configText);
const detectors = compileDetectors(config);
warmValidators();
void warmCrypto();
const log = createLogger((line) => {
  console.log(line);
});

onFetch((request) =>
  handleRequest(request, {
    config,
    detectors,
    getVariable: settingsReader(() => Variables.get("settings")),
    fetch: outboundFetch((input, init) => fetch(input, init)),
    log,
    newId: () => crypto.randomUUID(),
    now: () => Date.now(),
    openStore: () => keyStore(STORE_LABEL),
    openBreakerStore: () => keyStore(BREAKER_STORE),
    openRedis: (address) => Redis.open(address),
    monotonicMs: () => performance.now(),
    random: randomUnit,
  }),
);
