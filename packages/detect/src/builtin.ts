// Built-in detectors (M5 plan D8). Each is a linear scan over the text; none takes a pattern from
// config, and none returns where or what it matched.
import type { BuiltinDetector } from "@llm-router/contracts";

const isDigit = (code: number) => code >= 48 && code <= 57;
const isUpper = (code: number) => code >= 65 && code <= 90;
const isLower = (code: number) => code >= 97 && code <= 122;
const isAlnum = (code: number) => isDigit(code) || isUpper(code) || isLower(code);

// Luhn check over a string of digits.
export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let value = digits.charCodeAt(index) - 48;
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

// A payment card number: 13 to 19 digits, optionally separated by single spaces or dashes, not
// part of a longer run of digits or letters, that passes the Luhn check.
export function hasPaymentCard(text: string): boolean {
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    const before = index > 0 ? text.charCodeAt(index - 1) : 32;
    if (!isDigit(code) || isAlnum(before)) {
      index += 1;
      continue;
    }
    let digits = "";
    let end = index;
    while (end < text.length) {
      const current = text.charCodeAt(end);
      if (isDigit(current)) {
        digits += text[end] ?? "";
        end += 1;
      } else if ((current === 32 || current === 45) && isDigit(text.charCodeAt(end + 1))) {
        end += 1;
      } else break;
      if (digits.length > 19) break;
    }
    const after = end < text.length ? text.charCodeAt(end) : 32;
    if (digits.length >= 13 && digits.length <= 19 && !isAlnum(after) && luhnValid(digits)) {
      return true;
    }
    index = Math.max(end, index + 1);
  }
  return false;
}

// IBAN checksum (ISO 13616): move the first four characters to the end, letters to numbers
// (A = 10), and the result modulo 97 must be 1. Computed piecewise to stay within safe integers.
export function ibanValid(compact: string): boolean {
  if (compact.length < 15 || compact.length > 34) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const code = char.charCodeAt(0);
    const value = isDigit(code) ? code - 48 : code - 55;
    remainder = value >= 10 ? (remainder * 100 + value) % 97 : (remainder * 10 + value) % 97;
  }
  return remainder === 1;
}

// An IBAN in upper case: two letters, two check digits, then 11 to 30 letters or digits, in
// groups separated by single spaces. Tried at every group end from the longest, so words after
// the number do not hide it.
const IBAN_START = /(?<![A-Za-z0-9])[A-Z]{2}[0-9]{2}/gu;

export function hasIban(text: string): boolean {
  for (const match of text.matchAll(IBAN_START)) {
    let compact = match[0];
    const ends: string[] = [];
    let index = match.index + 4;
    while (index < text.length && compact.length < 34) {
      const code = text.charCodeAt(index);
      if (isDigit(code) || isUpper(code)) {
        compact += text[index] ?? "";
        index += 1;
        const next = index < text.length ? text.charCodeAt(index) : 32;
        if (!isDigit(next) && !isUpper(next)) ends.push(compact);
      } else if (code === 32) {
        const next = text.charCodeAt(index + 1);
        if (!isDigit(next) && !isUpper(next)) break;
        index += 1;
      } else break;
    }
    for (let candidate = ends.length - 1; candidate >= 0; candidate -= 1) {
      if (ibanValid(ends[candidate] ?? "")) return true;
    }
  }
  return false;
}

// A PEM private-key header: "-----BEGIN ", up to three upper-case words, "PRIVATE KEY-----".
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]{1,16} ){0,3}PRIVATE KEY-----/u;

export function hasPrivateKey(text: string): boolean {
  return text.includes("PRIVATE KEY-----") && PRIVATE_KEY.test(text);
}

const isLocalChar = (code: number) =>
  isAlnum(code) || code === 46 || code === 95 || code === 37 || code === 43 || code === 45;
const isLabelChar = (code: number) => isAlnum(code) || code === 45;

// An email address: a local part of 1 to 64 of [A-Za-z0-9._%+-], "@", then at least two domain
// labels of letters, digits and dashes separated by dots. Found from each "@", so the scan is
// linear in the text.
export function hasEmail(text: string): boolean {
  let at = text.indexOf("@");
  while (at !== -1) {
    let start = at;
    while (start > 0 && at - start < 64 && isLocalChar(text.charCodeAt(start - 1))) start -= 1;
    if (start < at) {
      let labels = 0;
      let index = at + 1;
      for (;;) {
        const labelStart = index;
        while (
          index < text.length &&
          index - labelStart < 63 &&
          isLabelChar(text.charCodeAt(index))
        ) {
          index += 1;
        }
        if (index === labelStart) break;
        labels += 1;
        if (text.charCodeAt(index) !== 46 || !isLabelChar(text.charCodeAt(index + 1))) break;
        index += 1;
      }
      if (labels >= 2) return true;
    }
    at = text.indexOf("@", at + 1);
  }
  return false;
}

export const BUILTINS: Record<BuiltinDetector, (text: string) => boolean> = {
  payment_card: hasPaymentCard,
  iban: hasIban,
  private_key: hasPrivateKey,
  email: hasEmail,
};
