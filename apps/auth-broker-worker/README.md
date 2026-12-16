# Auth Broker Worker

HTTPS desktop auth broker for Feishu/Neon identity exchange, renewable model access, on-demand managed tool access, and ephemeral Skills Market publication.
Files: `wrangler.toml`, `package.json`, and `src/` for signed-claim verification, independently keyed capability issuance, key rotation, and tests.

`migrations/` owns durable Account Access, per-login sessions and atomic access-change audit in D1. `src/worker.ts` exposes the private `AccessAuthority` RPC entrypoint for model/tool gateways; the HTTP surface has no admin API. Operator commands live in `scripts/access-admin.ts`.

Jumeng user lookup, balance and debit requests each time out after 10 seconds. The minute cron allows up to eight batches of four accounts, one debit per account per batch. It reserves a full request timeout within its 24-second budget before claiming a batch. Unclaimed charges wait for the next run. D1 operations can extend the run beyond the budget. An uncertain debit is isolated for reconciliation and never automatically replayed.

Run `bun run typecheck` and `bun test` here. Native D1/Service Binding acceptance uses Node through the Bun test runner. Provisioning, the temporary `legacy` mode, one-login cutover and rollback restrictions are documented in [managed access QA](../../docs/managed-access-qa.md).
