import { EventEmitter } from "node:events";
import type { RoomLiveEvent, RoomLiveEventType } from "@paperclipai/shared";

type RoomLiveEventListener = (event: RoomLiveEvent) => void;

const emitter = new EventEmitter();
emitter.setMaxListeners(0);

let nextEventId = 0;

function toRoomLiveEvent(input: {
  roomId: string;
  companyId: string;
  type: RoomLiveEventType;
  payload?: Record<string, unknown>;
}): RoomLiveEvent {
  nextEventId += 1;
  return {
    id: nextEventId,
    roomId: input.roomId,
    companyId: input.companyId,
    type: input.type,
    createdAt: new Date().toISOString(),
    payload: input.payload ?? {},
  };
}

export function publishRoomLiveEvent(input: {
  roomId: string;
  companyId: string;
  type: RoomLiveEventType;
  payload?: Record<string, unknown>;
}) {
  const event = toRoomLiveEvent(input);
  emitter.emit(input.roomId, event);
  return event;
}

export function subscribeRoomLiveEvents(roomId: string, listener: RoomLiveEventListener) {
  emitter.on(roomId, listener);
  return () => emitter.off(roomId, listener);
}
