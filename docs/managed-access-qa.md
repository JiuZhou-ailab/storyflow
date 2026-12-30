# Managed access: acceptance and cutover (#42)

Code and migrations implement current Account Access and revocable Identity Sessions. Checked-in Worker configs intentionally remain `legacy` until the coordinated release below; this mode does **not** revoke already-issued capabilities. This document is an operator runbook, not evidence of production deployment.

## Local acceptance (no paid provider requests)

From the repository root, with Bun and Node 22+ installed:

```sh
bun test apps/auth-broker-worker/src/managed-access.test.ts
bun run --cwd apps/auth-broker-worker typecheck
bun test apps/electron/src/main/__tests__/client-auth.test.ts apps/electron/src/main/__tests__/client-auth-broker.test.ts packages/server-core/src/sessions/managed-gateway-auth-error.test.ts
bun test scripts/build/managed-auth-deployment.test.ts scripts/build/verify-skills-market-auth.test.ts
```

The Worker acceptance bundles all three production entrypoints, starts Miniflare under Node, applies both real D1 migrations, and connects Gateways to `AccessAuthority` by native Service Bindings. Identity and provider responses are controlled at their outbound HTTP boundary. Bun remains the test entrypoint; Bun 1.4's repeated Miniflare fetch connection reset was reproduced independently and the identical scenario passed under Node.

Assertions cover separate logins, policy reduction and grant, old-token scope ceilings, catalog filtering, idempotent logout, revoke-all, disabled-account login races, re-enable without session resurrection, late renewal after revoke, persisted state across Worker restart and key rotation, signature/key/expiry/session errors, and a real missing-state-table outage with no upstream calls. Market issuance is denied after disable; a previously issued token remains independently verifiable for its 300-second limit. Existing handler tests cover login admission, protocols, absolute lifetimes and rate limits.

State reads emit `managed_access_state_read` with duration, query count and D1 rows read. Each model/tool authorization performs one primary SELECT (no allow cache). The local suite prints p50/p95 and aggregate rows; these are local state-read timings, not production network latency. A local run on 2026-09-16 observed 33 reads, 63 rows, p50 0 ms and p95 1 ms. Use Worker observability to record production RPC latency and D1 read volume before/after cutover; outages must never be mitigated by bypassing authorization.

## Operator changes

Use a Cloudflare **user API token** with D1 edit permission and account visibility. Export `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` through the existing secret environment. The script verifies the active token identity and records its ID as the actor; credentials are never CLI arguments or output. It does not accept account-owned tokens as user identities.

```sh
# Obtain the existing database UUID using the normal Cloudflare operator identity.
bunx wrangler@4.114.0 d1 info storyflow-access --config apps/auth-broker-worker/wrangler.toml
# Preview first; --apply executes one parameterized SQL statement.
bun scripts/access-admin.ts --database "$ACCESS_DATABASE_ID" --operation disable --target 'neon:USER_ID'
bun scripts/access-admin.ts --database "$ACCESS_DATABASE_ID" --operation disable --target 'neon:USER_ID' --apply
bun scripts/access-admin.ts --database "$ACCESS_DATABASE_ID" --operation enable --target 'neon:USER_ID' --apply
bun scripts/access-admin.ts --database "$ACCESS_DATABASE_ID" --operation revoke-all --target 'neon:USER_ID' --apply
bun scripts/access-admin.ts --database "$ACCESS_DATABASE_ID" --operation revoke-session --target "$SESSION_ID" --apply
bun scripts/access-admin.ts --database "$ACCESS_DATABASE_ID" --operation scopes --target 'neon:USER_ID' --value 'model:chat,catalog:read,web:search' --apply
bun scripts/access-admin.ts --database "$ACCESS_DATABASE_ID" --operation models --target 'neon:USER_ID' --value 'gpt-5.5,deepseek-v4-flash' --apply
```

`models --value all` allows all globally approved models; `--value ''` denies all models/scopes. Unknown capabilities are rejected. Use provider-qualified subjects, never an email merge. `affected: 0` means no target was changed; do not report it as a successful revocation of a live session. Database triggers atomically record successful account changes and each actual session revocation in `access_audit`, with actor, target, operation, time, result and policy details. Failed/unknown remote requests report an error without claiming a change.

## Provision and release

