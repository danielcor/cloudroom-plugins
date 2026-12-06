import { types } from "node:util";

/** Recorded failure cooldown entry for a provider/model/host route. */
export interface CooldownEntry {
  providerId: string;
  model: string;
  hostId: string | null;
  kind: "quota" | "auth" | "entitlement" | "unknown_model";
  failedAtMs: number;
}

const SHORT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const LONG_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const SAFE_CLI_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const SAFE_MODEL_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:@-]*)*$/u;

const NY_PARTS_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** Validates a safe single-segment CLI identifier token. */
export function isSafeCliToken(value: string): boolean {
  return typeof value === "string" && SAFE_CLI_TOKEN_RE.test(value);
}

/** Validates a bounded provider model identifier (supporting slash-namespaced segments). */
export function isSafeModelToken(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    SAFE_MODEL_TOKEN_RE.test(value)
  );
}

/** Normalizes cloud host sentinels to `"cloud"` while preserving trimmed non-cloud host IDs. */
export function canonicalHostKey(hostId: string | null | undefined): string {
  if (typeof hostId !== "string") return "cloud";
  const trimmed = hostId.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "cloud") return "cloud";
  return trimmed;
}

/** Returns true when `hostId` targets Cloudroom Cloud rather than a paired machine. */
export function isCloudHost(hostId: string | null | undefined): boolean {
  return canonicalHostKey(hostId) === "cloud";
}

/** Returns true while a cooldown entry remains within its category TTL (`6h` auth/quota, `24h` otherwise). */
export function isRouteInCooldown(entry: CooldownEntry, nowMs = Date.now()): boolean {
  if (!Number.isFinite(entry.failedAtMs) || !Number.isFinite(nowMs)) {
    return false;
  }
  const ttl = entry.kind === "quota" || entry.kind === "auth" ? SHORT_COOLDOWN_MS : LONG_COOLDOWN_MS;
  return nowMs >= entry.failedAtMs && nowMs - entry.failedAtMs < ttl;
}

/** Returns true during US market hours window (Mon–Fri, 07:30–16:15 America/New_York). */
export function isUsMarketHours(now: Date = new Date()): boolean {
  if (!types.isDate(now)) {
    return false;
  }
  const timeMs = Date.prototype.getTime.call(now);
  if (!Number.isFinite(timeMs)) {
    return false;
  }
  const parts = NY_PARTS_FORMATTER.formatToParts(timeMs);
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "";
  if (weekday !== "Mon" && weekday !== "Tue" && weekday !== "Wed" && weekday !== "Thu" && weekday !== "Fri") {
    return false;
  }
  const rawHour = Number.parseInt(parts.find((p) => p.type === "hour")?.value ?? "", 10);
  const minute = Number.parseInt(parts.find((p) => p.type === "minute")?.value ?? "", 10);
  if (Number.isNaN(rawHour) || Number.isNaN(minute)) {
    return false;
  }
  const hour = rawHour % 24;
  const totalMins = hour * 60 + minute;
  return totalMins >= 7 * 60 + 30 && totalMins <= 16 * 60 + 15;
}
