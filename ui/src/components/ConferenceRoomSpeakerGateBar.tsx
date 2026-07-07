import { useEffect, useState, type ReactNode } from "react";
import {
  CONFERENCE_ROOM_SPEAKER_REQUEST_TTL_MS,
  formatAgentComposerRespondingLabel,
  formatSpeakerGatePendingLabel,
  speakerGateCountdownProgress,
  type ConferenceRoomSpeakerRequest,
} from "@paperclipai/shared";
import { cn } from "../lib/utils";

const COMPOSER_STATUS_ROW_CLASS =
  "flex min-h-5 items-center gap-2 px-1 text-xs text-muted-foreground";

function TypingDots({ label }: { label: string }) {
  return (
    <span className="typing-dots shrink-0" aria-label={label}>
      <span />
      <span />
      <span />
    </span>
  );
}

function ConferenceRoomComposerStatusRow({
  label,
  trailing,
  footer,
}: {
  label: string;
  trailing?: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="px-1">
      <div className={COMPOSER_STATUS_ROW_CLASS}>
        <span className="shrink-0">{label}</span>
        <TypingDots label={label} />
        {trailing ? <div className="ml-auto shrink-0">{trailing}</div> : null}
      </div>
      {footer}
    </div>
  );
}

function SpeakerGatePendingRow({
  request,
  progress,
  remainingMs,
  onApprove,
}: {
  request: ConferenceRoomSpeakerRequest;
  progress: number;
  remainingMs: number;
  onApprove: (requestId: string) => void;
}) {
  const widthPct = Math.max(0, Math.min(100, progress * 100));
  const pendingLabel = formatSpeakerGatePendingLabel(request.agentName);

  return (
    <ConferenceRoomComposerStatusRow
      label={pendingLabel}
      trailing={
        <button
          type="button"
          className="text-muted-foreground transition-colors duration-150 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onClick={() => onApprove(request.id)}
        >
          Approve
        </button>
      }
      footer={
        <>
          <div
            className="relative mt-0.5 h-px w-full bg-border/20"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(widthPct)}
            aria-label={`Time remaining for ${request.agentName} to speak`}
          >
            <div
              className="absolute inset-y-0 left-0 bg-muted-foreground/30 transition-[width] duration-200 ease-linear motion-reduce:transition-none"
              style={{ width: `${widthPct}%` }}
            />
          </div>
          <span className="sr-only">
            {Math.ceil(remainingMs / 1000)} seconds remaining to approve
          </span>
        </>
      }
    />
  );
}

export function ConferenceRoomSpeakerGateBar({
  pendingSpeakers,
  respondingLabels,
  onApprove,
  className,
}: {
  pendingSpeakers: ConferenceRoomSpeakerRequest[];
  respondingLabels: string[];
  onApprove: (requestId: string) => void;
  className?: string;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (pendingSpeakers.length === 0) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [pendingSpeakers.length]);

  if (pendingSpeakers.length === 0 && respondingLabels.length === 0) return null;

  return (
    <div className={cn("space-y-1", className)}>
      {pendingSpeakers.map((request) => {
        const remainingMs = Math.max(0, request.expiresAtMs - now);
        const progress = speakerGateCountdownProgress(
          remainingMs,
          CONFERENCE_ROOM_SPEAKER_REQUEST_TTL_MS,
        );

        return (
          <SpeakerGatePendingRow
            key={request.id}
            request={request}
            progress={progress}
            remainingMs={remainingMs}
            onApprove={onApprove}
          />
        );
      })}
      {respondingLabels.map((label) => (
        <ConferenceRoomComposerStatusRow
          key={label}
          label={formatAgentComposerRespondingLabel(label)}
        />
      ))}
    </div>
  );
}
