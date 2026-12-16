// The local quota store is set up as ADR 0018 requires: the router reaches Redis only through the
// proxy, with its own password, and its Redis user can touch only quota keys.
import { expect, test } from "vitest";
import { asAdmin, cli, quotaPasswords, viaProxy } from "./redis.ts";

const SCRIPT =
  "redis.call('HSET', KEYS[1], 'tokens', ARGV[1]); redis.call('PEXPIRE', KEYS[1], 5000); " +
  "return redis.call('HMGET', KEYS[1], 'tokens')[1]";

test("the router's password runs a script through the proxy, and the key gets a TTL", () => {
  expect(viaProxy(["EVAL", SCRIPT, "1", "q:harness:rpm", "42"]).output).toBe("42");
  const ttl = Number(asAdmin(["PTTL", "q:harness:rpm"]).output);
  expect(ttl).toBeGreaterThan(0);
  expect(ttl).toBeLessThanOrEqual(5000);
});

test("a wrong proxy password is refused", () => {
  const result = cli({ via: "proxy", password: "not-the-password" }, ["PING"]);
  expect(result.output).not.toBe("PONG");
  expect(result.output).toMatch(/WRONGPASS|invalid password|NOAUTH|AUTH failed/iu);
});

test("Redis refuses anonymous clients: the default user is disabled", () => {
  expect(cli({ via: "redis-anonymous" }, ["PING"]).output).toMatch(/NOAUTH/u);
});

test("the router's Redis user cannot touch other keys or run other commands", () => {
  const router = { via: "redis", user: "router", password: quotaPasswords().redisRouter } as const;
  expect(cli(router, ["EVAL", SCRIPT, "1", "other:key", "1"]).output).toMatch(/NOPERM/u);
  expect(cli(router, ["FLUSHALL"]).output).toMatch(/NOPERM/u);
  expect(cli(router, ["CONFIG", "GET", "*"]).output).toMatch(/NOPERM/u);
  expect(cli(router, ["EVAL", SCRIPT, "1", "site:harness:x", "7"]).output).toBe("7");
});

test("Redis is version 7 or later (the admission script relies on it)", () => {
  const version = /redis_version:(\d+)\./u.exec(asAdmin(["INFO", "server"]).output)?.[1];
  expect(Number(version)).toBeGreaterThanOrEqual(7);
});
