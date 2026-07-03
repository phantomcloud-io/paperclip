import { Navigate, Outlet } from "@/lib/router";
import { useConferenceRoomChatEnabled } from "@/hooks/useConferenceRoomChatEnabled";
import { useConferenceRoomMultiplayerEnabled } from "@/hooks/useConferenceRoomMultiplayerEnabled";

/**
 * Layout route guard for Conference Room surfaces (PAP-136 / PAP-137 / PHA-746).
 *
 * The gated routes stay registered (matching the PAP-89 streamlined-nav
 * precedent: gating is presentation-only, no 404 flash); when both
 * experimental flags are off the element redirects to the company home
 * instead of rendering. While flags are still loading nothing renders so
 * an enabled user is not bounced away by a premature redirect.
 *
 * Solo concierge: `enableConferenceRoomChat`
 * Multiplayer R1: `enableConferenceRoomMultiplayer`
 */
export function ConferenceRoomChatGate() {
  const chat = useConferenceRoomChatEnabled();
  const multiplayer = useConferenceRoomMultiplayerEnabled();
  if (!chat.loaded || !multiplayer.loaded) return null;
  if (!chat.enabled && !multiplayer.enabled) return <Navigate to="/dashboard" replace />;
  return <Outlet />;
}
