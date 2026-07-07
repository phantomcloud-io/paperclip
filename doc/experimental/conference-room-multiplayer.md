# Conference Room Multiplayer (Release 1)

Experimental flag: `enableConferenceRoomMultiplayer`

## What it enables

Company-scoped Conference Room governance:

- Default room per company (`rooms` / `room_members` / `room_messages`)
- Live transcript fan-out (SSE)
- Live **presence** for humans currently connected to the room channel (`presence.joined` / `presence.left`; ephemeral, in-memory — distinct from the invite roster)
- Invite / remove **existing company members** into the room
- Proposals → single-approver approval → immutable **Decision** + timeline events
- Owner/Admin **Assign to CEO** creates a normal Paperclip issue (existing pipeline unchanged)

Conference Room does **not** execute work and does **not** call Phantom.

Presence is company- and room-scoped, requires room membership (same authz as live SSE), and is not activity-logged. Agent presence is out of scope until R2.

## How to enable

Instance Settings → Experimental → **Conference Room Multiplayer**, or:

```http
PATCH /api/instance/settings/experimental
Content-Type: application/json

{ "enableConferenceRoomMultiplayer": true }
```

Solo concierge (`POST /api/board/chat/stream`) remains behind `enableConferenceRoomChat` and only runs in `local_trusted` when multiplayer is **off**.

## Authz

All room access is via `company_memberships` (+ grants), never `user.company_id`.

| Action | Owner/Admin | Operator | Viewer |
|--------|-------------|----------|--------|
| View / post (room member) | ✓ | ✓ | read-only company access |
| Invite / remove room members | ✓ | — | — |
| Create proposal | ✓ | ✓ | — |
| Approve / decide | ✓ | — | — |
| Assign to CEO | ✓ | — | — |

Room invite requires an **active company membership**. New people join the company first via existing invite APIs.

## Out of scope (R2 / R3)

- Department rooms product UI
- Proposal templates, voting UI, guest links
- Phantom receipts

## North star (2026-07-07)

Multi-agent Conference Room evolves toward **ConferenceSessionController** — deterministic meeting runtime with mode policies (Brainstorm first). See `doc/plans/2026-07-07-conference-session-controller.md`. LLM wiki: `wiki/concepts/conference-session-controller.md` (plugin template).

## Plan

See `doc/plans/2026-07-03-conference-room-multiplayer.md` (§0 handoff, §13 R1, §19 vertical slice).
