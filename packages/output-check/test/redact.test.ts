import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { REMOVED, createRedactor, redactWhole } from "../src/redact.ts";
import { ORDINARY, SAMPLES, filler, jsonWebToken, privateKey } from "./samples.ts";

// What a client gets when the text arrives in these pieces.
function inPieces(pieces: string[]): string {
  const redactor = createRedactor();
  return pieces.map((piece) => redactor.push(piece)).join("") + redactor.end();
}

describe("redactWhole", () => {
  it.each(SAMPLES)("removes a whole %s, wherever it stands", (format, value) => {
    expect(redactWhole(value).text).toBe(REMOVED);
    expect(redactWhole(`key=${value}, then`).text).toBe(`key=${REMOVED}, then`);
    expect(redactWhole(`"${value}" and '${value}'.`)).toEqual({
      text: `"${REMOVED}" and '${REMOVED}'.`,
      found: new Map([[format, 2]]),
    });
  });

  it("finds a credential after an escaped line break, as in a tool call's arguments", () => {
    const [, value] = SAMPLES[0] ?? ["", ""];
    expect(redactWhole(`{"file":"a\\n${value}\\n"}`).text).toBe(`{"file":"a\\n${REMOVED}\\n"}`);
  });

  // 25 ms on a laptop. It took over 4 s when the whole text was copied for each credential.
  it("takes time in proportion to the text, also when it is full of credentials", () => {
    const key = `${["AK", "IA"].join("")}234567ABCDEFGHIJ `;
    const start = performance.now();
    expect(redactWhole(key.repeat(50_000)).found.get("aws_access_key_id")).toBe(50_000);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("leaves ordinary text alone", () => {
    for (const text of ORDINARY) expect(redactWhole(text)).toEqual({ text, found: new Map() });
  });

  it("leaves a value that is one character short, unless the text ends there", () => {
    const short = `ghp_${filler(35)}`;
    expect(redactWhole(`${short} is short`).text).toBe(`${short} is short`);
    expect(redactWhole(short).text).toBe(REMOVED);
  });

  it("treats a cut-off value as a credential from 16 characters after the prefix", () => {
    expect(redactWhole(`ghp_${filler(15)}`).text).toBe(`ghp_${filler(15)}`);
    expect(redactWhole(`ghp_${filler(16)}`).text).toBe(REMOVED);
  });

  it("leaves the example key of AWS's documentation", () => {
    const example = ["AKIAIOSFODNN7", "EXAMPLE"].join("");
    expect(redactWhole(example).text).toBe(example);
    expect(redactWhole(`${example} `).text).toBe(`${example} `);
  });

  it("does not find a prefix inside a word", () => {
    const text = `x${SAMPLES[6]?.[1] ?? ""} `;
    expect(redactWhole(text).text).toBe(text);
  });

  it("removes a private key without an end line up to the end of the text", () => {
    const cut = privateKey().slice(0, 100);
    expect(redactWhole(`before\n${cut}`).text).toBe(`before\n${REMOVED}`);
  });

  it("finds nothing in this repository's own text", () => {
    const files = execFileSync("git", ["ls-files", "*.md", "*.ts"], { encoding: "utf8" });
    const flagged = files
      .split("\n")
      .filter((file) => file !== "" && redactWhole(readFileSync(file, "utf8")).found.size > 0);
    expect(flagged).toEqual([]);
  });
});

describe("createRedactor", () => {
  const texts = [
    ...SAMPLES.map(([, value]) => value),
    ...SAMPLES.map(([, value]) => `see ${value}\nand more`),
    ...ORDINARY,
    `${jsonWebToken(300)}.${filler(300)} after`,
    `sk-${"sk-".repeat(200)}ghp_${filler(36)} after`,
    `${filler(300)}-ghp_${filler(36)}`,
  ];

  it("gives the same text for every place it is split at", () => {
    for (const text of texts) {
      const whole = redactWhole(text).text;
      for (let at = 1; at < text.length; at += 1) {
        const split = inPieces([text.slice(0, at), text.slice(at)]);
        if (split !== whole) expect({ at, split }).toEqual({ at, split: whole });
      }
    }
  });

  it("gives the same text one character at a time", () => {
    for (const text of texts)
      expect(inPieces(Array.from({ length: text.length }, (_, index) => text.charAt(index)))).toBe(
        redactWhole(text).text,
      );
  });

  it("sends nothing of a credential beyond its prefix, even before it is complete", () => {
    for (const [, value] of SAMPLES) {
      const redactor = createRedactor();
      let sent = "";
      for (const char of value) sent += redactor.push(char);
      expect(["", REMOVED]).toContain(sent);
    }
  });

  it("sends ordinary text at once", () => {
    const redactor = createRedactor();
    expect(redactor.push("The answer is ")).toBe("The answer is ");
    expect(redactor.push("42")).toBe("42");
    expect(redactor.push(" a")).toBe(" a");
  });

  it("holds at most 256 characters", () => {
    const redactor = createRedactor();
    const sent = redactor.push(`sk-proj-${filler(1000)}`);
    expect(sent.length).toBeGreaterThanOrEqual(1008 - 256);
  });
});
