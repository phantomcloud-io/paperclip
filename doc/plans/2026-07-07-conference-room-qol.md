# Conference Room QoL Backlog

Status: **Approved backlog** (rolling)  
Date: 2026-07-07  
Scope: Daily-driver polish for the default company Conference Room  
Depends on: [Advisor access & membership](./2026-07-07-conference-room-advisor-access.md), [Conversation modes](./2026-07-07-conference-room-conversation-modes.md), [Rail focus](./2026-07-06-conference-room-rail-focus.md)

---

## Approved for build (board feedback)

### Brainstorm lifecycle

| # | Item | Notes |
|---|------|-------|
| 1 | Post-summary action chips | Capture / Create tasks / Discard on end summary |
| 2 | Timer nudge + extend | 5‑min warning; explicit extend (not silent auto-end) |
| 3 | Session mini-list in rail | Messages between start/end markers while brainstorm active |
| 4 | Empty-session UX | Toast when End Brainstorm skips CEO (no exploration) |

### Transcript & composer

| # | Item | Notes |
|---|------|-------|
| 5 | Message actions | Copy, quote-reply, short edit window |
| 6 | @mention autocomplete | CEO, seated advisors, room members |
| 8 | In-room search | Filter by person, session, recommendation |
| 9 | Standing issue in composer | Removed — room focus UI dropped |
| 10 | Mode transition bubbles | “Ben switched to Discussion” |
| 11 | Edit objective mid-session | Banner or `/objective` without restart |
| 17 | Highlight → create task | Selection pre-fills recommendation (Discussion mode) |

### CEO & advisors

| # | Item | Notes |
|---|------|-------|
| 15 | Advisor streams + agent handoff (prototype) | `@CEO` chain depth 6 + server handoff on advisor SSE; retire when ConferenceSessionController ships |
| 16 | Bubble vs rail contract | Teaser + “View in Proposals →” in bubble; Accept/Dismiss in rail only |

### Right rail

| # | Item | Notes |
|---|------|-------|
| 18 | Relink standing issue | Removed from UI |
| 19 | Mobile recommendations badge | Pending count on room-details sheet |
| 20 | In motion deep links | Removed with in-motion rail section |
| 21 | Proposal ↔ transcript link | Deep-link originating messages |

### Presence & access

| # | Item | Notes |
|---|------|-------|
| 22 | Human typing indicator | “Ben is typing…” |
| 23 | Invite landing context | Welcome banner for new guests |
| 24 | Consultant 24h expiry | `room_members.expires_at`; banner in room |

### Reliability & mentions

| Item | Notes |
|------|-------|
| Subtle stream retry | Text link “Try again” under failed bubble (no duplicate user message) |
| @mention notify v1 | In-room highlight + browser Notification when tab hidden; sound opt-in |

---

## Explicitly deferred

- Tab-focus “missed messages” counter (28)
- Markdown session export (30)
- Department rooms
- CEO auto-debate / agent chains as **primary** brainstorm model (prototype chain OK until ConferenceSessionController)

---

## Implementation slices

### Slice A — Membership & access ✅ (this pass)

- [x] Lazy auto-join: active company members open default room without separate room invite
- [x] Auto-join on invite accept (Owner/Admin/Operator/Viewer/Consultant)
- [x] Consultant → `guest` room role + 24h `expires_at`
- [x] Expired members denied via `getActiveRoomMember`
- [x] Consultant access banner in room UI
- [x] Plan docs

### Slice B — Brainstorm polish

- [x] Post-summary chips (Capture / Discard / Review in rail)
- [x] Empty-end toast
- [x] Session scope in rail
- [x] Timer extend (+15m under 5 min)

### Slice C — Composer & transcript

- [x] @mention autocomplete
- [x] Mode transition messages
- [x] In-room search
- [x] Agent responding row above composer (replaces standing issue chip)

### Slice D — Governance UX

- [x] Mobile rec badge
- [ ] Rail-only Accept/Dismiss (teaser stays in bubble — already partial)
- [x] Subtle stream retry (`retryUserMessageId` on facilitator stream)

### Removed from UI (2026-07-07)

- Room focus card + relink picker
- In motion sub-task list
- “Discussing PHA-…” composer chip

### Slice E — Mentions

- [ ] `room.mention` SSE
- [ ] Browser notification opt-in
- [x] ~~CEO raise-hand~~ — removed; explicit `@CEO` instead

---

## Governance invariant (unchanged)

> AI contributes intelligence. Humans decide. Workflow engine executes.

Nothing assigns or writes wiki until human Accept in the rail.
