/**
 * SELF-TEST for the leak-audit instrumentation.
 *
 * This runs NOW (no database, no endpoints) and PROVES the guardrail actually
 * works before it is ever used to certify the real resolve flow:
 *   • it CATCHES a planted secret in every hooked surface (logger, console,
 *     stdout, response body, span/manual record),
 *   • it HONORS the sanctioned-channel allowlist,
 *   • it PASSES clean when nothing leaked (and reports which surfaces it saw),
 *   • its failure message NEVER contains the raw secret (the guardrail can't
 *     become a leak itself),
 *   • `uninstall()` fully restores the hooked globals.
 *
 * A regression that silently disables a hook fails HERE, loudly.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LEAK_SOURCES, installLeakAudit, type LeakAudit } from "./leak-audit.js";

describe("seam1 leak-audit instrumentation (self-test)", () => {
  const SECRET = `LEAKTEST-${Math.random().toString(36).slice(2)}-do-not-match`;
  let audit: LeakAudit;

  beforeEach(() => {
    audit = installLeakAudit();
  });

  afterEach(async () => {
    await audit.uninstall();
  });

  it("catches the secret in EVERY hooked surface and names each source", () => {
    // Plant the same secret into each real surface.
    // eslint-disable-next-line no-console
    console.log(`console path ${SECRET}`);
    process.stdout.write(`stdout path ${SECRET}\n`);
    audit.recordResponseBody("some-receipt", { note: `receipt path ${SECRET}` });
    audit.record(LEAK_SOURCES.logPino, "logger.info", `log path ${SECRET}`);
    audit.record(LEAK_SOURCES.spanOtlp, "otlp:/v1/traces", `span attr ${SECRET}`);

    let error: Error | null = null;
    try {
      audit.assertNoCredentialLeak(SECRET);
    } catch (err) {
      error = err as Error;
    }

    expect(error).not.toBeNull();
    expect(error!.message).toContain("CREDENTIAL LEAK");
    for (const source of [
      LEAK_SOURCES.console,
      LEAK_SOURCES.stdout,
      LEAK_SOURCES.responseBody,
      LEAK_SOURCES.logPino,
      LEAK_SOURCES.spanOtlp,
    ]) {
      expect(error!.message).toContain(source);
    }
    // The guardrail must NOT print the raw secret in its own failure message.
    expect(error!.message).not.toContain(SECRET);
    expect(error!.message).toContain("«REDACTED-LEAK»");
  });

  it("honors the sanctioned-channel allowlist (resolve 200 body may carry the token)", () => {
    audit.recordResponseBody("resolve-200-body", { token: SECRET, tokenType: "provider_oauth_token" });
    // Sanctioned: the resolve 200 body is the one place the broker legitimately reads the token.
    expect(() =>
      audit.assertNoCredentialLeak(SECRET, [
        { source: LEAK_SOURCES.responseBody, label: "resolve-200-body", reason: "S2S resolve channel" },
      ]),
    ).not.toThrow();

    // But the SAME token in any other response body is a leak.
    audit.recordResponseBody("audit-receipt", { token: SECRET });
    expect(() =>
      audit.assertNoCredentialLeak(SECRET, [
        { source: LEAK_SOURCES.responseBody, label: "resolve-200-body", reason: "S2S resolve channel" },
      ]),
    ).toThrow(/CREDENTIAL LEAK/);
  });

  it("passes clean when nothing leaked, and reports the surfaces it observed", () => {
    // eslint-disable-next-line no-console
    console.log("a perfectly ordinary non-secret log line");
    audit.recordResponseBody("resolve-200-body", { tokenType: "provider_oauth_token", provider: "anthropic" });
    const result = audit.assertNoCredentialLeak(SECRET);
    expect(result.sourcesTouched).toContain(LEAK_SOURCES.console);
    expect(result.sourcesTouched).toContain(LEAK_SOURCES.responseBody);
  });

  it("restores the hooked globals on uninstall", async () => {
    const patchedStdout = process.stdout.write;
    // eslint-disable-next-line no-console
    const patchedConsoleLog = console.log;
    await audit.uninstall();
    expect(process.stdout.write).not.toBe(patchedStdout);
    // eslint-disable-next-line no-console
    expect(console.log).not.toBe(patchedConsoleLog);
    // Re-install so the afterEach uninstall is balanced.
    audit = installLeakAudit();
  });
});
