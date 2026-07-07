import { registerWakeContextEnricher } from "../../services/lifecycle-hooks/wake-context-enrichers.js";
import { registerIssueTerminalHook } from "../../services/lifecycle-hooks/issue-terminal-hooks.js";
import { conferenceRoomIssueCompletedHook } from "./issue-completed-hook.js";
import { conferenceRoomWakeContextEnricher } from "./wake-context.js";

let registered = false;

export function registerConferenceRoomLifecycleHooks() {
  if (registered) return;
  registered = true;
  registerWakeContextEnricher(conferenceRoomWakeContextEnricher);
  registerIssueTerminalHook(conferenceRoomIssueCompletedHook);
}
