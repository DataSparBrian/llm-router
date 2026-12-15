// Spin entry point: wires the real host functions into the handler. Everything testable lives
// in handler.ts, pipeline.ts, stages/ and serve.ts.
import { createLogger } from "@llm-router/contracts";
import { onFetch } from "@llm-router/spin-support/fetch-event";
import { readMountedFile } from "@llm-router/spin-support/fs";
import * as Variables from "@spinframework/spin-variables";
import { z } from "zod";
import { handleRequest } from "./handler.ts";

// Wasm has no JIT, so zod must not try to generate code.
z.config({ jitless: true });

const CONFIG_PATH = "/config/router.yaml";
const log = createLogger((line) => {
  console.log(line);
});

onFetch((request) =>
  handleRequest(request, {
    readConfig: () => readMountedFile(CONFIG_PATH),
    getVariable: (name) => Variables.get(name),
    fetch: (input, init) => fetch(input, init),
    log,
    newId: () => crypto.randomUUID(),
    now: () => Date.now(),
  }),
);
