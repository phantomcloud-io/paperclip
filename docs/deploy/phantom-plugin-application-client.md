# Phantom Agent plugin — ApplicationClient for Nest mint

Paperclip mints Phantom Application JWTs from **instance plugin config**, not from process environment variables.

| Field | Where | Lab / hosted value |
|-------|--------|--------------------|
| `phantomApiUrl` | Settings → Plugins → Phantom Agent | `https://api.phantomagent.io` |
| `applicationClientId` | same | **`paperclip-proxy`** |
| `applicationClientSecret` | same (secret) | Credential created under that ApplicationClient in Phantom |

**Do not use `paperclip-staging`.** That public client id is gone from Nest; mint returns `401 Invalid client credentials` the same way as a wrong secret.

Storage: Paperclip DB `plugin_config.config_json` for plugin key `phantomagent.plugin-paperclip` (see `server/src/services/phantom-application-auth.ts`).

Facade adapters inherit these three keys via `defaultsFromPlugin`.

Full operator steps: Phantom docs wiki  
`paperclip-wiki/wiki/diagnosis/2026-07-29-paperclip-plugin-application-client-proxy.md`.
