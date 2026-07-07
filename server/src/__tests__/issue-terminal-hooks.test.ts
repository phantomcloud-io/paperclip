import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  registerIssueTerminalHook,
  resetIssueTerminalHooksForTests,
  runIssueTerminalHooks,
} from "../services/lifecycle-hooks/issue-terminal-hooks.js";

vi.mock("../middleware/logger.js", () => ({
  logger: {
    warn: vi.fn(),
  },
}));

const { logger } = await import("../middleware/logger.js");

afterEach(() => {
  resetIssueTerminalHooksForTests();
  vi.clearAllMocks();
});

describe("issue terminal hooks", () => {
  it("runs registered hooks without blocking the caller", async () => {
    const hook = vi.fn().mockResolvedValue(undefined);
    registerIssueTerminalHook(hook);

    runIssueTerminalHooks({
      db: {} as Db,
      issue: {
        id: "issue-1",
        companyId: "company-1",
        identifier: null,
        title: "Test",
        originKind: null,
        originId: null,
        assigneeAgentId: null,
      },
    });

    await vi.waitFor(() => {
      expect(hook).toHaveBeenCalledTimes(1);
    });
  });

  it("logs hook failures without throwing", async () => {
    const hook = vi.fn().mockRejectedValue(new Error("boom"));
    registerIssueTerminalHook(hook);

    runIssueTerminalHooks({
      db: {} as Db,
      issue: {
        id: "issue-2",
        companyId: "company-1",
        identifier: null,
        title: "Test",
        originKind: null,
        originId: null,
        assigneeAgentId: null,
      },
    });

    await vi.waitFor(() => {
      expect(logger.warn).toHaveBeenCalled();
    });
  });
});
