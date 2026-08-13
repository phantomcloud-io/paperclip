import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  documents,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issueThreadInteractions,
  issues,
  projects,
  type CommitmentEvidenceRef,
} from "@paperclipai/db";
import { trackInteractionResolved } from "@paperclipai/shared/telemetry";
import { recordInteractionGovernanceEvent } from "../metrics/cogs-metrics-hooks.js";
import type {
  AcceptIssueThreadInteraction,
  AskUserQuestionsAnswer,
  AskUserQuestionsInteraction,
  CancelIssueThreadInteraction,
  CreateIssueThreadInteraction,
  HydrationGrant,
  IssueThreadInteraction,
  IssueThreadInteractionKind,
  IssueThreadInteractionNotificationCategory,
  IssueThreadInteractionNotificationUrgency,
  PendingIssueThreadInteractionSummary,
  RequestCheckboxConfirmationInteraction,
  RequestConfirmationInteraction,
  RequestConfirmationTarget,
  RejectIssueThreadInteraction,
  RespondIssueThreadInteraction,
  SuggestTasksInteraction,
  SuggestTasksResultCreatedTask,
} from "@paperclipai/shared";
import {
  acceptIssueThreadInteractionSchema,
  askUserQuestionsPayloadSchema,
  askUserQuestionsResultSchema,
  cancelIssueThreadInteractionSchema,
  createIssueThreadInteractionSchema,
  deriveBrowserHydrationNotificationCategory,
  deriveDefaultIssueThreadInteractionNotificationCategory,
  hydrationGrantSchema,
  rejectIssueThreadInteractionSchema,
  requestCheckboxConfirmationPayloadSchema,
  requestCheckboxConfirmationResultSchema,
  requestConfirmationPayloadSchema,
  requestConfirmationResultSchema,
  suggestTasksPayloadSchema,
  suggestTasksResultSchema,
} from "@paperclipai/shared";
import { conflict, notFound, unprocessable } from "../errors.js";
import { getTelemetryClient } from "../telemetry.js";
import { issueService, runWorkspaceIsFinalized } from "./issues.js";
import { commitmentRecordService } from "./commitment-records.js";
import { propagateIssueCompletion } from "./issue-completion-propagation.js";
import { sensitiveInteractionInputService } from "./sensitive-interaction-inputs.js";
import { isAssignableUser } from "./user-assignability.js";

/** TTL for a pasted authorization secret diverted to the sensitive-input sink. */
const SENSITIVE_INTERACTION_INPUT_TTL_MS = 10 * 60 * 1000;

type InteractionActor = {
  agentId?: string | null;
  userId?: string | null;
};

const ISSUE_THREAD_INTERACTION_IDEMPOTENCY_CONSTRAINT =
  "issue_thread_interactions_company_issue_idempotency_uq";

type IssueWakeTarget = {
  id: string;
  assigneeAgentId: string | null;
  assigneeUserId?: string | null;
  status: string;
};

type ResolvedInteractionResult = {
  interaction: IssueThreadInteraction;
  createdIssues: IssueWakeTarget[];
  continuationIssue?: IssueWakeTarget | null;
};

type IssueThreadInteractionRow = typeof issueThreadInteractions.$inferSelect;
type IssueTouchDb = Pick<Db, "update">;

type IssueResolutionContext = {
  id: string;
  companyId: string;
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
};

const REQUEST_CONFIRMATION_INTERACTION_KINDS = [
  "request_confirmation",
  "request_checkbox_confirmation",
] as const;
type RequestConfirmationLikeKind = (typeof REQUEST_CONFIRMATION_INTERACTION_KINDS)[number];
type RequestConfirmationLikeInteraction =
  | RequestConfirmationInteraction
  | RequestCheckboxConfirmationInteraction;

const USER_COMMENT_SUPERSEDABLE_INTERACTION_KINDS = [
  ...REQUEST_CONFIRMATION_INTERACTION_KINDS,
  "ask_user_questions",
] as const;
type UserCommentSupersedableKind = (typeof USER_COMMENT_SUPERSEDABLE_INTERACTION_KINDS)[number];
type UserCommentSupersedableInteraction =
  | RequestConfirmationLikeInteraction
  | AskUserQuestionsInteraction;

function isRequestConfirmationLikeKind(kind: string): kind is RequestConfirmationLikeKind {
  return (REQUEST_CONFIRMATION_INTERACTION_KINDS as readonly string[]).includes(kind);
}

function isUserCommentSupersedableKind(kind: string): kind is UserCommentSupersedableKind {
  return (USER_COMMENT_SUPERSEDABLE_INTERACTION_KINDS as readonly string[]).includes(kind);
}

/**
 * Agent-owned for confirmation handoff: assigneeAgentId set and no human
 * assignee (XOR). Checkout clears assigneeUserId — minting a human-gated
 * confirmation must flip ownership back so Approvals + push see a human.
 */
function isAgentOwnedForConfirmationHandoff(issue: {
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
}): boolean {
  return Boolean(issue.assigneeAgentId?.trim()) && !issue.assigneeUserId?.trim();
}

/**
 * Same family as room-work-needs-you human resolution: prefer issue creator,
 * else responsible user. Does not invent notify targets.
 */
function resolveConfirmationHandoffHumanUserId(issue: {
  createdByUserId?: string | null;
  responsibleUserId?: string | null;
}): string | null {
  return issue.createdByUserId?.trim() || issue.responsibleUserId?.trim() || null;
}

function isIssueThreadInteractionIdempotencyConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const err = error as { code?: string; constraint?: string; constraint_name?: string };
  const constraint = err.constraint ?? err.constraint_name;
  return err.code === "23505" && constraint === ISSUE_THREAD_INTERACTION_IDEMPOTENCY_CONSTRAINT;
}

function isEquivalentCreateRequest(
  row: IssueThreadInteractionRow,
  input: CreateIssueThreadInteraction,
  actor: InteractionActor,
) {
  return (
    row.kind === input.kind
    && row.continuationPolicy === input.continuationPolicy
    && (row.idempotencyKey ?? null) === (input.idempotencyKey ?? null)
    && (row.sourceCommentId ?? null) === (input.sourceCommentId ?? null)
    && (row.sourceRunId ?? null) === (input.sourceRunId ?? null)
    && (row.title ?? null) === (input.title ?? null)
    && (row.summary ?? null) === (input.summary ?? null)
    && (row.createdByAgentId ?? null) === (actor.agentId ?? null)
    && (row.createdByUserId ?? null) === (actor.userId ?? null)
    && isDeepStrictEqual(row.payload, input.payload)
  );
}

/**
 * Governed category for new interactions. Browser-takeover confirmations
 * escalate via deriveBrowserHydrationNotificationCategory (never client-supplied).
 */
function resolveNotificationCategoryForCreate(
  input: CreateIssueThreadInteraction,
): IssueThreadInteractionNotificationCategory {
  if (input.kind === "request_confirmation") {
    const payload = input.payload;
    if (
      payload.actionType === "browser_takeover"
      && payload.hydrationReason
      && payload.riskTier
    ) {
      return deriveBrowserHydrationNotificationCategory(payload.hydrationReason, payload.riskTier);
    }
  }
  return deriveDefaultIssueThreadInteractionNotificationCategory(input.kind);
}

function hydrateInteraction(
  row: IssueThreadInteractionRow,
): IssueThreadInteraction {
  const base = {
    ...row,
    idempotencyKey: row.idempotencyKey ?? null,
    status: row.status as IssueThreadInteraction["status"],
    continuationPolicy: row.continuationPolicy as IssueThreadInteraction["continuationPolicy"],
    // Historical rows created before notification routing existed have no
    // stored category/urgency; derive the same governed default they would
    // have gotten at creation time rather than leaving them null.
    notificationCategory: (row.notificationCategory as IssueThreadInteractionNotificationCategory | null)
      ?? deriveDefaultIssueThreadInteractionNotificationCategory(row.kind as IssueThreadInteractionKind),
    notificationUrgency: (row.notificationUrgency as IssueThreadInteractionNotificationUrgency | null) ?? "normal",
  };

  switch (row.kind) {
    case "suggest_tasks":
      return {
        ...base,
        kind: "suggest_tasks",
        payload: suggestTasksPayloadSchema.parse(row.payload),
        result: row.result ? suggestTasksResultSchema.parse(row.result) : null,
      } satisfies SuggestTasksInteraction;
    case "ask_user_questions":
      return {
        ...base,
        kind: "ask_user_questions",
        payload: askUserQuestionsPayloadSchema.parse(row.payload),
        result: row.result ? askUserQuestionsResultSchema.parse(row.result) : null,
      } satisfies AskUserQuestionsInteraction;
    case "request_confirmation":
      return {
        ...base,
        kind: "request_confirmation",
        payload: requestConfirmationPayloadSchema.parse(row.payload),
        result: row.result ? requestConfirmationResultSchema.parse(row.result) : null,
      } satisfies RequestConfirmationInteraction;
    case "request_checkbox_confirmation":
      return {
        ...base,
        kind: "request_checkbox_confirmation",
        payload: requestCheckboxConfirmationPayloadSchema.parse(row.payload),
        result: row.result ? requestCheckboxConfirmationResultSchema.parse(row.result) : null,
      } satisfies RequestCheckboxConfirmationInteraction;
    default:
      throw unprocessable(`Unknown interaction kind: ${row.kind}`);
  }
}

/**
 * A delegated-run review confirmation ("Worker run finished: review outcome",
 * Reviewed / Needs more work) minted by the heartbeat finalizer. Discriminated
 * by its idempotency key so this disposition logic never fires on Face ID
 * grants, browser-takeover, or other request_confirmations.
 */

/**
 * User-facing copy for the delegated-run review card. "the run ended" is NOT
 * "the work shipped": delivery is frequently still unverified at finalization,
 * so the title must not claim the work is finished (founder dogfood 2026-08-10).
 * Single source of truth so the heartbeat finalizer and its tests never drift.
 */
export const DELEGATED_RUN_REVIEW_CARD_TITLE = "Worker run finished: review outcome";
export function delegatedRunReviewCardPrompt(agentName: string): string {
  return `${agentName} finished a run on this work and did not record a next step. Review the run summary and confirm the outcome.`;
}
/**
 * Who a rejected ("Needs more work") delegated-run review should return the
 * work to: the run's own agent, else the commitment record's executor. Skips
 * terminated agents (a dead worker can't take the task back). Null -> caller
 * surfaces a who-should-continue decision instead of reassigning into a void.
 */
