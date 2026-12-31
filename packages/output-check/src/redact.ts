// Replaces credentials in text that arrives in pieces (M8 plan D2, D5). What is sent does not depend
// on where the text was split: every decision is taken on a whole run of characters, on its first
// MAX_HELD, or at the end of the text.
import type { CredentialFormat } from "@llm-router/contracts";
import { BLOCK_END, BLOCK_END_LENGTH, FORMATS, type Format } from "./formats.ts";

export const REMOVED = "[credential removed]";
export const MAX_HELD = 256;
// At the end of the text, a prefix with this many characters after it is taken for a credential
// that a token limit cut off.
const MIN_CUT_OFF = 16;

export type Found = Map<CredentialFormat, number>;

export type Redactor = {
  push(text: string): string; // the text that can be sent now
  end(): string; // the rest
  found: Found;
};

// "abc" becomes a(?:$|b(?:$|c)): the word, or the text's last characters if they start it.
function wordOrItsStart(word: string): string {
  const [first = "", ...rest] = word;
  return rest.length === 0 ? first : `${first}(?:$|${wordOrItsStart(rest.join(""))})`;
}

// A place where a credential may start. A prefix does not count inside a word, but does after an
// escaped line break or tab; the private key line counts anywhere.
const starts = (block: boolean) =>
  FORMATS.filter((format) => (format.block === true) === block)
    .flatMap((format) => format.prefixes)
    .map(wordOrItsStart)
    .join("|");
const START = new RegExp(
  `(?:${starts(true)})|(?:(?<![A-Za-z0-9])|(?<=\\\\[nrt]))(?:${starts(false)})`,
  "g",
);
// How far START looks back.
const CONTEXT = 2;

type Verdict = { format: Format; length: number } | "wait" | "no";

function judge(format: Format, text: string, final: boolean): Verdict {
  const prefix = format.prefixes.find((candidate) => text.startsWith(candidate));
  if (prefix === undefined) {
    const mayBecome = format.prefixes.some((candidate) => candidate.startsWith(text));
    return mayBecome && !final ? "wait" : "no";
  }
  format.run.lastIndex = 0;
  const run = format.run.exec(text)?.[0] ?? "";
  const atEnd = run.length === text.length;
  const full = run.length === MAX_HELD;
  if (atEnd && !full && !final) return "wait";
  const cutOff =
    final &&
    atEnd &&
    !full &&
    format.fixedLength !== true &&
    run.length - prefix.length >= MIN_CUT_OFF;
  const complete = format.complete.test(run) || (full && format.completeEarly?.test(run) === true);
  // A cut-off first line of a private key holds no secret.
  return complete || (cutOff && format.block !== true) ? { format, length: run.length } : "no";
}

// The verdict of all formats on the text from one possible start.
function judgeAll(text: string, final: boolean): Verdict {
  let result: Verdict = "no";
  for (const format of FORMATS) {
    const verdict = judge(format, text, final);
    if (typeof verdict === "object") return verdict;
    if (verdict === "wait") result = "wait";
  }
  return result;
}

export function createRedactor(): Redactor {
  const found: Found = new Map();
  let sent = ""; // the last CONTEXT characters already dealt with
  let held = "";
  let inside: "text" | "long value" | "block" = "text";

  const take = (length: number): string => {
    const taken = held.slice(0, length);
    sent = (sent + taken).slice(-CONTEXT);
    held = held.slice(length);
    return taken;
  };

  // Drops the rest of a credential. False: more text is needed.
  const skipRest = (final: boolean): boolean => {
    if (inside === "long value") {
      take(/^[\w.-]*/u.exec(held)?.[0].length ?? 0);
      if (held === "") return false;
    } else {
      const end = BLOCK_END.exec(held);
      if (end === null) {
        take(final ? held.length : Math.max(0, held.length - BLOCK_END_LENGTH));
        return false;
      }
      take(end.index + end[0].length);
    }
    inside = "text";
    return true;
  };

  const next = (final: boolean): string => {
    let out = "";
    let from = 0; // no credential starts before this place in held
    while (held !== "") {
      if (inside !== "text") {
        if (!skipRest(final)) break;
        continue;
      }
      START.lastIndex = sent.length + from;
      const start = START.exec(sent + held);
      if (start === null) return out + take(held.length);
      const at = start.index - sent.length;
      const verdict = judgeAll(held.slice(at, at + MAX_HELD), final);
      if (verdict === "no") {
        from = at + 1;
        continue;
      }
      out += take(at);
      from = 0;
      if (verdict === "wait") break;
      take(verdict.length);
      out += REMOVED;
      const { name, block } = verdict.format;
      found.set(name, (found.get(name) ?? 0) + 1);
      if (block === true) inside = "block";
      else if (verdict.length === MAX_HELD) inside = "long value";
    }
    return out;
  };

  return {
    push(text) {
      held += text;
      return next(false);
    },
    end: () => next(true),
    found,
  };
}

export function redactWhole(text: string): { text: string; found: Found } {
  const redactor = createRedactor();
  const redacted = redactor.push(text) + redactor.end();
  return { text: redacted, found: redactor.found };
}
