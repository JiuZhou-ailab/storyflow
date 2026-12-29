# apps/electron/src/main

Electron main-process shell: app startup, native windows, IPC registration, auth, updates, and runtime path setup.

## Files

- `auto-update.ts` - Electron updater integration.
- `browser-cdp.ts` - Chrome DevTools Protocol bridge for browser panes.
- `browser-pane-manager.ts` - Native browser-pane window manager.
- `client-auth-broker.ts` - Bounded HTTPS auth-broker client, transport diagnostics, and response validation.
- `client-auth.ts` - Desktop client authentication service.
- `client-auth-token-lifecycle.ts` - Managed model-token refresh lifecycle and concurrency coordinator.
- `client-auth-session-store.ts` - Encrypted desktop auth and Neon session persistence.
- `deep-link.ts` - Deep-link parsing and dispatch. The target window carries the external source into initial Session creation. Cold startup uses the saved focused workspace for a link without a workspace target, falling back to the first restorable window.
- `file-dialog.ts` - Native picker and isolated preload file grants for user attachment reads; renderer path strings cannot grant access.
- `handlers/` - GUI RPC handlers and domain `ipcMain` registrars. `index.ts` calls them; channel bodies live in `shell-ipc`, `client-auth-ipc`, `market-ipc`, `feedback-ipc`, and `host-ipc`. See `handlers/README.md`.
- `feedback.ts` - Feedback issue submission adapter.
- `diagnostic-bundle.ts` - Assembles the size-limited files and manifest of a diagnostic bundle.
- `diagnostic-redaction.ts` - Masks credentials and user directories in diagnostic bundle records.
- `diagnostic-log.ts` - Always-on, content-free diagnostics log: whitelisted agent events plus the call sites of warn/error logs.
- `entry.ts` - Minimal loader with native diagnostics for module initialization failures.
- `index.ts` - Main-process bootstrap with preflight data ownership and shared Host teardown.
- `logger.ts` - Main-process logging setup.
- `managed-capability-broker.ts` - Loopback bridge from Storyflow login to scoped model access plus exact search and scrape operations for child processes.
- `menu.ts` - Application menu setup.
- `network-proxy.ts` - Node dispatchers and Electron session proxies using shared bypass rules; direct Node connections allow 1s per address attempt for high-latency routes.
- `notifications.ts` - Native notification and badge handling.
- `platform.ts` - Electron implementation of shared platform services.
- `power-manager.ts` - Power and sleep integration.
- `quit-coordinator.ts` - Idempotent cleanup and updater-safe quit sequencing.
- `rotating-log.ts` - Size-limited append with numbered backups, shared by the diagnostics and messaging logs.
- `runtime-paths.ts` - Packaged/dev runtime resource path resolver.
- `shell-env.ts` - User shell environment loader.
- `skills-market-client.ts` - Authenticated catalog reads and Skill publication without renderer token exposure. Catalog requests are coalesced and ordinary reads reuse results for 30 seconds. Refresh bypasses result reuse, all catalog and detail network reads bypass HTTP caching, and auth changes and publication invalidate prior catalog reads.
- `main-window-navigation.ts` - Main window navigation policy: only the renderer entry stays in-app; other local pages are blocked.
- `mcp-market-client.ts` - Read-only, parsed MCP subregistry discovery without contacting listed endpoints.
- `startup-diagnostics.ts` - Bounded redacted startup receipts available before Host loading.
- `startup-recovery.ts` - Native recovery choices independent of renderer and RPC.
- `startup-state.ts` - Startup window, one-shot backup relaunch arguments, and recovery-download policy.
- `thumbnail-protocol.ts` - Custom thumbnail protocol.
- `window-manager.ts` - Native app window lifecycle.
- `window-state.ts` - Window state persistence.
