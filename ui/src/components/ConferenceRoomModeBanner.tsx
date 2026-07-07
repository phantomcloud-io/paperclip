import { useEffect, useMemo, useState } from "react";
import {
  formatBrainstormCountdown,
  resolveBrainstormExpiresAtMs,
  BRAINSTORM_EXTEND_THRESHOLD_MS,
} from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { cn } from "../lib/utils";

/** Brainstorm-only banner for the top of the chat thread. */
export function ConferenceRoomModeBanner({
  modeExpiresAt,
  modeStartedAt,
  modeObjective,
  onEndBrainstorm,
  onForceStopBrainstorm,
  onExtendBrainstorm,
  busy,
  className,
}: {
  modeExpiresAt: Date | string | null;
  modeStartedAt: Date | string | null;
  modeObjective?: string | null;
  onEndBrainstorm: () => void;
  onForceStopBrainstorm?: () => void;
  onExtendBrainstorm?: () => void;
  busy?: boolean;
  className?: string;
}) {
  const [forceStopOpen, setForceStopOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const expiresMs = resolveBrainstormExpiresAtMs(modeExpiresAt, modeStartedAt);
  const remainingMs = expiresMs ? expiresMs - now : null;
  const showExtend =
    remainingMs != null &&
    remainingMs > 0 &&
    remainingMs <= BRAINSTORM_EXTEND_THRESHOLD_MS &&
    Boolean(onExtendBrainstorm);

  useEffect(() => {
    if (!expiresMs) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expiresMs]);

  const countdownLabel = useMemo(() => {
    if (!expiresMs) return null;
    return formatBrainstormCountdown(expiresMs - now);
  }, [expiresMs, now]);

  const textActionClass =
    "h-auto min-h-0 px-1.5 py-0 text-xs font-normal shadow-none hover:bg-transparent";
  const destructiveTextActionClass = cn(
    textActionClass,
    "text-destructive hover:text-destructive/80",
  );

  return (
    <>
      <div className={cn("block w-full min-w-0 max-w-none", className)}>
        <div className="flex w-full items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-500/10 px-3 py-1 text-xs text-amber-950 dark:border-amber-500/35 dark:bg-amber-500/[0.12] dark:text-amber-50">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-medium">Brainstorming Session</span>
            {countdownLabel ? (
              <span className="shrink-0 translate-y-px font-mono text-xs tabular-nums opacity-80">
                {countdownLabel}
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {showExtend ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={textActionClass}
                disabled={busy}
                onClick={onExtendBrainstorm}
              >
                +15m
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={textActionClass}
              disabled={busy}
              onClick={onEndBrainstorm}
            >
              End
            </Button>
            {onForceStopBrainstorm ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={destructiveTextActionClass}
                disabled={busy}
                onClick={() => setForceStopOpen(true)}
              >
                Force Stop
              </Button>
            ) : null}
          </div>
        </div>
        {modeObjective?.trim() ? (
          <div className="border-b border-amber-500/30 bg-amber-500/[0.06] px-3 py-0.5 text-[11px] leading-snug text-muted-foreground dark:bg-amber-500/[0.08]">
            Objective: <span className="text-foreground">{modeObjective.trim()}</span>
          </div>
        ) : null}
      </div>

      {onForceStopBrainstorm ? (
        <AlertDialog open={forceStopOpen} onOpenChange={setForceStopOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Force stop brainstorm?</AlertDialogTitle>
              <AlertDialogDescription>
                This immediately cancels any in-flight AI streams and returns the room to Discussion.
                The transcript is kept, but no summary is generated. Use End if you want a CEO wrap-up
                instead.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                disabled={busy}
                onClick={() => {
                  setForceStopOpen(false);
                  onForceStopBrainstorm();
                }}
              >
                Force Stop
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </>
  );
}
