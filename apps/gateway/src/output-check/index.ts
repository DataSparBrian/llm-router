// Spin entry point of the output-check component. Everything testable lives in handler.ts.
import { createLogger } from "@llm-router/contracts";
import { onFetch } from "@llm-router/spin-support/fetch-event";
import { outboundFetch } from "@llm-router/spin-support/outbound";
import { handleCheck } from "./handler.ts";

const log = createLogger((line) => {
  console.log(line);
});

onFetch((request) =>
  handleCheck(request, {
    fetch: outboundFetch((input, init) => fetch(input, init)),
    log,
    newId: () => crypto.randomUUID(),
  }),
);
