import {
  MAX_CONCURRENT_ADVISOR_STREAMS_PER_ROOM,
  MAX_CONCURRENT_CONFERENCE_ROOM_STREAMS_GLOBAL,
} from "@paperclipai/shared";

let liveFacilitatorStreams = 0;
const liveAdvisorStreamsByRoom = new Map<string, number>();

export function getLiveFacilitatorStreamCount(): number {
  return liveFacilitatorStreams;
}

export function getLiveAdvisorStreamCount(roomId: string): number {
  return liveAdvisorStreamsByRoom.get(roomId) ?? 0;
}

export function getLiveConferenceRoomStreamCount(): number {
  let advisorTotal = 0;
  for (const count of liveAdvisorStreamsByRoom.values()) advisorTotal += count;
  return liveFacilitatorStreams + advisorTotal;
}

export type StreamSlotKind = "facilitator" | "advisor";

export function tryAcquireConferenceRoomStreamSlot(
  kind: StreamSlotKind,
  roomId?: string,
): { ok: true; release: () => void } | { ok: false; code: string; error: string } {
  if (getLiveConferenceRoomStreamCount() >= MAX_CONCURRENT_CONFERENCE_ROOM_STREAMS_GLOBAL) {
    return {
      ok: false,
      code: "CONFERENCE_ROOM_STREAM_BUSY",
      error: "Too many concurrent Conference Room streams — retry shortly",
    };
  }

  if (kind === "facilitator") {
    liveFacilitatorStreams += 1;
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        liveFacilitatorStreams = Math.max(0, liveFacilitatorStreams - 1);
      },
    };
  }

  if (!roomId) {
    return { ok: false, code: "INVALID_STREAM", error: "Advisor streams require a room id" };
  }

  const current = getLiveAdvisorStreamCount(roomId);
  if (current >= MAX_CONCURRENT_ADVISOR_STREAMS_PER_ROOM) {
    return {
      ok: false,
      code: "ADVISOR_STREAM_BUSY",
      error: `At most ${MAX_CONCURRENT_ADVISOR_STREAMS_PER_ROOM} advisor streams can run in this room — wait for one to finish`,
    };
  }

  liveAdvisorStreamsByRoom.set(roomId, current + 1);
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      const next = Math.max(0, (liveAdvisorStreamsByRoom.get(roomId) ?? 1) - 1);
      if (next === 0) liveAdvisorStreamsByRoom.delete(roomId);
      else liveAdvisorStreamsByRoom.set(roomId, next);
    },
  };
}

/** Test-only reset helper. */
export function resetConferenceRoomStreamLimitsForTests(): void {
  liveFacilitatorStreams = 0;
  liveAdvisorStreamsByRoom.clear();
}
