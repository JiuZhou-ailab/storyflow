// input: Segmented timing, auth, billing, and upstream telemetry from Storyflow Workers
// output: Bounded, non-blocking Cloudflare Workers Analytics Engine data points
// pos: Shared telemetry contract across auth-broker, model-gateway, and tool-gateway Workers

export interface AnalyticsEngineDataPointLike {
  blobs?: Array<string | ArrayBuffer | null>
  doubles?: number[]
  indexes?: Array<string | ArrayBuffer | null>
}

export interface AnalyticsEngineDatasetLike {
  writeDataPoint(event?: AnalyticsEngineDataPointLike): void
}

export interface MetricsEnv {
  METRICS?: AnalyticsEngineDatasetLike
}

export type BackendMetricEventType =
  | 'model_call'
  | 'model_catalog'
  | 'billing_admit'
  | 'jumeng_api'
  | 'billing_settle'
  | 'billing_payment'
  | 'billing_usage_retry'
  | 'wallet_request'
  | 'access_read'
  | 'tool_call'
  | 'd1_retry'

export type BackendMetricService = 'model-gateway' | 'auth-broker' | 'tool-gateway'

export type BackendMetricOutcome =
  | 'ok'
  | 'denied'
  | 'error'
  | 'unavailable'
  | 'insufficient'
  | 'payment_due'
  | 'unbound'
  | 'unknown'
  | 'not_applied'
  | 'rate_limited'
  | 'not_found'
  | 'retry'

export type BillingMetricTier = 'paid' | 'free' | 'canary' | 'unbilled' | ''

export interface BackendMetricEvent {
  event: BackendMetricEventType
  service: BackendMetricService
  outcome: BackendMetricOutcome
  subject?: string
  modelOrOp?: string
  billingTier?: BillingMetricTier
  routeOrKind?: string
  errorCode?: string
  stageOrUpstreamStatus?: string
  extraTag?: string
  totalMs?: number
  httpStatus?: number
  authMs?: number
  admitMs?: number
  d1Ms?: number
  providerMs?: number
  overheadOrReadMs?: number
  jwtOrInsertMs?: number
  recordOrDebtMs?: number
  costUnits?: number
  points?: number
  secondaryCountOrFlag?: number
  rowsOrAttempts?: number
  extraMs?: number
}

// Cloudflare Workers Analytics Engine hard limits: index <= 96 bytes, total blobs <= 16 KB.
export const MAX_ANALYTICS_INDEX_BYTES = 96
export const MAX_ANALYTICS_BLOB_BYTES = 160

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g
const utf8Encoder = new TextEncoder()

export function sanitizeMetricString(value: string | undefined, maxBytes = MAX_ANALYTICS_BLOB_BYTES): string {
  if (!value) return ''
  const cleaned = value.replace(CONTROL_CHARS_RE, '').trim()
  if (!cleaned) return ''
  return truncateUtf8Bytes(cleaned, maxBytes)
}

export function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || !value) return ''
  if (utf8Encoder.encode(value).byteLength <= maxBytes) return value
  let out = ''
  let bytes = 0
  for (const ch of value) {
    const chBytes = utf8Encoder.encode(ch).byteLength
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  return out
}

export function safeMetricNumber(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return value < 0 ? 0 : value
}

export function extractRayColo(cfRay: string | null | undefined): string {
  if (!cfRay) return ''
  const idx = cfRay.lastIndexOf('-')
  if (idx < 0 || idx === cfRay.length - 1) return ''
  return sanitizeMetricString(cfRay.slice(idx + 1), 32)
}

export function toAnalyticsEngineDataPoint(input: BackendMetricEvent): AnalyticsEngineDataPointLike {
  const subject = sanitizeMetricString(input.subject, MAX_ANALYTICS_BLOB_BYTES)
  const indexKey = truncateUtf8Bytes(subject || 'anonymous', MAX_ANALYTICS_INDEX_BYTES)
  return {
    indexes: [indexKey],
    blobs: [
      input.event,
      input.service,
      input.outcome,
      subject,
      sanitizeMetricString(input.modelOrOp, 128),
      input.billingTier ?? '',
      sanitizeMetricString(input.routeOrKind, 96),
      sanitizeMetricString(input.errorCode, 96),
      sanitizeMetricString(input.stageOrUpstreamStatus, 64),
      sanitizeMetricString(input.extraTag, 96),
    ],
    doubles: [
      safeMetricNumber(input.totalMs),
      safeMetricNumber(input.httpStatus),
      safeMetricNumber(input.authMs),
      safeMetricNumber(input.admitMs),
      safeMetricNumber(input.d1Ms),
      safeMetricNumber(input.providerMs),
      safeMetricNumber(input.overheadOrReadMs),
      safeMetricNumber(input.jwtOrInsertMs),
      safeMetricNumber(input.recordOrDebtMs),
      safeMetricNumber(input.costUnits),
      safeMetricNumber(input.points),
      safeMetricNumber(input.secondaryCountOrFlag),
      safeMetricNumber(input.rowsOrAttempts),
      safeMetricNumber(input.extraMs),
    ],
  }
}

export function writeBackendMetric(
  dataset: AnalyticsEngineDatasetLike | undefined,
  input: BackendMetricEvent,
): void {
  if (!dataset || typeof dataset.writeDataPoint !== 'function') return
  try {
    dataset.writeDataPoint(toAnalyticsEngineDataPoint(input))
  } catch {
    // Telemetry is strictly best-effort and must never affect auth, billing, or gateway outcomes.
  }
}
