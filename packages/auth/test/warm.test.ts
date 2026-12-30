import { afterEach, expect, test, vi } from "vitest";
import { warmCrypto } from "../src/warm.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

test("uses each kind of key once and needs no random numbers", async () => {
  const random = vi.spyOn(crypto, "getRandomValues");
  const uuid = vi.spyOn(crypto, "randomUUID");
  const verify = vi.spyOn(crypto.subtle, "verify");
  const sign = vi.spyOn(crypto.subtle, "sign");
  await warmCrypto();
  expect(verify).toHaveBeenCalledTimes(1);
  expect(sign).toHaveBeenCalledTimes(1);
  expect(random).not.toHaveBeenCalled();
  expect(uuid).not.toHaveBeenCalled();
});
