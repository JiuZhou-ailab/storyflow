// input: Dataset name, day window, and timezone offset
// output: Validated Cloudflare Workers Analytics Engine SQL queries for daily performance and cost reporting
// pos: Replaces full-table analytics queries against the production billing D1 database

export type BackendMetricsQueryName =
  | 'admit_latency_daily'
  | 'jumeng_latency_daily'
  | 'paid_free_share_daily'
  | 'settled_cost_daily'
  | 'user_call_distribution_daily'
  | 'user_top_callers_daily'
  | 'gateway_overhead_daily'
  | 'access_read_daily'
  | 'd1_retries_daily'

export interface MetricsQueryOptions {
  dataset: string
  days?: number
  tzOffsetHours?: number
  topUsersLimit?: number
}

const DATASET_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export function assertValidDatasetName(dataset: string): string {
  if (!DATASET_RE.test(dataset)) {
    throw new Error(`Invalid Analytics Engine dataset name: ${dataset}`)
  }
  return dataset
}

function dayBucketExpr(tzOffsetHours: number): string {
  if (!Number.isInteger(tzOffsetHours) || tzOffsetHours < -12 || tzOffsetHours > 14) {
    throw new Error(`Invalid timezone offset hours: ${tzOffsetHours}`)
  }
  if (tzOffsetHours === 0) return 'toStartOfDay(timestamp)'
  const sign = tzOffsetHours > 0 ? '+' : '-'
  return `toStartOfDay(timestamp ${sign} INTERVAL '${Math.abs(tzOffsetHours)}' HOUR)`
}

function validateDays(days: number): number {
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    throw new Error(`days must be an integer between 1 and 90, got: ${days}`)
  }
  return days
}

function validateLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new Error(`topUsersLimit must be an integer between 1 and 500, got: ${limit}`)
  }
  return limit
}

/**
 * Builds daily Workers Analytics Engine SQL queries aligned with packages/shared/src/backend-metrics.ts.
 * Every count/sum/quantile accounts for `_sample_interval` adaptive sampling weights.
 */
