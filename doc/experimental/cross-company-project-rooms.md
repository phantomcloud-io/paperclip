# Cross-Company Project Rooms (Proxy Shared Projects)

Experimental flag: `enableCrossCompanyProjectRooms`  
**Default: off**

## What it enables

When a project is shared across companies via `project_company_grants`:

- On **active** grant invite (and on **accept** of a pending grant), create one `project_shared` conference room for that project (`ensureProjectRoom`)
- Grant holders can list, read, and post in that project room without company membership on the owner company
- Owner-company list unions grant-linked project rooms alongside the private Proxy room

## What it never does

- Seat a collaborator into the owner company’s private Proxy / default conference room
- Grant Owner/Admin powers on the room’s host company (grant-path actors keep `membershipRole: null` — see `7bc038259`)
- Touch workspace files, agents, trust presets, or company knowledge across companies

## How to enable (dogfood)

Instance Settings → Experimental → **Cross-Company Project Rooms**, or:

```http
PATCH /api/instance/settings/experimental
Content-Type: application/json

{ "enableCrossCompanyProjectRooms": true }
```

Restart is not required; the next grant invite/accept and room list/read pick up the flag.

After enabling, existing active grants without a room can be backfilled on process start via `backfillProjectRoomsFromGrants` (no-ops while the flag is off).

## Authz

| Path | Rule |
|------|------|
| Private Proxy room (`projectId` null) | Company membership only — grant bridge never applies |
| `project_shared` room | Owner company member **or** active grant for `room.projectId` + flag on |
| Invite / remove room members, settings, approve | Owner/Admin of host company only — grant actors cannot escalate |

## Related

- Product locks: Proxy `docs/SHARED_PROJECTS.md`
- Same-company multiplayer remains behind `enableConferenceRoomMultiplayer`
