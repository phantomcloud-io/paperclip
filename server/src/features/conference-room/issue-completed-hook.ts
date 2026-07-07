import { conferenceRoomService } from "../../services/conference-rooms.js";
import type { IssueTerminalHook } from "../../services/lifecycle-hooks/issue-terminal-hooks.js";

export const conferenceRoomIssueCompletedHook: IssueTerminalHook = async ({ db, issue }) =>
  conferenceRoomService(db).notifyRecommendationIssueCompleted(issue);
