# Proxy Coordination

Delegation and reporting tools for the Proxy coordinator agent.

Tools:

- `assign_work` — delegate work to another agent by creating an issue assigned to them
  (`ctx.issues.create`, which enforces cycle/status/depth/cross-company checks server-side
  via `assertAssignableAgent()`).
- `list_my_reports_status` — summarize the calling agent's direct reports (org chart
  `reportsTo`) and the status of issues currently assigned to each of them.

No UI surface. See `src/worker.ts` for why this plugin deliberately does not expose an
"invoke/wake agent directly" tool.

## Development

```bash
pnpm install
pnpm dev            # watch builds
pnpm test
```

`pnpm dev` rebuilds the worker and manifest bundles into `dist/`.
When this package is installed from a local path, Paperclip watches that rebuilt
output and reloads the plugin worker. Local installs run trusted code from this
folder on your machine.

## Install Into Paperclip

```bash
paperclipai plugin install /home/ben/repos/paperclip/.worktrees/wp2-proxy-coordination/packages/plugins/proxy-coordination
```

Note: plugin install/enable is instance-admin-scoped, not per-company or per-agent.
Once installed, any agent with plugin-tool access can call these tools — visibility is
not restricted to the agent branded "Proxy" specifically.

## Build Options

- `pnpm build` uses esbuild presets from `@paperclipai/plugin-sdk/bundlers`.
- `pnpm build:rollup` uses rollup presets from the same SDK.