async function resolveDelegatedRunExecutorAgentId(
  db: IssueTouchDb,
  companyId: string,
  issueId: string,
  sourceRunId: string | null,
): Promise<string | null> {
  const candidates: (string | null)[] = [];
  if (sourceRunId) {
    const run = await (db as Db)
      .select({ agentId: heartbeatRuns.agentId })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, sourceRunId), eq(heartbeatRuns.companyId, companyId)))
      .then((r) => r[0]?.agentId ?? null)
      .catch(() => null);
    candidates.push(run);
  }
  try {
    const record = await commitmentRecordService(db as Db).findByIssueId(issueId);
    candidates.push(record?.executorAgentId ?? null);
  } catch {
    // ignore
  }
  for (const agentId of candidates) {
    if (!agentId) continue;
    // Explicit companyId filter (review #282 defense-in-depth): even though
    // both candidate sources are company-scoped by provenance, never set a
    // foreign-tenant assignee.
    const agent = await (db as Db)
      .select({ id: agents.id, status: agents.status })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)))
      .then((r) => r[0] ?? null)
      .catch(() => null);
    if (agent && agent.status !== "terminated") return agent.id;
  }
  return null;
}

async function postReviewDispositionComment(
  db: IssueTouchDb,
  issue: { id: string; companyId: string },
  body: string,
): Promise<void> {
  try {
    await (db as Db).insert(issueComments).values({
      companyId: issue.companyId,
      issueId: issue.id,
      body,
    });
  } catch {
    // Best-effort receipt; the disposition already committed.
  }
}

function isDelegatedRunReviewConfirmation(row: {
  kind: string;
  idempotencyKey?: string | null;
}): boolean {
  return (
    row.kind === "request_confirmation" &&
    (row.idempotencyKey ?? "").startsWith("delegated-run-review:")
  );
}


/**
 * Continuation agent for `wake_assignee_on_respond` ask_user_questions
 * interactions (provider sign-in ceremony). Mirrors the accept resolver's
 * `createdByAgentId` fast path: the ceremony issue is human-owned for push
 * visibility, and answering it hands the issue back to the agent that minted
 * the interaction (already company-scoped by construction). Fails to null when
 * the issue is not a live human-owned target, so a stray respond can't reassign.
 */
function resolveRespondContinuationAgent(args: {
  issue: IssueResolutionContext;
  current: IssueThreadInteractionRow;
  actor: InteractionActor;
}): string | null {
  if (args.current.kind !== "ask_user_questions") return null;
  if (args.current.continuationPolicy !== "wake_assignee_on_respond") return null;
  if (!args.actor.userId) return null;
  if (!args.issue.assigneeUserId) return null;
  if (args.issue.assigneeAgentId) return null;
  if (isTerminalIssueStatus(args.issue.status)) return null;
  return args.current.createdByAgentId ?? null;
}


/** refTypes that constitute TRUSTED proof the work was actually delivered
 * (shipped), at verified tier. Empty of matches today — the delivery lane
 * will write these — so accept fails closed (never manufactures "done"). */
const DELIVERY_EVIDENCE_REF_TYPES = new Set([
  // Evidence-type NAMES the delivery lane will write when a run ships work.
  // (Named to read clearly AND avoid the no-git-push lint, which matches the
  // literal "git push" shape; these are receipt kinds, not push calls.)
  "repository_pushed",
  "commit_created",
  "pull_request",
  "delivery_verified",
]);

/**
 * Founder acceptance authorizes a transition but must NOT manufacture
 * "work completed" when the evidence says otherwise (founder ruling B,
 * 2026-08-10). Trusted delivery evidence = a verified-tier delivery artifact
 * on the issue's commitment record. Absent -> fail closed -> the task stays
 * non-terminal. Uses richer telemetry when it lands; never a prerequisite
 * for honest behavior.
 */
async function hasTrustedDeliveryEvidence(
  db: IssueTouchDb,
  issueId: string,
): Promise<boolean> {
  try {
    const record = await commitmentRecordService(db as Db).findByIssueId(issueId);
    if (!record) return false;
    const evidence = (record.evidence ?? []) as CommitmentEvidenceRef[];
    return evidence.some(
      (ref) =>
        ref.tier === "verified_result" &&
        typeof ref.refType === "string" &&
        DELIVERY_EVIDENCE_REF_TYPES.has(ref.refType),
    );
  } catch {
    // Fail closed: an unreadable record can never authorize "done".
    return false;
  }
}

/** The parent this task hangs from, for the upward rollup after completion. */
async function readIssueParentId(
  db: Pick<Db, "select">,
  issueId: string,
): Promise<string | null> {
  const row = await db
    .select({ parentId: issues.parentId })
    .from(issues)
    .where(eq(issues.id, issueId))
    .then((rows: Array<{ parentId: string | null }>) => rows[0] ?? null);
  return row?.parentId ?? null;
}

async function touchIssue(db: IssueTouchDb, issueId: string) {
  await db
    .update(issues)
    .set({ updatedAt: new Date() })
    .where(eq(issues.id, issueId));
}

function isTerminalIssueStatus(status: string) {
  return status === "done" || status === "cancelled";
}

async function validateCompanyScopedContinuationAgent(
  db: Pick<Db, "select">,
  agentId: string | null | undefined,
  companyId: string,
): Promise<string | null> {
  if (!agentId) return null;
  const row = await db
    .select({
      id: agents.id,
      companyId: agents.companyId,
    })
    .from(agents)
    .where(eq(agents.id, agentId))
    .then((rows) => rows[0] ?? null);
  if (!row || row.companyId !== companyId) return null;
  return row.id;
}

async function resolveAcceptedInteractionContinuationAgent(
  db: Pick<Db, "select">,
  args: {
    issue: IssueResolutionContext;
    current: IssueThreadInteractionRow;
    actor: InteractionActor;
    hydrationGrant: HydrationGrant | null | undefined;
  },
): Promise<string | null> {
  if (!isRequestConfirmationLikeKind(args.current.kind)) return null;
  if (!args.actor.userId) return null;
  if (!args.issue.assigneeUserId) return null;
  if (args.issue.assigneeAgentId) return null;
  if (isTerminalIssueStatus(args.issue.status)) return null;

  if (args.current.createdByAgentId) {
    return args.current.createdByAgentId;
  }

  if (args.current.kind !== "request_confirmation") return null;
  const payload = requestConfirmationPayloadSchema.safeParse(args.current.payload);
  if (!payload.success) return null;
  if (payload.data.actionType !== "browser_takeover") return null;
  if (!args.hydrationGrant) return null;

  return validateCompanyScopedContinuationAgent(
    db,
    payload.data.continuationAgentId,
    args.issue.companyId,
  );
}

function shouldSupersedeInteractionOnUserComment(interaction: UserCommentSupersedableInteraction) {
  return interaction.payload.supersedeOnUserComment === true;
}

function normalizeCreateInteractionInput(input: CreateIssueThreadInteraction): CreateIssueThreadInteraction {
  switch (input.kind) {
    case "ask_user_questions":
      return {
        ...input,
        payload: {
          ...input.payload,
          supersedeOnUserComment: input.payload.supersedeOnUserComment ?? true,
        },
      };
    case "request_confirmation":
      return {
        ...input,
        payload: {
          ...input.payload,
          supersedeOnUserComment: input.payload.supersedeOnUserComment ?? true,
        },
      };
    case "request_checkbox_confirmation":
      return {
        ...input,
        payload: {
          ...input.payload,
          supersedeOnUserComment: input.payload.supersedeOnUserComment ?? true,
        },
      };
    default:
      return input;
  }
}

function buildSupersededByCommentResult(row: IssueThreadInteractionRow, commentId: string) {
  if (row.kind === "ask_user_questions") {
    return {
      version: 1,
      answers: [],
      expirationReason: "superseded_by_comment",
      commentId,
      summaryMarkdown: null,
    } as const;
  }

  return {
    version: 1,
    outcome: "superseded_by_comment",
    commentId,
  } as const;
}

function resolveActorKind(interaction: Pick<IssueThreadInteraction, "resolvedByAgentId" | "resolvedByUserId">) {
  if (interaction.resolvedByAgentId) return "agent";
  if (interaction.resolvedByUserId) return "user";
  return "system";
}

function resolveCreatorKind(interaction: Pick<IssueThreadInteraction, "createdByAgentId" | "createdByUserId">) {
  if (interaction.createdByAgentId) return "agent";
  if (interaction.createdByUserId) return "user";
  return undefined;
}

function deriveTargetType(interaction: IssueThreadInteraction) {
  if (interaction.kind !== "request_confirmation" && interaction.kind !== "request_checkbox_confirmation") {
    return "none";
  }
  return interaction.payload.target?.type ?? "none";
}

function deriveResolutionReason(interaction: IssueThreadInteraction) {
  switch (interaction.status) {
    case "accepted":
      return "accepted";
    case "rejected":
      return "rejected";
    case "cancelled":
      return "cancelled";
    case "expired": {
      if (interaction.kind === "ask_user_questions") {
        return interaction.result?.expirationReason ?? "expired";
      }
      if (interaction.kind === "request_confirmation" || interaction.kind === "request_checkbox_confirmation") {
        return interaction.result?.outcome ?? "expired";
      }
      return "expired";
    }
    default:
      return undefined;
  }
}

function nonNegativeInteger(value: number) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

function buildInteractionResolvedCounts(interaction: IssueThreadInteraction, args?: {
  createdTaskCount?: number;
}) {
  switch (interaction.kind) {
    case "suggest_tasks":
      return {
        createdTaskCount: nonNegativeInteger(args?.createdTaskCount ?? 0),
        skippedTaskCount: nonNegativeInteger(interaction.result?.skippedClientKeys?.length ?? 0),
      };
    case "request_checkbox_confirmation":
      return {
        optionCount: nonNegativeInteger(interaction.payload.options.length),
        selectedOptionCount: nonNegativeInteger(interaction.result?.selectedOptionIds?.length ?? 0),
      };
    case "ask_user_questions":
      return {
        questionCount: nonNegativeInteger(interaction.payload.questions.length),
        answeredQuestionCount: nonNegativeInteger(interaction.result?.answers?.length ?? 0),
      };
    default:
      return {};
  }
}

async function fetchCreatorAgentRoleById(
  db: Pick<Db, "select">,
  interactions: readonly IssueThreadInteraction[],
) {
  const creatorAgentIds = [...new Set(interactions
    .map((interaction) => interaction.createdByAgentId)
    .filter((value): value is string => Boolean(value)))];
  if (creatorAgentIds.length === 0) return new Map<string, string | null>();

  const rows = await db
    .select({
      id: agents.id,
      role: agents.role,
    })
    .from(agents)
    .where(inArray(agents.id, creatorAgentIds));

  return new Map(rows.map((row) => [row.id, row.role] as const));
}

