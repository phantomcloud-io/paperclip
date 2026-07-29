import { randomUUID } from "node:crypto";

export type ConferenceRoomFloorKind = "facilitator" | "advisor";

type RoomFloorHolder = {
  leaseId: string;
  roomId: string;
  kind: ConferenceRoomFloorKind;
  agentId: string | null;
};

const holdersByRoom = new Map<string, RoomFloorHolder>();

export function getConferenceRoomFloorHolder(roomId: string): RoomFloorHolder | null {
  return holdersByRoom.get(roomId) ?? null;
}

export function tryAcquireConferenceRoomFloor(
  roomId: string,
  kind: ConferenceRoomFloorKind,
  agentId: string | null,
):
  | { ok: true; leaseId: string; release: () => void }
  | { ok: false; code: "ROOM_FLOOR_BUSY"; error: string; holder: RoomFloorHolder } {
  const existing = holdersByRoom.get(roomId);
  if (existing) {
    const label =
      existing.kind === "facilitator"
        ? "Proxy"
        : existing.agentId ?? "A participant";
    return {
      ok: false,
      code: "ROOM_FLOOR_BUSY",
      error: `${label} is already responding in this room`,
      holder: existing,
    };
  }

  const leaseId = randomUUID();
  const holder: RoomFloorHolder = { leaseId, roomId, kind, agentId };
  holdersByRoom.set(roomId, holder);
  let released = false;

  return {
    ok: true,
    leaseId,
    release: () => {
      if (released) return;
      released = true;
      const current = holdersByRoom.get(roomId);
      if (current?.leaseId === leaseId) {
        holdersByRoom.delete(roomId);
      }
    },
  };
}

export function forceReleaseConferenceRoomFloor(roomId: string): boolean {
  return holdersByRoom.delete(roomId);
}

/** Test-only reset helper. */
export function resetConferenceRoomFloorForTests(): void {
  holdersByRoom.clear();
}
