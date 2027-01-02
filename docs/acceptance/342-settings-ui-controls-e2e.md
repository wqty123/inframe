# Settings UI controls — real Edge 159 E2E

- **Baseline:** `origin/main @ fbe02bebd37e492535020fdebc0df5ab6e7175f0`
- **Branch:** `test/342-settings-ui-controls-e2e`
- **Scope:** new independent `runtime/scripts/web-mv3-settings-ui-controls-e2e.mjs`; no `/settings` page HTML change was needed.
- **Result:** **exit 0** on Edge 159 with `startLayer1McpRuntime` + temporary `settings.json`.

## Verified

- Actual `/settings` page: `webMv3BridgeUrl` INPUT (type=url) and `spatialInkEditFocusProxy` checkbox are both visible/enabled at initial load; no dialog elements, no JS dialogs (`Page.javascriptDialogOpening` count 0), no iframe.
- Invalid non-loopback `ws://0.0.0.0:9999`: inline `save-state` error `Web MV3 bridge URL 必须是 loopback ws:// 地址（显式端口），或留空禁用`, input value reverts to `''`, `handle.webMv3Bridge === null`; `/api/settings` remains URL empty and listening false (fail-closed).
- Valid `ws://127.0.0.1:59657/bridge`: UI save message `已保存 · 已热生效：webMv3BridgeUrl`; listener binds; status text initially `监听中 ... activeConnections=0 snapshotCount=0`.
- After real unpacked MV3 service worker hello + settings-page snapshot (29 blocks, epoch 1): UI status text `运行态：监听中 · url=ws://127.0.0.1:59657/bridge · activeConnections=1 · snapshotCount=1 · deltaCount=0 · lastError=无`; `/api/settings` agrees.
- `spatialInkEditFocusProxy` changed false -> true; saved to temporary settings.json; page reload shows checkbox checked true and preserves the bridge URL; dialogs remain 0.
- Cleanup: `browserExited=true`, `activeConnectionsAfterClose=0`, `listeningAfterClose=false`, `portReleased=true`, `profileRemoved=true`, `settingsDirRemoved=true`, `runtimeCloseError=null`.

Commands: `npm --prefix runtime run build` -> exit 0; `node runtime/scripts/build-web-mv3-extension.mjs` -> exit 0; `npm --prefix runtime run web-mv3:settings-ui-e2e` -> exit 0. No Cargo/rustc.