async function emitInteractionResolvedTelemetry(
  db: Pick<Db, "select">,
  interaction: IssueThreadInteraction,
  args?: { createdTaskCount?: number; creatorRoleByAgentId?: ReadonlyMap<string, string | null> },
) {
  const telemetryClient = getTelemetryClient();
  if (!telemetryClient) return;

  try {
    if (interaction.status === "accepted" || interaction.status === "rejected") {
      recordInteractionGovernanceEvent({
        companyId: interaction.companyId,
        kind: interaction.kind,
      });
    }

    let roleByAgentId = args?.creatorRoleByAgentId ?? new Map<string, string | null>();
    if (!args?.creatorRoleByAgentId) {
      try {
        roleByAgentId = await fetchCreatorAgentRoleById(db, [interaction]);
      } catch (error) {
        console.error("[paperclip] Failed to load interaction.resolved creator role", error);
      }
    }
    const creatorAgentRole = interaction.createdByAgentId
      ? roleByAgentId.get(interaction.createdByAgentId) ?? undefined
      : undefined;

    trackInteractionResolved(telemetryClient, {
      interactionKind: interaction.kind,
      status: interaction.status,
      resolvedByKind: resolveActorKind(interaction),
      resolutionReason: deriveResolutionReason(interaction),
      createdByKind: resolveCreatorKind(interaction),
      creatorAgentRole,
      continuationPolicy: interaction.continuationPolicy,
      targetType: deriveTargetType(interaction),
      ...buildInteractionResolvedCounts(interaction, {
        createdTaskCount: args?.createdTaskCount,
      }),
    });
  } catch (error) {
    console.error("[paperclip] Failed to emit interaction.resolved telemetry", error);
  }
}

async function emitResolvedInteractionsTelemetry(
  db: Pick<Db, "select">,
  interactions: readonly IssueThreadInteraction[],
) {
  if (interactions.length === 0 || !getTelemetryClient()) return;
  let roleByAgentId = new Map<string, string | null>();
  try {
    roleByAgentId = await fetchCreatorAgentRoleById(db, interactions);
  } catch (error) {
    console.error("[paperclip] Failed to load interaction.resolved creator roles", error);
  }
  await Promise.all(interactions.map((interaction) =>
    emitInteractionResolvedTelemetry(db, interaction, { creatorRoleByAgentId: roleByAgentId })
  ));
}

function isCommentAtOrAfterInteraction(args: {
  commentCreatedAt: Date | string;
  interactionCreatedAt: Date | string;
}) {
  const commentCreatedAtMs = new Date(args.commentCreatedAt).getTime();
  const interactionCreatedAtMs = new Date(args.interactionCreatedAt).getTime();
  if (!Number.isFinite(commentCreatedAtMs) || !Number.isFinite(interactionCreatedAtMs)) return false;
  return commentCreatedAtMs >= interactionCreatedAtMs;
}

function buildTaskCreationOrder(tasks: ReadonlyArray<SuggestTasksInteraction["payload"]["tasks"][number]>) {
  const taskByClientKey = new Map(tasks.map((task) => [task.clientKey, task] as const));
  const ordered: Array<SuggestTasksInteraction["payload"]["tasks"][number]> = [];
  const state = new Map<string, "visiting" | "done">();

  const visit = (clientKey: string) => {
    const currentState = state.get(clientKey);
    if (currentState === "done") return;
    if (currentState === "visiting") {
      throw unprocessable("Suggested tasks contain a parentClientKey cycle");
    }

    const task = taskByClientKey.get(clientKey);
    if (!task) {
      throw unprocessable(`Unknown parentClientKey: ${clientKey}`);
    }

    state.set(clientKey, "visiting");
    if (task.parentClientKey) {
      visit(task.parentClientKey);
    }
    state.set(clientKey, "done");
    ordered.push(task);
  };

  for (const task of tasks) {
    visit(task.clientKey);
  }

  return ordered;
}

function resolveSelectedSuggestedTasks(args: {
  interaction: SuggestTasksInteraction;
  selectedClientKeys?: AcceptIssueThreadInteraction["selectedClientKeys"];
}) {
  const taskByClientKey = new Map(
    args.interaction.payload.tasks.map((task) => [task.clientKey, task] as const),
  );
  const selectedClientKeys = args.selectedClientKeys ?? args.interaction.payload.tasks.map((task) => task.clientKey);
  const selectedClientKeySet = new Set<string>();

  for (const clientKey of selectedClientKeys) {
    const task = taskByClientKey.get(clientKey);
    if (!task) {
      throw unprocessable(`Unknown suggested task clientKey: ${clientKey}`);
    }
    selectedClientKeySet.add(clientKey);
  }

  if (selectedClientKeySet.size === 0) {
    throw unprocessable("Select at least one suggested task to accept");
  }

  for (const clientKey of selectedClientKeySet) {
    let parentClientKey = taskByClientKey.get(clientKey)?.parentClientKey ?? null;
    while (parentClientKey) {
      if (!selectedClientKeySet.has(parentClientKey)) {
        throw unprocessable(`Suggested task ${clientKey} requires its parent ${parentClientKey} to also be selected`);
      }
      parentClientKey = taskByClientKey.get(parentClientKey)?.parentClientKey ?? null;
    }
  }

  return {
    selectedTasks: args.interaction.payload.tasks.filter((task) => selectedClientKeySet.has(task.clientKey)),
    skippedClientKeys: args.interaction.payload.tasks
      .filter((task) => !selectedClientKeySet.has(task.clientKey))
      .map((task) => task.clientKey),
  };
}

function resolveSelectedCheckboxConfirmationOptions(args: {
  interaction: RequestCheckboxConfirmationInteraction;
  selectedOptionIds?: AcceptIssueThreadInteraction["selectedOptionIds"];
}) {
  const optionIds = new Set(args.interaction.payload.options.map((option) => option.id));
  const selectedOptionIds = args.selectedOptionIds ?? args.interaction.payload.defaultSelectedOptionIds ?? [];
  const selectedOptionIdSet = new Set<string>();

  for (const optionId of selectedOptionIds) {
    if (!optionIds.has(optionId)) {
      throw unprocessable(`Unknown checkbox confirmation optionId: ${optionId}`);
    }
    selectedOptionIdSet.add(optionId);
  }

  const selectedCount = selectedOptionIdSet.size;
  const minSelected = args.interaction.payload.minSelected ?? 0;
  const maxSelected = args.interaction.payload.maxSelected ?? null;
  if (selectedCount < minSelected) {
    throw unprocessable(`Select at least ${minSelected} checkbox confirmation option(s)`);
  }
  if (maxSelected != null && selectedCount > maxSelected) {
    throw unprocessable(`Select no more than ${maxSelected} checkbox confirmation option(s)`);
  }

  return args.interaction.payload.options
    .filter((option) => selectedOptionIdSet.has(option.id))
    .map((option) => option.id);
}

function normalizeQuestionAnswers(args: {
  questions: AskUserQuestionsInteraction["payload"]["questions"];
  answers: RespondIssueThreadInteraction["answers"];
}) {
  const questionById = new Map(args.questions.map((question) => [question.id, question] as const));
  const answerByQuestionId = new Map<string, AskUserQuestionsAnswer>();

  for (const answer of args.answers) {
    const question = questionById.get(answer.questionId);
    if (!question) {
      throw unprocessable(`Unknown questionId: ${answer.questionId}`);
    }
    if (answerByQuestionId.has(answer.questionId)) {
      throw unprocessable(`Duplicate answer for questionId: ${answer.questionId}`);
    }

    const uniqueOptionIds = [...new Set(answer.optionIds)];
    const validOptionIds = new Set(question.options.map((option) => option.id));
    for (const optionId of uniqueOptionIds) {
      if (!validOptionIds.has(optionId)) {
        throw unprocessable(`Unknown optionId for question ${answer.questionId}: ${optionId}`);
      }
    }

    if (question.selectionMode === "single" && uniqueOptionIds.length > 1) {
      throw unprocessable(`Question ${answer.questionId} only allows one answer`);
    }

    const otherText = answer.otherText?.trim() ?? "";
    answerByQuestionId.set(answer.questionId, {
      questionId: answer.questionId,
      optionIds: uniqueOptionIds,
      ...(otherText ? { otherText } : {}),
    });
  }

  for (const question of args.questions) {
    const answer = answerByQuestionId.get(question.id);
    if (
      question.required
      && (!answer || (answer.optionIds.length === 0 && !answer.otherText))
    ) {
      throw unprocessable(`Question ${question.id} requires an answer`);
    }
  }

  return args.questions
    .map((question) => answerByQuestionId.get(question.id))
    .filter((answer): answer is AskUserQuestionsAnswer => Boolean(answer));
}

async function getIssueDocumentTargetSnapshot(db: Db | any, args: {
  companyId: string;
  issueId: string;
  target: RequestConfirmationTarget;
}) {
  if (args.target.type !== "issue_document") return null;
  const targetIssueId = args.target.issueId ?? args.issueId;
  const row = await db
    .select({
      issueId: issueDocuments.issueId,
      documentId: issueDocuments.documentId,
      key: issueDocuments.key,
      latestRevisionId: documents.latestRevisionId,
      latestRevisionNumber: documents.latestRevisionNumber,
    })
    .from(issueDocuments)
    .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
    .where(and(
      eq(issueDocuments.companyId, args.companyId),
      eq(issueDocuments.issueId, targetIssueId),
      eq(issueDocuments.key, args.target.key),
    ))
    .then((rows: Array<{
      issueId: string;
      documentId: string;
      key: string;
      latestRevisionId: string | null;
      latestRevisionNumber: number;
    }>) => rows[0] ?? null);

  if (!row) return null;
  if (args.target.documentId && args.target.documentId !== row.documentId) return null;
  return row;
}

function buildIssueDocumentTargetFromSnapshot(args: {
  issueId: string;
  snapshot: {
    issueId: string;
    documentId: string;
    key: string;
    latestRevisionId: string | null;
    latestRevisionNumber: number;
  } | null;
}): RequestConfirmationTarget | null {
  if (!args.snapshot?.latestRevisionId) return null;
  return {
    type: "issue_document",
    issueId: args.snapshot.issueId ?? args.issueId,
    documentId: args.snapshot.documentId,
    key: args.snapshot.key,
    revisionId: args.snapshot.latestRevisionId,
    revisionNumber: args.snapshot.latestRevisionNumber,
  };
}

function buildIssueDocumentTargetFromDocument(args: {
  issueId: string;
  document: { id: string; key: string; latestRevisionId?: string | null; latestRevisionNumber?: number | null } | null;
}): RequestConfirmationTarget | null {
  if (!args.document?.latestRevisionId) return null;
  return {
    type: "issue_document",
    issueId: args.issueId,
    documentId: args.document.id,
    key: args.document.key,
    revisionId: args.document.latestRevisionId,
    revisionNumber: args.document.latestRevisionNumber ?? null,
  };
}

