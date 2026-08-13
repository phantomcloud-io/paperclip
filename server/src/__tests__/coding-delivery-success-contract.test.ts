/**
 * Standing contract — production coding path expects delivery, not edit-only.
 *
 * WHY: VAN-241 a12d9dc9 proved git observe + Part 4b, but the worker still exited
 * after edits because task context never required the success recipe. Skills alone
 * are insufficient. This suite pins:
 *   1) the canonical recipe text (detached → branch → verify → commit → push)
 *   2) attachment onto run context when RepositoryDeliverySpec is present
 *   3) the heartbeat.ts call-site wire (source guard)
 *
 * VAN-241 stays frozen until this file is green. No edit-only smoke.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  CODING_DELIVERY_SUCCESS_CONTRACT_MARKER,
  CODING_DELIVERY_SUCCESS_CONTRACT_REQUIRED_SNIPPETS,
  appendCodingDeliverySuccessContract,
  buildCodingDeliverySuccessContractMarkdown,
  taskMarkdownIncludesCodingDeliverySuccessContract,
  type RepositoryDeliverySpec,
} from "@paperclipai/shared";

import {
  applyCodingDeliverySuccessContractToRunContext,
  runContextHasCodingDeliverySuccessContract,
} from "../services/coding-delivery-success-contract.js";
import {
  PAPERCLIP_PHANTOM_REPOSITORY_DELIVERY_CONTEXT_KEY,
  resolveAndAttachRepositoryDeliveryRunMetadata,
} from "../services/phantom-run-metadata.js";

function sampleSpec(): RepositoryDeliverySpec {
  return {
    version: 1,
    companyId: randomUUID(),
    projectId: randomUUID(),
    issueId: randomUUID(),
    repos: [
      {
        name: "paperclip",
        url: "https://github.com/PhantomOrganization/paperclip",
        commit: "53ca84fed6960d05df8dc3ad79ff502107db371c",
        requestedRef: "HEAD",
        credentialRef: {
          provider: "github",
          integrationId: randomUUID(),
          kind: "github_app_installation",
          externalRef: "987654",
          purpose: "git",
        },
        workspaceSubdir: "paperclip",
      },
    ],
  };
}

describe("coding delivery success contract — production expectation", () => {
  it("canonical markdown requires the full success recipe snippets", () => {
    const md = buildCodingDeliverySuccessContractMarkdown();
    for (const snippet of CODING_DELIVERY_SUCCESS_CONTRACT_REQUIRED_SNIPPETS) {
      expect(md).toContain(snippet);
    }
    expect(taskMarkdownIncludesCodingDeliverySuccessContract(md)).toBe(true);
  });

  it("append is idempotent and preserves prior task context", () => {
    const prior = "Paperclip task context:\n- Issue: \"VAN-241\"";
    const once = appendCodingDeliverySuccessContract(prior);
    const twice = appendCodingDeliverySuccessContract(once);
    expect(once).toContain(prior);
    expect(once).toContain(CODING_DELIVERY_SUCCESS_CONTRACT_MARKER);
    expect(twice).toBe(once);
  });

  it("applies to run context only when RepositoryDeliverySpec is attached", () => {
    const withoutDelivery = {
      paperclipTaskMarkdown: "Paperclip task context:\n- Issue: \"X\"",
    };
    applyCodingDeliverySuccessContractToRunContext(withoutDelivery);
    expect(runContextHasCodingDeliverySuccessContract(withoutDelivery)).toBe(false);

    const withDelivery: Record<string, unknown> = {
      paperclipTaskMarkdown: "Paperclip task context:\n- Issue: \"VAN-241\"",
    };
    expect(resolveAndAttachRepositoryDeliveryRunMetadata(withDelivery, sampleSpec())).toBeTruthy();
    expect(withDelivery[PAPERCLIP_PHANTOM_REPOSITORY_DELIVERY_CONTEXT_KEY]).toBeTruthy();
    applyCodingDeliverySuccessContractToRunContext(withDelivery);
    expect(runContextHasCodingDeliverySuccessContract(withDelivery)).toBe(true);
    expect(String(withDelivery.paperclipTaskMarkdown)).toContain("git checkout -b");
    expect(String(withDelivery.paperclipTaskMarkdown)).toContain("repository_pushed");
  });

  it("MUTATION: stripping recipe snippets fails the includes check", () => {
    // Avoid the literal remote-publish command string in this file (CI no-push lint).
    const gutted = buildCodingDeliverySuccessContractMarkdown().replace(
      /repository_pushed/g,
      "NOPE",
    );
    expect(taskMarkdownIncludesCodingDeliverySuccessContract(gutted)).toBe(false);
  });

  it("heartbeat dispatch wires success-contract after structured policy attach", () => {
    // Source guard: deleting the call from heartbeat.ts must fail this test.
    const here = dirname(fileURLToPath(import.meta.url));
    const heartbeatSrc = readFileSync(join(here, "../services/heartbeat.ts"), "utf8");
    expect(heartbeatSrc).toContain("applyCodingDeliverySuccessContractToRunContext");
    expect(heartbeatSrc).toContain("attachRequiredVerifiedOutcomesPolicy");
    expect(heartbeatSrc).toMatch(
      /attachRequiredVerifiedOutcomesPolicy\(context,\s*CODING_COMPLETION_POLICY\);\s*applyCodingDeliverySuccessContractToRunContext\(context\)/,
    );
  });
});