1. Deploy the Broker in `legacy` mode. Wrangler 4.114 auto-provisions/binds the named `storyflow-access` D1 database when no ID is supplied. Apply `bunx wrangler@4.114.0 d1 migrations apply storyflow-access --remote --config apps/auth-broker-worker/wrangler.toml`; verify both migrations. Existing databases can be pinned by their real `database_id`; never invent a resource ID. Deploy both gateways with `ACCESS_AUTHORITY` bound to `storyflow-auth-broker`, entrypoint `AccessAuthority`, in the same Cloudflare account. The managed-auth workflow follows this dependency order.
2. Release the desktop that understands structured failures and remote logout. In the migration window a no-sid logout cannot confirm remote revocation; the local-logout warning is intentional. Preserve conversations, files and custom Provider credentials.
3. During a maintenance window, pause managed traffic and switch the Broker to `required` using a deployment override. Perform one genuine login using an isolated release identity, then store its resulting `appSessionToken` as the protected GitHub secret `STORYFLOW_ACCESS_CANARY_SESSION` (do not paste it into a ticket or terminal log). Its sid must exist in D1 and have the canary's model, catalog, tool and Market permissions. Rotate this secret after expiry, logout or operator revoke; renewal cannot extend the original 90-day bound.
4. Change all three checked-in `STORYFLOW_ACCESS_ENFORCEMENT` values to `required`, regenerate Worker types, and run the managed-auth deployment workflow with the persisted canary secret. `/ready` must pass for Broker and Gateways; required mode without D1/schema/RPC fails readiness. The release canary uses the persisted session instead of an untracked hand-signed JWT. Its existing live model/search calls may incur provider usage; local acceptance above does not.
5. Before restoring traffic, verify old no-sid identity/model/tool tokens all return 401 with the legacy reason, revoked credentials remain rejected, and a fresh login can use its granted capabilities. Re-enabling an account must require fresh login. Announce that existing installations must sign in once. No old token may enroll itself into D1. Only after this gate is the revocation guarantee active.

Mixed modes are a maintenance transition, never an accepted steady state. Do not deploy a gateway to a different account and expose an HTTP authorization endpoint as a workaround. Subsequent releases must retain `required`; remove the migration escape hatch once all managed deployments have completed their cutover and the old-client recovery window has closed.

### Hosted wallet deployment

Billing can run in either access mode; leave `STORYFLOW_ACCESS_ENFORCEMENT` unchanged for a billing-only release. With `legacy`, already-issued credentials can still be used until expiry; immediate session and account revocation requires the separate `required` cutover above.

Use the existing `storyflow-access` database. Check its migration history and apply pending migrations, including `0009_release_gemini_canary.sql`, without rewriting earlier migrations. These migrations do not move or change Storyflow's own wallet balances or entries.

The gateway records NewAPI model calls. The Model Gateway cron fetches the final receipt; D1 `billing_usage` stores the raw receipt and exact cost (`cost_units`, in billionths of a JM_POINT). A missing or unconfirmed cost stays null; it is not a zero-cost call. Catalog reads, custom providers, and BYOK do not enter this journal.

`deepseek-v4-flash` still requires hosted authentication but not a Jumeng binding or balance. Storyflow covers its recorded NewAPI cost; it does not create a wallet charge or debit. Other hosted models go through wallet admission and settlement. The rule does not depend on desktop version or User-Agent.

