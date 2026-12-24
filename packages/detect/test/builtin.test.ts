import { describe, expect, test } from "vitest";
import { adversarialTexts } from "@llm-router/contracts";
import {
  BUILTINS,
  hasEmail,
  hasIban,
  hasPaymentCard,
  hasPrivateKey,
  ibanValid,
  luhnValid,
} from "../src/builtin.ts";
import { cardNumbers, ibans, privateKeyHeader, withLuhnDigit } from "./fixtures.ts";

describe("payment cards", () => {
  test("Luhn", () => {
    const { valid, invalid } = cardNumbers();
    expect(luhnValid(valid)).toBe(true);
    expect(luhnValid(invalid)).toBe(false);
  });

  test("13 to 19 digits, dashes or single spaces between, not inside a longer token", () => {
    const { valid } = cardNumbers();
    expect(hasPaymentCard(valid.replace(/(\d{4})(?=\d)/gu, "$1-"))).toBe(true);
    expect(hasPaymentCard(valid.replace(/(\d{4})(?=\d)/gu, "$1  "))).toBe(false);
    expect(hasPaymentCard(`x${valid}`)).toBe(false);
    expect(hasPaymentCard(`${valid}x`)).toBe(false);
    expect(hasPaymentCard(withLuhnDigit("4".repeat(11)))).toBe(false); // 12 digits
    expect(hasPaymentCard(withLuhnDigit("4".repeat(12)))).toBe(true); // 13
    expect(hasPaymentCard(withLuhnDigit("4".repeat(18)))).toBe(true); // 19
    expect(hasPaymentCard(withLuhnDigit("4".repeat(19)))).toBe(false); // 20
  });

  test("found with a CVV or expiry after it, or a lone digit before it", () => {
    const { valid } = cardNumbers();
    const spaced = valid.replace(/(\d{4})(?=\d)/gu, "$1 ");
    const dashed = valid.replace(/(\d{4})(?=\d)/gu, "$1-");
    for (const text of [
      `${spaced} 123`,
      `${spaced} 12/29`,
      `${dashed}-123`,
      `qty 2 ${spaced}`,
      `${valid} 123`,
    ]) {
      expect(hasPaymentCard(text), text).toBe(true);
    }
    const { invalid } = cardNumbers();
    expect(hasPaymentCard(`${invalid.replace(/(\d{4})(?=\d)/gu, "$1 ")} 12/29`)).toBe(false);
  });
});

describe("IBAN", () => {
  test("checksum", () => {
    const { valid, invalid } = ibans();
    expect(ibanValid(valid)).toBe(true);
    expect(ibanValid(invalid)).toBe(false);
  });

  test("grouped in fours, followed by upper-case words, or lower case", () => {
    const { valid } = ibans();
    const grouped = valid.replace(/(.{4})(?=.)/gu, "$1 ");
    expect(hasIban(`IBAN: ${grouped}`)).toBe(true);
    expect(hasIban(`${valid} PLEASE PAY`)).toBe(true);
    expect(hasIban(valid.toLowerCase())).toBe(false);
    expect(hasIban(`X${valid}`)).toBe(false);
  });
});

describe("private key and email", () => {
  test("a PEM private-key header with up to three words before PRIVATE KEY", () => {
    expect(hasPrivateKey(privateKeyHeader())).toBe(true);
    expect(hasPrivateKey(privateKeyHeader("OPENSSH"))).toBe(true);
    expect(hasPrivateKey(["-----", "BEGIN PGP ", "PRIVATE", " KEY BLOCK", "-----"].join(""))).toBe(
      true,
    );
    expect(hasPrivateKey(privateKeyHeader("A B C D"))).toBe(false);
    expect(hasPrivateKey("-----BEGIN PUBLIC KEY-----")).toBe(false);
  });

  test("an email needs a local part and two domain labels", () => {
    expect(hasEmail("a.b+c@mail.example.com")).toBe(true);
    expect(hasEmail("@example.com")).toBe(false);
    expect(hasEmail("name@example")).toBe(false);
    expect(hasEmail("name@.example.com")).toBe(false);
    expect(hasEmail("name@example.")).toBe(false);
  });
});

test("each builtin is fast on the 64 KiB adversarial texts", () => {
  for (const [name, detect] of Object.entries(BUILTINS)) {
    for (const text of [...adversarialTexts(), "@".repeat(65_536), "a@".repeat(32_768)]) {
      const start = performance.now();
      detect(text);
      expect(performance.now() - start, name).toBeLessThan(50);
    }
  }
});
