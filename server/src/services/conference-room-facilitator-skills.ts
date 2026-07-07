import type { Db } from "@paperclipai/db";
import {
  extractSkillMentionIds,
  isConferenceRoomSlashCommand,
  parseFrontmatterMarkdown,
} from "@paperclipai/shared";
import { companySkillService } from "./company-skills.js";

const PLAIN_SKILL_PREFIX_RE = /^\/([\w-]+)(?:\s|$)/;

function stripSkillFrontmatter(raw: string): string {
  const parsed = parseFrontmatterMarkdown(raw);
  return parsed.body.trim() || raw.trim();
}

async function resolveSkillIdsFromPlainPrefix(
  companyId: string,
  messageBody: string,
  listSkills: ReturnType<typeof companySkillService>["list"],
): Promise<string[]> {
  const match = messageBody.trim().match(PLAIN_SKILL_PREFIX_RE);
  if (!match) return [];

  const token = match[1]!.toLowerCase();
  if (isConferenceRoomSlashCommand(token)) return [];

  const skills = await listSkills(companyId);
  const skill = skills.find((entry) => entry.slug.toLowerCase() === token);
  return skill ? [skill.id] : [];
}

export async function resolveFacilitatorMentionedSkillsMarkdown(
  db: Db,
  companyId: string,
  messageBody: string,
): Promise<string | undefined> {
  const skillsSvc = companySkillService(db);
  const mentionIds = new Set(extractSkillMentionIds(messageBody));
  for (const skillId of await resolveSkillIdsFromPlainPrefix(companyId, messageBody, skillsSvc.list)) {
    mentionIds.add(skillId);
  }
  if (mentionIds.size === 0) return undefined;

  const sections: string[] = [];
  for (const skillId of mentionIds) {
    const detail = await skillsSvc.detail(companyId, skillId).catch(() => null);
    if (!detail) continue;

    const file = await skillsSvc.readFile(companyId, skillId, "SKILL.md").catch(() => null);
    const raw = file?.content ?? detail.markdown ?? "";
    if (!raw.trim()) continue;

    const label = detail.slug ? `/${detail.slug}` : detail.name;
    sections.push(`--- ${label} ---\n${stripSkillFrontmatter(raw)}`);
  }

  if (sections.length === 0) return undefined;

  return [
    "Active skills for this turn (from the human message — follow these instructions):",
    ...sections,
  ].join("\n\n");
}