export function buildDailyMetricsQueries(options: MetricsQueryOptions): Record<BackendMetricsQueryName, string> {
  const dataset = assertValidDatasetName(options.dataset)
  const days = validateDays(options.days ?? 7)
  const dayExpr = dayBucketExpr(options.tzOffsetHours ?? 8)
  const topUsersLimit = validateLimit(options.topUsersLimit ?? 25)
  const windowClause = `timestamp >= NOW() - INTERVAL '${days}' DAY`

  return {
    // 1. Daily admitBilling latency percentiles + segmented D1 / Jumeng / debt breakdown
    admit_latency_daily: `SELECT
  ${dayExpr} AS day,
  SUM(_sample_interval) AS total_admits,
  SUM(IF(blob3 = 'ok', _sample_interval, 0)) AS ok_admits,
  SUM(IF(blob3 = 'unavailable', _sample_interval, 0)) AS unavailable_admits,
  SUM(IF(blob3 IN ('unbound', 'insufficient', 'payment_due'), _sample_interval, 0)) AS wallet_denied_admits,
  quantileExactWeighted(0.50)(double4, _sample_interval) AS admit_p50_ms,
  quantileExactWeighted(0.95)(double4, _sample_interval) AS admit_p95_ms,
  quantileExactWeighted(0.99)(double4, _sample_interval) AS admit_p99_ms,
  quantileExactWeighted(0.95)(double7, _sample_interval) AS d1_read_p95_ms,
  quantileExactWeighted(0.95)(double12, _sample_interval) AS jumeng_balance_p95_ms,
  quantileExactWeighted(0.95)(double9, _sample_interval) AS debt_collect_p95_ms,
  quantileExactWeighted(0.95)(double8, _sample_interval) AS d1_insert_p95_ms
FROM ${dataset}
WHERE ${windowClause}
  AND blob1 = 'billing_admit'
GROUP BY day
ORDER BY day DESC
FORMAT JSON`,

    // 2. Daily Jumeng Wallet HTTP API latency & error rate by operation
    jumeng_latency_daily: `SELECT
  ${dayExpr} AS day,
  blob5 AS operation,
  SUM(_sample_interval) AS total_calls,
  SUM(IF(blob3 = 'ok', _sample_interval, 0)) AS ok_calls,
  SUM(IF(blob3 = 'insufficient', _sample_interval, 0)) AS insufficient_calls,
  SUM(IF(blob3 IN ('error', 'unavailable'), _sample_interval, 0)) AS error_calls,
  quantileExactWeighted(0.50)(double6, _sample_interval) AS p50_ms,
  quantileExactWeighted(0.95)(double6, _sample_interval) AS p95_ms,
  quantileExactWeighted(0.99)(double6, _sample_interval) AS p99_ms
FROM ${dataset}
WHERE ${windowClause}
  AND blob1 = 'jumeng_api'
GROUP BY day, operation
ORDER BY day DESC, operation ASC
FORMAT JSON`,

    // 3. Daily paid vs free model invocation ratio & breakdown
    paid_free_share_daily: `SELECT
  ${dayExpr} AS day,
  SUM(_sample_interval) AS total_model_calls,
  SUM(IF(blob6 = 'paid', _sample_interval, 0)) AS paid_calls,
  SUM(IF(blob6 = 'free', _sample_interval, 0)) AS free_calls,
  SUM(IF(blob6 = 'canary', _sample_interval, 0)) AS canary_calls,
  SUM(IF(blob6 = 'unbilled', _sample_interval, 0)) AS unbilled_calls,
  ROUND(100.0 * SUM(IF(blob6 = 'paid', _sample_interval, 0)) / NULLIF(SUM(_sample_interval), 0), 2) AS paid_share_pct,
  ROUND(100.0 * SUM(IF(blob6 = 'free', _sample_interval, 0)) / NULLIF(SUM(_sample_interval), 0), 2) AS free_share_pct
FROM ${dataset}
WHERE ${windowClause}
  AND blob1 = 'model_call'
GROUP BY day
ORDER BY day DESC
FORMAT JSON`,

    // 4. Daily settled upstream cost (replaces heavy production D1 cost scans for #270 & router)
    settled_cost_daily: `SELECT
  ${dayExpr} AS day,
  blob5 AS model,
  blob6 AS billing_tier,
  SUM(_sample_interval) AS settled_calls,
  SUM(double10 * _sample_interval) / 1000000000.0 AS exact_upstream_jm_points,
  SUM(double11 * _sample_interval) AS user_due_points
FROM ${dataset}
WHERE ${windowClause}
  AND blob1 = 'billing_settle'
  AND blob3 = 'ok'
GROUP BY day, model, billing_tier
ORDER BY day DESC, exact_upstream_jm_points DESC
FORMAT JSON`,

    // 5. Daily per-user invocation distribution (DAU, mean, P50/P90/P95/P99/Max calls per user)
    user_call_distribution_daily: `SELECT
  day,
  COUNT() AS dau,
  SUM(user_calls) AS total_calls,
  ROUND(AVG(user_calls), 2) AS avg_calls_per_user,
  quantileExactWeighted(0.50)(user_calls, 1) AS p50_calls_per_user,
  quantileExactWeighted(0.90)(user_calls, 1) AS p90_calls_per_user,
  quantileExactWeighted(0.95)(user_calls, 1) AS p95_calls_per_user,
  quantileExactWeighted(0.99)(user_calls, 1) AS p99_calls_per_user,
  MAX(user_calls) AS max_calls_per_user
FROM (
  SELECT
    ${dayExpr} AS day,
    blob4 AS subject,
    SUM(_sample_interval) AS user_calls
  FROM ${dataset}
  WHERE ${windowClause}
    AND blob1 = 'model_call'
    AND blob4 != ''
  GROUP BY day, subject
)
GROUP BY day
ORDER BY day DESC
FORMAT JSON`,

    // 6. Top callers per day (helps spot Agent loops and calibrate per-user rate limits)
    user_top_callers_daily: `SELECT
  ${dayExpr} AS day,
  blob4 AS subject,
  SUM(_sample_interval) AS total_calls,
  SUM(IF(blob6 = 'paid', _sample_interval, 0)) AS paid_calls,
  SUM(IF(blob6 = 'free', _sample_interval, 0)) AS free_calls
FROM ${dataset}
WHERE ${windowClause}
  AND blob1 = 'model_call'
  AND blob4 != ''
GROUP BY day, subject
ORDER BY day DESC, total_calls DESC
LIMIT ${topUsersLimit}
FORMAT JSON`,

    // 7. Daily model gateway segmented latency & non-upstream overhead
    gateway_overhead_daily: `SELECT
  ${dayExpr} AS day,
  blob6 AS billing_tier,
  SUM(_sample_interval) AS total_calls,
  SUM(IF(blob8 = 'wallet_unavailable', _sample_interval, 0)) AS wallet_unavailable_503,
  quantileExactWeighted(0.50)(double7, _sample_interval) AS overhead_p50_ms,
  quantileExactWeighted(0.95)(double7, _sample_interval) AS overhead_p95_ms,
  quantileExactWeighted(0.99)(double7, _sample_interval) AS overhead_p99_ms,
  quantileExactWeighted(0.95)(double8, _sample_interval) AS jwt_p95_ms,
  quantileExactWeighted(0.95)(double14, _sample_interval) AS body_parse_p95_ms,
  quantileExactWeighted(0.95)(double3, _sample_interval) AS auth_p95_ms,
  quantileExactWeighted(0.95)(double4, _sample_interval) AS admit_p95_ms,
  quantileExactWeighted(0.95)(double9, _sample_interval) AS record_usage_p95_ms,
  quantileExactWeighted(0.50)(double6, _sample_interval) AS upstream_headers_p50_ms,
  quantileExactWeighted(0.95)(double6, _sample_interval) AS upstream_headers_p95_ms
FROM ${dataset}
WHERE ${windowClause}
  AND blob1 = 'model_call'
GROUP BY day, billing_tier
ORDER BY day DESC, billing_tier ASC
FORMAT JSON`,

    // 8. Daily AccessAuthority D1 readAccess latency & row-read volume
    access_read_daily: `SELECT
  ${dayExpr} AS day,
  blob3 AS outcome,
  SUM(_sample_interval) AS reads,
  quantileExactWeighted(0.50)(double5, _sample_interval) AS p50_ms,
  quantileExactWeighted(0.95)(double5, _sample_interval) AS p95_ms,
  quantileExactWeighted(0.99)(double5, _sample_interval) AS p99_ms,
  ROUND(SUM(double13 * _sample_interval) / NULLIF(SUM(_sample_interval), 0), 2) AS avg_rows_read
FROM ${dataset}
WHERE ${windowClause}
  AND blob1 = 'access_read'
GROUP BY day, outcome
ORDER BY day DESC, reads DESC
FORMAT JSON`,

    // 9. Daily D1 overload / transient RPC retry counts
    d1_retries_daily: `SELECT
  ${dayExpr} AS day,
  blob2 AS service,
  blob5 AS op,
  SUM(_sample_interval) AS retries,
  ROUND(SUM(double14 * _sample_interval) / NULLIF(SUM(_sample_interval), 0), 1) AS avg_delay_ms
FROM ${dataset}
WHERE ${windowClause}
  AND blob1 = 'd1_retry'
GROUP BY day, service, op
ORDER BY day DESC, retries DESC
FORMAT JSON`,
  }
}
