import { useCallback, useEffect, useRef, useState } from "react";
import {
  CONFERENCE_ROOM_SPEAKER_REQUEST_TTL_MS,
  shouldAutoApproveSpeakerRequest,
  type ConferenceRoomSpeakerRequest,
  type ConferenceRoomSpeakerTriggerKind,
} from "@paperclipai/shared";

type QueuedSpeakerRun = {
  run: () => Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
};

export function useConferenceRoomSpeakerGate() {
  const [pendingSpeakers, setPendingSpeakers] = useState<ConferenceRoomSpeakerRequest[]>([]);
  const runnersRef = useRef<Map<string, QueuedSpeakerRun>>(new Map());
  const expiryTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const clearExpiryTimer = useCallback((requestId: string) => {
    const timer = expiryTimersRef.current.get(requestId);
    if (timer) {
      clearTimeout(timer);
      expiryTimersRef.current.delete(requestId);
    }
  }, []);

  const removePending = useCallback(
    (requestId: string) => {
      clearExpiryTimer(requestId);
      runnersRef.current.delete(requestId);
      setPendingSpeakers((current) => current.filter((row) => row.id !== requestId));
    },
    [clearExpiryTimer],
  );

  const declineSpeaker = useCallback(
    (requestId: string, reason: "declined" | "expired" = "declined") => {
      const entry = runnersRef.current.get(requestId);
      if (!entry) return;
      removePending(requestId);
      entry.reject(
        new Error(reason === "expired" ? "Speaker request expired" : "Speaker request declined"),
      );
    },
    [removePending],
  );

  const approveSpeaker = useCallback(
    async (requestId: string) => {
      const entry = runnersRef.current.get(requestId);
      if (!entry) return;
      removePending(requestId);
      try {
        await entry.run();
        entry.resolve();
      } catch (error) {
        entry.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    [removePending],
  );

  const requestSpeaker = useCallback(
    async (input: {
      agentId: string;
      agentName: string;
      triggerKind: ConferenceRoomSpeakerTriggerKind;
      run: () => Promise<void>;
    }) => {
      if (shouldAutoApproveSpeakerRequest(input.triggerKind)) {
        await input.run();
        return;
      }

      const requestId = crypto.randomUUID();
      const expiresAtMs = Date.now() + CONFERENCE_ROOM_SPEAKER_REQUEST_TTL_MS;

      await new Promise<void>((resolve, reject) => {
        runnersRef.current.set(requestId, { run: input.run, resolve, reject });
        setPendingSpeakers((current) => [
          ...current,
          {
            id: requestId,
            agentId: input.agentId,
            agentName: input.agentName,
            triggerKind: input.triggerKind,
            expiresAtMs,
          },
        ]);

        const timer = setTimeout(() => {
          declineSpeaker(requestId, "expired");
        }, CONFERENCE_ROOM_SPEAKER_REQUEST_TTL_MS);
        expiryTimersRef.current.set(requestId, timer);
      });
    },
    [declineSpeaker],
  );

  useEffect(() => {
    const timers = expiryTimersRef.current;
    const runners = runnersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const entry of runners.values()) {
        entry.reject(new Error("Speaker gate unmounted"));
      }
      runners.clear();
    };
  }, []);

  return {
    pendingSpeakers,
    requestSpeaker,
    approveSpeaker,
    declineSpeaker,
  };
}
