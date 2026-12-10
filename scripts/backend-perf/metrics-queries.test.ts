import { describe, expect, it } from 'bun:test'
import { assertValidDatasetName, buildDailyMetricsQueries } from './metrics-queries'

describe('Workers Analytics Engine daily SQL queries', () => {
  it('validates dataset identifiers strictly to prevent SQL injection', () => {
    expect(assertValidDatasetName('storyflow_metrics')).toBe('storyflow_metrics')
    expect(assertValidDatasetName('storyflow_metrics_staging')).toBe('storyflow_metrics_staging')
    expect(() => assertValidDatasetName('storyflow-metrics')).toThrow()
    expect(() => assertValidDatasetName('storyflow_metrics; DROP TABLE x')).toThrow()
  })

  it('generates weighted daily queries covering admit, jumeng, paid/free share, cost, and per-user distribution', () => {
    const queries = buildDailyMetricsQueries({ dataset: 'storyflow_metrics', days: 7, tzOffsetHours: 8 })

    expect(queries.admit_latency_daily).toContain("blob1 = 'billing_admit'")
    expect(queries.admit_latency_daily).toContain('quantileExactWeighted(0.50)(double4, _sample_interval)')
    expect(queries.admit_latency_daily).toContain('quantileExactWeighted(0.95)(double7, _sample_interval)')
    expect(queries.admit_latency_daily).toContain('quantileExactWeighted(0.95)(double12, _sample_interval)')
    expect(queries.admit_latency_daily).toContain("INTERVAL '8' HOUR")

    expect(queries.jumeng_latency_daily).toContain("blob1 = 'jumeng_api'")
    expect(queries.jumeng_latency_daily).toContain('quantileExactWeighted(0.99)(double6, _sample_interval)')

    expect(queries.paid_free_share_daily).toContain("blob1 = 'model_call'")
    expect(queries.paid_free_share_daily).toContain("blob6 = 'paid'")
    expect(queries.paid_free_share_daily).toContain("blob6 = 'free'")

    expect(queries.settled_cost_daily).toContain("blob1 = 'billing_settle'")
    expect(queries.settled_cost_daily).toContain('SUM(double10 * _sample_interval) / 1000000000.0')

    expect(queries.user_call_distribution_daily).toContain('COUNT() AS dau')
    expect(queries.user_call_distribution_daily).toContain('quantileExactWeighted(0.95)(user_calls, 1)')
    expect(queries.user_call_distribution_daily).toContain('GROUP BY day, subject')

    expect(queries.gateway_overhead_daily).toContain("blob8 = 'wallet_unavailable'")
    expect(queries.d1_retries_daily).toContain("blob1 = 'd1_retry'")
  })

  it('supports UTC day buckets when tzOffsetHours is 0', () => {
    const queries = buildDailyMetricsQueries({ dataset: 'storyflow_metrics_staging', days: 1, tzOffsetHours: 0 })
    expect(queries.admit_latency_daily).toContain('toStartOfDay(timestamp) AS day')
    expect(queries.admit_latency_daily).not.toContain('INTERVAL \'0\' HOUR')
  })
})
