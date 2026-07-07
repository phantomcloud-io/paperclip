import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  readRoomRecommendation,
  recommendationKindLabel,
  resolveSeatedAdvisorMentions,
  splitStreamingFacilitatorContent,
  MAX_CONCURRENT_ADVISOR_STREAMS_PER_ROOM,
  isRoomTranscriptEventMessage,
  formatConsultantRoomAccessRemaining,
  type Proposal,
  type RoomMessage,
  type RoomPresenceParticipant,
  type RoomRecommendationRecord,
  type RoomRecommendationPayload,
  type V1ConversationMode,
} from "@paperclipai/shared";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useSidebar } from "../context/SidebarContext";
import { useMobileAdminNavigation } from "../hooks/useMobileAdminNavigation";
import { conferenceRoomsApi } from "../api/conferenceRooms";
import { agentsApi } from "../api/agents";
import { accessApi } from "../api/access";
import { authApi } from "../api/auth";
import { issuesApi } from "../api/issues";
import { heartbeatsApi } from "../api/heartbeats";
import type { Issue } from "@paperclipai/shared";
import { MarkdownBody } from "../components/MarkdownBody";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { ConferenceRoomComposer } from "../components/ConferenceRoomComposer";
import type { ConferenceRoomMentionOption } from "../components/ConferenceRoomMentionMenu";
import { ConferenceRoomModeBanner } from "../components/ConferenceRoomModeBanner";
import { ConferenceRoomBrainstormSessionPanel } from "../components/ConferenceRoomBrainstormSessionPanel";
import { ConferenceRoomStandingFocusCard } from "../components/ConferenceRoomStandingFocusCard";
import { StatusIcon } from "../components/StatusIcon";
import { buildCompanyUserLabelMap } from "../lib/company-members";
import { formatAssigneeUserLabel } from "../lib/assignees";
import { createIssueDetailPath } from "../lib/issueDetailBreadcrumb";
import { Link } from "@/lib/router";
import { queryKeys } from "../lib/queryKeys";
import { cn, formatDateTime } from "../lib/utils";
import { copyTextToClipboard } from "../lib/clipboard";
import { useToast } from "../context/ToastContext";
import {
  AgentBubbleActionRow,
  agentBubbleDateLabel,
} from "../components/AgentBubbleActionRow";
import { AgentIcon } from "../components/AgentIconPicker";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ArrowDown, AtSign, Ban, Briefcase, CheckCircle2, ChevronDown, ChevronLeft, CircleDot, PanelRight, Search } from "lucide-react";

type SeatedRoomAgent = {
  agentId: string;
  name: string;
  title: string | null;
  role: string;
  icon: string | null;
  kind: "facilitator" | "advisor";
};

function initialsForName(name: string) {
  const parts = name.trim().split(/\s+/);
  return (((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase()) || "?";
}

function presenceLabel(participant: RoomPresenceParticipant) {
  return participant.name?.trim() || participant.userId.slice(0, 8);
}

type ProposalWithDecision = Proposal & { decisionId?: string | null };

type RoomTopicSummary = {
  headline: string;
  detail?: string;
  source: "proposal" | "conversation" | "empty";
};

function stripRoomMessageExcerpt(body: string, maxChars = 220): string {
  const withoutRecommendations = body
    .replace(/%%RECOMMENDATION%%[\s\S]*?%%\/RECOMMENDATION%%/g, "")
    .trim();
  const lines = withoutRecommendations
    .replace(/^#{1,6}\s+/gm, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith("---") &&
        !line.startsWith("|") &&
        !line.startsWith("```") &&
        !/^[-*>]/.test(line) &&
        !/^\d+\./.test(line),
    );
  const excerpt: string[] = [];
  let chars = 0;
  for (const line of lines) {
    if (excerpt.length >= 3 || chars + line.length > maxChars) break;
    excerpt.push(line);
    chars += line.length;
  }
  return excerpt.join(" ").trim();
}

function deriveRoomTopicSummary(
  messages: RoomMessage[],
  proposals: ProposalWithDecision[],
): RoomTopicSummary {
  const openProposal = proposals
    .filter((proposal) => proposal.status === "open" || proposal.status === "in_approval")
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))[0];

  if (openProposal) {
    const detail = openProposal.body ? stripRoomMessageExcerpt(openProposal.body, 180) : undefined;
    return {
      headline: openProposal.title,
      detail: detail || "Open proposal awaiting approval.",
      source: "proposal",
    };
  }

  let latestHuman: RoomMessage | null = null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.authorType === "user" || message.authorType === "human") {
      const excerpt = stripRoomMessageExcerpt(message.body);
      if (excerpt.length >= 12) {
        latestHuman = message;
        break;
      }
    }
  }

  if (latestHuman) {
    const headline = stripRoomMessageExcerpt(latestHuman.body, 120);
    let detail: string | undefined;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!;
      if (message.authorType !== "user" && message.authorType !== "human") {
        const excerpt = stripRoomMessageExcerpt(message.body, 180);
        if (excerpt.length >= 20) {
          detail = excerpt;
          break;
        }
      }
    }
    return {
      headline: headline || "Recent discussion",
      detail,
      source: "conversation",
    };
  }

  return {
    headline: "No topic yet",
    detail: "Start chatting — this updates from the latest discussion or an open proposal.",
    source: "empty",
  };
}

const MARKDOWN_CLASS =
  "max-w-full overflow-visible [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_pre]:max-w-full [&_pre]:overflow-x-auto";

const ROOM_BUBBLE_SHELL =
  "min-w-0 max-w-[85%] break-words px-4 py-2.5 text-sm leading-6 overflow-x-auto overflow-y-visible";

const COMPACT_ROOM_LAYOUT_MAX_WIDTH = 1023;

function ConferenceRoomMobileToolbar({
  title,
  subtitle,
  roomDetailsOpen,
  onRoomDetailsOpenChange,
  showAdminChrome,
  pendingBadgeCount = 0,
}: {
  title: string;
  subtitle: string;
  roomDetailsOpen: boolean;
  onRoomDetailsOpenChange: (open: boolean) => void;
  showAdminChrome: boolean;
  pendingBadgeCount?: number;
}) {
  return (
    <div className="flex w-full items-center gap-1">
      <span className="h-8 w-8 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1 px-1 text-center">
        <h1 className="truncate text-sm font-semibold">{title}</h1>
        {showAdminChrome ? (
          <p className="truncate text-xs text-muted-foreground">{subtitle}</p>
        ) : null}
      </div>
      {showAdminChrome ? (
        <Button
          variant={roomDetailsOpen ? "secondary" : "ghost"}
          size="icon-sm"
          className="relative shrink-0"
          onClick={() => onRoomDetailsOpenChange(!roomDetailsOpen)}
          aria-label="Room details"
          aria-expanded={roomDetailsOpen}
        >
          <PanelRight className="h-5 w-5" />
          {pendingBadgeCount > 0 ? (
            <span className="absolute -right-0.5 -top-0.5 grid min-h-4 min-w-4 place-items-center rounded-full bg-primary px-1 text-[10px] font-medium text-primary-foreground">
              {pendingBadgeCount > 9 ? "9+" : pendingBadgeCount}
            </span>
          ) : null}
        </Button>
      ) : (
        <span className="h-8 w-8 shrink-0" aria-hidden />
      )}
    </div>
  );
}

type InviteCandidate = { principalId: string; label: string };
type AdvisorCandidate = { id: string; name: string };

type ConferenceRoomInviteMenuProps = {
  canInviteConsultant: boolean;
  onInviteConsultant: () => void;
  consultantPending: boolean;
  memberCandidates: InviteCandidate[];
  onInviteMember: (userId: string) => void;
  memberPending: boolean;
  advisorCandidates: AdvisorCandidate[];
  onSeatAdvisor: (agentId: string) => void;
  advisorPending: boolean;
};

