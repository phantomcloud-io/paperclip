import { useEffect, useMemo, useState } from "react";
import {
  formatBrainstormCountdown,
  resolveBrainstormExpiresAtMs,
} from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { cn } from "../lib/utils";

/** Brainstorm-only banner for the top of the chat thread. */
export function ConferenceRoomModeBanner({
  modeExpiresAt,
  modeStartedAt,
  modeObjective,
  onEndBrainstorm,
  busy,
  className,
}: {
  modeExpiresAt: Date | string | null;
  modeStartedAt: Date | string | null;
  modeObjective?: string | null;
  onEndBrainstorm: () => void;
  busy?: boolean;
  className?: string;
}) {
  const [now, setNow] = useState(() => Date.now());
  const expiresMs = resolveBrainstormExpiresAtMs(modeExpiresAt, modeStartedAt);

  useEffect(() => {
    if (!expiresMs) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expiresMs]);

  const countdownLabel = useMemo(() => {
    if (!expiresMs) return null;
    return formatBrainstormCountdown(expiresMs - now);
  }, [expiresMs, now]);

  return (
    <div className={cn("block w-full min-w-0 max-w-none", className)}>
      <div className="flex w-full items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-500/10 px-3 py-1 text-xs text-amber-950 dark:border-amber-500/35 dark:bg-amber-500/[0.12] dark:text-amber-50">
        <span className="min-w-0 truncate font-medium">Brainstorming Session</span>
        <div className="flex shrink-0 items-center gap-2">
          {countdownLabel ? (
            <span className="font-mono text-[11px] tabular-nums opacity-80">{countdownLabel}</span>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-xs border-current/20 bg-background/40 hover:bg-background/60"
            disabled={busy}
            onClick={onEndBrainstorm}
          >
            End
          </Button>
        </div>
      </div>
      {modeObjective?.trim() ? (
        <div className="border-b border-amber-500/30 bg-amber-500/[0.06] px-3 py-0.5 text-[11px] leading-snug text-muted-foreground dark:bg-amber-500/[0.08]">
          Objective: <span className="text-foreground">{modeObjective.trim()}</span>
        </div>
      ) : null}
    </div>
  );
}
