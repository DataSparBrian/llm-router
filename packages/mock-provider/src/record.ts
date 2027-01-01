// What this provider was asked and answered, for the audit after a load run (M10 plan, Task 3): a
// record that does not depend on the router's own logs. Only requests of the load mix are kept; it
// marks each prompt with an id of its own (tests/load/mix.k6.js).
import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";

const MIX_ID = /\bMIX-[a-z0-9]+-[0-9]+\b/u;
// A prompt with this word gets an answer with a credential made up on the spot, in two pieces.
export const CREDENTIAL_WORD = "MIX-CREDENTIAL";

export type MockRecord = {
  id: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  credential: boolean;
  whole: boolean; // the answer was sent to its end
};

export function textOf(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  return (messages as { content?: unknown }[])
    .map(({ content }) => (typeof content === "string" ? content : JSON.stringify(content ?? "")))
    .join("\n");
}

export function createRecord() {
  let kept: MockRecord[] = [];
  return {
    all: () => kept,
    clear: () => {
      kept = [];
    },
    add: (
      text: string,
      request: Pick<MockRecord, "model" | "inputTokens" | "outputTokens">,
      response: ServerResponse,
    ) => {
      const id = MIX_ID.exec(text)?.[0];
      if (id === undefined) return;
      const record = { id, ...request, credential: text.includes(CREDENTIAL_WORD), whole: false };
      kept.push(record);
      response.on("finish", () => {
        record.whole = response.statusCode === 200;
      });
    },
  };
}

// The shape of an AWS access key id, without the letters that AWS's own examples end in.
export function madeUpCredential(): string[] {
  const letters = "ABCDFGHIJKNOQRSTUVWYZ234567";
  const rest = Array.from(randomBytes(16), (byte) => letters[byte % letters.length]).join("");
  return [`here it is: AKIA${rest.slice(0, 5)}`, `${rest.slice(5)} and that is all`];
}
