import { CONFERENCE_ROOM_FORCE_STOP_ABORT_REASON } from "@paperclipai/shared";
import { forceReleaseConferenceRoomFloor } from "./conference-room-floor.js";

const abortControllersByRoom = new Map<string, Set<AbortController>>();

export function registerConferenceRoomStreamAbort(
  roomId: string,
  controller: AbortController,
): () => void {
  let set = abortControllersByRoom.get(roomId);
  if (!set) {
    set = new Set();
    abortControllersByRoom.set(roomId, set);
  }
  set.add(controller);
  return () => {
    const current = abortControllersByRoom.get(roomId);
    if (!current) return;
    current.delete(controller);
    if (current.size === 0) {
      abortControllersByRoom.delete(roomId);
    }
  };
}

export function abortConferenceRoomStreams(roomId: string): number {
  forceReleaseConferenceRoomFloor(roomId);
  const set = abortControllersByRoom.get(roomId);
  if (!set || set.size === 0) return 0;
  for (const controller of set) {
    controller.abort(CONFERENCE_ROOM_FORCE_STOP_ABORT_REASON);
  }
  const count = set.size;
  abortControllersByRoom.delete(roomId);
  return count;
}

export function conferenceRoomStreamAbortCount(roomId: string): number {
  return abortControllersByRoom.get(roomId)?.size ?? 0;
}