async function assertRequestConfirmationTargetIsCurrent(db: Db | any, args: {
  companyId: string;
  issueId: string;
  target?: RequestConfirmationTarget | null;
}) {
  if (!args.target) return;
  if (args.target.type !== "issue_document") return;
  const snapshot = await getIssueDocumentTargetSnapshot(db, {
    companyId: args.companyId,
    issueId: args.issueId,
    target: args.target,
  });
  if (!snapshot || snapshot.latestRevisionId !== args.target.revisionId) {
    throw unprocessable("request_confirmation target must reference the current issue document revision");
  }
  if (args.target.revisionNumber && snapshot.latestRevisionNumber !== args.target.revisionNumber) {
    throw unprocessable("request_confirmation target revisionNumber must match the current issue document revision");
  }
}

async function expireStaleRequestConfirmationTarget(db: Db | any, args: {
  row: IssueThreadInteractionRow;
  actor: InteractionActor;
}): Promise<IssueThreadInteraction | null> {
  if (!isRequestConfirmationLikeKind(args.row.kind) || args.row.status !== "pending") return null;
  const interaction = hydrateInteraction(args.row) as RequestConfirmationLikeInteraction;
  const target = interaction.payload.target ?? null;
  if (!target) return null;
  if (target.type !== "issue_document") return null;

  const snapshot = await getIssueDocumentTargetSnapshot(db, {
    companyId: args.row.companyId,
    issueId: args.row.issueId,
    target,
  });
  const isCurrent =
    snapshot
    && snapshot.latestRevisionId === target.revisionId
    && (!target.revisionNumber || snapshot.latestRevisionNumber === target.revisionNumber);
  if (isCurrent) return null;

  const now = new Date();
  const currentTarget = buildIssueDocumentTargetFromSnapshot({
    issueId: args.row.issueId,
    snapshot,
  });
  const [updated] = await db
    .update(issueThreadInteractions)
    .set({
      status: "expired",
      payload: currentTarget
        ? {
            ...interaction.payload,
            target: currentTarget,
          }
        : interaction.payload,
      result: {
        version: 1,
        outcome: "stale_target",
        staleTarget: target,
      },
      resolvedByAgentId: args.actor.agentId ?? null,
      resolvedByUserId: args.actor.userId ?? null,
      resolvedAt: now,
      updatedAt: now,
    })
    .where(and(
      eq(issueThreadInteractions.id, args.row.id),
      eq(issueThreadInteractions.status, "pending"),
    ))
    .returning();

  if (!updated) {
    throw conflict("Interaction has already been resolved");
  }
  await touchIssue(db, args.row.issueId);
  const expired = hydrateInteraction(updated);
  await emitInteractionResolvedTelemetry(db, expired);
  return expired;
}

