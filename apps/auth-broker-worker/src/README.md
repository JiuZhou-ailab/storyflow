# Auth Broker Worker Source

- `index.ts` owns public identity exchange, bounded capability issuance and idempotent session revoke.
- `worker.ts` exposes the HTTP handler, private `AccessAuthority` / `BillingAuthority` Service Binding entrypoints, payment dispatch `queue` consumer, and fallback `scheduled` sweep.
- `access-state.ts` owns primary D1 authorization, sessions and validated operator SQL; migrations define atomic audit/revocation triggers.
- `billing.ts` and `payment-dispatch.ts` own Jumeng wallet admission, usage settlement, event-driven payment dispatch queue scheduling with configurable concurrency cap and per-account serialization, and fallback cron sweeping.
- `index.test.ts` preserves legacy contracts. `managed-access.test.ts` runs signed-token/D1 HTTP tests and the Node-native `managed-access.integration.ts` Worker binding acceptance. `billing.test.ts` runs wallet unit tests plus Node-native `billing.integration.ts` and `payment-dispatch.integration.ts` Miniflare acceptance.
