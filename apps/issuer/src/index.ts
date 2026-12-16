// Spin entry point: wires the real host functions into the handler. Everything testable lives
// in handler.ts.
import { createLogger, parseIssuerConfig, warmValidators } from "@llm-router/contracts";
import { onFetch } from "@llm-router/spin-support/fetch-event";
import * as Variables from "@spinframework/spin-variables";
import { z } from "zod";
import configText from "../config/issuer.yaml";
import { handleRequest } from "./handler.ts";

// Wasm has no JIT, so zod must not try to generate code.
z.config({ jitless: true });

// Parsed and validated at build time (ADR 0014); an invalid config fails the build.
const config = parseIssuerConfig(configText);
warmValidators();
const log = createLogger((line) => {
  console.log(line);
});

onFetch((request) =>
  handleRequest(request, {
    config,
    getVariable: (name) => Variables.get(name),
    log,
    newId: () => crypto.randomUUID(),
    now: () => Date.now(),
  }),
);