Deploy managed auth with `deploy=true` before using the updated verification script in verify-only mode. The Broker uses the existing CI signing key and a valid canary session to issue a short-lived chat capability. Live generation goes through the Model Gateway and records its NewAPI cost under `release-canary` as uncharged usage. The ordinary model capability verifies the deployed catalog. The Broker still records a one-use authorization for a fixed non-streaming Gemini probe, but the workflow no longer sends that probe (#701).

Before rolling out billing changes:

- Verify a genuine Storyflow Feishu login returns `union_id` and links the correct Jumeng account without phone authorization. Test one formerly linked user signing in again.
- Configure `JUMENG_WALLET_BASE_URL` (HTTPS), the private `JUMENG_WALLET_INTERNAL_KEY`, and `JUMENG_WALLET_DEDUCTION_TYPE=storyflow_topup`, the agreed Jumeng debit type. This is the provider's transaction code, not a Storyflow wallet top-up: confirmed model payments settle the usage charge directly. Confirm permitted `pointGrant` refund access before a live smoke test.
- With the actual operating New API key, verify final exact `JM_POINT` cost lookup for each enabled model protocol, including canceled and interrupted streams. Missing or invalid receipts must not produce a charge.
- In an isolated environment, verify the read-only desktop wallet, zero-balance refusal, admission without pre-debit, and partial collection and known debt. Lose a debit response and verify the original charge is not replayed, later usage is admitted with a positive live balance, and its independent charge can settle. Confirm BYOK is unchanged.
- Verify an unbound account can use Flash and its exact NewAPI cost is recorded without a wallet charge or debit. An explicitly selected Pro still needs a wallet, and neither the candidate nor an older client's automatic fallback may turn a free Flash turn into a paid request.
- Run the candidate Broker and Gateway on restricted test endpoints against a separate D1 with the same migrations, not on the public route. After the fixture cases pass, repeat one approved small live charge with production provider endpoints/credentials and a dedicated Feishu/Jumeng account. Match the exact receipt, D1 charge and payment, and the Jumeng amount and transaction record—using `body.traceId` when returned, or correlating the Jumeng transaction evidence by our `request_id` when Jumeng omits debit `traceId`; then refund only the confirmed amount once and retain both the debit correlation/evidence (`trace_id` if returned, otherwise `request_id` and the correlated Jumeng transaction record) and the refund trace/evidence. Investigate missing debit or refund responses without replaying the write. A failing candidate leaves the public route unchanged.

After approval, roll out both Workers. Watch pending receipts and charges, expired claims, payment debt, and unknown debits. Billing is always enabled; to pause paid traffic without admitting unbilled calls, pause hosted model traffic during a maintenance window. Keep the database and review unsettled charges before resuming. Do not deploy the old top-up implementation against the new schema.

#### Jumeng debit receipt verification and non-replay

For `pointDeduct`, the Auth Broker verifies confirmation solely from the response business fields: `code` is `0`, `result.operation` is `deduct`, `0 < result.amount <= requested`, and `result.userId` matches when returned. If any of these fail, the Broker throws `Unverified Jumeng debit` and records the attempt as `unknown`.

`body.traceId` is optional (Jumeng removed `traceId` from successful `pointDeduct` response bodies starting 2026-12-16). When present and non-empty after trimming, `body.traceId` is stored in `billing_payments.trace_id`; otherwise `trace_id` stays `NULL` (SQLite `UNIQUE` allows multiple `NULL`s). Response headers (such as `x-trace-id` or `x-jz-logid`) are not read or written into the `UNIQUE` `trace_id` column because header IDs may be shared across debits, and the local `request_id` is never substituted into `trace_id`.

Never replay `pointDeduct` with the same `request_id` during verification or reconciliation: live testing confirmed Jumeng deduplication on `requestId` does not take effect and replaying debits a second time. Reconcile `unknown` payments—and confirmed debits without a `trace_id`—by having Jumeng look up the transaction by our `request_id` (sent as `requestId`).

#### Resolve an unknown Jumeng debit

The original payment is not safe to replay. Query the affected record by its Storyflow `request_id` or wallet subject, record both its `id` and `request_id`, and use the Jumeng account, amount, timestamps and provider trace or transaction reference to obtain independent evidence. The `request_id` identifies the attempt: the numeric `id` can be reused by a later attempt after the Broker deletes a claim it never sent. A `wallet_payment_claim_window_exhausted` log for the same `request_id` means Storyflow never sent its `pointDeduct`; still confirm with Jumeng. The current balance is not evidence that a particular request was deducted. Only the affected charge is held for reconciliation. New hosted requests and independent charges continue under the regular balance and known-debt checks.

Using the existing authorized D1 operator access, apply **one** conditional update to the identified unknown attempt. With verified deduction, enter the actual positive `confirmed_points` (at most `requested_points`), the `trace_id` if known, `finished_at` in Unix milliseconds, and a `reconciliation_note` naming the operator and evidence, then set `status = 'confirmed'`. Leave `provider_balance` null unless known from that debit. With verified **no** deduction, set `finished_at`, the evidence note and `status = 'not_applied'` without a confirmed amount. In either case use `WHERE id = <verified attempt id> AND request_id = '<verified request_id>' AND status = 'unknown' RETURNING id` and check that it returns one row. If it returns no rows, stop and query by `request_id` again; never retry against the same `id` with another `request_id`. The database applies the result to the charge in the same transaction; an unpaid remainder becomes known debt and is only collected on the next managed send. If evidence is inconclusive, leave the attempt `unknown` and escalate via the normal project support contact.

## Electron QA (isolated profiles and controlled upstream)

Use a dedicated staging Broker/Gateway pointing at an observable fixture provider, and two separate OS/test profiles. Build the desktop with `CRAFT_CLIENT_AUTH_BROKER_URL` pointing at that Broker. Do not alter a user's active profile or print tokens. The normal automated contract suite does not claim this GUI run was performed.

1. Sign in with Feishu and a verified Neon identity. Call a permitted model/tool, restart the app, and call again. Existing messages/files survive. A custom Provider connection still works independently of Storyflow login.
2. With two profiles logged into the same account, sign out in the first. It immediately shows signed out; its saved test credentials fail on the next model/tool request, while the second profile still works. A refresh already in flight cannot restore the first profile. Cancelled operations remain cancelled; no user turn is replayed.
3. Disconnect the network and sign out. Verify the app clears local identity and shows “Signed out locally; remote session revocation could not be confirmed.” Reconnect: the app stays signed out. Use the operator revoke command for uncertain remote sessions; the client must not retain credentials for a background retry queue.
4. Reduce model/scopes with the operator command. The next catalog/call reflects the restriction; the UI shows access denied with a diagnostic reference and no retry/fallback. Disable then enable: old sessions remain invalid, fresh login succeeds. Break the staging authorization dependency: the UI shows temporary unavailability, preserves login and sends no provider request.
5. Match the UI reference to `managed_access_denied` logs. Model logs also carry validated existing Model Call/Transport Attempt context. Invalid client headers must not become trusted identity; token, prompt and provider key must be absent. Upstream failures continue to use #41's separate error/fallback contract.
6. With the gateways still in `legacy` mode (401 without a reason), invalidate the model token. The app renews it once for the next message and the error states the observed result instead of “retry; if sign-in appears, sign in again”: access renewed (send again), sign in again (Broker 401 cleared the login), access removed (Broker 403), or access service temporarily unavailable (Broker 5xx, timeout or offline; still signed in). Repeat with the Broker unreachable before sending: the same unavailable message appears and the login is kept. The failed message is never resent automatically.

## Boundaries and rollback

Revocation applies to requests whose current-state authorization begins after revocation commits; an already-authorized stream may finish. Each later Agent-loop model request rechecks. External Neon/Feishu administrative changes are not automatically synchronized to Storyflow; use the Storyflow operator command to disable access. Registry's already-issued Market tokens retain at most 300 seconds; organization and package ownership rules remain in that resource boundary.

After cutover, roll back only to a version that still performs current-state authorization against the same persisted records. Never reset D1, remove revocations, restore an old allowing snapshot, or change the mode to `legacy`. If no safe rollback exists, keep managed entrypoints unavailable and fix forward. Custom Provider credentials and user content remain independent.

## Joint runtime regression (#41 / #42)

Run `bun test packages/pi-agent-server/src/managed-access-contract.test.ts
packages/server-core/src/model-fetchers/index.test.ts` from the repository root.
The SDK contract uses real Pi sessions and loopback HTTP for all four APIs. It
checks negotiated `sdk-v1` errors through the desktop normalizer, safe diagnostic
retention, no denial amplification, Google provider backoff, and product-catalog
A,A,B fallback. Legacy clients keep the string error envelope until the minimum
supported version can consume nested SDK errors.

Desktop QA: remove all model grants, explicitly refresh the connections, and
confirm those models disappear; restart and confirm bundled seeding does not
restore them. Grant only a different protocol family and repeat. Empty success is
an authoritative catalog; network/malformed responses are failures and may retain
the previous catalog. Neither a cached catalog nor a capability declaration grants
access: the Gateway checks current permissions on every model request.

After an empty catalog, sign out and sign in with a different authorized test
account without restarting. The managed catalog must refresh; a delayed response
from the previous identity must not overwrite the new result. The ModelRefreshService
contract test holds the old response until the new account's catalog has committed.
