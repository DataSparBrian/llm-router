// Spin entry point: wires the real host functions into the handler. Everything testable lives in
// handler.ts, adapter.ts and settings.ts.
import { createLogger, parseClassifierConfig, warmValidators } from "@llm-router/contracts";
import { onFetch } from "@llm-router/spin-support/fetch-event";
import { outboundFetch } from "@llm-router/spin-support/outbound";
import * as Variables from "@spinframework/spin-variables";
import { z } from "zod";
import configText from "../config/classifier.yaml";
import { handleRequest } from "./handler.ts";

// Wasm has no JIT, so zod must not try to generate code.
z.config({ jitless: true });

// Parsed and validated when the component is built (ADR 0014); the file is written by
// `npm run gen:config`.
const config = parseClassifierConfig(configText);
warmValidators();
const log = createLogger((line) => {
  console.log(line);
});

onFetch((request) =>
  handleRequest(request, {
    config,
    getVariable: (name) => Variables.get(name),
    fetch: outboundFetch((input, init) => fetch(input, init)),
    log,
    newId: () => crypto.randomUUID(),
    now: () => Date.now(),
    monotonicMs: () => performance.now(),
  }),
);
