# Backend Performance Baseline, Telemetry & Staging 10x Load Testing (#321)

This document covers backend/Worker performance observability, the CI SQL query-plan guard, the local 500,000-row standard fixture, and the isolated Cloudflare Staging 10x load-test & reconciliation suite (Stage 0 / Sub-issue 1 of `#319`).

> **Terminology boundary:** Repo-root [CONTEXT.md](../CONTEXT.md) scopes Storyflow's `Performance` glossary strictly to the three desktop Electron axes (interaction responsiveness, memory footprint, startup time). Everything in this document belongs to the backend/Worker observability and load-testing suite and does not alter desktop performance contracts or database schemas.

## 1. Segmented Latency & Workers Analytics Engine

All three managed Workers emit non-blocking telemetry via `packages/shared/src/backend-metrics.ts` (`env.METRICS?.writeDataPoint(...)`) without changing auth, billing, or database behavior:

- **`apps/model-gateway-worker`**: emits `model_call` (`jwt_ms`, `body_parse_ms`, `auth_ms`, `admit_ms`, `upstream_headers_ms`, `record_usage_ms`, `gateway_overhead_ms`, `billing_tier`: `paid | free | canary | unbilled`, `subject`, `model`, `upstream_ray` colo), `model_catalog` (`/v1/models`), and `d1_retry`. Structured request logs include matching segmented timing fields while keeping prompts, tokens, and provider secrets absent.
- **`apps/auth-broker-worker`**:
  - `admitBilling` emits `billing_admit_timing` logs and `billing_admit` metrics (`d1_read_ms`, `jumeng_balance_ms`, `debt_collect_ms`, `d1_insert_ms`, `admit_ms`, `debt_attempts`).
  - `walletProvider` emits `jumeng_api` metrics for `findUser`, `pointBalance`, and `pointDeduct` (HTTP status, outcome, duration).
  - `settleUsage` emits `billing_settle` exactly once on the `pending -> settled` transition (via `UPDATE ... RETURNING`, zero extra queries), recording exact `cost_units` and `due_points` so daily cost analytics (`#270` and `router`) no longer scan the production billing D1 database.
  - `sendPayment`, `walletRequest`, `readAccess`, and `withD1Retry` emit `billing_payment`, `wallet_request`, `access_read`, and `d1_retry`.
- **`apps/tool-gateway-worker`**: emits `tool_call` segmented timings (`jwt_ms`, `auth_ms`, `rate_limit_ms`, `upstream_ms`, `gateway_overhead_ms`).

### Daily Analytics Engine Queries (Replaces Production D1 Analytics Scans)

Datasets:
- Production: `storyflow_metrics` (configured in `apps/*/wrangler.toml`; takes effect only after owner-approved production deployment via `.github/workflows/deploy-managed-auth.yml`).
- Staging: `storyflow_metrics_staging` (isolated in `apps/*/wrangler.staging.toml`).

Inspect generated SQL offline:

```sh
bun run scripts/backend-perf/query-metrics.ts --print-sql --dataset storyflow_metrics --days 7
```

Query live Analytics Engine SQL API (requires `CLOUDFLARE_ACCOUNT_ID` and a read-only `CLOUDFLARE_API_TOKEN` with `Account | Account Analytics | Read`):

```sh
bun run scripts/backend-perf/query-metrics.ts --dataset storyflow_metrics --days 7 --tz-offset 8 --format markdown
```

Available daily views (`--query`): `admit_latency_daily`, `jumeng_latency_daily`, `paid_free_share_daily`, `settled_cost_daily`, `user_call_distribution_daily`, `user_top_callers_daily`, `gateway_overhead_daily`, `access_read_daily`, `d1_retries_daily`.

> **First-time note:** Ensure Workers Analytics Engine is enabled on the Cloudflare account before deploying production Workers with `[[analytics_engine_datasets]]`. If `env.METRICS` is absent at runtime, emitters safely no-op.

## 2. CI `EXPLAIN QUERY PLAN` Gate & 500,000-Row Standard Fixture

- **CI Gate** (`apps/auth-broker-worker/src/billing-query-plan.test.ts`): runs automatically in `bun run test` / `validate:ci` (`.github/workflows/validate.yml`) and `bun run --cwd apps/auth-broker-worker test`. Verifies **0 big-table `SCAN`** across all 22 core SQL statements exported directly from `billing.ts` and `access-state.ts`, under empty stats, simulated 1,500-user / 500,000-row `sqlite_stat1` stats, and pre-`0010` deploy-window compatibility.
- **Full Local 1,500-User / 500,000-Row Fixture & Microbenchmark**:

