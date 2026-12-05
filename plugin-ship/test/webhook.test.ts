import { createHmac } from "node:crypto";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  classifyGitHubWebhookEvent,
  MAX_WEBHOOK_EVENT_LENGTH,
  MAX_WEBHOOK_SECRET_LENGTH,
  SHIP_WEBHOOK_PATH,
  SUPPORTED_GITHUB_WEBHOOK_EVENTS,
  verifyGitHubWebhookSignature,
} from "../src/webhook.js";

function signPayload(body: string | Uint8Array, secret: string): string {
  const mac = createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(typeof body === "string" ? Buffer.from(body, "utf8") : body)
    .digest("hex");
  return `sha256=${mac}`;
}

describe("GitHub HMAC-SHA256 webhook verification & event classification", () => {
  it("exports expected webhook route constant and supported event allowlist", () => {
    expect(SHIP_WEBHOOK_PATH).toBe("/api/v1/plugins/ship/http/webhook/github");
    expect([...SUPPORTED_GITHUB_WEBHOOK_EVENTS]).toEqual([
      "pull_request",
      "check_run",
      "check_suite",
      "issue_comment",
      "pull_request_review",
      "pull_request_review_comment",
    ]);
  });

  it("verifies valid signatures for JSON, UTF-8 multibyte, empty payloads, Buffers, Uint8Array views, and cross-realm Uint8Arrays", () => {
    const secret = "unit-test-hmac-key-01";

    // JSON string body
    const jsonBody = JSON.stringify({ action: "synchronize", number: 12 });
    const jsonSig = signPayload(jsonBody, secret);
    expect(verifyGitHubWebhookSignature(jsonBody, jsonSig, secret)).toBe(true);

    // Uppercase hex digest accepted, while uppercase SHA256= prefix rejected
    const hexPart = jsonSig.slice("sha256=".length).toUpperCase();
    expect(verifyGitHubWebhookSignature(jsonBody, `sha256=${hexPart}`, secret)).toBe(true);
    expect(verifyGitHubWebhookSignature(jsonBody, `SHA256=${hexPart.toLowerCase()}`, secret)).toBe(
      false,
    );

    // UTF-8 multibyte & supplementary emoji string body
    const utf8Body = '{"msg":"こんにちは 😀"}';
    expect(
      verifyGitHubWebhookSignature(utf8Body, signPayload(utf8Body, secret), secret),
    ).toBe(true);

    // Empty string & empty Uint8Array
    expect(verifyGitHubWebhookSignature("", signPayload("", secret), secret)).toBe(true);
    const emptyBytes = new Uint8Array(0);
    expect(verifyGitHubWebhookSignature(emptyBytes, signPayload(emptyBytes, secret), secret)).toBe(
      true,
    );

    // Buffer & Uint8Array subarray with non-zero byteOffset (must NOT read surrounding backing buffer)
    const rawBuf = Buffer.from(jsonBody, "utf8");
    expect(verifyGitHubWebhookSignature(rawBuf, signPayload(rawBuf, secret), secret)).toBe(true);

    const backing = new Uint8Array([0xaa, 0xbb, ...rawBuf, 0xcc, 0xdd]);
    const slice = backing.subarray(2, 2 + rawBuf.length);
    expect(slice.byteOffset).toBe(2);
    expect(verifyGitHubWebhookSignature(slice, signPayload(rawBuf, secret), secret)).toBe(true);
    expect(verifyGitHubWebhookSignature(backing, signPayload(rawBuf, secret), secret)).toBe(false);

    // Cross-realm Uint8Array
    const crossRealm = vm.runInNewContext(`new Uint8Array(${JSON.stringify([...rawBuf])})`) as Uint8Array;
    expect(verifyGitHubWebhookSignature(crossRealm, signPayload(rawBuf, secret), secret)).toBe(true);
  });

  it("rejects tampered payloads, invalid secrets, malformed headers, lone surrogates, and invalid runtime types without throwing", () => {
    const secret = "unit-test-hmac-key-02";
    const body = JSON.stringify({ action: "opened", number: 44 });
    const sig = signPayload(body, secret);

    // Tampered body / wrong secret
    expect(verifyGitHubWebhookSignature(`${body} `, sig, secret)).toBe(false);
    const mutatedBytes = Buffer.from(body, "utf8");
    mutatedBytes[0] ^= 0x01;
    expect(verifyGitHubWebhookSignature(mutatedBytes, sig, secret)).toBe(false);
    expect(verifyGitHubWebhookSignature(body, sig, "wrong-secret")).toBe(false);

    // Empty, whitespace-only, and oversized secrets fail closed
    expect(verifyGitHubWebhookSignature(body, sig, "")).toBe(false);
    expect(verifyGitHubWebhookSignature(body, sig, "   \t\n  ")).toBe(false);
    const maxSecret = "k".repeat(MAX_WEBHOOK_SECRET_LENGTH);
    expect(verifyGitHubWebhookSignature(body, signPayload(body, maxSecret), maxSecret)).toBe(true);
    const overMaxSecret = "k".repeat(MAX_WEBHOOK_SECRET_LENGTH + 1);
    expect(verifyGitHubWebhookSignature(body, signPayload(body, overMaxSecret), overMaxSecret)).toBe(
      false,
    );

    // Leading/trailing whitespace in non-blank secret is hashed verbatim (NOT trimmed)
    const paddedSecret = "  padded-test-key  ";
    const paddedSig = signPayload(body, paddedSecret);
    const trimmedSig = signPayload(body, paddedSecret.trim());
    expect(verifyGitHubWebhookSignature(body, paddedSig, paddedSecret)).toBe(true);
    expect(verifyGitHubWebhookSignature(body, paddedSig, paddedSecret.trim())).toBe(false);
    expect(verifyGitHubWebhookSignature(body, trimmedSig, paddedSecret)).toBe(false);

    // Lone surrogates in secret or string body fail closed cleanly
    expect(verifyGitHubWebhookSignature(body, sig, "bad\uD800secret")).toBe(false);
    expect(verifyGitHubWebhookSignature("bad\uD800body", signPayload("bad\uFFFDbody", secret), secret)).toBe(
      false,
    );
    expect(verifyGitHubWebhookSignature("bad\uDC00body", signPayload("bad\uFFFDbody", secret), secret)).toBe(
      false,
    );

    // Malformed / oversized / whitespace / multi-value signature headers
    const validHex = sig.slice("sha256=".length);
    for (const badSig of [
      null,
      undefined,
      "",
      ` ${sig}`,
      `${sig} `,
      `${sig}\n`,
      `sha1=${validHex}`,
      "sha256=not-hex",
      `sha256=${validHex.slice(0, 63)}`,
      `sha256=${validHex}0`,
      `sha256=${"g".repeat(64)}`,
      `${sig}, ${sig}`,
      "a".repeat(300),
    ]) {
      expect(verifyGitHubWebhookSignature(body, badSig, secret)).toBe(false);
    }

    // Invalid runtime types (non-Uint8Array TypedArray, numbers, objects) never throw
    expect(verifyGitHubWebhookSignature(new Uint16Array([1, 2]) as unknown as Uint8Array, sig, secret)).toBe(
      false,
    );
    expect(verifyGitHubWebhookSignature(null as unknown as string, sig, secret)).toBe(false);
    expect(verifyGitHubWebhookSignature(123 as unknown as string, sig, secret)).toBe(false);
    expect(verifyGitHubWebhookSignature(body, 123 as unknown as string, secret)).toBe(false);
    expect(verifyGitHubWebhookSignature(body, sig, null as unknown as string)).toBe(false);
  });

  it("classifies ping and supported webhook events strictly while ignoring invalid or unexpected headers", () => {
    expect(classifyGitHubWebhookEvent("ping")).toBe("ping");
    expect(classifyGitHubWebhookEvent("PING")).toBe("ping");
    expect(classifyGitHubWebhookEvent("  ping  ")).toBe("ping");

    for (const ev of SUPPORTED_GITHUB_WEBHOOK_EVENTS) {
      expect(classifyGitHubWebhookEvent(ev)).toBe("trigger");
      expect(classifyGitHubWebhookEvent(ev.toUpperCase())).toBe("trigger");
      expect(classifyGitHubWebhookEvent(`  ${ev}  `)).toBe("trigger");
    }

    for (const ignored of [
      null,
      undefined,
      "",
      "   ",
      "push",
      "issues",
      "release",
      "pull request",
      "pull-request",
      "ping\n",
      "ping\r",
      "ping\t",
      "ping\u2028",
      "ping\u2029",
      "\u00A0ping",
      "ping\u200B",
      "ping\uD800",
      "p".repeat(MAX_WEBHOOK_EVENT_LENGTH + 1),
      123 as unknown as string,
    ]) {
      expect(classifyGitHubWebhookEvent(ignored), `expected ignored: ${String(ignored)}`).toBe(
        "ignore",
      );
    }
  });
});
