# #126 rename: inframe → Newtype / newtype

This branch migrates the code and configuration surface from `inframe` to **Newtype** (`newtype` for identifiers/package names). It intentionally does **not** rename the GitHub repository slug, hosted services, or local git remotes; that step needs explicit owner confirmation (see the checklist at the end).

## Changed identifiers

| Surface | Old | New |
| --- | --- | --- |
| npm root / runtime | `inframe`, `@inframe/runtime` | `newtype`, `@newtype/runtime` |
| plugin manifest | `id: inframe.screen-layer`, displayName `inframe` | `id: newtype.screen-layer`, displayName `Newtype` |
| named pipe (default) | `\\.\pipe\inframe-layer1-v2` | `\\.\pipe\newtype-layer1-v2` |
| env prefix | `INFRAME_*` | `NEWTYPE_*` |
| default data/settings dir | `~/.inframe` | `~/.newtype` |
| MCP tool names | `inframe.observe` / `paint` / `act` / `recall` | `newtype.observe` / `paint` / `act` / `recall` |
| window class/log/thread names and docs | `inframe…` | `newtype…` |

`win-layer1.exe` remains the native binary name and path in `plugin.manifest.json`; the stale older manifest name was already gone before this rename.

## Compatibility retained for one release

- **Environment variables**: the runtime and daemon accept legacy `INFRAME_*` names as aliases when the matching `NEWTYPE_*` variable is absent. New names always win when both exist. (Python helper scripts/documentation use the new `NEWTYPE_*` spelling; update scripts or keep a wrapper setting the new names.)
- **Settings/data directory**: if no explicit `NEWTYPE_DATA_DIR` is set, an existing `~/.inframe` directory is still used when `~/.newtype` does not exist. `settings.ts` also falls back to `~/.inframe/settings.json` when the new file is absent. Fresh installs use `~/.newtype`. To migrate, move/copy `~/.inframe` to `~/.newtype` or set `NEWTYPE_DATA_DIR=<old path>` explicitly. Ledger/spatial SQLite files are not copied automatically.
- **Named pipe**: the renamed daemon listens on the new pipe and also an old-name compatibility listener, so an older runtime can still connect. The new runtime attempts the new name; update daemon and runtime together if you still run an old daemon (old daemon does not know the new pipe; restart it once after upgrade).
- **MCP tool names are renamed** to `newtype.*`; update external MCP client registration/tool allowlists. No dual tool-name alias is exposed (the four universal primitives remain exactly four).
- Python validation helpers, CI labels, and scripts were renamed to new paths/names; any external automation that greps old names should update.

## Remote-renaming hard stop (not executed)

The GitHub slug remains `wqty123/inframe` so all existing issue/PR URLs in this branch resolve. Before an owner-approved rename to `wqty123/newtype`, review and update:

- GitHub repository Settings: name, description, topics, homepage, social preview; confirm old URL redirects.
- Local git remotes (`git remote set-url origin https://github.com/wqty123/newtype.git`) in every developer clone, build scripts, and cached mirrors.
- GitHub Actions workflow triggers/URLs, branch protection/rulesets, required checks, environments, release assets/tags, webhooks, GitHub Apps, deploy keys, and any GitHub MCP/agent connectors referencing the old repository.
- External automation: tunnels/port forwards or ingress hostnames, scheduled tasks/cron, OAuth callbacks, dashboards/monitoring, docs/bookmarks, and any clones with hard-coded `wqty123/inframe` URLs.
- npm package metadata/homepage/repository URLs and issue/PR templates; the current source keeps old issue links intentionally until the remote rename is approved.

Refs #126