```sh
bun run scripts/backend-perf/backend-fixture.ts \
  --users 1500 \
  --usage-rows 500000 \
  --pending-charges 200 \
  --unknown-payments 50 \
  --debt-charges 30
```

## 3. Isolated Staging Environment & 10x Load Test / Reconciliation

### Isolation Guarantees (Enforced by `scripts/build/staging-isolation.test.ts`)

Staging configurations live in standalone `wrangler.staging.toml` files and `scripts/backend-perf/deploy-staging.sh`:

| Resource | Production (Never Touched by Staging) | Isolated Staging |
| --- | --- | --- |
| Auth Broker Worker | `storyflow-auth-broker` | `storyflow-auth-broker-staging` |
| Model Gateway Worker | `storyflow-newapi` | `storyflow-model-gateway-staging` |
| Tool Gateway Worker | `storyflow-tools` | `storyflow-tool-gateway-staging` |
| Mock Upstream Worker | N/A (`jzapi.duanju.com` / Jumeng) | `storyflow-staging-mock-upstream` |
| D1 Database | `storyflow-access` | `storyflow-access-staging` |
| Payment Dispatch Queue | `storyflow-payment-dispatch` | `storyflow-payment-dispatch-staging` |
| Usage Record Retry Queue | `storyflow-usage-record-retry` | `storyflow-usage-record-retry-staging` |
| Analytics Engine Dataset | `storyflow_metrics` | `storyflow_metrics_staging` |
| Custom Domains | `*.zjding.com` | None (`workers.dev` only) |
| Secrets | Production JWT & provider secrets | Ephemeral staging-only generated secrets |

### Running Local Miniflare Multi-Worker Staging Tests

Boots bundled production `auth-broker-worker`, `model-gateway-worker`, and `tool-gateway-worker` under Node/Miniflare with real D1, native Service Bindings, `STORYFLOW_ACCESS_ENFORCEMENT=required`, billing always enabled, and the controllable mock upstream:

```sh
# Fast 10x rate smoke + Scenario D conservation reconciliation
bun run scripts/backend-perf/backend-load-test.ts --mode local --scenario smoke

# Scenario C fault injection (Jumeng latency spike, post-commit drop / unknown isolation, 503 outage, receipt delay)
bun run scripts/backend-perf/backend-load-test.ts --mode local --scenario fault-injection --duration 32

# Scenario B 2x burst (55 req/s)
bun run scripts/backend-perf/backend-load-test.ts --mode local --scenario burst-2x --duration 30
```

### Running Remote Cloudflare Staging 10x Sustained Peak (27.2 req/s, 30 min)

1. With a staging-authorized `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, provision the isolated `-staging` Workers + `storyflow-access-staging` D1 and run the 30-minute `27.2 req/s` Scenario A sustained peak + Scenario D reconciliation in one command:

```sh
STAGING_SCENARIO=sustained-10x \
STAGING_DURATION=1800 \
STAGING_USERS=1500 \
bash scripts/backend-perf/deploy-staging.sh
```

2. Or run directly against an already-deployed staging stack:

```sh
bun run scripts/backend-perf/backend-load-test.ts \
  --mode remote \
  --scenario sustained-10x \
  --duration 1800 \
  --users 1500 \
  --newapi-latency realistic \
  --broker-url "https://storyflow-auth-broker-staging.<subdomain>.workers.dev" \
  --model-url "https://storyflow-model-gateway-staging.<subdomain>.workers.dev" \
  --mock-url "https://storyflow-staging-mock-upstream.<subdomain>.workers.dev" \
  --staging-d1-id "<storyflow-access-staging-uuid>" \
  --seed-remote-d1
```

`reconcile-staging.ts` explicitly verifies Cloudflare D1 metadata `name === "storyflow-access-staging"` and refuses to execute against any other database.

## 4. Production Deployment Gate

Merging `#321` does **not** deploy production Workers. Deploying telemetry and Analytics Engine bindings to production requires explicit owner confirmation and manual execution of `.github/workflows/deploy-managed-auth.yml`.
