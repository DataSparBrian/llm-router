// Spin entry point: wires the real host functions into the handler. Everything testable lives in
// handler.ts, regional.ts and global.ts.
import { createLogger, warmValidators } from "@llm-router/contracts";
import { onFetch } from "@llm-router/spin-support/fetch-event";
import { settingsReader } from "@llm-router/spin-support/settings";
import * as Variables from "@spinframework/spin-variables";
import { z } from "zod";
import { handleRequest } from "./handler.ts";
import { globalDb, regionalDb } from "./spin-db.ts";

// Wasm has no JIT, so zod must not try to generate code.
z.config({ jitless: true });
warmValidators();
const log = createLogger((line) => {
  console.log(line);
});

onFetch((request) =>
  handleRequest(request, {
    getVariable: settingsReader(() => Variables.get("settings")),
    fetch: (input, init) => fetch(input, init),
    log,
    newId: () => crypto.randomUUID(),
    now: () => Date.now(),
    regionalDb,
    globalDb,
  }),
);