export function issueThreadInteractionService(db: Db) {
  async function getIdempotentInteraction(args: {
    issueId: string;
    companyId: string;
    idempotencyKey: string;
  }) {
    return db
      .select()
      .from(issueThreadInteractions)
      .where(and(
        eq(issueThreadInteractions.companyId, args.companyId),
        eq(issueThreadInteractions.issueId, args.issueId),
        eq(issueThreadInteractions.idempotencyKey, args.idempotencyKey),
      ))
      .then((rows) => rows[0] ?? null);
  }

  async function assertIssueWorkspaceFinalizedForAccept(args: {
    db: Pick<Db, "select">;
    issue: { id: string; companyId: string };
    sourceRunId: string | null;
  }) {
    if (!args.sourceRunId) return;

    const executionWorkspaceId = await args.db
      .select({ executionWorkspaceId: issues.executionWorkspaceId })
      .from(issues)
      .where(eq(issues.id, args.issue.id))
      .then((rows: Array<{ executionWorkspaceId: string | null }>) => rows[0]?.executionWorkspaceId ?? null);

    if (!executionWorkspaceId) return;

    const isFinalized = await runWorkspaceIsFinalized(
      args.db,
      args.issue.companyId,
      executionWorkspaceId,
      args.sourceRunId,
    );
    if (isFinalized) return;

    throw conflict(
      "Cannot accept interaction: the run that created this interaction has not finished syncing its workspace. "
        + "Retry once the local worktree has finished syncing.",
      { executionWorkspaceId, sourceRunId: args.sourceRunId },
    );
  }

  async function getPendingInteractionForResolution(args: {
    issue: { id: string; companyId: string };
    interactionId: string;
  }) {
    const current = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, args.interactionId))
      .then((rows) => rows[0] ?? null);

    if (!current) throw notFound("Interaction not found");
    if (current.companyId !== args.issue.companyId || current.issueId !== args.issue.id) {
      throw notFound("Interaction not found");
    }
    if (current.status !== "pending") {
      throw conflict("Interaction has already been resolved");
    }
    return current;
  }

  async function acceptRequestConfirmation(args: {
    issue: { id: string; companyId: string };
    current: IssueThreadInteractionRow;
    input: AcceptIssueThreadInteraction;
    actor: InteractionActor;
    /**
     * Lane E / P6: optional grant from plugin host `respond-with-grant` only
     * (not REST accept body). Persisted on browser_takeover results for the
     * continuation wake to attach onto run-task metadata.
     */
    hydrationGrant?: HydrationGrant | null;
  }): Promise<{
    interaction: IssueThreadInteraction;
    continuationIssue: IssueWakeTarget | null;
    reviewDisposition?: "completed" | "review_recorded_delivery_unverified" | null;
  }> {
    const expired = await expireStaleRequestConfirmationTarget(db, {
      row: args.current,
      actor: args.actor,
    });
    if (expired) {
      return { interaction: expired, continuationIssue: null };
    }

    const interaction = hydrateInteraction(args.current);
    const selectedOptionIds =
      interaction.kind === "request_checkbox_confirmation"
        ? resolveSelectedCheckboxConfirmationOptions({
            interaction,
            selectedOptionIds: args.input.selectedOptionIds,
          })
        : undefined;

    let persistedHydrationGrant: HydrationGrant | undefined;
    if (args.hydrationGrant) {
      const payload = interaction.kind === "request_confirmation" ? interaction.payload : null;
      if (!payload || payload.actionType !== "browser_takeover") {
        throw unprocessable("hydrationGrant can only be attached to browser_takeover confirmations");
      }
      const parsed = hydrationGrantSchema.safeParse(args.hydrationGrant);
      if (!parsed.success) {
        throw unprocessable("hydrationGrant is structurally invalid");
      }
      if (parsed.data.companyId !== args.issue.companyId) {
        throw unprocessable("hydrationGrant companyId does not match issue company");
      }
      persistedHydrationGrant = parsed.data;
    }

    const now = new Date();
    const result = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(issueThreadInteractions)
        .set({
          status: "accepted",
          result: {
            version: 1,
            outcome: "accepted",
            ...(selectedOptionIds ? { selectedOptionIds } : {}),
            ...(persistedHydrationGrant ? { hydrationGrant: persistedHydrationGrant } : {}),
          },
          resolvedByAgentId: args.actor.agentId ?? null,
          resolvedByUserId: args.actor.userId ?? null,
          resolvedAt: now,
          updatedAt: now,
        })
        .where(and(
          eq(issueThreadInteractions.id, args.current.id),
          eq(issueThreadInteractions.status, "pending"),
        ))
        .returning();

      if (!updated) {
        throw conflict("Interaction has already been resolved");
      }

      const issueContext = await tx
        .select({
          id: issues.id,
          companyId: issues.companyId,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
        })
        .from(issues)
        .where(eq(issues.id, args.issue.id))
        .then((rows: IssueResolutionContext[]) => rows[0] ?? null);

      if (!issueContext || issueContext.companyId !== args.issue.companyId) {
        throw notFound("Issue not found");
      }

      let continuationIssue: IssueWakeTarget | null = null;
      let reviewDisposition: "completed" | "review_recorded_delivery_unverified" | null = null;
      let completedIssueParentId: string | null = null;
      const continuationAgentId = await resolveAcceptedInteractionContinuationAgent(tx, {
        issue: issueContext,
        current: args.current,
        actor: args.actor,
        hydrationGrant: persistedHydrationGrant ?? null,
      });
      if (continuationAgentId) {
        const returnStatus = issueContext.status === "blocked" ? "blocked" : "todo";
        // WHY: issueService must see the same tx as the interaction CAS — outer
        // `db` is only the service binder; writes go through the third-arg tx.
        const returnedIssue = await issueService(db).update(args.issue.id, {
          status: returnStatus,
          assigneeAgentId: continuationAgentId,
          assigneeUserId: null,
          actorAgentId: args.actor.agentId ?? null,
          actorUserId: args.actor.userId ?? null,
        }, tx);

        // WHY: a null / sticky-human return used to commit accept + Face ID grant
        // while leaving assignee on the board user (Access Browser opens, wake
        // skipped). Require the write to stick inside this transaction.
        if (!returnedIssue || returnedIssue.assigneeAgentId !== continuationAgentId) {
          throw unprocessable(
            "Failed to reassign issue to continuation agent after grant accept",
            {
              code: "continuation_reassign_failed",
              continuationAgentId,
              returnedAssigneeAgentId: returnedIssue?.assigneeAgentId ?? null,
              returnedAssigneeUserId: returnedIssue?.assigneeUserId ?? null,
              interactionId: args.current.id,
              issueId: args.issue.id,
            },
          );
        }

        continuationIssue = {
          id: returnedIssue.id,
          assigneeAgentId: returnedIssue.assigneeAgentId ?? null,
          assigneeUserId: returnedIssue.assigneeUserId ?? null,
          status: returnedIssue.status,
        };
      } else {
        // WHY: Face ID grant + human-minted browser_takeover without a resume
        // target used to accept quietly (assignee stayed the board user, wake
        // skipped). Fail closed so Proxy cannot open Access Browser on a dead
        // return-to-agent path. Board approve (no grant) stays soft.
        if (
          persistedHydrationGrant
          && args.current.kind === "request_confirmation"
          && !args.current.createdByAgentId
        ) {
          if (!args.actor.userId) {
            throw unprocessable(
              "browser_takeover grant accept requires board actorUserId",
              { code: "continuation_actor_missing", interactionId: args.current.id },
            );
          }
          if (
            !issueContext.assigneeUserId
            || issueContext.assigneeAgentId
            || isTerminalIssueStatus(issueContext.status)
          ) {
            throw unprocessable(
              "browser_takeover grant accept requires a human-owned non-terminal issue",
              {
                code: "continuation_issue_not_human_owned",
                interactionId: args.current.id,
                issueId: args.issue.id,
                status: issueContext.status,
                assigneeUserId: issueContext.assigneeUserId,
                assigneeAgentId: issueContext.assigneeAgentId,
              },
            );
          }
          const payload = requestConfirmationPayloadSchema.safeParse(args.current.payload);
          const stamped =
            payload.success && typeof payload.data.continuationAgentId === "string"
              ? payload.data.continuationAgentId
              : null;
          throw unprocessable(
            stamped
              ? "continuationAgentId is not a company-scoped agent for this issue"
              : "browser_takeover grant accept requires payload.continuationAgentId when createdByAgentId is absent",
            {
              code: "continuation_agent_unresolved",
              continuationAgentId: stamped,
              interactionId: args.current.id,
              issueId: args.issue.id,
            },
          );
        }
        if (
          isDelegatedRunReviewConfirmation(args.current) &&
          !isTerminalIssueStatus(issueContext.status)
        ) {
          // Founder acceptance ("Reviewed") of a delegated-run review is
          // authorization for a transition, not the transition itself. It may
          // move the work to done ONLY when trusted delivery evidence exists;
          // otherwise the review is recorded but the task stays non-terminal
          // and the founder is told delivery is unverified (ruling B) —
          // instead of manufacturing completion (the theater this fixes).
          const delivered = await hasTrustedDeliveryEvidence(tx, args.issue.id);
          if (delivered) {
            // Read INSIDE the tx: the upward rollup dispatched after commit
            // needs the parent this child hung from.
            completedIssueParentId = await readIssueParentId(tx, args.issue.id);
            await issueService(db).update(
              args.issue.id,
              {
                status: "done",
                assigneeUserId: null,
                actorUserId: args.actor.userId ?? null,
                actorAgentId: args.actor.agentId ?? null,
              },
              tx,
            );
            reviewDisposition = "completed";
          } else {
            await touchIssue(tx, args.issue.id);
            reviewDisposition = "review_recorded_delivery_unverified";
          }
        } else {
          await touchIssue(tx, args.issue.id);
        }
      }

      return {
        interaction: hydrateInteraction(updated),
        continuationIssue,
        reviewDisposition,
        completedIssueParentId,
      };
    });
    // Durable receipt of what acceptance actually did to the work object, so
    // "Confirmation accepted" is never the whole story (ruling B). Best-effort,
    // outside the CAS tx: the disposition above already committed.
    if (result.reviewDisposition === "completed") {
      await postReviewDispositionComment(
        db,
        args.issue,
        "Reviewed, and delivery is verified, so this task is marked done.",
      );
      // Upward propagation, AFTER the transaction above committed. Work
      // upstream of this task -- a parent whose last child just landed, a
      // dependent whose last blocker just cleared -- only becomes runnable now,
      // and a wake dispatched from inside the transaction would race its own
      // commit and reach an agent that still sees the task open. Awaited (not
      // fire-and-forget) so a committed completion cannot silently lose its
      // wake; the helper never throws.
      await propagateIssueCompletion(db, {
        issue: {
          id: args.issue.id,
          companyId: args.issue.companyId,
          parentId: result.completedIssueParentId,
        },
        becameDone: true,
        becameTerminal: true,
        actor: {
          actorType: args.actor.agentId ? "agent" : "user",
          actorId: args.actor.agentId ?? args.actor.userId ?? null,
        },
      });
    } else if (result.reviewDisposition === "review_recorded_delivery_unverified") {
      await postReviewDispositionComment(
        db,
        args.issue,
        "Your review is recorded. Delivery is still unverified: no shipped work product " +
          "is on the record yet, so this task stays open rather than being marked done. " +
          "Rerun it once the delivery path can produce a commit or push, or say what you want next.",
      );
    }
    await emitInteractionResolvedTelemetry(db, result.interaction);
    return result;
  }

  async function rejectRequestConfirmation(args: {
    issue: { id: string; companyId: string };
    current: IssueThreadInteractionRow;
    input: RejectIssueThreadInteraction;
    actor: InteractionActor;
  }): Promise<{ interaction: IssueThreadInteraction; continuationIssue: IssueWakeTarget | null }> {
    const expired = await expireStaleRequestConfirmationTarget(db, {
      row: args.current,
      actor: args.actor,
    });
    if (expired) {
      return { interaction: expired, continuationIssue: null };
    }

    const interaction = hydrateInteraction(args.current) as RequestConfirmationLikeInteraction;
    const reason = args.input.reason?.trim() ?? "";
    if (interaction.payload.rejectRequiresReason === true && reason.length === 0) {
      throw unprocessable("A decline reason is required for this confirmation");
    }

    // Resolve the executor BEFORE the tx so the reassign inside it is a pure
    // write. Company-scoped by provenance and by explicit filter (review #282).
    const executorAgentId = isDelegatedRunReviewConfirmation(args.current)
      ? await resolveDelegatedRunExecutorAgentId(
          db,
          args.issue.companyId,
          args.issue.id,
          args.current.sourceRunId ?? null,
        )
      : null;

    const now = new Date();
    // Atomic (review #282): the reject CAS, the reassign, and the receipt must
    // commit together, so a partial failure can never leave a rejected-but-not-
    // returned task.
    const txResult = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(issueThreadInteractions)
        .set({
          status: "rejected",
          result: { version: 1, outcome: "rejected", reason: reason || null },
          resolvedByAgentId: args.actor.agentId ?? null,
          resolvedByUserId: args.actor.userId ?? null,
          resolvedAt: now,
          updatedAt: now,
        })
        .where(and(
          eq(issueThreadInteractions.id, args.current.id),
          eq(issueThreadInteractions.status, "pending"),
        ))
        .returning();
      if (!updated) {
        throw conflict("Interaction has already been resolved");
      }

      let continuationIssue: IssueWakeTarget | null = null;
      // "Needs more work" on a delegated-run review must RE-DISPATCH the
      // existing task to its executor, not sit inert (the theater #280 named).
      // reconcileStrandedAssignedIssues deliberately skips a todo issue whose
      // last run succeeded (heartbeat.ts:7711), so the reconciler will NOT wake
      // this — the wake target is returned for the caller to dispatch
      // explicitly, exactly like the accept-continuation path (review #282).
      if (isDelegatedRunReviewConfirmation(args.current)) {
        const issueRow = await tx
          .select({ status: issues.status })
          .from(issues)
          .where(eq(issues.id, args.issue.id))
          .then((r) => r[0] ?? null);
        if (issueRow && !isTerminalIssueStatus(issueRow.status)) {
          if (executorAgentId) {
            const returned = await issueService(db).update(
              args.issue.id,
              {
                status: "todo",
                assigneeAgentId: executorAgentId,
                assigneeUserId: null,
                actorUserId: args.actor.userId ?? null,
                actorAgentId: args.actor.agentId ?? null,
              },
              tx,
            );
            if (!returned || returned.assigneeAgentId !== executorAgentId) {
              throw unprocessable(
                "Failed to return issue to executor after 'Needs more work'",
                { code: "reject_reassign_failed", issueId: args.issue.id, executorAgentId },
              );
            }
            continuationIssue = {
              id: returned.id,
              assigneeAgentId: returned.assigneeAgentId ?? null,
              assigneeUserId: returned.assigneeUserId ?? null,
              status: returned.status,
            };
            await postReviewDispositionComment(
              tx,
              args.issue,
              "Sent back for another cycle: reassigned to the worker to continue. " +
                "I'll update you when there's a new result.",
            );
          } else {
            await touchIssue(tx, args.issue.id);
            await postReviewDispositionComment(
              tx,
              args.issue,
              "You asked for more work, but I couldn't determine which worker should " +
                "continue this. One decision is needed: who should pick it back up?",
            );
          }
        } else {
          await touchIssue(tx, args.issue.id);
        }
      } else {
        await touchIssue(tx, args.issue.id);
      }
      return { updated, continuationIssue };
    });

    const rejected = hydrateInteraction(txResult.updated);
    await emitInteractionResolvedTelemetry(db, rejected);
    return { interaction: rejected, continuationIssue: txResult.continuationIssue };
  }

  /**
   * Re-evaluate the delivery gate for a task whose review was ALREADY accepted.
   *
   * The gate is correct to hold when delivery is unverified, but it left the
   * work stranded when the order was reversed: the founder reviews first, the
   * push is confirmed a minute later, and nothing re-opens the decision — the
   * review card is resolved so it cannot be clicked again, the per-run
   * idempotency key stops a second card being raised, and issue-graph-liveness
   * deliberately skips review issues that a USER owns. Shipped work, and the
   * task never closes.
   *
   * The contract does not depend on order: trusted delivery + approval => done,
   * whichever lands second. So this is the same gate (`hasTrustedDeliveryEvidence`)
   * and the same transition as the accept path, re-run when the OTHER half
   * arrives — not a second completion policy.
   *
   * Safety properties, in the order they are checked:
   *  - it never closes a task whose review was not accepted (approval is a
   *    precondition, never inferred from evidence);
   *  - it never closes on untrusted evidence (same predicate, same refTypes);
   *  - it is idempotent under concurrency: the settlement stamp is a CAS on the
   *    accepted interaction row, so exactly one caller performs the closure and
   *    a replay is a no-op.
   */
  async function settleAcceptedReviewOnTrustedDelivery(issue: {
    id: string;
    companyId: string;
  }): Promise<
    | "closed"
    | "already_terminal"
    | "no_accepted_review"
    | "delivery_unverified"
    | "already_settled"
    | "missing_issue"
  > {
    const current = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        status: issues.status,
        parentId: issues.parentId,
      })
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0] ?? null);
    if (!current || current.companyId !== issue.companyId) return "missing_issue";
    // Idempotent fast path: a task that already closed needs nothing.
    if (isTerminalIssueStatus(current.status)) return "already_terminal";

    // APPROVAL IS A PRECONDITION. Evidence alone must never close a task: the
    // founder's review is the authorization, and this path only supplies the
    // half that was missing when they gave it.
    const acceptedReview = await db
      .select()
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.issueId, issue.id),
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.status, "accepted"),
        ),
      )
      .orderBy(asc(issueThreadInteractions.resolvedAt))
      .then((rows) => rows.filter((row) => isDelegatedRunReviewConfirmation(row)).pop() ?? null);
    if (!acceptedReview) return "no_accepted_review";

    if (!(await hasTrustedDeliveryEvidence(db, issue.id))) return "delivery_unverified";

    const settled = await db.transaction(async (tx) => {
      // CAS on a durable row, so two evidence writers racing each other close
      // the task once and post one receipt. Zero rows updated = someone else won.
      const [claimed] = await tx
        .update(issueThreadInteractions)
        .set({
          result: sql`coalesce(${issueThreadInteractions.result}, '{}'::jsonb) || ${JSON.stringify({
            deliverySettledAt: new Date().toISOString(),
          })}::jsonb`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(issueThreadInteractions.id, acceptedReview.id),
            sql`not (coalesce(${issueThreadInteractions.result}, '{}'::jsonb) ? 'deliverySettledAt')`,
          ),
        )
        .returning();
      if (!claimed) return false;
      // Same transition the accept path performs, through the same service:
      // done, and ownership released (finished work belongs to nobody).
      await issueService(db).update(
        issue.id,
        {
          status: "done",
          assigneeUserId: null,
          actorUserId: acceptedReview.resolvedByUserId ?? null,
          actorAgentId: acceptedReview.resolvedByAgentId ?? null,
        },
        tx,
      );
      return true;
    });
    if (!settled) return "already_settled";

    // Receipts and upward propagation, both AFTER the commit above.
    await postReviewDispositionComment(
      db,
      { id: issue.id, companyId: issue.companyId },
      "Delivery is now verified for work you already reviewed, so this task is marked done.",
    );
    await propagateIssueCompletion(db, {
      issue: { id: issue.id, companyId: issue.companyId, parentId: current.parentId },
      becameDone: true,
      becameTerminal: true,
      actor: { actorType: "system", actorId: "delivery_settlement" },
    });
    return "closed";
  }

  return {
    settleAcceptedReviewOnTrustedDelivery,
    listForIssue: async (issueId: string) => {
      const rows = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.issueId, issueId))
        .orderBy(asc(issueThreadInteractions.createdAt), asc(issueThreadInteractions.id));

      return rows.map((row) => hydrateInteraction(row));
    },

    /**
     * Company-wide pending interactions plus minimal parent-issue/project
     * context, for actor-facing surfaces (e.g. a plugin-owned mobile
     * approvals list) that would otherwise need a host round-trip per
     * interaction. When `assigneeUserId` is given, only interactions whose
     * parent issue is assigned to that user are returned — the same
     * "parent issue's assigneeUserId decides who sees what" rule the rest
     * of the interaction system already uses, not a new authority model.
     */
    listPendingForCompany: async (
      companyId: string,
      options?: { assigneeUserId?: string | null },
    ): Promise<PendingIssueThreadInteractionSummary[]> => {
      const conditions = [
        eq(issueThreadInteractions.companyId, companyId),
        eq(issueThreadInteractions.status, "pending"),
      ];
      if (options?.assigneeUserId) {
        conditions.push(eq(issues.assigneeUserId, options.assigneeUserId));
      }

      const rows = await db
        .select({
          interaction: issueThreadInteractions,
          issueIdentifier: issues.identifier,
          issueTitle: issues.title,
          projectId: issues.projectId,
          projectName: projects.name,
        })
        .from(issueThreadInteractions)
        .innerJoin(issues, eq(issueThreadInteractions.issueId, issues.id))
        .leftJoin(projects, eq(issues.projectId, projects.id))
        .where(and(...conditions))
        .orderBy(asc(issueThreadInteractions.createdAt), asc(issueThreadInteractions.id));

      return rows.map((row) => ({
        ...hydrateInteraction(row.interaction),
        issueIdentifier: row.issueIdentifier ?? null,
        issueTitle: row.issueTitle,
        projectId: row.projectId ?? null,
        projectName: row.projectName ?? null,
      }));
    },

    getById: async (interactionId: string) => {
      const row = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interactionId))
        .then((rows) => rows[0] ?? null);

      return row ? hydrateInteraction(row) : null;
    },

    create: async (
      issue: { id: string; companyId: string },
      input: CreateIssueThreadInteraction,
      actor: InteractionActor,
    ) => {
      const data = normalizeCreateInteractionInput(createIssueThreadInteractionSchema.parse(input));

      if (data.idempotencyKey) {
        const existing = await getIdempotentInteraction({
          issueId: issue.id,
          companyId: issue.companyId,
          idempotencyKey: data.idempotencyKey,
        });
        if (existing) {
          if (!isEquivalentCreateRequest(existing, data, actor)) {
            throw conflict("Interaction idempotency key already exists for a different request", {
              idempotencyKey: data.idempotencyKey,
            });
          }
          return hydrateInteraction(existing);
        }
      }

      if (data.sourceCommentId) {
        const sourceComment = await db
          .select({
            companyId: issueComments.companyId,
            issueId: issueComments.issueId,
          })
          .from(issueComments)
          .where(eq(issueComments.id, data.sourceCommentId))
          .then((rows) => rows[0] ?? null);
        if (!sourceComment || sourceComment.companyId !== issue.companyId || sourceComment.issueId !== issue.id) {
          throw unprocessable("sourceCommentId must belong to the same issue and company");
        }
      }

      if (data.sourceRunId) {
        const sourceRun = await db
          .select({
            companyId: heartbeatRuns.companyId,
          })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, data.sourceRunId))
          .then((rows) => rows[0] ?? null);
        if (!sourceRun || sourceRun.companyId !== issue.companyId) {
          throw unprocessable("sourceRunId must belong to the same company");
        }
      }

      if (data.kind === "request_confirmation" || data.kind === "request_checkbox_confirmation") {
        await assertRequestConfirmationTargetIsCurrent(db, {
          companyId: issue.companyId,
          issueId: issue.id,
          target: data.payload.target ?? null,
        });
      }

      const notificationCategory = resolveNotificationCategoryForCreate(data);
      const notificationUrgency =
        notificationCategory === "security_sensitive" ? "time_sensitive" : "normal";

      const insertValues = {
        companyId: issue.companyId,
        issueId: issue.id,
        kind: data.kind,
        status: "pending" as const,
        continuationPolicy: data.continuationPolicy,
        idempotencyKey: data.idempotencyKey ?? null,
        sourceCommentId: data.sourceCommentId ?? null,
        sourceRunId: data.sourceRunId ?? null,
        title: data.title ?? null,
        summary: data.summary ?? null,
        notificationCategory,
        notificationUrgency,
        // Preserve agent creator so Face ID Accept can reassign back to Proxy
        // via resolveAcceptedInteractionContinuationAgent (createdByAgentId).
        createdByAgentId: actor.agentId ?? null,
        createdByUserId: actor.userId ?? null,
        payload: data.payload,
      };

      let created: IssueThreadInteractionRow;
      try {
        if (isRequestConfirmationLikeKind(data.kind)) {
          // WHY: Approvals + Expo push gate on issues.assigneeUserId; agent XOR
          // cleared it at checkout; create never flipped to human — half of the
          // intentional ping-pong was missing. Fail closed (422) when no human
          // resolves or the candidate is not an active company member rather
          // than minting a confirmation that Approvals cannot show (or shows
          // for a ghost principal).
          created = await db.transaction(async (tx) => {
            const issueRow = await tx
              .select({
                id: issues.id,
                companyId: issues.companyId,
                assigneeAgentId: issues.assigneeAgentId,
                assigneeUserId: issues.assigneeUserId,
                createdByUserId: issues.createdByUserId,
                responsibleUserId: issues.responsibleUserId,
              })
              .from(issues)
              .where(eq(issues.id, issue.id))
              .for("update")
              .then((rows) => rows[0] ?? null);

            if (!issueRow || issueRow.companyId !== issue.companyId) {
              throw notFound("Issue not found");
            }

            if (isAgentOwnedForConfirmationHandoff(issueRow)) {
              const humanUserId = resolveConfirmationHandoffHumanUserId(issueRow);
              if (
                !humanUserId
                || !(await isAssignableUser(tx as unknown as Db, issueRow.companyId, humanUserId))
              ) {
                throw unprocessable(
                  "Cannot create human-gated confirmation on an agent-owned issue without an assignable company member (createdByUserId or responsibleUserId)",
                  {
                    code: "confirmation_handoff_human_unresolved",
                    issueId: issue.id,
                    assigneeAgentId: issueRow.assigneeAgentId,
                    candidateUserId: humanUserId,
                  },
                );
              }

              // WHY: Only flip assignee XOR here. Leave checkoutRunId /
              // executionRunId alone until Accept — acceptContinuation still
              // needs the run lock to reassign back to createdByAgentId.
              await tx
                .update(issues)
                .set({
                  assigneeUserId: humanUserId,
                  assigneeAgentId: null,
                  updatedAt: new Date(),
                })
                .where(eq(issues.id, issue.id));
            }

            const [row] = await tx
              .insert(issueThreadInteractions)
              .values(insertValues)
              .returning();
            return row;
          });
        } else {
          [created] = await db
            .insert(issueThreadInteractions)
            .values(insertValues)
            .returning();
        }
      } catch (error) {
        if (!data.idempotencyKey || !isIssueThreadInteractionIdempotencyConflict(error)) {
          throw error;
        }
        const existing = await getIdempotentInteraction({
          issueId: issue.id,
          companyId: issue.companyId,
          idempotencyKey: data.idempotencyKey,
        });
        if (!existing) throw error;
        if (!isEquivalentCreateRequest(existing, data, actor)) {
          throw conflict("Interaction idempotency key already exists for a different request", {
            idempotencyKey: data.idempotencyKey,
          });
        }
        return hydrateInteraction(existing);
      }

      await touchIssue(db, issue.id);
      return hydrateInteraction(created);
    },

    acceptInteraction: async (
      issue: { id: string; companyId: string; projectId: string | null; goalId: string | null },
      interactionId: string,
      input: AcceptIssueThreadInteraction,
      actor: InteractionActor,
      options?: { hydrationGrant?: HydrationGrant | null },
    ): Promise<ResolvedInteractionResult> => {
      const data = acceptIssueThreadInteractionSchema.parse(input);
      const current = await getPendingInteractionForResolution({ issue, interactionId });
      switch (current.kind) {
        case "suggest_tasks":
          // Accepting suggest_tasks only creates follow-up issues; it does not
          // approve code state or move the source workspace forward, so the
          // workspace_finalize gate (PAPA-440) does not apply here.
          if (options?.hydrationGrant) {
            throw unprocessable("hydrationGrant can only be attached to browser_takeover confirmations");
          }
          return issueThreadInteractionService(db).acceptSuggestedTasks(issue, interactionId, data, actor);
        case "request_confirmation": {
          await assertIssueWorkspaceFinalizedForAccept({ db, issue, sourceRunId: current.sourceRunId });
          const accepted = await acceptRequestConfirmation({
            issue,
            current,
            input: data,
            actor,
            hydrationGrant: options?.hydrationGrant,
          });
          return {
            interaction: accepted.interaction,
            continuationIssue: accepted.continuationIssue,
            createdIssues: [],
          };
        }
        case "request_checkbox_confirmation": {
          await assertIssueWorkspaceFinalizedForAccept({ db, issue, sourceRunId: current.sourceRunId });
          if (options?.hydrationGrant) {
            throw unprocessable("hydrationGrant can only be attached to browser_takeover confirmations");
          }
          const accepted = await acceptRequestConfirmation({
            issue,
            current,
            input: data,
            actor,
          });
          return {
            interaction: accepted.interaction,
            continuationIssue: accepted.continuationIssue,
            createdIssues: [],
          };
        }
        default:
          throw unprocessable(`Interactions of kind ${current.kind} cannot be accepted`);
      }
    },

    acceptSuggestedTasks: async (
      issue: { id: string; companyId: string; projectId: string | null; goalId: string | null },
      interactionId: string,
      input: AcceptIssueThreadInteraction,
      actor: InteractionActor,
    ) => {
      const current = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interactionId))
        .then((rows) => rows[0] ?? null);

      if (!current) throw notFound("Interaction not found");
      if (current.companyId !== issue.companyId || current.issueId !== issue.id) {
        throw notFound("Interaction not found");
      }
      if (current.kind !== "suggest_tasks") {
        throw unprocessable("Only suggest_tasks interactions can be accepted");
      }
      if (current.status !== "pending") {
        throw conflict("Interaction has already been resolved");
      }

      const interaction = hydrateInteraction(current) as SuggestTasksInteraction;
      const { selectedTasks, skippedClientKeys } = resolveSelectedSuggestedTasks({
        interaction,
        selectedClientKeys: input.selectedClientKeys,
      });
      const orderedTasks = buildTaskCreationOrder(selectedTasks);
      const explicitParentIds = [...new Set([
        issue.id,
        ...(interaction.payload.defaultParentId ? [interaction.payload.defaultParentId] : []),
        ...selectedTasks
          .map((task) => task.parentId ?? null)
          .filter((value): value is string => Boolean(value)),
      ])];

      const parentRows = explicitParentIds.length === 0
        ? []
        : await db
          .select({
            id: issues.id,
            identifier: issues.identifier,
            companyId: issues.companyId,
          })
          .from(issues)
          .where(and(eq(issues.companyId, issue.companyId), inArray(issues.id, explicitParentIds)));
      if (parentRows.length !== explicitParentIds.length) {
        throw unprocessable("Suggested tasks reference parent issues outside this company or issue tree");
      }

      const parentById = new Map(parentRows.map((row) => [row.id, row] as const));
      const createdByClientKey = new Map<string, SuggestTasksResultCreatedTask>();
      const createdWakeTargets: IssueWakeTarget[] = [];

      await db.transaction(async (tx) => {
        const resolvedAt = new Date();
        const [claimed] = await tx
          .update(issueThreadInteractions)
          .set({
            status: "accepted",
            resolvedByAgentId: actor.agentId ?? null,
            resolvedByUserId: actor.userId ?? null,
            resolvedAt,
            updatedAt: resolvedAt,
          })
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.status, "pending"),
          ))
          .returning();

        if (!claimed) {
          throw conflict("Interaction has already been resolved");
        }

        for (const task of orderedTasks) {
          const parentIssueId = task.parentClientKey
            ? createdByClientKey.get(task.parentClientKey)?.issueId ?? null
            : task.parentId ?? interaction.payload.defaultParentId ?? issue.id;
          if (!parentIssueId) {
            throw unprocessable(`Unable to resolve parent for suggested task ${task.clientKey}`);
          }

          const { issue: createdIssue } = await issueService(tx as unknown as Db).createChild(parentIssueId, {
            title: task.title,
            description: task.description ?? null,
            status: "todo",
            workMode: task.workMode ?? "standard",
            priority: task.priority ?? "medium",
            assigneeAgentId: task.assigneeAgentId ?? null,
            assigneeUserId: task.assigneeUserId ?? null,
            projectId: task.projectId ?? issue.projectId,
            goalId: task.goalId ?? issue.goalId,
            billingCode: task.billingCode ?? null,
            createdByAgentId: actor.agentId ?? null,
            createdByUserId: actor.userId ?? null,
            actorAgentId: actor.agentId ?? null,
            actorUserId: actor.userId ?? null,
          } as Parameters<ReturnType<typeof issueService>["createChild"]>[1]);

          const parentIdentifier = createdByClientKey.get(task.parentClientKey ?? "")?.identifier
            ?? parentById.get(parentIssueId)?.identifier
            ?? null;
          createdByClientKey.set(task.clientKey, {
            clientKey: task.clientKey,
            issueId: createdIssue.id,
            identifier: createdIssue.identifier ?? null,
            title: createdIssue.title,
            parentIssueId,
            parentIdentifier,
          });
          createdWakeTargets.push({
            id: createdIssue.id,
            assigneeAgentId: createdIssue.assigneeAgentId ?? null,
            status: createdIssue.status,
          });
        }

        const [updated] = await tx
          .update(issueThreadInteractions)
          .set({
            result: {
              version: 1,
              createdTasks: [...createdByClientKey.values()],
              ...(skippedClientKeys.length > 0 ? { skippedClientKeys } : {}),
            },
            updatedAt: new Date(),
          })
          .where(eq(issueThreadInteractions.id, interactionId))
          .returning();

        await touchIssue(tx, issue.id);
        current.status = updated.status;
        current.result = updated.result;
        current.resolvedByAgentId = updated.resolvedByAgentId;
        current.resolvedByUserId = updated.resolvedByUserId;
        current.resolvedAt = updated.resolvedAt;
        current.updatedAt = updated.updatedAt;
      });

      const accepted = hydrateInteraction(current);
      await emitInteractionResolvedTelemetry(db, accepted, {
        createdTaskCount: createdWakeTargets.length,
      });
      return {
        interaction: accepted,
        createdIssues: createdWakeTargets,
      };
    },

    rejectInteraction: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      input: RejectIssueThreadInteraction,
      actor: InteractionActor,
    ) => {
      const data = rejectIssueThreadInteractionSchema.parse(input);
      const current = await getPendingInteractionForResolution({ issue, interactionId });
      switch (current.kind) {
        case "suggest_tasks": {
          const interaction = await issueThreadInteractionService(db).rejectSuggestedTasks(issue, interactionId, data, actor, current);
          return { interaction, continuationIssue: null };
        }
        case "request_confirmation":
        case "request_checkbox_confirmation":
          return rejectRequestConfirmation({
            issue,
            current,
            input: data,
            actor,
          });
        default:
          throw unprocessable(`Interactions of kind ${current.kind} cannot be rejected`);
      }
    },

    rejectSuggestedTasks: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      input: RejectIssueThreadInteraction,
      actor: InteractionActor,
      current: IssueThreadInteractionRow,
    ) => {
      if (current.companyId !== issue.companyId || current.issueId !== issue.id) {
        throw notFound("Interaction not found");
      }
      if (current.kind !== "suggest_tasks") {
        throw unprocessable("Only suggest_tasks interactions can be rejected");
      }
      if (current.status !== "pending") {
        throw conflict("Interaction has already been resolved");
      }

      const [updated] = await db
        .update(issueThreadInteractions)
        .set({
          status: "rejected",
          result: {
            version: 1,
            rejectionReason: input.reason?.trim() || null,
          },
          resolvedByAgentId: actor.agentId ?? null,
          resolvedByUserId: actor.userId ?? null,
          resolvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(
          eq(issueThreadInteractions.id, interactionId),
          eq(issueThreadInteractions.status, "pending"),
        ))
        .returning();

      if (!updated) {
        throw conflict("Interaction has already been resolved");
      }

      await touchIssue(db, issue.id);
      const rejected = hydrateInteraction(updated);
      await emitInteractionResolvedTelemetry(db, rejected);
      return rejected;
    },

    expireRequestConfirmationsSupersededByComment: async (
      issue: { id: string; companyId: string },
      comment: { id: string; createdAt: Date | string; authorUserId?: string | null },
      actor: InteractionActor,
    ) => {
      if (!comment.authorUserId) return [];

      const rows = await db
        .select()
        .from(issueThreadInteractions)
        .where(and(
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
          inArray(issueThreadInteractions.kind, [...USER_COMMENT_SUPERSEDABLE_INTERACTION_KINDS]),
          eq(issueThreadInteractions.status, "pending"),
        ));

      const superseded = rows.filter((row) => {
        if (!isUserCommentSupersedableKind(row.kind)) return false;
        const interaction = hydrateInteraction(row) as UserCommentSupersedableInteraction;
        return (
          shouldSupersedeInteractionOnUserComment(interaction)
          && isCommentAtOrAfterInteraction({
            commentCreatedAt: comment.createdAt,
            interactionCreatedAt: row.createdAt,
          })
        );
      });

      if (superseded.length === 0) return [];

      const now = new Date();
      const expired: IssueThreadInteraction[] = [];
      for (const row of superseded) {
        const [updated] = await db
          .update(issueThreadInteractions)
          .set({
            status: "expired",
            result: buildSupersededByCommentResult(row, comment.id),
            resolvedByAgentId: actor.agentId ?? null,
            resolvedByUserId: actor.userId ?? null,
            resolvedAt: now,
            updatedAt: now,
          })
          .where(and(
            eq(issueThreadInteractions.id, row.id),
            eq(issueThreadInteractions.status, "pending"),
          ))
          .returning();
        if (updated) expired.push(hydrateInteraction(updated));
      }

      if (expired.length > 0) {
        await touchIssue(db, issue.id);
        await emitResolvedInteractionsTelemetry(db, expired);
      }
      return expired;
    },

    expireRequestConfirmationsSupersededByHistoricalComments: async (
      issue: { id: string; companyId: string },
    ) => {
      const [rows, comments] = await Promise.all([
        db
          .select()
          .from(issueThreadInteractions)
          .where(and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            eq(issueThreadInteractions.issueId, issue.id),
            inArray(issueThreadInteractions.kind, [...USER_COMMENT_SUPERSEDABLE_INTERACTION_KINDS]),
            eq(issueThreadInteractions.status, "pending"),
          )),
        db
          .select()
          .from(issueComments)
          .where(and(
            eq(issueComments.companyId, issue.companyId),
            eq(issueComments.issueId, issue.id),
            isNotNull(issueComments.authorUserId),
          ))
          .orderBy(asc(issueComments.createdAt)),
      ]);

      if (rows.length === 0 || comments.length === 0) return [];

      const now = new Date();
      const expired: IssueThreadInteraction[] = [];
      const supersededByComment = new Map<
        string,
        {
          comment: (typeof comments)[number];
          rowIds: string[];
        }
      >();
      for (const row of rows) {
        if (!isUserCommentSupersedableKind(row.kind)) continue;
        const interaction = hydrateInteraction(row) as UserCommentSupersedableInteraction;
        if (!shouldSupersedeInteractionOnUserComment(interaction)) continue;

        const supersedingComment = comments.find((comment) => isCommentAtOrAfterInteraction({
          commentCreatedAt: comment.createdAt,
          interactionCreatedAt: row.createdAt,
        }));
        if (!supersedingComment) continue;

        const group = supersededByComment.get(supersedingComment.id);
        if (group) {
          group.rowIds.push(row.id);
        } else {
          supersededByComment.set(supersedingComment.id, {
            comment: supersedingComment,
            rowIds: [row.id],
          });
        }
      }

      const rowById = new Map(rows.map((row) => [row.id, row] as const));
      for (const { comment, rowIds } of supersededByComment.values()) {
        const commentRows = rowIds
          .map((rowId) => rowById.get(rowId))
          .filter((row): row is IssueThreadInteractionRow => Boolean(row));
        const questionRowIds = commentRows
          .filter((row) => row.kind === "ask_user_questions")
          .map((row) => row.id);
        const confirmationRowIds = commentRows
          .filter((row) => isRequestConfirmationLikeKind(row.kind))
          .map((row) => row.id);

        if (questionRowIds.length > 0) {
          const sampleQuestionRow = commentRows.find((row) => row.kind === "ask_user_questions");
          if (!sampleQuestionRow) continue;
          const updatedRows = await db
            .update(issueThreadInteractions)
            .set({
              status: "expired",
              result: buildSupersededByCommentResult(sampleQuestionRow, comment.id),
              resolvedByAgentId: null,
              resolvedByUserId: comment.authorUserId,
              resolvedAt: now,
              updatedAt: now,
            })
            .where(and(
              inArray(issueThreadInteractions.id, questionRowIds),
              eq(issueThreadInteractions.status, "pending"),
            ))
            .returning();
          expired.push(...updatedRows.map(hydrateInteraction));
        }

        if (confirmationRowIds.length > 0) {
          const sampleConfirmationRow = commentRows.find((row) => isRequestConfirmationLikeKind(row.kind));
          if (!sampleConfirmationRow) continue;
          const updatedRows = await db
            .update(issueThreadInteractions)
            .set({
              status: "expired",
              result: buildSupersededByCommentResult(sampleConfirmationRow, comment.id),
              resolvedByAgentId: null,
              resolvedByUserId: comment.authorUserId,
              resolvedAt: now,
              updatedAt: now,
            })
            .where(and(
              inArray(issueThreadInteractions.id, confirmationRowIds),
              eq(issueThreadInteractions.status, "pending"),
            ))
            .returning();
          expired.push(...updatedRows.map(hydrateInteraction));
        }
      }

      if (expired.length > 0) {
        await touchIssue(db, issue.id);
        await emitResolvedInteractionsTelemetry(db, expired);
      }
      return expired;
    },

    expireStaleRequestConfirmationsForIssueDocument: async (
      issue: { id: string; companyId: string },
      document: { id: string; key: string; latestRevisionId?: string | null; latestRevisionNumber?: number | null } | null,
      actor: InteractionActor,
    ) => {
      const rows = await db
        .select()
        .from(issueThreadInteractions)
        .where(and(
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
          inArray(issueThreadInteractions.kind, [...REQUEST_CONFIRMATION_INTERACTION_KINDS]),
          eq(issueThreadInteractions.status, "pending"),
        ));

      const staleRows = rows.filter((row) => {
        const interaction = hydrateInteraction(row) as RequestConfirmationLikeInteraction;
        const target = interaction.payload.target;
        if (!target || target.type !== "issue_document") return false;
        const targetIssueId = target.issueId ?? issue.id;
        if (targetIssueId !== issue.id) return false;
        if (document && target.documentId && target.documentId !== document.id) return false;
        if (document && target.key !== document.key) return false;
        if (!document) return true;
        return (
          target.revisionId !== document.latestRevisionId
          || (target.revisionNumber != null && target.revisionNumber !== document.latestRevisionNumber)
        );
      });

      if (staleRows.length === 0) return [];

      const now = new Date();
      const expired: IssueThreadInteraction[] = [];
      for (const row of staleRows) {
        const interaction = hydrateInteraction(row) as RequestConfirmationLikeInteraction;
        const target = interaction.payload.target ?? null;
        const currentTarget = buildIssueDocumentTargetFromDocument({
          issueId: issue.id,
          document,
        });
        const [updated] = await db
          .update(issueThreadInteractions)
          .set({
            status: "expired",
            payload: currentTarget
              ? {
                  ...interaction.payload,
                  target: currentTarget,
                }
              : interaction.payload,
            result: {
              version: 1,
              outcome: "stale_target",
              staleTarget: target,
            },
            resolvedByAgentId: actor.agentId ?? null,
            resolvedByUserId: actor.userId ?? null,
            resolvedAt: now,
            updatedAt: now,
          })
          .where(and(
            eq(issueThreadInteractions.id, row.id),
            eq(issueThreadInteractions.status, "pending"),
          ))
          .returning();
        if (updated) expired.push(hydrateInteraction(updated));
      }

      if (expired.length > 0) {
        await touchIssue(db, issue.id);
        await emitResolvedInteractionsTelemetry(db, expired);
      }
      return expired;
    },

    answerQuestions: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      input: RespondIssueThreadInteraction,
      actor: InteractionActor,
    ) => {
      const current = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interactionId))
        .then((rows) => rows[0] ?? null);

      if (!current) throw notFound("Interaction not found");
      if (current.companyId !== issue.companyId || current.issueId !== issue.id) {
        throw notFound("Interaction not found");
      }
      if (current.kind !== "ask_user_questions") {
        throw unprocessable("Only ask_user_questions interactions can be answered");
      }
      if (current.status !== "pending") {
        throw conflict("Interaction has already been resolved");
      }

      const interaction = hydrateInteraction(current) as AskUserQuestionsInteraction;
      const normalizedAnswers = normalizeQuestionAnswers({
        questions: interaction.payload.questions,
        answers: input.answers,
      });

      // Sensitive ceremony: the free-text answers are a one-time authorization
      // secret. Redact them out of the durable result (drop every `otherText`,
      // force `summaryMarkdown` null so the code cannot ride the summary) and
      // divert the raw value(s) to the single-use sink inside the same tx as the
      // status flip. The persisted result records only that a response arrived.
      const isSensitive = interaction.payload.sensitiveResponse === true;
      const sensitiveValues = isSensitive
        ? normalizedAnswers
            .map((answer) => answer.otherText?.trim() ?? "")
            .filter((value) => value.length > 0)
        : [];
      const persistedResult = isSensitive
        ? {
            version: 1 as const,
            answers: normalizedAnswers.map((answer) => ({
              questionId: answer.questionId,
              optionIds: answer.optionIds,
            })),
            authorizationResponseReceived: true,
            summaryMarkdown: null,
          }
        : {
            version: 1 as const,
            answers: normalizedAnswers,
            summaryMarkdown: input.summaryMarkdown ?? null,
          };

      const now = new Date();
      const result = await db.transaction(async (tx) => {
        const [updated] = await tx
          .update(issueThreadInteractions)
          .set({
            status: "answered",
            result: persistedResult,
            resolvedByAgentId: actor.agentId ?? null,
            resolvedByUserId: actor.userId ?? null,
            resolvedAt: now,
            updatedAt: now,
          })
          .where(and(
            eq(issueThreadInteractions.id, interactionId),
            eq(issueThreadInteractions.status, "pending"),
          ))
          .returning();

        if (!updated) {
          throw conflict("Interaction has already been resolved");
        }

        // Divert the raw secret to the sink, atomic with the answered-status CAS.
        if (isSensitive && sensitiveValues.length > 0) {
          await sensitiveInteractionInputService(tx as unknown as Db).put({
            companyId: issue.companyId,
            interactionId,
            value: sensitiveValues.join("\n"),
            ttlMs: SENSITIVE_INTERACTION_INPUT_TTL_MS,
          });
        }

        // wake_assignee_on_respond: hand the ceremony issue back to the minting
        // agent inside the same tx as the answered-status CAS, mirroring accept.
        let continuationIssue: IssueWakeTarget | null = null;
        if (current.continuationPolicy === "wake_assignee_on_respond") {
          const issueContext = await tx
            .select({
              id: issues.id,
              companyId: issues.companyId,
              status: issues.status,
              assigneeAgentId: issues.assigneeAgentId,
              assigneeUserId: issues.assigneeUserId,
            })
            .from(issues)
            .where(eq(issues.id, issue.id))
            .then((rows: IssueResolutionContext[]) => rows[0] ?? null);
          if (!issueContext || issueContext.companyId !== issue.companyId) {
            throw notFound("Issue not found");
          }
          const continuationAgentId = resolveRespondContinuationAgent({
            issue: issueContext,
            current,
            actor,
          });
          if (continuationAgentId) {
            const returnStatus = issueContext.status === "blocked" ? "blocked" : "todo";
            const returnedIssue = await issueService(db).update(issue.id, {
              status: returnStatus,
              assigneeAgentId: continuationAgentId,
              assigneeUserId: null,
              actorAgentId: actor.agentId ?? null,
              actorUserId: actor.userId ?? null,
            }, tx);
            if (!returnedIssue || returnedIssue.assigneeAgentId !== continuationAgentId) {
              throw unprocessable(
                "Failed to reassign issue to continuation agent after respond",
                {
                  code: "continuation_reassign_failed",
                  continuationAgentId,
                  returnedAssigneeAgentId: returnedIssue?.assigneeAgentId ?? null,
                  returnedAssigneeUserId: returnedIssue?.assigneeUserId ?? null,
                  interactionId: current.id,
                  issueId: issue.id,
                },
              );
            }
            continuationIssue = {
              id: returnedIssue.id,
              assigneeAgentId: returnedIssue.assigneeAgentId ?? null,
              assigneeUserId: returnedIssue.assigneeUserId ?? null,
              status: returnedIssue.status,
            };
          } else {
            await touchIssue(tx, issue.id);
          }
        } else {
          await touchIssue(tx, issue.id);
        }

        return { updated, continuationIssue };
      });

      const answered = hydrateInteraction(result.updated);
      await emitInteractionResolvedTelemetry(db, answered);
      return { interaction: answered, continuationIssue: result.continuationIssue };
    },

    cancelQuestions: async (
      issue: { id: string; companyId: string },
      interactionId: string,
      input: CancelIssueThreadInteraction,
      actor: InteractionActor,
    ) => {
      const data = cancelIssueThreadInteractionSchema.parse(input);
      const current = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interactionId))
        .then((rows) => rows[0] ?? null);

      if (!current) throw notFound("Interaction not found");
      if (current.companyId !== issue.companyId || current.issueId !== issue.id) {
        throw notFound("Interaction not found");
      }
      if (current.kind !== "ask_user_questions") {
        throw unprocessable("Only ask_user_questions interactions can be cancelled");
      }
      if (current.status !== "pending") {
        throw conflict("Interaction has already been resolved");
      }

      const reason = data.reason?.trim() || null;
      const [updated] = await db
        .update(issueThreadInteractions)
        .set({
          status: "cancelled",
          result: {
            version: 1,
            answers: [],
            cancelled: true,
            cancellationReason: reason,
            summaryMarkdown: null,
          },
          resolvedByAgentId: actor.agentId ?? null,
          resolvedByUserId: actor.userId ?? null,
          resolvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(
          eq(issueThreadInteractions.id, interactionId),
          eq(issueThreadInteractions.status, "pending"),
        ))
        .returning();

      if (!updated) {
        throw conflict("Interaction has already been resolved");
      }

      await touchIssue(db, issue.id);
      const cancelled = hydrateInteraction(updated);
      await emitInteractionResolvedTelemetry(db, cancelled);
      return cancelled;
    },
  };
}
