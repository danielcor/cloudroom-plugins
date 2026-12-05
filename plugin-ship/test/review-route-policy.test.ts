import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  canonicalHostKey,
  isCloudHost,
  isRouteInCooldown,
  isSafeCliToken,
  isSafeModelToken,
  isUsMarketHours,
} from "../src/review/route-policy.js";

const IN_MARKET_HOURS_ISO = "2026-11-24T15:00:00.000Z"; // Tue 10:00 EST
const OFF_MARKET_HOURS_ISO = "2026-11-24T22:00:00.000Z"; // Tue 17:00 EST

describe("review route policy helpers (PR 3A-2a-1)", () => {
  it("enforces US market-hours window across EST/EDT boundaries, weekends, invalid dates, non-Dates, and cross-realm Dates", () => {
    // EST (UTC-5): Mon 2026-11-23
    expect(isUsMarketHours(new Date("2026-11-23T12:29:00.000Z"))).toBe(false); // 07:29 EST
    expect(isUsMarketHours(new Date("2026-11-23T12:30:00.000Z"))).toBe(true); // 07:30 EST
    // EST Friday 2026-11-27
    expect(isUsMarketHours(new Date("2026-11-27T21:15:00.000Z"))).toBe(true); // 16:15 EST
    expect(isUsMarketHours(new Date("2026-11-27T21:16:00.000Z"))).toBe(false); // 16:16 EST
    // Midnight EST and weekends
    expect(isUsMarketHours(new Date("2026-11-24T05:00:00.000Z"))).toBe(false);
    expect(isUsMarketHours(new Date("2026-11-28T15:00:00.000Z"))).toBe(false); // Sat
    expect(isUsMarketHours(new Date("2026-11-29T15:00:00.000Z"))).toBe(false); // Sun

    // EDT (UTC-4): Tue 2026-07-07
    expect(isUsMarketHours(new Date("2026-07-07T11:29:00.000Z"))).toBe(false); // 07:29 EDT
    expect(isUsMarketHours(new Date("2026-07-07T11:30:00.000Z"))).toBe(true); // 07:30 EDT
    expect(isUsMarketHours(new Date("2026-07-07T20:15:00.000Z"))).toBe(true); // 16:15 EDT
    expect(isUsMarketHours(new Date("2026-07-07T20:16:00.000Z"))).toBe(false); // 16:16 EDT

    // Invalid Date and non-Date values fail closed without throwing
    expect(isUsMarketHours(new Date(Number.NaN))).toBe(false);
    for (const nonDate of [null, 42, IN_MARKET_HOURS_ISO, {}]) {
      expect(isUsMarketHours(nonDate as unknown as Date)).toBe(false);
    }

    // Cross-realm Date instances from another VM context work via util.types.isDate
    const crossInMarket = vm.runInNewContext(`new Date(${JSON.stringify(IN_MARKET_HOURS_ISO)})`) as Date;
    const crossOffMarket = vm.runInNewContext(`new Date(${JSON.stringify(OFF_MARKET_HOURS_ISO)})`) as Date;
    const crossInvalid = vm.runInNewContext("new Date(NaN)") as Date;
    expect(crossInMarket instanceof Date).toBe(false);
    expect(isUsMarketHours(crossInMarket)).toBe(true);
    expect(isUsMarketHours(crossOffMarket)).toBe(false);
    expect(isUsMarketHours(crossInvalid)).toBe(false);
  });

  it("checks route cooldown TTLs, boundaries, future clock skew, and non-finite inputs", () => {
    const nowMs = Date.parse(IN_MARKET_HOURS_ISO);
    const hourMs = 3_600_000;

    expect(
      isRouteInCooldown({ providerId: "codex", model: "gpt-6.2-sol", hostId: "h", kind: "quota", failedAtMs: nowMs }, nowMs),
    ).toBe(true);
    expect(
      isRouteInCooldown({ providerId: "codex", model: "gpt-6.2-sol", hostId: "h", kind: "quota", failedAtMs: nowMs - (6 * hourMs - 1) }, nowMs),
    ).toBe(true);
    expect(
      isRouteInCooldown({ providerId: "codex", model: "gpt-6.2-sol", hostId: "h", kind: "quota", failedAtMs: nowMs - 6 * hourMs }, nowMs),
    ).toBe(false);
    expect(
      isRouteInCooldown({ providerId: "claude-code", model: "claude-opus-5-5", hostId: "h", kind: "auth", failedAtMs: nowMs - 5 * hourMs }, nowMs),
    ).toBe(true);
    expect(
      isRouteInCooldown({ providerId: "agy", model: "m", hostId: "h", kind: "entitlement", failedAtMs: nowMs - (24 * hourMs - 1) }, nowMs),
    ).toBe(true);
    expect(
      isRouteInCooldown({ providerId: "agy", model: "m", hostId: "h", kind: "unknown_model", failedAtMs: nowMs - 24 * hourMs }, nowMs),
    ).toBe(false);
    expect(
      isRouteInCooldown({ providerId: "codex", model: "gpt-6.2-sol", hostId: "h", kind: "quota", failedAtMs: nowMs + 1000 }, nowMs),
    ).toBe(false);
    expect(
      isRouteInCooldown({ providerId: "codex", model: "gpt-6.2-sol", hostId: "h", kind: "quota", failedAtMs: Number.NaN }, nowMs),
    ).toBe(false);
    expect(
      isRouteInCooldown({ providerId: "codex", model: "gpt-6.2-sol", hostId: "h", kind: "quota", failedAtMs: nowMs - 1000 }, Number.POSITIVE_INFINITY),
    ).toBe(false);
  });

  it("normalizes cloud/local host keys and validates CLI and model token safety without coercing non-strings", () => {
    expect(canonicalHostKey(null)).toBe("cloud");
    expect(canonicalHostKey(undefined)).toBe("cloud");
    expect(canonicalHostKey("")).toBe("cloud");
    expect(canonicalHostKey("  cloud  ")).toBe("cloud");
    expect(canonicalHostKey("CLOUD")).toBe("cloud");
    expect(canonicalHostKey("  host_AiPc  ")).toBe("host_AiPc");
    expect(canonicalHostKey(42 as unknown as string)).toBe("cloud");
    expect(canonicalHostKey({ toString: null } as unknown as string)).toBe("cloud");

    expect(isCloudHost(null)).toBe(true);
    expect(isCloudHost("ClOuD")).toBe(true);
    expect(isCloudHost("host_aipc")).toBe(false);

    expect(isSafeCliToken("reviewer")).toBe(true);
    expect(isSafeCliToken("a".repeat(128))).toBe(true);
    expect(isSafeCliToken("a".repeat(129))).toBe(false);
    expect(isSafeCliToken("--help")).toBe(false);
    expect(isSafeCliToken("bad token")).toBe(false);
    expect(isSafeCliToken("")).toBe(false);

    expect(isSafeModelToken("gpt-6.2-sol")).toBe(true);
    expect(isSafeModelToken("kimi-code/k3.1-pro")).toBe(true);
    expect(isSafeModelToken("vendor/sub/model_1:latest")).toBe(true);
    expect(isSafeModelToken("foo//bar")).toBe(false);
    expect(isSafeModelToken("foo/--bar")).toBe(false);
    expect(isSafeModelToken("--help")).toBe(false);
    expect(isSafeModelToken("bad model")).toBe(false);
    expect(isSafeModelToken("")).toBe(false);
    expect(isSafeModelToken("a".repeat(128))).toBe(true);
    expect(isSafeModelToken("a".repeat(129))).toBe(false);

    for (const nonStr of [undefined, null, 42, { toString: null }]) {
      expect(isSafeCliToken(nonStr as unknown as string)).toBe(false);
      expect(isSafeModelToken(nonStr as unknown as string)).toBe(false);
    }
  });
});
