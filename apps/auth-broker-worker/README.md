# Auth Broker Worker

HTTPS desktop auth broker for Feishu/Neon identity exchange, renewable model access, on-demand managed tool access, and ephemeral Skills Market publication.
Files: `wrangler.toml`, `package.json`, and `src/` for signed-claim verification, independently keyed capability issuance, key rotation, and tests.

`migrations/` owns durable Account Access, per-login sessions and atomic access-change audit in D1. `src/worker.ts` exposes the private `AccessAuthority` RPC entrypoint for model/tool gateways; the HTTP surface has no admin API. Operator commands live in `scripts/access-admin.ts`.

Jumeng user lookup, balance and debit requests each time out after 10 seconds. Settled paid charges are immediately dispatched via the `storyflow-payment-dispatch` Cloudflare Queue (`PAYMENT_DISPATCH_QUEUE`), with per-account serialization enforced by `billing_one_payment_in_flight` and a configurable global concurrency cap (`PAYMENT_DISPATCH_CONCURRENCY`, default `32`, combining `max_concurrency = 8` with up to 4 concurrent lanes per Worker invocation; excess messages queue). The same D1 atomic global concurrency cap applies across queue dispatch, fallback cron collection, and synchronous `admitBilling` debt collection (when full, debt collection leaves the debt intact and returns `wallet_payment_due` without calling Jumeng). A 5-minute fallback cron (`*/5 * * * *`) sweeps stale `sending` claims (>2 minutes) to `unknown` and collects any pending charges missed by queue enqueue or retry exhaustion, reserving a full 10-second request timeout within its 24-second budget and yielding to active in-flight slots. An uncertain debit is isolated for reconciliation and never automatically replayed.

Run `bun run typecheck` and `bun test` here. Native D1/Service Binding acceptance uses Node through the Bun test runner. Provisioning, the temporary `legacy` mode, one-login cutover and rollback restrictions are documented in [managed access QA](../../docs/managed-access-qa.md).
