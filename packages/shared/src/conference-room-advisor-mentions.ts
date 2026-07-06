import { extractAgentMentionIds } from "./project-mentions.js";

export type SeatedRoomAdvisor = {
  agentId: string;
  name: string;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Resolve seated advisor agent ids mentioned in a human message (markdown links or @Name). */
export function resolveSeatedAdvisorMentions(
  body: string,
  advisors: SeatedRoomAdvisor[],
): string[] {
  if (!body.trim() || advisors.length === 0) return [];

  const seatedIds = new Set(advisors.map((advisor) => advisor.agentId));
  const resolved = new Set<string>();

  for (const agentId of extractAgentMentionIds(body)) {
    if (seatedIds.has(agentId)) resolved.add(agentId);
  }

  for (const advisor of advisors) {
    const name = advisor.name.trim();
    if (!name) continue;
    const pattern = new RegExp(`@${escapeRegExp(name)}(?![\\w-])`, "i");
    if (pattern.test(body)) resolved.add(advisor.agentId);
  }

  return [...resolved];
}
