# Conference Room Advisor Access & Membership Defaults

Status: **Approved direction** (slice 1 in progress)  
Date: 2026-07-07  
Scope: Default room access for company members, consultant time-boxed access, advisor stream governance, bubble vs rail UX  
Depends on: [CEO operating model](./2026-07-05-ceo-operating-model.md), [Conference Room R2 facilitators](./2026-07-04-conference-room-r2-facilitators.md), [Rail focus](./2026-07-06-conference-room-rail-focus.md), [Conversation modes](./2026-07-07-conference-room-conversation-modes.md)

---

## Decisions (board feedback 2026-07-07)

### Approved for build

| Area | Decision |
|------|----------|
| Bubble vs rail | Bubbles = conversation + one-line teasers only. Rail = governance (Proposals, Accept/Modify/Dismiss, In motion). |
| Advisor streams | Human-triggered only (`@Finance`, invite, explicit ask). No auto agent→agent chains. |
| CEO ↔ Finance | CEO does **not** auto-reply to advisor streams. Optional future: CEO "raise hand" → human approves one follow-up. |
| Consultant access | Default **24h** room membership expiry. 1h preset for live sessions (invite option). |
| Company → room | Owner, Admin, Operator, Viewer, Consultant auto-join default Conference Room on membership accept. |
| Retry failed stream | Subtle text link (`Try again`), not primary button. |
| @mentions | V1: in-room highlight + rail badge. Browser notifications when tab unfocused. Sound opt-in. |
| Deferred | Items 28, 30 from prior UX backlog; department rooms; CEO auto-debate loops. |

### Governance invariant (unchanged)

> AI contributes intelligence. Humans decide. Workflow engine executes.

Advisor disagreement is allowed in discussion. Nothing assigns or writes wiki until human Accept in the rail.

---

## Bubble vs rail contract

```text
LEFT (bubble)                         RIGHT (rail)
────────────────────────────────      ─────────────────────────────
Message body                          In this room · Invite
Streaming indicator                   Room focus (standing issue)
"Knowledge update suggested →"        Proposals (N open) + cards
"@Finance is responding…"             In motion (child issues)
Copy / Try again (subtle)             Accept · Modify · Dismiss
```

**Non-goal:** full recommendation cards, proposal composer, or participant management inside chat bubbles.

---

## CEO ↔ advisor interaction model

```text
Human @Finance
  → Finance advisor stream (once)
  → Finance bubble appears
  → STOP (no CEO auto-follow-up)

Optional v2 — CEO raise hand:
  → Indicator: "CEO · wants to respond"
  → Human: [Let CEO reply] or "CEO, your take?"
  → CEO streams once
```

Hard rule: `advisor reply → wake another advisor` is forbidden everywhere.

---

## Company membership → default room

| Company role | Auto-join default room | Room expiry |
|--------------|------------------------|-------------|
| Owner | Yes | None |
| Admin | Yes | None |
| Operator | Yes | None |
| Viewer | Yes | None |
| Consultant | Yes | **24h** default (`room_members.expires_at`) |
| Guest (future) | Manual invite only | Per invite |

Implementation: on human invite accept / join approval, call `ensureDefaultRoomMembershipForUser` when role is in auto-join set. Deep link `/{prefix}/board-chat` works without a second room invite step.

`conferenceRoom.autoJoinDefaultRoom: false` in invite defaults may opt out explicitly.

---

## Consultant expiry

- Set `room_members.expires_at = now + 24h` on consultant auto-join.
- `getActiveRoomMember` treats `expires_at < now` as inactive (forbidden).
- Rail shows `Consultant · expires in 18h` (UI follow-up).
- Expiry revokes **room access only** — company membership unchanged unless separately archived.
- Re-invite / re-join resets expiry.

---

## @mention notifications (V1)

| Layer | Behavior |
|-------|----------|
| In-room | Scroll highlight + ephemeral "mentioned you" in rail |
| Browser | `Notification` API when document hidden (permission-gated) |
| Sound | Opt-in chime when tab focused |
| Mobile | Push + sound (future app) |

Emit `room.mention` on SSE when message body contains `@displayName` or seated advisor slug.

---

## Implementation phases

### Slice 1 — Membership defaults (this PR)

- [x] Plan doc
- [x] `room_members.expires_at` migration
- [x] Auto-join for Owner/Admin/Operator/Viewer/Consultant on invite accept
- [x] Lazy auto-join when company member opens default room (no separate room invite)
- [x] Consultant 24h expiry on auto-join (`guest` room role)
- [x] Expired members denied on `getActiveRoomMember` / `assertRoomAccess`
- [x] Consultant access banner in room UI
- [x] Tests

### Slice 2 — Advisor streams (Phase D)

- [ ] Advisor picker + `@mention` wake (human-triggered)
- [ ] Concurrency cap (max 2 advisor streams + CEO per room)
- [ ] Subtle retry on stream failure
- [ ] Rail-only recommendation actions (teaser in bubble)

### Slice 3 — Mentions & CEO raise-hand

- [ ] `room.mention` SSE event
- [ ] Browser notification opt-in
- [ ] CEO raise-hand indicator (human gate)

---

## Related docs

- `doc/plans/2026-07-05-ceo-operating-model.md` — four-layer governance
- `doc/plans/2026-07-06-conference-room-rail-focus.md` — rail layout
- `packages/shared/src/invite-presets.ts` — consultant defaults
