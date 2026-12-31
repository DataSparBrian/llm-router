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

// What a value longer than MAX_HELD goes on with.
const LONG_VALUE = /[\w.-]*/uy;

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
  // The last CONTEXT characters already dealt with, then the held text, which starts at position.
  // The buffer is cut only between pushes, so a long text is not copied for each credential in it.
  let buffer = "";
  let position = 0;
  let inside: "text" | "long value" | "block" = "text";

  const take = (length: number): string => {
    const taken = buffer.slice(position, position + length);
    position += length;
    return taken;
  };

  // Drops the rest of a credential. False: more text is needed.
  const skipRest = (final: boolean): boolean => {
    if (inside === "long value") {
      LONG_VALUE.lastIndex = position;
      take(LONG_VALUE.exec(buffer)?.[0].length ?? 0);
      if (position === buffer.length) return false;
    } else {
      BLOCK_END.lastIndex = position;
      const end = BLOCK_END.exec(buffer);
      if (end === null) {
        const held = buffer.length - position;
        take(final ? held : Math.max(0, held - BLOCK_END_LENGTH));
        return false;
      }
      take(end.index + end[0].length - position);
    }
    inside = "text";
    return true;
  };

  const next = (final: boolean): string => {
    let out = "";
    let from = position; // no credential starts before this place
    while (position < buffer.length) {
      if (inside !== "text") {
        if (!skipRest(final)) break;
        from = position;
        continue;
      }
      START.lastIndex = from;
      const start = START.exec(buffer);
      if (start === null) return out + take(buffer.length - position);
      const at = start.index;
      const verdict = judgeAll(buffer.slice(at, at + MAX_HELD), final);
      if (verdict === "no") {
        from = at + 1;
        continue;
      }
      out += take(at - position);
      if (verdict === "wait") break;
      take(verdict.length);
      from = position;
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
      const start = Math.max(0, position - CONTEXT);
      buffer = buffer.slice(start) + text;
      position -= start;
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
