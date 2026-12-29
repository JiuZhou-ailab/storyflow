# Pi Agent Server

Out-of-process product adapter that projects Pi AgentSession into Storyflow's host protocol.

The release artifact is a Bun compiled binary so Pi's native virtual-module loader can execute npm Extensions without shipping a second dependency tree.

- `patches/` — Version-pinned Bun patches for upstream Pi protocol defects.
- `src/index.ts` — JSONL process boundary and persistent parent AgentSession lifecycle.
- `src/diagnostics.ts` — Content-free tool, retry and compaction records; the field whitelist lives in `packages/shared/src/agent/backend/pi/diagnostics.ts`.
- `src/ephemeral-llm-query.ts` — Disposable Pi queries with explicit budgets, deadlines, schema validation and output integrity.
- `src/primary-session.ts` — Primary Pi AgentSession construction, resources, Extensions, tools, and resume/branch setup.
- `src/pi-model-runtime.ts` — Pi provider credentials, custom endpoint registration, and model resolution.
- `src/pi-tool-runtime.ts` — Pi Extension permission hooks, Host capability proxying, large-result handling, and product rewind handshake.
- `src/subagent-tool.ts` — built-in ephemeral Subagent Run with Host-enforced capability profiles.
- `src/subagent-run-monitor.ts` — Subagent Run progress updates and the idle/total time limits.
- `src/project-resource-loader.ts` — Pi-native resource/package discovery plus Storyflow compatibility paths.
- `src/system-prompt-override.ts` — Stable product prompt policy plus process-local replay of per-user context snapshots through Pi's native hooks.
- `src/print-system-prompt.ts` — Safe runtime prompt snapshot without executing user Extensions.
- `src/extension-ui.ts` — Pi Extension dialogs projected onto Storyflow's existing structured-question flow.
- `src/product-rewind.ts` — Durable Pi user-entry to Storyflow transcript-cut mapping.
- `src/tool-hooks.ts` — Pi-native permission and result hooks.
- `src/bash-tool.ts` — Pi's bash with a 300 s default timeout, a 3600 s cap and an explicit timeout reason, for primary and subagent sessions; a user Extension's own `bash` still wins.
- `src/provider-hooks.ts` — Stable Model Call / transport-attempt correlation and native stream diagnostics; retry remains Pi-owned.
- `src/encrypted-reasoning-recovery.ts` — Temporary compensation for pooled Responses upstreams: on `invalid_encrypted_content`, omits the failed attempt via an append-only context edit and resends once with earlier Responses history projected as cross-model history (spec #62); `src/prompt-retry.ts` hides the intermediate failure.
- `src/managed-fallback.ts` — Session-scoped managed model selection within native retry budgets; cooldown survives resource reload and resets with connection/credential generation.
- `src/gemini-thought-signature-compat.test.ts` — Pins Pi's Gemini 3 cross-provider tool-history compatibility contract.
- `src/network-proxy.ts` — Transport-only proxy routing for the Bun subprocess.
- `src/tools/` — built-in web and search tool definitions.

Managed fallback defaults on for trusted managed connections only, but requires
explicit `fallbackCapabilities` on both source and candidate. The approved chat
families have documented declarations; gateway discovery alone never qualifies a
candidate. Parent and subagent output budgets follow Pi's native model capacity,
remaining context and explicit caller limits; Storyflow adds no global output cap.
See [QA](../../docs/model-fallback-qa.md) and [pinned Pi patches](patches/README.md).

Pi owns compaction defaults and history projection. Startup errors preserve
the existing session; no JSONL sanitizer or error-text retry hook runs. Cache warming
is stopped through the native decision event without changing Pi CLI preferences.
Startup and reload leave user package lists and npm commands untouched; Pi owns
those choices, including explicitly configured packages.
Upgrade evidence and rollback boundaries are in [Pi upgrade QA](../../docs/pi-native-upgrade-qa.md).

Current time is transient turn data, so advancing the clock does not rewrite system
policy. Prompt-cache diagnostics include the effective Pi system hash (including
turn policy), session/model, host turn ID and assistant-call index. Missing usage
is `unknown`, not a cache miss. The primary subprocess remembers each native user
entry's first context snapshot, including steer, across resource/session reloads.
Historical snapshots remain byte-stable but only the latest snapshot describes
current state. They never enter Pi or Product JSONL; restarting forgets them and
causes one prefix miss. Durable user requirements belong in messages or project files.

Long-task contracts and the compiled-binary release gate are documented in
[long-task QA](../../docs/long-task-runtime-qa.md). Built-in `subagent` uses Pi
customTools precedence; its Extension owns lifecycle and result hooks. Global resources
and non-conflicting Extension tools remain Pi-owned.

Ephemeral queries select a compatible model before execution. Non-managed provider
rejections return failure without starting a second session or switching models;
managed queries use the same native retry hook as primary sessions.
