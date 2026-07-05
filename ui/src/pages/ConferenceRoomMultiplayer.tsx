import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Proposal, RoomMessage, RoomPresenceParticipant } from "@paperclipai/shared";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { conferenceRoomsApi } from "../api/conferenceRooms";
import { accessApi } from "../api/access";
import { authApi } from "../api/auth";
import { MarkdownBody } from "../components/MarkdownBody";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { ChatComposer } from "../components/ChatComposer";
import { ActivityFeed } from "../components/ActivityFeed";
import { buildCompanyUserLabelMap } from "../lib/company-members";
import { formatAssigneeUserLabel } from "../lib/assignees";
import { queryKeys } from "../lib/queryKeys";
import { cn, formatDateTime } from "../lib/utils";
import { copyTextToClipboard } from "../lib/clipboard";
import { useToast } from "../context/ToastContext";
import { UserPlus, CheckCircle2, Ban, Briefcase } from "lucide-react";

function initialsForName(name: string) {
  const parts = name.trim().split(/\s+/);
  return (((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase()) || "?";
}

function presenceLabel(participant: RoomPresenceParticipant) {
  return participant.name?.trim() || participant.userId.slice(0, 8);
}

type ProposalWithDecision = Proposal & { decisionId?: string | null };

const MARKDOWN_CLASS =
  "max-w-full overflow-visible [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_pre]:max-w-full [&_pre]:overflow-x-auto";

export function ConferenceRoomMultiplayer() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [input, setInput] = useState("");
  const [proposalTitle, setProposalTitle] = useState("");
  const [proposalBody, setProposalBody] = useState("");
  const [inviteUserId, setInviteUserId] = useState("");
  const [errorText, setErrorText] = useState("");
  const [statusText, setStatusText] = useState("");
  const [optimisticMessage, setOptimisticMessage] = useState<string | null>(null);
  const [streamingText, setStreamingText] = useState("");
  const [sending, setSending] = useState(false);
  const [presentParticipants, setPresentParticipants] = useState<RoomPresenceParticipant[]>([]);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const liveSourceRef = useRef<EventSource | null>(null);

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

  const invalidateRoom = useCallback(async () => {
    if (!roomId) return;
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["conference-room", roomId], refetchType: "active" }),
      queryClient.invalidateQueries({ queryKey: ["conference-room-messages", roomId], refetchType: "active" }),
      queryClient.invalidateQueries({ queryKey: ["conference-room-proposals", roomId], refetchType: "active" }),
    ]);
  }, [queryClient, roomId]);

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

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messagesQuery.data?.length]);

  const postMessage = useMutation({
    mutationFn: async (body: string) => {
      if (!roomId) throw new Error("Conference Room is not ready");
      const controller = new AbortController();
      const fetchTimeout = setTimeout(() => controller.abort(), 130_000);
      const res = await fetch(`/api/conference-rooms/${encodeURIComponent(roomId)}/facilitator/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ body }),
        signal: controller.signal,
      });
      clearTimeout(fetchTimeout);

      if (!res.ok || !res.body) {
        let message = "Conference Room stream not available";
        try {
          const payload = (await res.json()) as { error?: string };
          if (payload.error) message = payload.error;
        } catch {
          // ignore
        }
        throw new Error(message);
      }

      setStatusText("CEO is responding…");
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
            setStreamingText(accumulated);
            setStatusText("");
          } else if (event.type === "error") {
            throw new Error(event.message || "CEO could not respond");
          }
        }
      }

      setStreamingText("");
      setStatusText("");
      return accumulated;
    },
    onMutate: (body: string) => {
      setOptimisticMessage(body);
      setSending(true);
      setStreamingText("");
      setErrorText("");
      setStatusText("Connecting…");
    },
    onSuccess: async () => {
      setOptimisticMessage(null);
      setSending(false);
      setInput("");
      setErrorText("");
      await invalidateRoom();
    },
    onError: (err: Error) => {
      setOptimisticMessage(null);
      setSending(false);
      setStreamingText("");
      setStatusText("");
      setErrorText(err.message);
    },
  });

  const inviteMember = useMutation({
    mutationFn: (userId: string) => conferenceRoomsApi.inviteMember(roomId!, { userId }),
    onSuccess: async () => {
      setInviteUserId("");
      setStatusText("Member invited");
      setErrorText("");
      await invalidateRoom();
    },
    onError: (err: Error) => setErrorText(err.message),
  });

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

  const messages: RoomMessage[] = messagesQuery.data ?? [];
  const proposals: ProposalWithDecision[] = proposalsQuery.data ?? [];
  const members = roomQuery.data?.members ?? [];
  const participants = roomQuery.data?.participants ?? [];
  const directoryUsers = directoryQuery.data?.users ?? [];
  const userLabelMap = useMemo(
    () => buildCompanyUserLabelMap(directoryUsers),
    [directoryUsers],
  );

  const authorLabelForMessage = useCallback(
    (message: RoomMessage) => {
      if (message.authorType === "agent" && message.authorAgentId) {
        const participant = participants.find((row) => row.agentId === message.authorAgentId);
        if (participant?.role === "facilitator") return "CEO";
        return "Agent";
      }
      return (
        formatAssigneeUserLabel(message.authorUserId, currentUserId, userLabelMap) ??
        message.authorType
      );
    },
    [participants, currentUserId, userLabelMap],
  );

  const optimisticAuthorLabel = useMemo(
    () => formatAssigneeUserLabel(currentUserId, currentUserId, userLabelMap) ?? "You",
    [currentUserId, userLabelMap],
  );

  const inviteCandidates = useMemo(() => {
    const inRoom = new Set(members.map((member) => member.userId));
    return directoryUsers.filter((entry) => entry.principalId && !inRoom.has(entry.principalId));
  }, [directoryUsers, members]);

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

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <h1 className="text-sm font-semibold">
              {roomQuery.data?.title ?? "Conference Room"}
            </h1>
            <p className="text-xs text-muted-foreground">
              {members.length} member{members.length === 1 ? "" : "s"} · multiplayer
              {presentParticipants.length > 0
                ? ` · ${presentParticipants.length} here now`
                : null}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canInviteConsultant ? (
              <Button
                size="sm"
                variant="outline"
                disabled={createConsultantInvite.isPending}
                onClick={() => createConsultantInvite.mutate()}
              >
                <Briefcase className="mr-1 h-3.5 w-3.5" />
                Invite consultant
              </Button>
            ) : null}
            <select
              className="h-8 rounded-md border border-border bg-background px-2 text-xs"
              value={inviteUserId}
              onChange={(event) => setInviteUserId(event.target.value)}
              aria-label="Invite company member"
            >
              <option value="">Invite member…</option>
              {inviteCandidates.map((entry) => {
                const label = entry.user?.name || entry.user?.email || entry.principalId;
                return (
                  <option key={entry.principalId} value={entry.principalId}>
                    {label}
                  </option>
                );
              })}
            </select>
            <Button
              size="sm"
              variant="outline"
              disabled={!inviteUserId || inviteMember.isPending}
              onClick={() => inviteMember.mutate(inviteUserId)}
            >
              <UserPlus className="mr-1 h-3.5 w-3.5" />
              Invite
            </Button>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          <div className="mx-auto flex max-w-3xl flex-col gap-3">
            {messagesQuery.isPending ? (
              <p className="text-sm text-muted-foreground">Loading conversation…</p>
            ) : messagesQuery.isError ? (
              <p className="text-sm text-destructive">
                {(messagesQuery.error as Error).message || "Failed to load conversation"}
              </p>
            ) : messages.length === 0 && !optimisticMessage ? (
              <p className="text-sm text-muted-foreground">
                No messages yet. Invite a company member and start the discussion.
              </p>
            ) : (
              <>
              {messages.map((message) => (
                <div key={message.id} className="flex justify-start">
                  <div
                    className={cn(
                      "min-w-0 max-w-[85%] break-words rounded-2xl border border-border bg-card px-3 py-2 text-sm",
                    )}
                  >
                    <div className="mb-1 text-xs text-muted-foreground">
                      {authorLabelForMessage(message)}
                      {" · "}
                      {formatDateTime(message.createdAt)}
                    </div>
                    <MarkdownBody className={MARKDOWN_CLASS}>{message.body}</MarkdownBody>
                  </div>
                </div>
              ))}
              {optimisticMessage ? (
                <div className="flex justify-start">
                  <div className="min-w-0 max-w-[85%] break-words rounded-2xl border border-border bg-card px-3 py-2 text-sm">
                    <div className="mb-1 text-xs text-muted-foreground">{optimisticAuthorLabel} · now</div>
                    <MarkdownBody className={MARKDOWN_CLASS}>{optimisticMessage}</MarkdownBody>
                  </div>
                </div>
              ) : null}
              {streamingText || (sending && statusText) ? (
                <div className="flex justify-start">
                  <div className="min-w-0 max-w-[85%] break-words rounded-2xl border border-border bg-card px-3 py-2 text-sm">
                    <div className="mb-1 text-xs text-muted-foreground">CEO · responding</div>
                    {streamingText ? (
                      <MarkdownBody className={MARKDOWN_CLASS}>{streamingText}</MarkdownBody>
                    ) : (
                      <p className="text-sm text-muted-foreground">{statusText || "CEO is responding…"}</p>
                    )}
                  </div>
                </div>
              ) : null}
              </>
            )}
            <div ref={messagesEndRef} />
          </div>
        </div>

        {(errorText || statusText) && (
          <div className="border-t border-border px-4 py-2 text-xs">
            {errorText ? (
              <span className="text-destructive">{errorText}</span>
            ) : (
              <span className="text-muted-foreground">{statusText}</span>
            )}
          </div>
        )}

        <div className="border-t border-border p-3">
          <ChatComposer
            value={input}
            onChange={setInput}
            onSubmit={() => {
              const body = input.trim();
              if (!body || !roomId || sending || postMessage.isPending) return;
              postMessage.mutate(body);
            }}
            disabled={!roomId || sending || postMessage.isPending}
            placeholder="Message the room…"
          />
        </div>
      </div>

      {/* Right rail: people in room (presence) + proposals + compact activity.
          Conversation stays full-height on the left; activity does not need much vertical space. */}
      <aside className="flex w-[360px] shrink-0 flex-col border-l border-border">
        <div className="border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold">In this room</h2>
          <p className="text-xs text-muted-foreground">
            {presentParticipants.length > 0
              ? `${presentParticipants.length} here now`
              : "No one connected yet"}
          </p>
          <div
            className="mt-2 flex flex-wrap items-center gap-1.5"
            aria-label="Currently in the room"
          >
            {presentParticipants.length === 0 ? (
              <p className="text-xs text-muted-foreground">Open the room on another account to see presence.</p>
            ) : (
              presentParticipants.map((participant) => {
                const label = presenceLabel(participant);
                return (
                  <div
                    key={participant.userId}
                    className="flex items-center gap-1.5 rounded-full border border-border bg-muted/40 py-0.5 pl-0.5 pr-2"
                    title={label}
                  >
                    <Avatar size="sm" className="size-5">
                      {participant.image ? (
                        <AvatarImage src={participant.image} alt={label} />
                      ) : null}
                      <AvatarFallback className="text-[10px]">
                        {initialsForName(label)}
                      </AvatarFallback>
                    </Avatar>
                    <span className="max-w-[8rem] truncate text-xs text-foreground">
                      {label}
                    </span>
                    <span
                      className="size-1.5 shrink-0 rounded-full bg-emerald-500"
                      aria-hidden
                    />
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold">Proposals</h2>
          <p className="text-xs text-muted-foreground">
            Decision-first: approve creates an immutable decision, then assign to CEO.
          </p>
        </div>

        <div className="space-y-3 border-b border-border p-4">
          <input
            className="h-8 w-full rounded-md border border-border bg-background px-2 text-sm"
            placeholder="Proposal title"
            value={proposalTitle}
            onChange={(event) => setProposalTitle(event.target.value)}
          />
          <textarea
            className="min-h-[72px] w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
            placeholder="Proposal body (markdown)"
            value={proposalBody}
            onChange={(event) => setProposalBody(event.target.value)}
          />
          <Button
            size="sm"
            disabled={!proposalTitle.trim() || createProposal.isPending || !roomId}
            onClick={() => createProposal.mutate()}
          >
            New proposal
          </Button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          {proposals.length === 0 ? (
            <p className="text-xs text-muted-foreground">No proposals yet.</p>
          ) : (
            proposals.map((proposal) => (
              <div key={proposal.id} className="rounded-lg border border-border bg-card p-3">
                <div className="mb-1 flex items-start justify-between gap-2">
                  <h3 className="text-sm font-medium">{proposal.title}</h3>
                  <span className="text-[10px] uppercase tracking-wide text-muted-foreground">
                    {proposal.status}
                  </span>
                </div>
                {proposal.body ? (
                  <div className="mb-2 line-clamp-3 text-xs text-muted-foreground">
                    {proposal.body}
                  </div>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  {["open", "in_approval"].includes(proposal.status) ? (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={approveProposal.isPending || rejectProposal.isPending}
                        onClick={() => approveProposal.mutate(proposal.id)}
                      >
                        <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
                        Approve
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={approveProposal.isPending || rejectProposal.isPending}
                        onClick={() => rejectProposal.mutate(proposal.id)}
                      >
                        <Ban className="mr-1 h-3.5 w-3.5" />
                        Reject
                      </Button>
                    </>
                  ) : null}
                  {proposal.status === "approved" && proposal.decisionId ? (
                    <Button
                      size="sm"
                      disabled={assignToCeo.isPending}
                      onClick={() => assignToCeo.mutate(proposal.decisionId!)}
                    >
                      <Briefcase className="mr-1 h-3.5 w-3.5" />
                      Assign to CEO
                    </Button>
                  ) : null}
                </div>
              </div>
            ))
          )}
        </div>

        <div className="max-h-36 shrink-0 overflow-y-auto border-t border-border">
          <div className="px-4 py-2 text-xs font-medium text-muted-foreground">Agent feed</div>
          <ActivityFeed />
        </div>
      </aside>
    </div>
  );
}