function ConferenceRoomInviteMenu({
  canInviteConsultant,
  onInviteConsultant,
  consultantPending,
  memberCandidates,
  onInviteMember,
  memberPending,
  advisorCandidates,
  onSeatAdvisor,
  advisorPending,
}: ConferenceRoomInviteMenuProps) {
  const hasMembers = memberCandidates.length > 0;
  const hasAdvisors = advisorCandidates.length > 0;
  if (!canInviteConsultant && !hasMembers && !hasAdvisors) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={memberPending || advisorPending}
          className="h-auto shrink-0 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          Invite
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {canInviteConsultant ? (
          <>
            <DropdownMenuItem
              disabled={consultantPending}
              onClick={onInviteConsultant}
            >
              <Briefcase className="h-3.5 w-3.5" />
              Invite consultant
            </DropdownMenuItem>
            {(hasMembers || hasAdvisors) ? <DropdownMenuSeparator /> : null}
          </>
        ) : null}
        {hasMembers ? (
          <>
            <DropdownMenuLabel>Company members</DropdownMenuLabel>
            {memberCandidates.map((entry) => (
              <DropdownMenuItem
                key={entry.principalId}
                disabled={memberPending}
                onClick={() => onInviteMember(entry.principalId)}
              >
                {entry.label}
              </DropdownMenuItem>
            ))}
          </>
        ) : null}
        {hasMembers && hasAdvisors ? <DropdownMenuSeparator /> : null}
        {hasAdvisors ? (
          <>
            <DropdownMenuLabel>Seat advisor</DropdownMenuLabel>
            {advisorCandidates.map((agent) => (
              <DropdownMenuItem
                key={agent.id}
                disabled={advisorPending}
                onClick={() => onSeatAdvisor(agent.id)}
              >
                {agent.name}
              </DropdownMenuItem>
            ))}
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ConferenceRoomHumanPresenceChip({
  participant,
}: {
  participant: RoomPresenceParticipant;
}) {
  const label = presenceLabel(participant);
  return (
    <div
      className="flex items-center gap-1.5 rounded-full border border-border bg-muted/40 py-0.5 pl-0.5 pr-2"
      title={label}
    >
      <Avatar size="sm" className="size-5">
        {participant.image ? <AvatarImage src={participant.image} alt={label} /> : null}
        <AvatarFallback className="text-[10px]">{initialsForName(label)}</AvatarFallback>
      </Avatar>
      <span className="max-w-[8rem] truncate text-xs text-foreground">{label}</span>
      <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden />
    </div>
  );
}

function ConferenceRoomSeatedAgentChip({
  agent,
  compact,
  canManage,
  removePending,
  onMention,
  onRemove,
}: {
  agent: SeatedRoomAgent;
  compact?: boolean;
  canManage: boolean;
  removePending: boolean;
  onMention: (name: string) => void;
  onRemove: (agentId: string) => void;
}) {
  const label = agent.kind === "facilitator" ? "CEO" : agent.name;
  const profile = [agent.title, agent.role !== "ceo" ? agent.role : null].filter(Boolean).join(" · ");

  if (agent.kind === "facilitator") {
    return (
      <div
        className="flex items-center gap-1.5 rounded-full border border-border bg-muted/40 py-0.5 pl-0.5 pr-2"
        title="CEO facilitator — always seated"
      >
        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-background">
          <AgentIcon icon={agent.icon} className="size-3.5 text-muted-foreground" />
        </span>
        <span className="max-w-[8rem] truncate text-xs font-medium text-foreground">{label}</span>
      </div>
    );
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "flex items-center gap-1.5 rounded-full border border-border bg-muted/40 py-0.5 pl-0.5 pr-2 text-left transition-colors hover:bg-accent/50",
            compact && "min-h-9",
          )}
          aria-label={`${agent.name} advisor options`}
        >
          <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-background">
            <AgentIcon icon={agent.icon} className="size-3.5 text-muted-foreground" />
          </span>
          <span className="max-w-[8rem] truncate text-xs text-foreground">{agent.name}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-3">
        <div className="space-y-3">
          <div>
            <p className="text-sm font-medium">{agent.name}</p>
            {profile ? <p className="text-xs text-muted-foreground">{profile}</p> : null}
            <p className="mt-1 text-xs text-muted-foreground">Seated advisor — mention to ask for input.</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={cn("w-full justify-start", compact && "min-h-11")}
            onClick={() => onMention(agent.name)}
          >
            <AtSign className="mr-1.5 h-3.5 w-3.5" />
            Mention in chat
          </Button>
          {canManage ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={cn(
                "w-full justify-start text-destructive hover:text-destructive",
                compact && "min-h-11",
              )}
              disabled={removePending}
              onClick={() => {
                if (!window.confirm(`Remove ${agent.name} from this room?`)) return;
                onRemove(agent.agentId);
              }}
            >
              {removePending ? "Removing…" : "Remove from room"}
            </Button>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ConferenceRoomInThisRoomSection({
  presentParticipants,
  seatedAgents,
  compact,
  canManageAdvisors,
  removeAdvisorPending,
  removingAdvisorId,
  invite,
  onMentionAdvisor,
  onRemoveAdvisor,
}: {
  presentParticipants: RoomPresenceParticipant[];
  seatedAgents: SeatedRoomAgent[];
  compact?: boolean;
  canManageAdvisors: boolean;
  removeAdvisorPending: boolean;
  removingAdvisorId: string | null;
  invite?: ConferenceRoomInviteMenuProps | null;
  onMentionAdvisor: (name: string) => void;
  onRemoveAdvisor: (agentId: string) => void;
}) {
  const advisorCount = seatedAgents.filter((agent) => agent.kind === "advisor").length;
  const hasFacilitator = seatedAgents.some((agent) => agent.kind === "facilitator");
  const presenceSummary = [
    presentParticipants.length > 0
      ? `${presentParticipants.length} here now`
      : "No humans connected",
    hasFacilitator || advisorCount > 0
      ? [
          hasFacilitator ? "CEO seated" : null,
          advisorCount > 0 ? `${advisorCount} advisor${advisorCount === 1 ? "" : "s"}` : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="border-b border-border px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">In this room</h2>
        {invite ? <ConferenceRoomInviteMenu {...invite} /> : null}
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{presenceSummary}</p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5" aria-label="People and agents in this room">
        {presentParticipants.map((participant) => (
          <ConferenceRoomHumanPresenceChip key={participant.userId} participant={participant} />
        ))}
        {seatedAgents.map((agent) => (
          <ConferenceRoomSeatedAgentChip
            key={agent.agentId}
            agent={agent}
            compact={compact}
            canManage={canManageAdvisors}
            removePending={removeAdvisorPending && removingAdvisorId === agent.agentId}
            onMention={onMentionAdvisor}
            onRemove={onRemoveAdvisor}
          />
        ))}
        {presentParticipants.length === 0 && seatedAgents.length === 0 ? (
          <p className="text-xs text-muted-foreground">Open the room on another account to see presence.</p>
        ) : null}
      </div>
    </div>
  );
}

function RoomAgentBubbleHeader({ name, icon }: { name: string; icon: string | null }) {
  return (
    <div className="mb-1 flex items-center gap-1.5 pl-1">
      <Avatar size="sm" className="shrink-0">
        <AvatarFallback>
          {icon ? (
            <AgentIcon icon={icon} className="h-3.5 w-3.5" />
          ) : (
            initialsForName(name)
          )}
        </AvatarFallback>
      </Avatar>
      <span className="text-sm font-medium text-foreground">{name}</span>
    </div>
  );
}

function formatRoomTranscriptEventBody(displayName: string, body: string): string {
  const trimmedBody = body.trim();
  if (!trimmedBody) return displayName;
  return `${displayName} ${trimmedBody}`;
}

function RoomMessageBubble({
  message,
  authorLabel,
  currentUserDisplayName,
  agentIcon,
  isCurrentUser,
  recommendation,
  onOpenRecommendation,
  onAcceptRecommendation,
  onDismissRecommendation,
  recommendationBusy,
  streamRetryMessageId,
  onRetryStream,
  streamRetryPending,
}: {
  message: RoomMessage;
  authorLabel: string;
  currentUserDisplayName?: string;
  agentIcon: string | null;
  isCurrentUser: boolean;
  recommendation: RoomRecommendationRecord | null;
  onOpenRecommendation?: () => void;
  onAcceptRecommendation?: () => void;
  onDismissRecommendation?: () => void;
  recommendationBusy?: boolean;
  streamRetryMessageId?: string | null;
  onRetryStream?: () => void;
  streamRetryPending?: boolean;
}) {
  const isAgent = message.authorType === "agent";
  const isTranscriptEvent = isRoomTranscriptEventMessage(message.metadata);
  const displayBody = isTranscriptEvent
    ? formatRoomTranscriptEventBody(
        isCurrentUser ? (currentUserDisplayName ?? "You") : authorLabel,
        message.body,
      )
    : message.body;
  const showStreamRetry =
    streamRetryMessageId === message.id &&
    isCurrentUser &&
    !isAgent &&
    Boolean(onRetryStream);

  if (isCurrentUser) {
    return (
      <div className="flex w-full justify-end">
        <div className="flex w-fit max-w-[85%] flex-col items-end">
          <div className="mb-1 px-1 text-xs text-muted-foreground">
            {currentUserDisplayName ?? "You"}
          </div>
          <div
            className={cn(
              "w-fit max-w-full break-words px-4 py-2.5 text-sm leading-6",
              "rounded-[20px] rounded-br-md bg-[#2563EB] text-white",
            )}
          >
            <MarkdownBody className={cn(MARKDOWN_CLASS, "paperclip-markdown-on-accent")}>
              {displayBody}
            </MarkdownBody>
          </div>
          <div className="mt-1 px-1 text-[11px] text-muted-foreground">
            {formatDateTime(message.createdAt)}
          </div>
          {showStreamRetry ? (
            <button
              type="button"
              className="mt-0.5 px-1 text-xs text-muted-foreground hover:text-foreground hover:underline disabled:opacity-50"
              disabled={streamRetryPending}
              onClick={onRetryStream}
            >
              {streamRetryPending ? "Retrying…" : "Try again"}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  if (isAgent) {
    return (
      <div className="flex flex-col items-start">
        <RoomAgentBubbleHeader name={authorLabel} icon={agentIcon} />
        <div
          className={cn(
            ROOM_BUBBLE_SHELL,
            "rounded-[20px] rounded-bl-md bg-muted text-foreground",
          )}
        >
          <MarkdownBody className={MARKDOWN_CLASS}>{message.body}</MarkdownBody>
          {recommendation?.kind === "brainstorm_summary" &&
          recommendation.status === "pending" ? (
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/60 pt-2 text-xs">
              <button
                type="button"
                className="font-medium text-primary hover:underline disabled:opacity-50"
                disabled={recommendationBusy}
                onClick={onAcceptRecommendation}
              >
                Capture summary
              </button>
              <button
                type="button"
                className="text-muted-foreground hover:text-foreground hover:underline disabled:opacity-50"
                disabled={recommendationBusy}
                onClick={onDismissRecommendation}
              >
                Discard
              </button>
              {onOpenRecommendation ? (
                <button
                  type="button"
                  className="text-muted-foreground hover:text-foreground hover:underline"
                  onClick={onOpenRecommendation}
                >
                  Review in rail
                </button>
              ) : null}
            </div>
          ) : recommendation ? (
            <RoomRecommendationTeaser
              recommendation={recommendation}
              onOpen={onOpenRecommendation}
            />
          ) : null}
        </div>
        <AgentBubbleActionRow
          copyText={message.body}
          dateLabel={agentBubbleDateLabel(message.createdAt)}
          dateTitle={formatDateTime(message.createdAt)}
          className="pl-1"
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col items-start">
      <div className="mb-1 px-1 text-sm font-medium text-foreground">{authorLabel}</div>
      <div
        className={cn(
          ROOM_BUBBLE_SHELL,
          "rounded-[20px] rounded-bl-md bg-muted text-foreground",
        )}
      >
        <MarkdownBody className={MARKDOWN_CLASS}>{displayBody}</MarkdownBody>
      </div>
      <div className="mt-1 px-1 text-[11px] text-muted-foreground">
        {formatDateTime(message.createdAt)}
      </div>
    </div>
  );
}

function RoomAgentStreamingBubble({
  authorLabel,
  agentIcon,
  statusLabel,
  body,
  copyText,
  recommendationLoading,
  streamingRecommendation,
  onOpenStreamingRecommendation,
}: {
  authorLabel: string;
  agentIcon: string | null;
  statusLabel: string;
  body?: string;
  copyText?: string;
  recommendationLoading?: boolean;
  streamingRecommendation?: RoomRecommendationPayload | null;
  onOpenStreamingRecommendation?: () => void;
}) {
  return (
    <div className="flex flex-col items-start">
      <RoomAgentBubbleHeader name={authorLabel} icon={agentIcon} />
      <div
        className={cn(
          ROOM_BUBBLE_SHELL,
          "rounded-[20px] rounded-bl-md bg-muted text-foreground",
        )}
      >
        {body ? (
          <MarkdownBody className={MARKDOWN_CLASS}>{body}</MarkdownBody>
        ) : (
          <CeoTypingDots />
        )}
        {recommendationLoading ? (
          <RoomRecommendationTeaser loading />
        ) : streamingRecommendation ? (
          <RoomRecommendationTeaser
            recommendation={{ ...streamingRecommendation, status: "pending" }}
            onOpen={onOpenStreamingRecommendation}
          />
        ) : null}
      </div>
      {copyText ? (
        <AgentBubbleActionRow
          copyText={copyText}
          dateLabel={statusLabel}
          className="pl-1"
        />
      ) : (
        <div className="mt-1 pl-1 text-[11px] text-muted-foreground">{statusLabel}</div>
      )}
    </div>
  );
}

type RoomRecommendationEntry = {
  messageId: string;
  authorLabel: string;
  agentIcon: string | null;
  createdAt: RoomMessage["createdAt"];
  recommendation: RoomRecommendationRecord;
};

const STREAMING_RECOMMENDATION_MESSAGE_ID = "__streaming__";

function collectRoomRecommendations(
  messages: RoomMessage[],
  authorLabelForMessage: (message: RoomMessage) => string,
  agentIconForMessage: (message: RoomMessage) => string | null,
): RoomRecommendationEntry[] {
  const entries: RoomRecommendationEntry[] = [];
  for (const message of messages) {
    if (message.authorType !== "agent") continue;
    const recommendation = readRoomRecommendation(message.metadata);
    if (!recommendation) continue;
    entries.push({
      messageId: message.id,
      authorLabel: authorLabelForMessage(message),
      agentIcon: agentIconForMessage(message),
      createdAt: message.createdAt,
      recommendation,
    });
  }
  return entries.sort((left, right) => {
    const leftPending = left.recommendation.status === "pending" ? 0 : 1;
    const rightPending = right.recommendation.status === "pending" ? 0 : 1;
    if (leftPending !== rightPending) return leftPending - rightPending;
    return String(right.createdAt).localeCompare(String(left.createdAt));
  });
}

function recommendationStatusLabel(status: RoomRecommendationRecord["status"]) {
  if (status === "accepted") return "Accepted";
  if (status === "dismissed") return "Dismissed";
  return "Pending";
}

function RoomRecommendationTeaser({
  recommendation,
  onOpen,
  loading = false,
}: {
  recommendation?: Pick<RoomRecommendationRecord, "title" | "status" | "issueIdentifier" | "kind">;
  onOpen?: () => void;
  loading?: boolean;
}) {
  if (loading) {
    return (
      <div className="mt-2 rounded-md border border-border/70 bg-background/60 px-2.5 py-2 text-xs text-muted-foreground">
        Preparing recommendation…
      </div>
    );
  }
  if (!recommendation) return null;

  if (recommendation.status === "accepted") {
    return (
      <button
        type="button"
        onClick={onOpen}
        className="mt-2 w-full rounded-md border border-emerald-500/30 bg-emerald-500/5 px-2.5 py-2 text-left text-xs transition-colors hover:bg-emerald-500/10"
      >
        <span className="font-medium text-emerald-700 dark:text-emerald-400">Recommendation accepted</span>
        {recommendation.issueIdentifier ? (
          <span className="mt-0.5 block text-muted-foreground">→ {recommendation.issueIdentifier}</span>
        ) : null}
        {onOpen ? (
          <span className="mt-1 block text-[11px] text-primary">View in Proposals</span>
        ) : null}
      </button>
    );
  }

  if (recommendation.status === "dismissed") {
    return (
      <button
        type="button"
        onClick={onOpen}
        className="mt-2 w-full rounded-md border border-border bg-muted/30 px-2.5 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/50"
      >
        Recommendation dismissed
        {onOpen ? <span className="mt-1 block text-[11px] text-primary">View in Proposals</span> : null}
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={onOpen}
      className="mt-2 w-full rounded-md border border-primary/20 bg-primary/5 px-2.5 py-2 text-left text-xs transition-colors hover:border-primary/35 hover:bg-primary/10"
    >
      <span className="font-medium text-foreground">
        {recommendationKindLabel(recommendation.kind)}
      </span>
      <span className="mt-0.5 block line-clamp-2 text-muted-foreground">{recommendation.title}</span>
      {onOpen ? (
        <span className="mt-1 block font-medium text-primary">View in Proposals →</span>
      ) : null}
    </button>
  );
}

function advisorReplyForUserMessage(
  messages: RoomMessage[],
  userMessageId: string | null,
  advisorAgentId: string,
): RoomMessage | null {
  if (!userMessageId) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.authorType !== "agent" || message.authorAgentId !== advisorAgentId) continue;
    const inReplyTo = (message.metadata as { inReplyToRoomMessageId?: string } | null)?.inReplyToRoomMessageId;
    if (inReplyTo === userMessageId) return message;
  }
  return null;
}

function ConferenceRoomInMotionList({
  issues,
  loading,
  liveIssueIds,
  compact,
}: {
  issues: Issue[];
  loading: boolean;
  liveIssueIds: Set<string>;
  compact?: boolean;
}) {
  return (
    <div className="mt-auto shrink-0 border-t border-border">
      <div className="shrink-0 px-4 py-2">
        <h2 className="text-sm font-semibold">In motion</h2>
        <p className="text-xs text-muted-foreground">Active work under room focus</p>
      </div>
      <div className="max-h-[min(28vh,200px)] overflow-y-auto px-4 pb-4">
        {loading ? (
          <p className="text-xs text-muted-foreground">Loading work…</p>
        ) : issues.length === 0 ? (
          <p className="text-xs text-muted-foreground">No active sub-tasks under room focus.</p>
        ) : (
          <ul className="space-y-1">
            {issues.map((issue) => {
              const isLive = liveIssueIds.has(issue.id);
              return (
                <li key={issue.id}>
                  <Link
                    to={createIssueDetailPath(issue.identifier ?? issue.id)}
                    className={cn(
                      "flex items-center gap-2 rounded-md px-2 py-2 text-inherit no-underline transition-colors hover:bg-accent/50",
                      compact && "min-h-11",
                    )}
                  >
                    <StatusIcon status={issue.status} blockerAttention={issue.blockerAttention} className="shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">{issue.title}</span>
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {issue.identifier ?? issue.id.slice(0, 8)}
                      </span>
                    </span>
                    {isLive ? (
                      <CircleDot className="h-3.5 w-3.5 shrink-0 text-emerald-500" aria-label="Live run" />
                    ) : null}
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

function ConferenceRoomProposalCard({
  proposal,
  compact,
  onOpen,
}: {
  proposal: ProposalWithDecision;
  compact?: boolean;
  onOpen: (proposalId: string) => void;
}) {
  return (
    <button
      type="button"
      className={cn(
        "w-full rounded-lg border border-border bg-card p-3 text-left transition-colors hover:bg-accent/30",
        compact && "min-h-11",
      )}
      onClick={() => onOpen(proposal.id)}
    >
      <div className="mb-1 flex items-start justify-between gap-2">
        <h3 className="text-sm font-medium">{proposal.title}</h3>
        <span className="text-[10px] uppercase tracking-wide text-muted-foreground">
          {proposal.status}
        </span>
      </div>
      {proposal.body ? (
        <div className="line-clamp-2 text-xs text-muted-foreground">{proposal.body}</div>
      ) : (
        <p className="text-xs text-muted-foreground">No details yet.</p>
      )}
    </button>
  );
}

function ConferenceRoomRecommendationListCard({
  entry,
  compact,
  onOpen,
}: {
  entry: RoomRecommendationEntry;
  compact?: boolean;
  onOpen: (messageId: string) => void;
}) {
  const { recommendation } = entry;
  return (
    <button
      type="button"
      className={cn(
        "w-full rounded-lg border border-primary/20 bg-primary/5 p-3 text-left transition-colors hover:border-primary/35 hover:bg-primary/10",
        compact && "min-h-11",
      )}
      onClick={() => onOpen(entry.messageId)}
    >
      <div className="mb-1 flex items-start justify-between gap-2">
        <h3 className="text-sm font-medium">{recommendation.title}</h3>
        <span className="shrink-0 rounded-full border border-primary/25 bg-background/80 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-primary">
          {recommendation.kind === "knowledge_update"
            ? "KB"
            : recommendation.kind === "brainstorm_summary"
              ? "BS"
              : "AI"}
        </span>
      </div>
      {recommendation.description ? (
        <div className="line-clamp-2 text-xs text-muted-foreground">{recommendation.description}</div>
      ) : (
        <p className="text-xs text-muted-foreground">Suggested by {entry.authorLabel}</p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground">
        <span>{entry.authorLabel}</span>
        <span>·</span>
        <span>{recommendationStatusLabel(recommendation.status)}</span>
        {recommendation.issueIdentifier ? (
          <>
            <span>·</span>
            <span>{recommendation.issueIdentifier}</span>
          </>
        ) : null}
      </div>
    </button>
  );
}

function knowledgeEntryTypeLabel(entryType: string): string {
  if (entryType === "decision_log") return "Decision";
  if (entryType === "concept") return "Concept";
  if (entryType === "runbook") return "Runbook";
  return "Other";
}

function RecommendationMetaRow({
  label,
  value,
  nowrap = false,
  className,
}: {
  label: string;
  value: string;
  nowrap?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("grid min-w-0 grid-cols-[auto_1fr] items-baseline gap-x-3", className)}>
      <dt className="shrink-0 text-[11px] font-medium leading-snug text-foreground/75">{label}</dt>
      <dd
        className={cn(
          "min-w-0 text-[11px] leading-snug text-muted-foreground",
          nowrap && "whitespace-nowrap",
        )}
      >
        {value}
      </dd>
    </div>
  );
}

function ConferenceRoomRecommendationDetail({
  entry,
  compact,
  actionButtonClass,
  busy,
  onBack,
  onAccept,
  onDismiss,
}: {
  entry: RoomRecommendationEntry;
  compact?: boolean;
  actionButtonClass: string | undefined;
  busy: boolean;
  onBack: () => void;
  onAccept: () => void;
  onDismiss: () => void;
}) {
  const { recommendation } = entry;
  const actionLayoutClass = compact ? "flex flex-col gap-2 sm:flex-row sm:flex-wrap" : "flex flex-wrap gap-2";
  const isPending = recommendation.status === "pending";
  const isStreamingPreview = entry.messageId === STREAMING_RECOMMENDATION_MESSAGE_ID;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-3">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="shrink-0"
          onClick={onBack}
          aria-label="Back to proposals"
        >
          <ChevronLeft className="h-5 w-5" />
        </Button>
        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-2 text-sm font-semibold">{recommendation.title}</h2>
        </div>
      </div>

      <div className="shrink-0 border-b border-border px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded-full border border-primary/25 bg-primary/10 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-primary">
            {recommendationKindLabel(recommendation.kind)}
          </span>
          <span className="rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {recommendationStatusLabel(recommendation.status)}
          </span>
        </div>
        <dl className="mt-2 grid grid-cols-1 gap-y-1.5">
          <RecommendationMetaRow label="Suggested by" value={entry.authorLabel} />
          <RecommendationMetaRow label="When" value={formatDateTime(entry.createdAt)} nowrap />
          {recommendation.entryType ? (
            <RecommendationMetaRow
              label="Type"
              value={knowledgeEntryTypeLabel(recommendation.entryType)}
            />
          ) : null}
          {recommendation.assigneeAgentName ? (
            <RecommendationMetaRow label="Suggested owner" value={recommendation.assigneeAgentName} />
          ) : null}
          {recommendation.issueIdentifier ? (
            <RecommendationMetaRow label="Issue" value={recommendation.issueIdentifier} />
          ) : null}
        </dl>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Details</h3>
        {recommendation.description ? (
          <MarkdownBody className={cn("text-sm leading-relaxed", MARKDOWN_CLASS)}>
            {recommendation.description}
          </MarkdownBody>
        ) : (
          <p className="text-sm text-muted-foreground">
            {recommendation.title}
          </p>
        )}
      </div>

      {isPending && !isStreamingPreview ? (
        <div className="shrink-0 border-t border-border p-4">
          <div className={actionLayoutClass}>
            <Button
              size="sm"
              className={actionButtonClass}
              disabled={busy}
              onClick={onAccept}
            >
              Accept
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className={actionButtonClass}
              disabled={busy}
              onClick={onDismiss}
            >
              Dismiss
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function formatProposalStatus(status: string) {
  return status.replace(/_/g, " ");
}

function ConferenceRoomProposalDetail({
  proposal,
  compact,
  actionButtonClass,
  approveProposalPending,
  rejectProposalPending,
  assignToCeoPending,
  deleteProposalPending,
  createdByLabel,
  onBack,
  onApproveProposal,
  onRejectProposal,
  onAssignToCeo,
  onDeleteProposal,
}: {
  proposal: ProposalWithDecision;
  compact?: boolean;
  actionButtonClass: string | undefined;
  approveProposalPending: boolean;
  rejectProposalPending: boolean;
  assignToCeoPending: boolean;
  deleteProposalPending: boolean;
  createdByLabel: string;
  onBack: () => void;
  onApproveProposal: (proposalId: string) => void;
  onRejectProposal: (proposalId: string) => void;
  onAssignToCeo: (decisionId: string) => void;
  onDeleteProposal: (proposalId: string) => void;
}) {
  const canDelete = proposal.status === "open" || proposal.status === "draft";
  const hasPrimaryActions =
    ["open", "in_approval"].includes(proposal.status) ||
    (proposal.status === "approved" && Boolean(proposal.decisionId));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-3">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="shrink-0"
          onClick={onBack}
          aria-label="Back to proposals"
        >
          <ChevronLeft className="h-5 w-5" />
        </Button>
        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-2 text-sm font-semibold">{proposal.title}</h2>
        </div>
      </div>

      <div className="shrink-0 space-y-2 border-b border-border px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {formatProposalStatus(proposal.status)}
          </span>
          {proposal.decisionId ? (
            <span className="font-mono text-[10px] text-muted-foreground">
              Decision {proposal.decisionId.slice(0, 8)}…
            </span>
          ) : null}
        </div>
        <dl className="space-y-1 text-xs text-muted-foreground">
          <div className="flex flex-wrap gap-x-1">
            <dt className="font-medium text-foreground/80">Created</dt>
            <dd>
              {formatDateTime(proposal.createdAt)} by {createdByLabel}
            </dd>
          </div>
          <div className="flex flex-wrap gap-x-1">
            <dt className="font-medium text-foreground/80">Updated</dt>
            <dd>{formatDateTime(proposal.updatedAt)}</dd>
          </div>
          <div className="flex flex-wrap gap-x-1">
            <dt className="font-medium text-foreground/80">Source</dt>
            <dd>{formatProposalStatus(proposal.source)}</dd>
          </div>
        </dl>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Details</h3>
        {proposal.body ? (
          <MarkdownBody className={cn("text-sm leading-relaxed", MARKDOWN_CLASS)}>{proposal.body}</MarkdownBody>
        ) : (
          <p className="text-sm text-muted-foreground">No additional details in the proposal body.</p>
        )}
      </div>

      {hasPrimaryActions || canDelete ? (
        <div className="shrink-0 border-t border-border p-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex flex-wrap gap-2">
              {["open", "in_approval"].includes(proposal.status) ? (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    className={actionButtonClass}
                    disabled={approveProposalPending || rejectProposalPending}
                    onClick={() => onApproveProposal(proposal.id)}
                  >
                    <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
                    Approve
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className={actionButtonClass}
                    disabled={approveProposalPending || rejectProposalPending}
                    onClick={() => onRejectProposal(proposal.id)}
                  >
                    <Ban className="mr-1 h-3.5 w-3.5" />
                    Reject
                  </Button>
                </>
              ) : null}
              {proposal.status === "approved" && proposal.decisionId ? (
                <Button
                  size="sm"
                  className={actionButtonClass}
                  disabled={assignToCeoPending}
                  onClick={() => onAssignToCeo(proposal.decisionId!)}
                >
                  <Briefcase className="mr-1 h-3.5 w-3.5" />
                  Assign to CEO
                </Button>
              ) : null}
            </div>
            {canDelete ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={cn("shrink-0 text-destructive hover:text-destructive", actionButtonClass)}
                disabled={deleteProposalPending}
                onClick={() => {
                  if (!window.confirm("Delete this proposal? This cannot be undone.")) return;
                  onDeleteProposal(proposal.id);
                }}
              >
                {deleteProposalPending ? "Deleting…" : "Delete"}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ConferenceRoomSideRail({
  presentParticipants,
  seatedAgents,
  canManageAdvisors,
  removeAdvisorPending,
  removingAdvisorId,
  onMentionAdvisor,
  onRemoveAdvisor,
  recommendations,
  selectedRecommendationMessageId,
  onSelectedRecommendationMessageIdChange,
  onAcceptRecommendation,
  onDismissRecommendation,
  recommendationBusy,
  streamingRecommendationEntry,
  proposals,
  proposalTitle,
  proposalBody,
  roomId,
  compact,
  proposalComposeOpen,
  onProposalComposeOpenChange,
  selectedProposalId,
  onSelectedProposalIdChange,
  roomTopic,
  standingIssue,
  standingIssueLoading,
  canRelinkStandingIssue,
  relinkStandingIssuePending,
  onRelinkStandingIssue,
  searchIssuesForRelink,
  brainstormMessages,
  conversationMode,
  messageAuthorLabel,
  inMotionIssues,
  inMotionLoading,
  liveIssueIds,
  onProposalTitleChange,
  onProposalBodyChange,
  onCreateProposal,
  createProposalPending,
  onApproveProposal,
  onRejectProposal,
  approveProposalPending,
  rejectProposalPending,
  onAssignToCeo,
  assignToCeoPending,
  onDeleteProposal,
  deleteProposalPending,
  userLabelMap,
  currentUserId,
  invite,
}: {
  presentParticipants: RoomPresenceParticipant[];
  seatedAgents: SeatedRoomAgent[];
  canManageAdvisors: boolean;
  removeAdvisorPending: boolean;
  removingAdvisorId: string | null;
  onMentionAdvisor: (name: string) => void;
  onRemoveAdvisor: (agentId: string) => void;
  recommendations: RoomRecommendationEntry[];
  selectedRecommendationMessageId: string | null;
  onSelectedRecommendationMessageIdChange: (messageId: string | null) => void;
  onAcceptRecommendation: (messageId: string) => void;
  onDismissRecommendation: (messageId: string) => void;
  recommendationBusy: boolean;
  streamingRecommendationEntry: RoomRecommendationEntry | null;
  proposals: ProposalWithDecision[];
  proposalTitle: string;
  proposalBody: string;
  roomId: string | null;
  compact?: boolean;
  proposalComposeOpen: boolean;
  onProposalComposeOpenChange: (open: boolean) => void;
  selectedProposalId: string | null;
  onSelectedProposalIdChange: (proposalId: string | null) => void;
  roomTopic: RoomTopicSummary;
  standingIssue: Issue | null;
  standingIssueLoading: boolean;
  canRelinkStandingIssue: boolean;
  relinkStandingIssuePending: boolean;
  onRelinkStandingIssue: (issueId: string) => void;
  searchIssuesForRelink: (query: string) => Promise<Issue[]>;
  brainstormMessages: RoomMessage[];
  conversationMode: string;
  messageAuthorLabel: (message: RoomMessage) => string;
  inMotionIssues: Issue[];
  inMotionLoading: boolean;
  liveIssueIds: Set<string>;
  onProposalTitleChange: (value: string) => void;
  onProposalBodyChange: (value: string) => void;
  onCreateProposal: () => void;
  createProposalPending: boolean;
  onApproveProposal: (proposalId: string) => void;
  onRejectProposal: (proposalId: string) => void;
  approveProposalPending: boolean;
  rejectProposalPending: boolean;
  onAssignToCeo: (decisionId: string) => void;
  assignToCeoPending: boolean;
  onDeleteProposal: (proposalId: string) => void;
  deleteProposalPending: boolean;
  userLabelMap: Map<string, string>;
  currentUserId: string | null;
  invite?: ConferenceRoomInviteMenuProps | null;
}) {
  const openProposalCount = proposals.filter((proposal) =>
    proposal.status === "open" || proposal.status === "in_approval",
  ).length;
  const pendingRecommendationCount = recommendations.filter(
    (entry) => entry.recommendation.status === "pending",
  ).length;
  const actionButtonClass = compact ? "min-h-11" : undefined;
  const actionLayoutClass = compact ? "flex flex-col gap-2 sm:flex-row sm:flex-wrap" : "flex flex-wrap gap-2";
  const composeInputClass = compact
    ? "h-11 w-full rounded-md border border-border bg-background px-3 text-sm"
    : "h-9 w-full rounded-md border border-border bg-background px-3 text-sm";
  const selectedProposal = selectedProposalId
    ? proposals.find((proposal) => proposal.id === selectedProposalId) ?? null
    : null;
  const selectedRecommendation =
    selectedRecommendationMessageId === STREAMING_RECOMMENDATION_MESSAGE_ID
      ? streamingRecommendationEntry
      : selectedRecommendationMessageId
        ? recommendations.find((entry) => entry.messageId === selectedRecommendationMessageId) ?? null
        : null;
  const recommendationList = streamingRecommendationEntry
    ? [
        streamingRecommendationEntry,
        ...recommendations.filter(
          (entry) => entry.messageId !== streamingRecommendationEntry.messageId,
        ),
      ]
    : recommendations;

  if (selectedRecommendation) {
    return (
      <ConferenceRoomRecommendationDetail
        entry={selectedRecommendation}
        compact={compact}
        actionButtonClass={actionButtonClass}
        busy={recommendationBusy}
        onBack={() => onSelectedRecommendationMessageIdChange(null)}
        onAccept={() => {
          if (selectedRecommendation.messageId === STREAMING_RECOMMENDATION_MESSAGE_ID) return;
          onAcceptRecommendation(selectedRecommendation.messageId);
        }}
        onDismiss={() => {
          if (selectedRecommendation.messageId === STREAMING_RECOMMENDATION_MESSAGE_ID) return;
          onDismissRecommendation(selectedRecommendation.messageId);
        }}
      />
    );
  }

  if (selectedProposal) {
    const createdByLabel =
      formatAssigneeUserLabel(selectedProposal.createdByUserId, currentUserId, userLabelMap) ??
      (selectedProposal.createdByUserId ? selectedProposal.createdByUserId.slice(0, 8) : "Unknown");

    return (
      <ConferenceRoomProposalDetail
        proposal={selectedProposal}
        compact={compact}
        actionButtonClass={actionButtonClass}
        approveProposalPending={approveProposalPending}
        rejectProposalPending={rejectProposalPending}
        assignToCeoPending={assignToCeoPending}
        deleteProposalPending={deleteProposalPending}
        createdByLabel={createdByLabel}
        onBack={() => onSelectedProposalIdChange(null)}
        onApproveProposal={onApproveProposal}
        onRejectProposal={onRejectProposal}
        onAssignToCeo={onAssignToCeo}
        onDeleteProposal={onDeleteProposal}
      />
    );
  }

  if (proposalComposeOpen) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-3">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="shrink-0"
            onClick={() => onProposalComposeOpenChange(false)}
            aria-label="Back to room details"
          >
            <ChevronLeft className="h-5 w-5" />
          </Button>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold">New proposal</h2>
            <p className="text-xs text-muted-foreground">Approve → decision → assign to CEO</p>
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
          <label className="space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Title</span>
            <input
              className={composeInputClass}
              placeholder="What are we deciding?"
              value={proposalTitle}
              onChange={(event) => onProposalTitleChange(event.target.value)}
              autoFocus
            />
          </label>
          <label className="flex min-h-0 flex-1 flex-col gap-1.5">
            <span className="shrink-0 text-xs font-medium text-muted-foreground">Details</span>
            <textarea
              className={cn(
                "min-h-0 w-full flex-1 resize-none rounded-md border border-border bg-background px-3 py-2 text-sm leading-relaxed",
                compact ? "min-h-[200px]" : "min-h-[240px]",
              )}
              placeholder="Proposal body (markdown)"
              value={proposalBody}
              onChange={(event) => onProposalBodyChange(event.target.value)}
            />
          </label>
          <div className="flex shrink-0 flex-col gap-2 sm:flex-row">
            <Button
              type="button"
              variant="outline"
              className={cn("flex-1", actionButtonClass)}
              onClick={() => onProposalComposeOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              className={cn("flex-1", actionButtonClass)}
              disabled={!proposalTitle.trim() || createProposalPending || !roomId}
              onClick={onCreateProposal}
            >
              {createProposalPending ? "Creating…" : "Create proposal"}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ConferenceRoomInThisRoomSection
        presentParticipants={presentParticipants}
        seatedAgents={seatedAgents}
        compact={compact}
        canManageAdvisors={canManageAdvisors}
        removeAdvisorPending={removeAdvisorPending}
        removingAdvisorId={removingAdvisorId}
        invite={invite}
        onMentionAdvisor={onMentionAdvisor}
        onRemoveAdvisor={onRemoveAdvisor}
      />

      <ConferenceRoomStandingFocusCard
        standingIssue={standingIssue}
        standingIssueLoading={standingIssueLoading}
        topic={roomTopic}
        canRelink={canRelinkStandingIssue}
        relinkPending={relinkStandingIssuePending}
        onRelink={onRelinkStandingIssue}
        searchIssues={searchIssuesForRelink}
      />

      <ConferenceRoomBrainstormSessionPanel
        messages={brainstormMessages}
        conversationMode={conversationMode}
        authorLabel={messageAuthorLabel}
      />

      <section className="flex min-h-0 flex-1 flex-col border-b border-border">
        <div className="flex shrink-0 items-start justify-between gap-2 px-4 py-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">
              Proposals
              {openProposalCount > 0 || pendingRecommendationCount > 0 ? (
                <span className="ml-1.5 font-normal text-muted-foreground">
                  (
                  {[
                    openProposalCount > 0 ? `${openProposalCount} open` : null,
                    pendingRecommendationCount > 0 ? `${pendingRecommendationCount} AI pending` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  )
                </span>
              ) : null}
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              AI recommendations and formal governance decisions for this room.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={cn("shrink-0", actionButtonClass)}
            disabled={!roomId}
            onClick={() => {
              onSelectedRecommendationMessageIdChange(null);
              onSelectedProposalIdChange(null);
              onProposalComposeOpenChange(true);
            }}
          >
            New proposal
          </Button>
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-4">
          {recommendationList.length === 0 && proposals.length === 0 ? (
            <p className="text-xs text-muted-foreground">No proposals or recommendations yet.</p>
          ) : (
            <>
              {recommendationList.map((entry) => (
                <ConferenceRoomRecommendationListCard
                  key={entry.messageId}
                  entry={entry}
                  compact={compact}
                  onOpen={(messageId) => {
                    onProposalComposeOpenChange(false);
                    onSelectedProposalIdChange(null);
                    onSelectedRecommendationMessageIdChange(messageId);
                  }}
                />
              ))}
              {proposals.map((proposal) => (
                <ConferenceRoomProposalCard
                  key={proposal.id}
                  proposal={proposal}
                  compact={compact}
                  onOpen={(proposalId) => {
                    onProposalComposeOpenChange(false);
                    onSelectedRecommendationMessageIdChange(null);
                    onSelectedProposalIdChange(proposalId);
                  }}
                />
              ))}
            </>
          )}
        </div>
      </section>

      <ConferenceRoomInMotionList
        issues={inMotionIssues}
        loading={inMotionLoading}
        liveIssueIds={liveIssueIds}
        compact={compact}
      />
    </div>
  );
}

function CeoTypingDots() {
  return (
    <span className="typing-dots" aria-label="CEO is responding">
      <span />
      <span />
      <span />
    </span>
  );
}

function ceoReplyForUserMessage(messages: RoomMessage[], userMessageId: string | null): RoomMessage | null {
  if (!userMessageId) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.authorType !== "agent") continue;
    const inReplyTo = (message.metadata as { inReplyToRoomMessageId?: string } | null)?.inReplyToRoomMessageId;
    if (inReplyTo === userMessageId) return message;
  }
  return null;
}

async function consumeFacilitatorStream(
  roomId: string,
  payload: { body?: string; endBrainstorm?: boolean; retryUserMessageId?: string },
  handlers: {
    onStart?: (userMessageId: string) => void;
    onChunk?: (accumulated: string) => void;
  } = {},
): Promise<{ accumulated: string; userMessageId: string | null }> {
  const controller = new AbortController();
  const fetchTimeout = setTimeout(() => controller.abort(), 130_000);
  const res = await fetch(`/api/conference-rooms/${encodeURIComponent(roomId)}/facilitator/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(payload),
    signal: controller.signal,
  });
  clearTimeout(fetchTimeout);

  if (!res.ok || !res.body) {
    let message = "Conference Room stream not available";
    try {
      const errorPayload = (await res.json()) as { error?: string };
      if (errorPayload.error) message = errorPayload.error;
    } catch {
      // ignore
    }
    throw new Error(message);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let accumulated = "";
  let userMessageId: string | null = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const event = JSON.parse(line.slice(6)) as {
        type?: string;
        text?: string;
        message?: string;
        userMessageId?: string;
      };
      if (event.type === "start" && event.userMessageId) {
        userMessageId = event.userMessageId;
        handlers.onStart?.(event.userMessageId);
      } else if (event.type === "chunk" && event.text) {
        accumulated += event.text;
        handlers.onChunk?.(accumulated);
      } else if (event.type === "error") {
        throw new Error(event.message || "CEO could not respond");
      }
    }
  }

  return { accumulated, userMessageId };
}

export function ConferenceRoomMultiplayer() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs, setMobileToolbar } = useBreadcrumbs();
  const { isMobile } = useSidebar();
  const { canOpenMobileSidebar } = useMobileAdminNavigation();
  const [compactLayout, setCompactLayout] = useState(
    () => typeof window !== "undefined" && window.innerWidth <= COMPACT_ROOM_LAYOUT_MAX_WIDTH,
  );
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [input, setInput] = useState("");
  const [mobileSideOpen, setMobileSideOpen] = useState(false);
  const [proposalTitle, setProposalTitle] = useState("");
  const [proposalBody, setProposalBody] = useState("");
  const [proposalComposeOpen, setProposalComposeOpen] = useState(false);
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null);
  const [selectedRecommendationMessageId, setSelectedRecommendationMessageId] = useState<string | null>(
    null,
  );
  const [advisorStreaming, setAdvisorStreaming] = useState<
    Record<string, { text: string; name: string; inReplyToRoomMessageId: string }>
  >({});
  const [errorText, setErrorText] = useState("");
  const [statusText, setStatusText] = useState("");
  const [streamingText, setStreamingText] = useState("");
  const [sending, setSending] = useState(false);
  const [inFlightUserMessageId, setInFlightUserMessageId] = useState<string | null>(null);
  const [streamRetryMessageId, setStreamRetryMessageId] = useState<string | null>(null);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [presentParticipants, setPresentParticipants] = useState<RoomPresenceParticipant[]>([]);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesScrollRef = useRef<HTMLDivElement>(null);
  const composerAreaRef = useRef<HTMLDivElement>(null);
  const hasRestoredScrollRef = useRef(false);
  const wasNearBottomRef = useRef(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const liveSourceRef = useRef<EventSource | null>(null);
  const lastStreamUserMessageIdRef = useRef<string | null>(null);

  const scrollToLatest = useCallback((behavior: ScrollBehavior = "smooth") => {
    messagesEndRef.current?.scrollIntoView({ behavior, block: "end" });
    wasNearBottomRef.current = true;
    setShowJumpToLatest(false);
  }, []);

  const updateJumpVisibility = useCallback(() => {
    const end = messagesEndRef.current;
    const composer = composerAreaRef.current;
    if (!end || !composer) {
      setShowJumpToLatest(false);
      return;
    }

    const endRect = end.getBoundingClientRect();
    const composerRect = composer.getBoundingClientRect();
    const near = endRect.bottom <= composerRect.top + 48;
    wasNearBottomRef.current = near;
    setShowJumpToLatest(!near);
  }, []);

  useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${COMPACT_ROOM_LAYOUT_MAX_WIDTH}px)`);
    const update = () => setCompactLayout(mql.matches);
    update();
    mql.addEventListener("change", update);
    return () => mql.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    setBreadcrumbs([{ label: "Conference Room" }]);
  }, [setBreadcrumbs]);

  const roomsQuery = useQuery({
    queryKey: ["conference-rooms", selectedCompanyId],
    queryFn: () => conferenceRoomsApi.list(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });

  const roomId = roomsQuery.data?.[0]?.id ?? null;
  const roomReady = Boolean(roomId);

  const roomQuery = useQuery({
    queryKey: ["conference-room", roomId],
    queryFn: () => conferenceRoomsApi.get(roomId!),
    enabled: roomReady,
  });

  const standingIssueId = roomQuery.data?.standingIssueId ?? null;
  const conversationMode = roomQuery.data?.conversationMode ?? "discussion";
  const modeObjective = roomQuery.data?.modeObjective ?? null;
  const modeStartedAt = roomQuery.data?.modeStartedAt ?? null;
  const modeExpiresAt = roomQuery.data?.modeExpiresAt ?? null;
  const isBrainstorm = conversationMode === "brainstorm";

  const inMotionIssuesQuery = useQuery({
    queryKey:
      selectedCompanyId && standingIssueId
        ? queryKeys.issues.listByParent(selectedCompanyId, standingIssueId)
        : ["conference-room", "in-motion", "disabled"],
    queryFn: () =>
      issuesApi.list(selectedCompanyId!, {
        parentId: standingIssueId!,
        limit: 8,
        sortField: "updated",
        sortDir: "desc",
      }),
    enabled: Boolean(selectedCompanyId && standingIssueId),
  });

  const standingIssueQuery = useQuery({
    queryKey: ["conference-room-standing-issue", standingIssueId],
    queryFn: () => issuesApi.get(standingIssueId!),
    enabled: Boolean(standingIssueId),
  });

  const liveRunsQuery = useQuery({
    queryKey: queryKeys.liveRuns(selectedCompanyId!),
    queryFn: () => heartbeatsApi.liveRunsForCompany(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
    refetchInterval: 5000,
  });

  // Resolve room membership (getRoom) before loading history so the first
  // messages fetch does not race ahead of host auto-enrollment.
  const roomAccessReady = roomReady && roomQuery.isSuccess;

  const messagesQuery = useQuery({
    queryKey: ["conference-room-messages", roomId],
    queryFn: () => conferenceRoomsApi.listMessages(roomId!),
    enabled: roomAccessReady,
  });

  const proposalsQuery = useQuery({
    queryKey: ["conference-room-proposals", roomId],
    queryFn: () => conferenceRoomsApi.listProposals(roomId!) as Promise<ProposalWithDecision[]>,
    enabled: roomAccessReady,
  });

  const directoryQuery = useQuery({
    queryKey: ["company-user-directory", selectedCompanyId],
    queryFn: () => accessApi.listUserDirectory(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });

  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });

  const seatedAdvisorsQuery = useQuery({
    queryKey: ["conference-room-advisors", roomId],
    queryFn: () => conferenceRoomsApi.listAdvisors(roomId!),
    enabled: roomAccessReady,
  });

  const sessionQuery = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    retry: false,
  });
  const currentUserId = sessionQuery.data?.user?.id ?? sessionQuery.data?.session?.userId ?? null;

  const membersAccessQuery = useQuery({
    queryKey: ["company-members-access", selectedCompanyId],
    queryFn: () => accessApi.listMembers(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });
  const canInviteConsultant = membersAccessQuery.data?.access.canInviteUsers === true;
  const canManageAdvisors = membersAccessQuery.data?.access.canManageMembers === true;
  const [removingAdvisorId, setRemovingAdvisorId] = useState<string | null>(null);

  const invalidateRoom = useCallback(async () => {
    if (!roomId) return;
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["conference-room", roomId], refetchType: "active" }),
      queryClient.invalidateQueries({ queryKey: ["conference-room-messages", roomId], refetchType: "active" }),
      queryClient.invalidateQueries({ queryKey: ["conference-room-proposals", roomId], refetchType: "active" }),
      queryClient.invalidateQueries({ queryKey: ["conference-room-advisors", roomId], refetchType: "active" }),
    ]);
  }, [queryClient, roomId]);

  const streamAdvisorReply = useCallback(
    async (input: { agentId: string; agentName: string; inReplyToRoomMessageId: string }) => {
      if (!roomId) return;
      setAdvisorStreaming((current) => ({
        ...current,
        [input.agentId]: {
          text: "",
          name: input.agentName,
          inReplyToRoomMessageId: input.inReplyToRoomMessageId,
        },
      }));

      const controller = new AbortController();
      const fetchTimeout = setTimeout(() => controller.abort(), 130_000);
      try {
        const res = await fetch(
          `/api/conference-rooms/${encodeURIComponent(roomId)}/advisors/${encodeURIComponent(input.agentId)}/stream`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ inReplyToRoomMessageId: input.inReplyToRoomMessageId }),
            signal: controller.signal,
          },
        );
        clearTimeout(fetchTimeout);

        if (!res.ok || !res.body) {
          let message = "Advisor stream not available";
          try {
            const payload = (await res.json()) as { error?: string };
            if (payload.error) message = payload.error;
          } catch {
            // ignore
          }
          throw new Error(message);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let accumulated = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            const event = JSON.parse(line.slice(6)) as {
              type?: string;
              text?: string;
              message?: string;
            };
            if (event.type === "chunk" && event.text) {
              accumulated += event.text;
              setAdvisorStreaming((current) => {
                const prior = current[input.agentId];
                if (!prior) return current;
                return {
                  ...current,
                  [input.agentId]: { ...prior, text: accumulated },
                };
              });
            } else if (event.type === "error") {
              throw new Error(event.message || "Advisor could not respond");
            }
          }
        }
      } finally {
        clearTimeout(fetchTimeout);
        setAdvisorStreaming((current) => {
          const next = { ...current };
          delete next[input.agentId];
          return next;
        });
        await invalidateRoom();
      }
    },
    [invalidateRoom, roomId],
  );

  const upsertLiveMessage = useCallback(
    (message: RoomMessage) => {
      if (!roomId || !message.id) return;
      queryClient.setQueryData<RoomMessage[]>(["conference-room-messages", roomId], (current) => {
        const rows = current ?? [];
        if (rows.some((row) => row.id === message.id)) return rows;
        return [...rows, message].sort((left, right) =>
          left.createdAt.localeCompare(right.createdAt),
        );
      });
    },
    [queryClient, roomId],
  );

  useEffect(() => {
    if (!roomId) return;
    liveSourceRef.current?.close();
    setPresentParticipants([]);
    const source = new EventSource(conferenceRoomsApi.liveUrl(roomId), { withCredentials: true });
    liveSourceRef.current = source;

    const onEvent = () => {
      void invalidateRoom();
    };
    const onMessageCreated = (event: Event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as {
          payload?: { message?: RoomMessage };
        };
        const message = data.payload?.message;
        if (message) upsertLiveMessage(message);
      } catch {
        // ignore malformed live payloads
      }
      void invalidateRoom();
    };
    for (const type of [
      "member.joined",
      "member.left",
      "proposal.updated",
      "decision.recorded",
      "timeline.appended",
      "room.mode_changed",
    ]) {
      source.addEventListener(type, onEvent);
    }
    source.addEventListener("message.created", onMessageCreated);

    source.addEventListener("ready", (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as {
          presence?: RoomPresenceParticipant[];
        };
        setPresentParticipants(Array.isArray(data.presence) ? data.presence : []);
      } catch {
        setPresentParticipants([]);
      }
      // Hydrate history once the live channel is up (covers missed initial fetch).
      void invalidateRoom();
    });

    source.addEventListener("presence.joined", (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as {
          payload?: { participant?: RoomPresenceParticipant };
        };
        const participant = data.payload?.participant;
        if (!participant?.userId) return;
        setPresentParticipants((current) => {
          if (current.some((item) => item.userId === participant.userId)) return current;
          return [...current, participant].sort((a, b) => a.joinedAt.localeCompare(b.joinedAt));
        });
      } catch {
        // ignore malformed presence events
      }
    });

    source.addEventListener("presence.left", (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as {
          payload?: { userId?: string };
        };
        const userId = data.payload?.userId;
        if (!userId) return;
        setPresentParticipants((current) => current.filter((item) => item.userId !== userId));
      } catch {
        // ignore malformed presence events
      }
    });

    return () => {
      source.close();
      liveSourceRef.current = null;
      setPresentParticipants([]);
    };
  }, [roomId, invalidateRoom, upsertLiveMessage]);

  const postMessage = useMutation({
    mutationFn: async (body: string) => {
      if (!roomId) throw new Error("Conference Room is not ready");

      const advisors = await conferenceRoomsApi.listAdvisors(roomId);
      const mentionTargets = resolveSeatedAdvisorMentions(
        body,
        advisors.map((advisor) => ({ agentId: advisor.agentId, name: advisor.name })),
      );

      // @mentioned seated advisors get the fast stream lane — CEO should not answer for them.
      if (mentionTargets.length > 0) {
        const userMessage = await conferenceRoomsApi.postMessage(roomId, { body });
        return {
          accumulated: "",
          userMessageId: userMessage.id,
          body,
          deferredToAdvisors: true as const,
        };
      }

      setSending(true);
      const streamResult = await consumeFacilitatorStream(
        roomId,
        { body },
        {
          onStart: (userMessageId) => {
            lastStreamUserMessageIdRef.current = userMessageId;
            setInFlightUserMessageId(userMessageId);
          },
          onChunk: (accumulated) => setStreamingText(accumulated),
        },
      );

      setStreamingText("");
      setSending(false);
      setInFlightUserMessageId(null);
      return {
        accumulated: streamResult.accumulated,
        userMessageId: streamResult.userMessageId,
        body,
        deferredToAdvisors: false as const,
      };
    },
    onMutate: (body) => {
      setSending(true);
      setStreamingText("");
      setInFlightUserMessageId(null);
      setErrorText("");
      setInput("");
      return { previousInput: body };
    },
    onSuccess: async (result, body) => {
      setSending(false);
      setStreamingText("");
      setInFlightUserMessageId(null);
      setStreamRetryMessageId(null);
      lastStreamUserMessageIdRef.current = null;
      setErrorText("");
      await invalidateRoom();

      const triggerMessageId = result.userMessageId;
      if (!triggerMessageId || !roomId) return;

      const advisors = await queryClient.fetchQuery({
        queryKey: ["conference-room-advisors", roomId],
        queryFn: () => conferenceRoomsApi.listAdvisors(roomId),
      });
      const mentionTargets = resolveSeatedAdvisorMentions(
        body,
        advisors.map((advisor) => ({ agentId: advisor.agentId, name: advisor.name })),
      );
      if (mentionTargets.length === 0) return;

      const limitedTargets = mentionTargets.slice(0, MAX_CONCURRENT_ADVISOR_STREAMS_PER_ROOM);
      if (mentionTargets.length > limitedTargets.length) {
        setStatusText(
          `Only ${MAX_CONCURRENT_ADVISOR_STREAMS_PER_ROOM} advisor streams run at once — ask remaining advisors separately`,
        );
      }

      await Promise.all(
        limitedTargets.map(async (agentId) => {
          const advisor = advisors.find((row) => row.agentId === agentId);
          if (!advisor) return;
          try {
            await streamAdvisorReply({
              agentId,
              agentName: advisor.name,
              inReplyToRoomMessageId: triggerMessageId,
            });
          } catch (err) {
            setErrorText(err instanceof Error ? err.message : "Advisor stream failed");
          }
        }),
      );
    },
    onError: (err: Error, _body, context) => {
      setSending(false);
      setStreamingText("");
      setInFlightUserMessageId(null);
      setStatusText("");
      setErrorText(err.message);
      if (lastStreamUserMessageIdRef.current) {
        setStreamRetryMessageId(lastStreamUserMessageIdRef.current);
      }
      if (typeof context?.previousInput === "string") {
        setInput(context.previousInput);
      }
    },
  });

  const retryFacilitatorStream = useCallback(
    async (userMessageId: string) => {
      if (!roomId || sending) return;
      setSending(true);
      setStreamingText("");
      setErrorText("");
      setInFlightUserMessageId(userMessageId);
      try {
        await consumeFacilitatorStream(
          roomId,
          { retryUserMessageId: userMessageId },
          {
            onStart: (id) => {
              lastStreamUserMessageIdRef.current = id;
              setInFlightUserMessageId(id);
            },
            onChunk: (accumulated) => setStreamingText(accumulated),
          },
        );
        setStreamRetryMessageId(null);
        lastStreamUserMessageIdRef.current = null;
        await invalidateRoom();
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : "CEO could not respond");
        setStreamRetryMessageId(userMessageId);
      } finally {
        setSending(false);
        setStreamingText("");
        setInFlightUserMessageId(null);
      }
    },
    [roomId, sending, invalidateRoom],
  );

  const updateRoomMode = useMutation({
    mutationFn: (input: {
      conversationMode?: V1ConversationMode;
      modeObjective?: string | null;
      extendBrainstormSession?: boolean;
    }) => conferenceRoomsApi.updateMode(roomId!, input),
    onSuccess: async (_data, variables) => {
      await invalidateRoom();
      if (variables.extendBrainstormSession) {
        pushToast({ title: "Brainstorm extended", body: "+15 minutes added.", tone: "success" });
      }
    },
    onError: (err: Error) => {
      setErrorText(err.message);
      pushToast({ title: "Could not update room mode", body: err.message, tone: "error" });
    },
  });

  const relinkStandingIssue = useMutation({
    mutationFn: (issueId: string) => conferenceRoomsApi.update(roomId!, { standingIssueId: issueId }),
    onSuccess: async () => {
      await invalidateRoom();
      await queryClient.invalidateQueries({
        queryKey: ["conference-room-standing-issue"],
      });
      pushToast({ title: "Room focus updated", tone: "success" });
    },
    onError: (err: Error) => {
      pushToast({ title: "Could not relink room focus", body: err.message, tone: "error" });
    },
  });

  const endBrainstorm = useMutation({
    mutationFn: async () => {
      if (!roomId) throw new Error("Conference Room is not ready");
      setSending(true);
      const streamResult = await consumeFacilitatorStream(
        roomId,
        { endBrainstorm: true },
        {
          onStart: (userMessageId) => setInFlightUserMessageId(userMessageId),
          onChunk: (accumulated) => setStreamingText(accumulated),
        },
      );
      setStreamingText("");
      setSending(false);
      setInFlightUserMessageId(null);
      return streamResult;
    },
    onMutate: () => {
      setSending(true);
      setStreamingText("");
      setInFlightUserMessageId(null);
      setErrorText("");
    },
    onSuccess: async (result) => {
      setSending(false);
      setStreamingText("");
      setInFlightUserMessageId(null);
      await invalidateRoom();
      if (!result.accumulated.trim()) {
        pushToast({
          title: "Brainstorm ended",
          body: "No ideas were captured in this session.",
          tone: "success",
        });
      } else {
        pushToast({ title: "Brainstorm ended", tone: "success" });
      }
    },
    onError: (err: Error) => {
      setSending(false);
      setStreamingText("");
      setInFlightUserMessageId(null);
      setErrorText(err.message);
    },
  });

  const modeBusy = updateRoomMode.isPending || endBrainstorm.isPending || sending || postMessage.isPending;

  const inviteMember = useMutation({
    mutationFn: (userId: string) => conferenceRoomsApi.inviteMember(roomId!, { userId }),
    onSuccess: async () => {
      setStatusText("Member invited");
      setErrorText("");
      await invalidateRoom();
    },
    onError: (err: Error) => setErrorText(err.message),
  });

  const inviteAdvisor = useMutation({
    mutationFn: (agentId: string) => conferenceRoomsApi.inviteAdvisor(roomId!, { agentId }),
    onSuccess: async () => {
      setStatusText("Advisor invited");
      setErrorText("");
      await invalidateRoom();
    },
    onError: (err: Error) => setErrorText(err.message),
  });

  const removeAdvisor = useMutation({
    mutationFn: (agentId: string) => conferenceRoomsApi.removeAdvisor(roomId!, agentId),
    onMutate: (agentId) => {
      setRemovingAdvisorId(agentId);
    },
    onSuccess: async () => {
      setStatusText("Advisor removed from room");
      setErrorText("");
      await invalidateRoom();
    },
    onError: (err: Error) => setErrorText(err.message),
    onSettled: () => {
      setRemovingAdvisorId(null);
    },
  });

  const mentionAdvisorInComposer = useCallback((name: string) => {
    const token = `@${name.trim()} `;
    setInput((current) => (current.trim() ? `${current.trimEnd()} ${token}` : token));
  }, []);

  const createConsultantInvite = useMutation({
    mutationFn: () => accessApi.createConsultantInvite(selectedCompanyId!),
    onSuccess: async (invite) => {
      try {
        await copyTextToClipboard(invite.inviteUrl);
        pushToast({
          title: "Consultant invite created",
          body: "Invite link copied to clipboard.",
          tone: "success",
        });
      } catch {
        pushToast({
          title: "Consultant invite created",
          body: "Copy the invite link below.",
          tone: "success",
        });
      }
    },
    onError: (err: Error) => setErrorText(err.message),
  });

  const createProposal = useMutation({
    mutationFn: () =>
      conferenceRoomsApi.createProposal(roomId!, {
        title: proposalTitle,
        body: proposalBody,
      }),
    onSuccess: async () => {
      setProposalTitle("");
      setProposalBody("");
      setProposalComposeOpen(false);
      setStatusText("Proposal created");
      setErrorText("");
      await invalidateRoom();
    },
    onError: (err: Error) => setErrorText(err.message),
  });

  const approveProposal = useMutation({
    mutationFn: (proposalId: string) =>
      conferenceRoomsApi.submitApproval(proposalId, { value: "approved" }),
    onSuccess: async (result) => {
      setStatusText(
        result.decision
          ? `Decision recorded (${result.decision.id.slice(0, 8)}…)`
          : "Proposal approved",
      );
      setErrorText("");
      await invalidateRoom();
    },
    onError: (err: Error) => setErrorText(err.message),
  });

  const rejectProposal = useMutation({
    mutationFn: (proposalId: string) => conferenceRoomsApi.rejectProposal(proposalId),
    onSuccess: async () => {
      setStatusText("Proposal rejected");
      setErrorText("");
      await invalidateRoom();
    },
    onError: (err: Error) => setErrorText(err.message),
  });

  const deleteProposal = useMutation({
    mutationFn: (proposalId: string) => conferenceRoomsApi.deleteProposal(proposalId),
    onSuccess: async () => {
      setSelectedProposalId(null);
      setStatusText("Proposal deleted");
      setErrorText("");
      await invalidateRoom();
    },
    onError: (err: Error) => setErrorText(err.message),
  });

  const assignToCeo = useMutation({
    mutationFn: (decisionId: string) => conferenceRoomsApi.assignToCeo(decisionId),
    onSuccess: async (result) => {
      setStatusText(
        `Assigned to CEO as ${result.issue.identifier ?? result.issue.id.slice(0, 8)}`,
      );
      setErrorText("");
      await invalidateRoom();
    },
    onError: (err: Error) => setErrorText(err.message),
  });

  const acceptRecommendation = useMutation({
    mutationFn: (messageId: string) =>
      conferenceRoomsApi.acceptRecommendation(roomId!, messageId),
    onSuccess: async (result) => {
      setStatusText(
        `Accepted → ${result.issue.identifier ?? result.issue.id.slice(0, 8)} (agent waking)`,
      );
      setErrorText("");
      await invalidateRoom();
    },
    onError: (err: Error) => setErrorText(err.message),
  });

  const dismissRecommendation = useMutation({
    mutationFn: (messageId: string) =>
      conferenceRoomsApi.dismissRecommendation(roomId!, messageId),
    onSuccess: async () => {
      setStatusText("Recommendation dismissed");
      setErrorText("");
      await invalidateRoom();
    },
    onError: (err: Error) => setErrorText(err.message),
  });

  const recommendationBusy =
    acceptRecommendation.isPending || dismissRecommendation.isPending;

  const messages: RoomMessage[] = messagesQuery.data ?? [];
  const proposals: ProposalWithDecision[] = proposalsQuery.data ?? [];

  const roomTopic = useMemo(
    () => deriveRoomTopicSummary(messages, proposals),
    [messages, proposals],
  );

  const inMotionIssues = useMemo(() => {
    const terminal = new Set(["done", "cancelled"]);
    return (inMotionIssuesQuery.data ?? []).filter((issue) => !terminal.has(issue.status));
  }, [inMotionIssuesQuery.data]);

  const liveIssueIds = useMemo(() => {
    const ids = new Set<string>();
    for (const run of liveRunsQuery.data ?? []) {
      if (run.issueId) ids.add(run.issueId);
    }
    return ids;
  }, [liveRunsQuery.data]);

  useEffect(() => {
    if (!messagesScrollRef.current || hasRestoredScrollRef.current) return;
    if (messagesQuery.isPending) return;
    scrollToLatest("auto");
    hasRestoredScrollRef.current = true;
  }, [messagesQuery.isPending, scrollToLatest]);

  useEffect(() => {
    if (!hasRestoredScrollRef.current) return;
    if (sending && inFlightUserMessageId) {
      scrollToLatest("smooth");
      return;
    }
    if (wasNearBottomRef.current) {
      scrollToLatest("smooth");
    } else {
      setShowJumpToLatest(true);
    }
  }, [
    messages.length,
    streamingText,
    sending,
    inFlightUserMessageId,
    Object.keys(advisorStreaming).length,
    scrollToLatest,
  ]);

  useEffect(() => {
    const container = messagesScrollRef.current;
    updateJumpVisibility();
    container?.addEventListener("scroll", updateJumpVisibility, { passive: true });
    window.addEventListener("scroll", updateJumpVisibility, { passive: true });
    window.addEventListener("resize", updateJumpVisibility);
    return () => {
      container?.removeEventListener("scroll", updateJumpVisibility);
      window.removeEventListener("scroll", updateJumpVisibility);
      window.removeEventListener("resize", updateJumpVisibility);
    };
  }, [messages.length, messagesQuery.isPending, updateJumpVisibility]);

  useEffect(() => {
    const id = requestAnimationFrame(updateJumpVisibility);
    return () => cancelAnimationFrame(id);
  }, [messages.length, streamingText, sending, updateJumpVisibility]);

  useEffect(() => {
    const composer = composerAreaRef.current;
    if (!composer) return;
    const observer = new ResizeObserver(updateJumpVisibility);
    observer.observe(composer);
    return () => observer.disconnect();
  }, [updateJumpVisibility]);

  const members = roomQuery.data?.members ?? [];
  const consultantAccessLabel = useMemo(() => {
    if (!currentUserId) return null;
    const selfMembership = members.find((member) => member.userId === currentUserId);
    return formatConsultantRoomAccessRemaining(selfMembership?.expiresAt ?? null);
  }, [members, currentUserId]);
  const participants = roomQuery.data?.participants ?? [];
  const seatedAdvisors = seatedAdvisorsQuery.data ?? [];
  const companyAgents = agentsQuery.data ?? [];
  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of companyAgents) map.set(agent.id, agent.name);
    for (const advisor of seatedAdvisors) map.set(advisor.agentId, advisor.name);
    return map;
  }, [companyAgents, seatedAdvisors]);
  const agentIconById = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const agent of companyAgents) map.set(agent.id, agent.icon ?? null);
    return map;
  }, [companyAgents]);
  const facilitatorAgentId = useMemo(
    () =>
      participants.find((row) => row.role === "facilitator" && row.agentId)?.agentId ?? null,
    [participants],
  );
  const facilitatorAgentIcon = facilitatorAgentId
    ? agentIconById.get(facilitatorAgentId) ?? null
    : null;
  const seatedRoomAgents = useMemo(() => {
    const agents: SeatedRoomAgent[] = [];
    if (facilitatorAgentId) {
      const facilitator = companyAgents.find((agent) => agent.id === facilitatorAgentId);
      agents.push({
        agentId: facilitatorAgentId,
        name: facilitator?.name ?? agentNameById.get(facilitatorAgentId) ?? "CEO",
        title: facilitator?.title ?? null,
        role: facilitator?.role ?? "ceo",
        icon: facilitatorAgentIcon,
        kind: "facilitator",
      });
    }
    for (const advisor of seatedAdvisors) {
      agents.push({
        agentId: advisor.agentId,
        name: advisor.name,
        title: advisor.title,
        role: advisor.role,
        icon: agentIconById.get(advisor.agentId) ?? null,
        kind: "advisor",
      });
    }
    return agents;
  }, [
    facilitatorAgentId,
    facilitatorAgentIcon,
    companyAgents,
    agentNameById,
    seatedAdvisors,
    agentIconById,
  ]);
  const roomTitle = roomQuery.data?.title ?? "Conference Room";
  const roomSubtitle = useMemo(() => {
    const parts = [`${members.length} member${members.length === 1 ? "" : "s"}`];
    if (presentParticipants.length > 0) {
      parts.push(`${presentParticipants.length} here`);
    }
    return parts.join(" · ");
  }, [members.length, presentParticipants.length]);

  const pendingRecommendationCount = useMemo(
    () =>
      (messagesQuery.data ?? []).reduce((count, message) => {
        const recommendation = readRoomRecommendation(message.metadata);
        return recommendation?.status === "pending" ? count + 1 : count;
      }, 0),
    [messagesQuery.data],
  );

  const searchIssuesForRelink = useCallback(
    async (query: string) => {
      if (!selectedCompanyId) return [];
      return issuesApi.list(selectedCompanyId, {
        q: query,
        limit: 15,
        sortField: "updated",
        sortDir: "desc",
      });
    },
    [selectedCompanyId],
  );

  useEffect(() => {
    if (!compactLayout) {
      setMobileToolbar(null);
      return;
    }
    setMobileToolbar(
      <ConferenceRoomMobileToolbar
        title={roomTitle}
        subtitle={roomSubtitle}
        roomDetailsOpen={mobileSideOpen}
        onRoomDetailsOpenChange={setMobileSideOpen}
        showAdminChrome={canOpenMobileSidebar}
        pendingBadgeCount={pendingRecommendationCount}
      />,
    );
    return () => setMobileToolbar(null);
  }, [
    compactLayout,
    roomTitle,
    roomSubtitle,
    mobileSideOpen,
    canOpenMobileSidebar,
    pendingRecommendationCount,
    setMobileToolbar,
  ]);

  useEffect(() => {
    if (!canOpenMobileSidebar && mobileSideOpen) {
      setMobileSideOpen(false);
    }
  }, [canOpenMobileSidebar, mobileSideOpen]);

  const agentIconForMessage = useCallback(
    (message: RoomMessage) => {
      if (message.authorType !== "agent" || !message.authorAgentId) return null;
      const participant = participants.find((row) => row.agentId === message.authorAgentId);
      if (participant?.role === "facilitator") return facilitatorAgentIcon;
      return agentIconById.get(message.authorAgentId) ?? null;
    },
    [participants, facilitatorAgentIcon, agentIconById],
  );

  const directoryUsers = directoryQuery.data?.users ?? [];
  const sessionUser = sessionQuery.data?.user;
  const userLabelMap = useMemo(() => {
    const labels = buildCompanyUserLabelMap(directoryUsers);
    if (currentUserId) {
      const selfLabel = sessionUser?.name?.trim() || sessionUser?.email?.trim();
      if (selfLabel) labels.set(currentUserId, selfLabel);
    }
    return labels;
  }, [directoryUsers, currentUserId, sessionUser]);

  const currentUserDisplayName = useMemo(() => {
    if (!currentUserId) return "You";
    return (
      userLabelMap.get(currentUserId) ??
      sessionUser?.name?.trim() ??
      sessionUser?.email?.trim() ??
      "You"
    );
  }, [currentUserId, userLabelMap, sessionUser]);

  const authorLabelForMessage = useCallback(
    (message: RoomMessage) => {
      if (message.authorType === "agent" && message.authorAgentId) {
        const participant = participants.find((row) => row.agentId === message.authorAgentId);
        if (participant?.role === "facilitator") return "CEO";
        return agentNameById.get(message.authorAgentId) ?? "Agent";
      }
      return (
        formatAssigneeUserLabel(message.authorUserId, currentUserId, userLabelMap) ??
        message.authorType
      );
    },
    [participants, currentUserId, userLabelMap, agentNameById],
  );

  const mentionOptions = useMemo((): ConferenceRoomMentionOption[] => {
    const options: ConferenceRoomMentionOption[] = [];
    if (facilitatorAgentId) {
      const ceoName = agentNameById.get(facilitatorAgentId) ?? "CEO";
      options.push({
        id: `agent:ceo:${facilitatorAgentId}`,
        label: "@CEO",
        description: ceoName,
        insertText: "@CEO ",
        searchTerms: ["ceo", ceoName.toLowerCase()],
      });
    }
    for (const advisor of seatedAdvisors) {
      const handle = advisor.name.replace(/\s+/g, "");
      const label = `@${handle}`;
      options.push({
        id: `agent:advisor:${advisor.agentId}`,
        label,
        description: advisor.title ?? advisor.role ?? null,
        insertText: `${label} `,
        searchTerms: [advisor.name.toLowerCase(), advisor.role?.toLowerCase() ?? ""].filter(Boolean),
      });
    }
    const seenMemberIds = new Set<string>();
    for (const member of members) {
      if (!member.userId || member.userId === currentUserId || seenMemberIds.has(member.userId)) {
        continue;
      }
      seenMemberIds.add(member.userId);
      const displayName = userLabelMap.get(member.userId) ?? "Member";
      const handle = displayName.replace(/\s+/g, "");
      const label = `@${handle}`;
      options.push({
        id: `user:${member.userId}`,
        label,
        description: "Room member",
        insertText: `${label} `,
        searchTerms: [displayName.toLowerCase()],
      });
    }
    return options;
  }, [
    facilitatorAgentId,
    agentNameById,
    seatedAdvisors,
    members,
    currentUserId,
    userLabelMap,
  ]);

  const standingIssueFocus = useMemo(() => {
    const issue = standingIssueQuery.data;
    if (!issue || !standingIssueId) return null;
    return {
      issueId: issue.id,
      identifier: issue.identifier ?? null,
      title: issue.title,
    };
  }, [standingIssueQuery.data, standingIssueId]);

  const filteredMessages = useMemo(() => {
    const query = threadSearchQuery.trim().toLowerCase();
    if (!query) return messages;
    return messages.filter((message) => {
      const author = authorLabelForMessage(message).toLowerCase();
      const body = message.body.toLowerCase();
      const recommendation = readRoomRecommendation(message.metadata);
      const recommendationText = recommendation
        ? `${recommendationKindLabel(recommendation.kind)} ${recommendation.title ?? ""} ${recommendation.description ?? ""} ${recommendation.sourceExcerpt ?? ""}`.toLowerCase()
        : "";
      const roomEvent =
        typeof message.metadata?.roomEvent === "string" ? message.metadata.roomEvent : "";
      return (
        author.includes(query) ||
        body.includes(query) ||
        recommendationText.includes(query) ||
        roomEvent.includes(query)
      );
    });
  }, [messages, threadSearchQuery, authorLabelForMessage]);

  const roomRecommendations = useMemo(
    () => collectRoomRecommendations(messages, authorLabelForMessage, agentIconForMessage),
    [messages, authorLabelForMessage, agentIconForMessage],
  );

  const openRecommendation = useCallback(
    (messageId: string) => {
      setSelectedRecommendationMessageId(messageId);
      setSelectedProposalId(null);
      setProposalComposeOpen(false);
      if (compactLayout && canOpenMobileSidebar) {
        setMobileSideOpen(true);
      }
    },
    [compactLayout, canOpenMobileSidebar],
  );

  const inviteCandidates = useMemo(() => {
    const inRoom = new Set(members.map((member) => member.userId));
    return directoryUsers
      .filter((entry) => entry.principalId && !inRoom.has(entry.principalId))
      .map((entry) => ({
        principalId: entry.principalId!,
        label: entry.user?.name || entry.user?.email || entry.principalId!,
      }));
  }, [directoryUsers, members]);

  const advisorInviteCandidates = useMemo(() => {
    const seated = new Set(seatedAdvisors.map((advisor) => advisor.agentId));
    const facilitatorIds = new Set(
      participants.filter((row) => row.role === "facilitator" && row.agentId).map((row) => row.agentId!),
    );
    return companyAgents.filter(
      (agent) =>
        agent.status !== "terminated" &&
        agent.role !== "ceo" &&
        !seated.has(agent.id) &&
        !facilitatorIds.has(agent.id),
    );
  }, [companyAgents, participants, seatedAdvisors]);

  const persistedCeoReply = useMemo(
    () => ceoReplyForUserMessage(messages, inFlightUserMessageId),
    [messages, inFlightUserMessageId],
  );

  const showStreamingCeoBubble =
    !persistedCeoReply && (sending || streamingText.length > 0);

  const streamingFacilitatorContent = useMemo(
    () => splitStreamingFacilitatorContent(streamingText),
    [streamingText],
  );

  const streamingRecommendationEntry = useMemo((): RoomRecommendationEntry | null => {
    const payload = streamingFacilitatorContent.streamingRecommendation;
    if (!payload || !showStreamingCeoBubble) return null;
    return {
      messageId: STREAMING_RECOMMENDATION_MESSAGE_ID,
      authorLabel: "CEO",
      agentIcon: facilitatorAgentIcon,
      createdAt: new Date().toISOString(),
      recommendation: { ...payload, status: "pending" },
    };
  }, [
    streamingFacilitatorContent.streamingRecommendation,
    showStreamingCeoBubble,
    facilitatorAgentIcon,
  ]);

  useEffect(() => {
    if (!persistedCeoReply) return;
    setStreamingText("");
    setInFlightUserMessageId(null);
  }, [persistedCeoReply]);

  if (!selectedCompanyId) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Select a company to open the Conference Room.
      </div>
    );
  }

  if (roomsQuery.isLoading || (roomId && roomQuery.isLoading)) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Loading Conference Room…
      </div>
    );
  }

  if (roomsQuery.isError || roomQuery.isError) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-destructive">
        {(roomsQuery.error as Error | null)?.message ??
          (roomQuery.error as Error | null)?.message ??
          "Failed to load Conference Room"}
      </div>
    );
  }

  const inviteMenuProps: ConferenceRoomInviteMenuProps | null =
    canInviteConsultant || inviteCandidates.length > 0 || advisorInviteCandidates.length > 0
      ? {
          canInviteConsultant,
          onInviteConsultant: () => createConsultantInvite.mutate(),
          consultantPending: createConsultantInvite.isPending,
          memberCandidates: inviteCandidates,
          onInviteMember: (userId) => inviteMember.mutate(userId),
          memberPending: inviteMember.isPending,
          advisorCandidates: advisorInviteCandidates.map((agent) => ({
            id: agent.id,
            name: agent.name,
          })),
          onSeatAdvisor: (agentId) => inviteAdvisor.mutate(agentId),
          advisorPending: inviteAdvisor.isPending,
        }
      : null;

  return (
    <div
      className={cn(
        "flex min-h-0 w-full max-w-full flex-col overflow-x-clip lg:flex-row",
        compactLayout ? (isMobile ? "-mt-4" : "-mx-4 -mt-4") : "-m-6 h-[calc(100%+3rem)]",
      )}
    >
      <div className={cn("flex min-w-0 max-w-full flex-1 flex-col", !compactLayout && "min-h-0")}>
        <div className={cn("flex flex-col", !compactLayout && "relative min-h-0 flex-1")}>
        <div className={cn("flex min-h-0 flex-1 flex-col", !compactLayout && "relative")}>
          {isBrainstorm ? (
            <ConferenceRoomModeBanner
              modeExpiresAt={modeExpiresAt}
              modeStartedAt={modeStartedAt}
              modeObjective={modeObjective}
              onEndBrainstorm={() => endBrainstorm.mutate()}
              onExtendBrainstorm={() => updateRoomMode.mutate({ extendBrainstormSession: true })}
              busy={modeBusy}
              className="shrink-0"
            />
          ) : null}
          {consultantAccessLabel ? (
            <div className="shrink-0 border-b border-amber-500/20 bg-amber-500/5 px-4 py-1.5 text-center text-xs text-amber-900 dark:text-amber-100">
              {consultantAccessLabel}
            </div>
          ) : null}
          <div
            ref={messagesScrollRef}
            className={cn(
              "min-h-0 flex-1 overflow-x-hidden overflow-y-auto pb-2",
              !isBrainstorm && (isMobile ? "px-4 pt-4" : "px-4 py-4"),
              !compactLayout && "scrollbar-auto-hide",
            )}
          >
            <div className={cn(
              "mx-auto flex w-full max-w-none flex-col gap-4 lg:max-w-3xl",
              isBrainstorm ? "px-4 pt-3" : undefined,
            )}>
              {messages.length > 0 ? (
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={threadSearchQuery}
                    onChange={(event) => setThreadSearchQuery(event.target.value)}
                    placeholder="Search by person, message, or recommendation…"
                    className="h-8 pl-8 text-sm"
                    aria-label="Search conversation"
                  />
                </div>
              ) : null}
              {messagesQuery.isPending ? (
              <p className="text-sm text-muted-foreground">Loading conversation…</p>
            ) : messagesQuery.isError ? (
              <p className="text-sm text-destructive">
                {(messagesQuery.error as Error).message || "Failed to load conversation"}
              </p>
            ) : messages.length === 0 && !sending ? (
              <p className="text-sm text-muted-foreground">
                No messages yet. Invite a company member and start the discussion.
              </p>
            ) : filteredMessages.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No messages match &ldquo;{threadSearchQuery.trim()}&rdquo;.
              </p>
            ) : (
              <>
                {filteredMessages.map((message) => {
                  const recommendation = readRoomRecommendation(message.metadata);
                  const isCurrentUser =
                    Boolean(currentUserId) && message.authorUserId === currentUserId;
                  return (
                    <RoomMessageBubble
                      key={message.id}
                      message={message}
                      authorLabel={authorLabelForMessage(message)}
                      currentUserDisplayName={currentUserDisplayName}
                      agentIcon={agentIconForMessage(message)}
                      isCurrentUser={isCurrentUser}
                      recommendation={recommendation}
                      onOpenRecommendation={
                        recommendation ? () => openRecommendation(message.id) : undefined
                      }
                      onAcceptRecommendation={
                        recommendation?.status === "pending"
                          ? () => acceptRecommendation.mutate(message.id)
                          : undefined
                      }
                      onDismissRecommendation={
                        recommendation?.status === "pending"
                          ? () => dismissRecommendation.mutate(message.id)
                          : undefined
                      }
                      recommendationBusy={recommendationBusy}
                      streamRetryMessageId={streamRetryMessageId}
                      onRetryStream={
                        streamRetryMessageId === message.id
                          ? () => retryFacilitatorStream(message.id)
                          : undefined
                      }
                      streamRetryPending={sending}
                    />
                  );
                })}
                {showStreamingCeoBubble ? (
                  <RoomAgentStreamingBubble
                    authorLabel="CEO"
                    agentIcon={facilitatorAgentIcon}
                    statusLabel={streamingText ? "now" : "responding"}
                    body={streamingFacilitatorContent.displayBody || undefined}
                    copyText={
                      streamingFacilitatorContent.displayBody
                        ? streamingFacilitatorContent.displayBody
                        : undefined
                    }
                    recommendationLoading={streamingFacilitatorContent.recommendationLoading}
                    streamingRecommendation={
                      streamingFacilitatorContent.streamingRecommendation
                    }
                    onOpenStreamingRecommendation={
                      streamingFacilitatorContent.streamingRecommendation ||
                      streamingFacilitatorContent.recommendationLoading
                        ? () => openRecommendation(STREAMING_RECOMMENDATION_MESSAGE_ID)
                        : undefined
                    }
                  />
                ) : null}
                {Object.entries(advisorStreaming).map(([agentId, stream]) => {
                  const persistedReply = advisorReplyForUserMessage(
                    messages,
                    stream.inReplyToRoomMessageId,
                    agentId,
                  );
                  if (persistedReply) return null;
                  return (
                    <RoomAgentStreamingBubble
                      key={agentId}
                      authorLabel={stream.name}
                      agentIcon={agentIconById.get(agentId) ?? null}
                      statusLabel={stream.text ? "now" : "responding"}
                      body={stream.text || undefined}
                    />
                  );
                })}
              </>
            )}
            {showJumpToLatest && !compactLayout ? (
              <div className="pointer-events-none sticky bottom-3 z-10 flex justify-end pb-1">
                <button
                  type="button"
                  onClick={() => scrollToLatest("smooth")}
                  aria-label="Jump to present"
                  className="pointer-events-auto grid h-9 w-9 place-items-center rounded-full border border-border bg-card text-foreground shadow-md transition-colors duration-150 hover:border-muted-foreground/30 hover:bg-accent"
                >
                  <ArrowDown className="h-4 w-4" />
                </button>
              </div>
            ) : null}
            <div ref={messagesEndRef} />
          </div>
        </div>

        {showJumpToLatest && compactLayout ? (
          <button
            type="button"
            onClick={() => scrollToLatest("smooth")}
            aria-label="Jump to present"
            className={cn(
              "fixed right-4 z-30 grid h-9 w-9 place-items-center rounded-full border border-border bg-card text-foreground shadow-md transition-colors duration-150 hover:border-muted-foreground/30 hover:bg-accent",
              isMobile
                ? "bottom-[calc(4rem+4.5rem+env(safe-area-inset-bottom))]"
                : "bottom-24",
            )}
          >
            <ArrowDown className="h-4 w-4" />
          </button>
        ) : null}

        {errorText || (statusText && !sending && !streamingText) ? (
          <div className="border-t border-border px-4 py-2 text-xs">
            {errorText ? (
              <span className="text-destructive">{errorText}</span>
            ) : (
              <span className="text-muted-foreground">{statusText}</span>
            )}
          </div>
        ) : null}

        <div
          ref={composerAreaRef}
          className={cn(
            "shrink-0 max-w-full lg:static lg:border-t lg:border-border lg:bg-background lg:px-4 lg:py-3",
            isMobile
              ? "sticky z-10 border-t-0 bg-transparent px-2 pt-2 pb-1.5 bottom-[calc(4rem+env(safe-area-inset-bottom))]"
              : "border-t border-border bg-background/95 px-3 py-2 backdrop-blur supports-[backdrop-filter]:bg-background/85",
          )}
        >
          <ConferenceRoomComposer
            companyId={selectedCompanyId}
            conversationMode={conversationMode}
            onUpdateRoomMode={(input) => updateRoomMode.mutate(input)}
            onEndBrainstorm={() => endBrainstorm.mutate()}
            mentionOptions={mentionOptions}
            standingIssueFocus={standingIssueFocus}
            value={input}
            onChange={setInput}
            onSubmit={(body) => {
              if (!body || !roomId || sending || postMessage.isPending) return;
              postMessage.mutate(body);
            }}
            submitKey="enter"
            submitting={sending || postMessage.isPending}
            disabled={!roomId || sending || postMessage.isPending}
            layout={isMobile ? "pill" : "default"}
            sendVariant={isMobile ? "ghost" : "filled"}
            className={isMobile ? "border-border/50 bg-background/55 backdrop-blur-sm" : undefined}
          />
        </div>
        </div>
        </div>
      </div>

      {compactLayout && canOpenMobileSidebar ? (
        <Sheet open={mobileSideOpen} onOpenChange={setMobileSideOpen}>
          <SheetContent side="right" className="flex w-full max-w-sm flex-col gap-0 p-0 lg:hidden">
          <SheetHeader className="border-b border-border px-4 py-4 text-left">
            <SheetTitle>Room details</SheetTitle>
            <SheetDescription>{roomSubtitle}</SheetDescription>
          </SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            <ConferenceRoomSideRail
              compact
              presentParticipants={presentParticipants}
              seatedAgents={seatedRoomAgents}
              canManageAdvisors={canManageAdvisors}
              removeAdvisorPending={removeAdvisor.isPending}
              removingAdvisorId={removingAdvisorId}
              onMentionAdvisor={mentionAdvisorInComposer}
              onRemoveAdvisor={(agentId) => removeAdvisor.mutate(agentId)}
              recommendations={roomRecommendations}
              selectedRecommendationMessageId={selectedRecommendationMessageId}
              onSelectedRecommendationMessageIdChange={setSelectedRecommendationMessageId}
              onAcceptRecommendation={(messageId) => acceptRecommendation.mutate(messageId)}
              onDismissRecommendation={(messageId) => dismissRecommendation.mutate(messageId)}
              recommendationBusy={recommendationBusy}
              streamingRecommendationEntry={streamingRecommendationEntry}
              proposals={proposals}
              proposalTitle={proposalTitle}
              proposalBody={proposalBody}
              roomId={roomId}
              proposalComposeOpen={proposalComposeOpen}
              onProposalComposeOpenChange={setProposalComposeOpen}
              selectedProposalId={selectedProposalId}
              onSelectedProposalIdChange={setSelectedProposalId}
              roomTopic={roomTopic}
              standingIssue={standingIssueQuery.data ?? null}
              standingIssueLoading={standingIssueQuery.isPending && Boolean(standingIssueId)}
              canRelinkStandingIssue={canManageAdvisors}
              relinkStandingIssuePending={relinkStandingIssue.isPending}
              onRelinkStandingIssue={(issueId) => relinkStandingIssue.mutate(issueId)}
              searchIssuesForRelink={searchIssuesForRelink}
              brainstormMessages={messages}
              conversationMode={conversationMode}
              messageAuthorLabel={authorLabelForMessage}
              inMotionIssues={inMotionIssues}
              inMotionLoading={inMotionIssuesQuery.isPending && Boolean(standingIssueId)}
              liveIssueIds={liveIssueIds}
              onProposalTitleChange={setProposalTitle}
              onProposalBodyChange={setProposalBody}
              onCreateProposal={() => createProposal.mutate()}
              createProposalPending={createProposal.isPending}
              onApproveProposal={(id) => approveProposal.mutate(id)}
              onRejectProposal={(id) => rejectProposal.mutate(id)}
              approveProposalPending={approveProposal.isPending}
              rejectProposalPending={rejectProposal.isPending}
              onAssignToCeo={(id) => assignToCeo.mutate(id)}
              assignToCeoPending={assignToCeo.isPending}
              onDeleteProposal={(id) => deleteProposal.mutate(id)}
              deleteProposalPending={deleteProposal.isPending}
              userLabelMap={userLabelMap}
              currentUserId={currentUserId}
              invite={inviteMenuProps}
            />
          </div>
          </SheetContent>
        </Sheet>
      ) : null}

      {/* Desktop right rail */}
      <aside className="hidden h-full min-h-0 w-[min(360px,30vw)] shrink-0 flex-col border-l border-border lg:flex">
        <ConferenceRoomSideRail
          presentParticipants={presentParticipants}
          seatedAgents={seatedRoomAgents}
          canManageAdvisors={canManageAdvisors}
          removeAdvisorPending={removeAdvisor.isPending}
          removingAdvisorId={removingAdvisorId}
          onMentionAdvisor={mentionAdvisorInComposer}
          onRemoveAdvisor={(agentId) => removeAdvisor.mutate(agentId)}
          recommendations={roomRecommendations}
          selectedRecommendationMessageId={selectedRecommendationMessageId}
          onSelectedRecommendationMessageIdChange={setSelectedRecommendationMessageId}
          onAcceptRecommendation={(messageId) => acceptRecommendation.mutate(messageId)}
          onDismissRecommendation={(messageId) => dismissRecommendation.mutate(messageId)}
          recommendationBusy={recommendationBusy}
          streamingRecommendationEntry={streamingRecommendationEntry}
          proposals={proposals}
          proposalTitle={proposalTitle}
          proposalBody={proposalBody}
          roomId={roomId}
          proposalComposeOpen={proposalComposeOpen}
          onProposalComposeOpenChange={setProposalComposeOpen}
          selectedProposalId={selectedProposalId}
          onSelectedProposalIdChange={setSelectedProposalId}
          roomTopic={roomTopic}
          standingIssue={standingIssueQuery.data ?? null}
          standingIssueLoading={standingIssueQuery.isPending && Boolean(standingIssueId)}
          canRelinkStandingIssue={canManageAdvisors}
          relinkStandingIssuePending={relinkStandingIssue.isPending}
          onRelinkStandingIssue={(issueId) => relinkStandingIssue.mutate(issueId)}
          searchIssuesForRelink={searchIssuesForRelink}
          brainstormMessages={messages}
          conversationMode={conversationMode}
          messageAuthorLabel={authorLabelForMessage}
          inMotionIssues={inMotionIssues}
          inMotionLoading={inMotionIssuesQuery.isPending && Boolean(standingIssueId)}
          liveIssueIds={liveIssueIds}
          onProposalTitleChange={setProposalTitle}
          onProposalBodyChange={setProposalBody}
          onCreateProposal={() => createProposal.mutate()}
          createProposalPending={createProposal.isPending}
          onApproveProposal={(id) => approveProposal.mutate(id)}
          onRejectProposal={(id) => rejectProposal.mutate(id)}
          approveProposalPending={approveProposal.isPending}
          rejectProposalPending={rejectProposal.isPending}
          onAssignToCeo={(id) => assignToCeo.mutate(id)}
          assignToCeoPending={assignToCeo.isPending}
          onDeleteProposal={(id) => deleteProposal.mutate(id)}
          deleteProposalPending={deleteProposal.isPending}
          userLabelMap={userLabelMap}
          currentUserId={currentUserId}
          invite={inviteMenuProps}
        />
      </aside>
    </div>
  );
}
