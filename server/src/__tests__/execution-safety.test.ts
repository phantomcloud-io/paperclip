import { describe, expect, it } from "vitest";
import {
  issueBlockedExecutionMessage,
  readForceExecuteFlag,
  readIssueIdFromWakeContext,
  shouldBlockBillableExecutionForIssue,
} from "../services/execution-safety.ts";

describe("execution-safety", () => {
  it("blocks billable execution for blocked issues unless forceExecute is set", () => {
    expect(
      shouldBlockBillableExecutionForIssue({ issueStatus: "blocked", forceExecute: false }),
    ).toBe(true);
    expect(
      shouldBlockBillableExecutionForIssue({ issueStatus: "blocked", forceExecute: true }),
    ).toBe(false);
    expect(
      shouldBlockBillableExecutionForIssue({ issueStatus: "in_progress", forceExecute: false }),
    ).toBe(false);
  });

  it("reads forceExecute from context or payload", () => {
    expect(readForceExecuteFlag({ forceExecute: true }, null)).toBe(true);
    expect(readForceExecuteFlag({}, { forceExecute: true })).toBe(true);
    expect(readForceExecuteFlag({}, {})).toBe(false);
  });

  it("reads issue id from wake context fallbacks", () => {
    expect(
      readIssueIdFromWakeContext({
        issueId: "issue-1",
        taskId: "task-1",
      }),
    ).toBe("issue-1");
    expect(
      readIssueIdFromWakeContext({
        taskId: "task-2",
        paperclipWake: { issue: { id: "issue-3" } },
      }),
    ).toBe("task-2");
    expect(
      readIssueIdFromWakeContext({
        paperclipWake: { issue: { id: "issue-4" } },
      }),
    ).toBe("issue-4");
  });

  it("formats blocked execution message", () => {
    expect(issueBlockedExecutionMessage("issue-9")).toContain("issue-9");
    expect(issueBlockedExecutionMessage("issue-9")).toContain("blocked");
  });
});
