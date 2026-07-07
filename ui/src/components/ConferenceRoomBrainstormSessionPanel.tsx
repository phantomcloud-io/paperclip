import { useMemo } from "react";
import {
  filterBrainstormSessionTranscript,
  resolveActiveBrainstormSessionId,
  type RoomMessage,
} from "@paperclipai/shared";

function excerptBody(body: string, max = 120): string {
  const trimmed = body.replace(/\s+/g, " ").trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

export function ConferenceRoomBrainstormSessionPanel({
  messages,
  conversationMode,
  authorLabel,
}: {
  messages: RoomMessage[];
  conversationMode: string;
  authorLabel: (message: RoomMessage) => string;
}) {
  const transcript = useMemo(() => {
    if (conversationMode !== "brainstorm") return [];
    const sessionId = resolveActiveBrainstormSessionId(messages);
    if (!sessionId) return [];
    return filterBrainstormSessionTranscript(messages, sessionId);
  }, [messages, conversationMode]);

  if (transcript.length === 0) return null;

  return (
    <div className="border-b border-border px-4 py-3">
      <h2 className="text-sm font-semibold">This brainstorm</h2>
      <p className="mt-0.5 text-xs text-muted-foreground">
        {transcript.length} message{transcript.length === 1 ? "" : "s"} in the current session
      </p>
      <ul className="mt-2 max-h-[min(24vh,160px)] space-y-1.5 overflow-y-auto">
        {transcript.slice(-8).map((message) => (
          <li
            key={message.id}
            className="rounded-md border border-border/60 bg-muted/20 px-2 py-1.5 text-xs"
          >
            <span className="font-medium text-foreground">{authorLabel(message)}</span>
            <span className="text-muted-foreground"> · </span>
            <span className="text-muted-foreground">{excerptBody(message.body)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
