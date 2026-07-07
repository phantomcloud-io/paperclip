import type { Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";

export type IssueTerminalHookInput = {
  db: Db;
  issue: {
    id: string;
    companyId: string;
    identifier: string | null;
    title: string;
    originKind: string | null;
    originId: string | null;
    assigneeAgentId: string | null;
  };
};

export type IssueTerminalHook = (input: IssueTerminalHookInput) => Promise<unknown>;

const hooks: IssueTerminalHook[] = [];

export function registerIssueTerminalHook(hook: IssueTerminalHook) {
  hooks.push(hook);
}

export function runIssueTerminalHooks(input: IssueTerminalHookInput): void {
  for (const hook of hooks) {
    void hook(input).catch((err) => {
      logger.warn({ err, issueId: input.issue.id }, "issue terminal hook failed");
    });
  }
}

export function resetIssueTerminalHooksForTests() {
  hooks.length = 0;
}
