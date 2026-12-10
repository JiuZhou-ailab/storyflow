import { describe, expect, it } from 'bun:test'
import {
  MAX_ANALYTICS_INDEX_BYTES,
  extractRayColo,
  safeMetricNumber,
  sanitizeMetricString,
  toAnalyticsEngineDataPoint,
  truncateUtf8Bytes,
  writeBackendMetric,
  type AnalyticsEngineDataPointLike,
} from './backend-metrics'

describe('backend-metrics Analytics Engine contract', () => {
  it('truncates UTF-8 strings on codepoint boundaries within 96 bytes for index1', () => {
    const longAscii = `feishu:${'a'.repeat(150)}`
    const truncatedAscii = truncateUtf8Bytes(longAscii, MAX_ANALYTICS_INDEX_BYTES)
    expect(new TextEncoder().encode(truncatedAscii).byteLength).toBe(96)

    const cjk = '测试用户'.repeat(20) // 80 chars = 240 UTF-8 bytes
    const truncatedCjk = truncateUtf8Bytes(cjk, MAX_ANALYTICS_INDEX_BYTES)
    const encoded = new TextEncoder().encode(truncatedCjk)
    expect(encoded.byteLength).toBeLessThanOrEqual(96)
    expect(new TextDecoder().decode(encoded)).toBe(truncatedCjk)
  })

  it('sanitizes control characters and coerces non-finite or negative numbers to 0', () => {
    expect(sanitizeMetricString('  feishu:ou_123\r\n\t\x00  ')).toBe('feishu:ou_123')
    expect(safeMetricNumber(NaN)).toBe(0)
    expect(safeMetricNumber(Infinity)).toBe(0)
    expect(safeMetricNumber(-5)).toBe(0)
    expect(safeMetricNumber(12.5)).toBe(12.5)
    expect(extractRayColo('8f9a123456789abc-NRT')).toBe('NRT')
    expect(extractRayColo('invalid')).toBe('')
    expect(extractRayColo(null)).toBe('')
  })

  it('produces well-formed Analytics Engine data points within all Cloudflare limits', () => {
    const point = toAnalyticsEngineDataPoint({
      event: 'billing_admit',
      service: 'auth-broker',
      outcome: 'ok',
      subject: `feishu:${'u'.repeat(120)}`,
      modelOrOp: 'gpt-5.6-sol',
      billingTier: 'paid',
      routeOrKind: 'admit',
      totalMs: 142,
      admitMs: 142,
      d1Ms: 18,
      providerMs: 120,
      overheadOrReadMs: 10,
      jwtOrInsertMs: 8,
      recordOrDebtMs: 0,
      points: 0,
      secondaryCountOrFlag: 120,
      rowsOrAttempts: 0,
    })

    expect(point.indexes?.length).toBe(1)
    expect(new TextEncoder().encode(String(point.indexes?.[0])).byteLength).toBeLessThanOrEqual(96)
    expect(point.blobs?.length).toBe(10)
    expect(point.doubles?.length).toBe(14)
    expect(point.blobs?.[0]).toBe('billing_admit')
    expect(point.blobs?.[1]).toBe('auth-broker')
    expect(point.blobs?.[2]).toBe('ok')
    expect(point.blobs?.[5]).toBe('paid')
    expect(point.doubles?.[0]).toBe(142)
    expect(point.doubles?.[3]).toBe(142)
    expect(point.doubles?.[4]).toBe(18)
    expect(point.doubles?.[5]).toBe(120)
    expect(point.doubles?.[6]).toBe(10)
    expect(point.doubles?.[7]).toBe(8)
    expect(point.doubles?.[11]).toBe(120)
  })

  it('falls back to anonymous index when subject is absent and swallows emitter exceptions', () => {
    const captured: AnalyticsEngineDataPointLike[] = []
    writeBackendMetric(
      { writeDataPoint: point => { if (point) captured.push(point) } },
      { event: 'model_call', service: 'model-gateway', outcome: 'denied', httpStatus: 401 },
    )
    expect(captured).toHaveLength(1)
    expect(captured[0]?.indexes).toEqual(['anonymous'])

    expect(() => writeBackendMetric(undefined, { event: 'd1_retry', service: 'auth-broker', outcome: 'retry' })).not.toThrow()
    expect(() => writeBackendMetric(
      { writeDataPoint: () => { throw new Error('telemetry failure') } },
      { event: 'd1_retry', service: 'auth-broker', outcome: 'retry' },
    )).not.toThrow()
  })
})
