// input: Public feedback requests, Cloudflare IP rate limiter, optional R2, Cloudflare Queue, and GitHub credentials
// output: Size-bounded feedback ingestion with low-memory streaming decode and async rate-limit-safe GitHub issue creation
// pos: Edge ingestion boundary for user feedback without exposing GitHub tokens to desktop clients

import {
  collapseRepeatedDots,
  IMAGE_MIME_TYPES,
  parseFeedbackRequestStream,
  ValidationError,
  type FeedbackAttachment,
  type FeedbackPayload,
} from './feedback-stream-parser'

export interface QueueProducerLike<T> {
  send(body: T, options?: { delaySeconds?: number }): Promise<void>
}

export interface QueueMessageLike<T> {
  readonly id: string
  readonly attempts: number
  readonly body: T
  ack(): void
  retry(options?: { delaySeconds?: number }): void
}

export interface QueueBatchLike<T> {
  readonly queue: string
  readonly messages: readonly QueueMessageLike<T>[]
}

export interface UploadedAttachment {
  name: string
  mimeType: string
  size: number
  url?: string
}

export interface FeedbackQueueMessage {
  version: 1
  feedbackId: string
  title: string
  message: string
  email?: string
  appVersion?: string
  platform?: string
  attachments: UploadedAttachment[]
  enqueuedAt: string
}

export interface Env {
  FEEDBACK_GITHUB_TOKEN?: string
  GITHUB_TOKEN?: string
  GITHUB_REPOSITORY?: string
  FEEDBACK_GITHUB_LABELS?: string
  FEEDBACK_ASSET_PUBLIC_BASE_URL?: string
  FEEDBACK_ASSETS?: R2BucketLike
  FEEDBACK_RATE_LIMITER?: { limit(input: { key: string }): Promise<{ success: boolean }> }
  FEEDBACK_ISSUE_QUEUE?: QueueProducerLike<FeedbackQueueMessage>
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

interface R2BucketLike {
  put(key: string, value: ArrayBuffer | Uint8Array, options?: {
    httpMetadata?: {
      contentType?: string
    }
    customMetadata?: Record<string, string>
  }): Promise<unknown>
  get(key: string): Promise<R2ObjectLike | null>
}

interface R2ObjectLike {
  body: BodyInit | Uint8Array | ArrayBuffer | ReadableStream<Uint8Array> | null
  httpMetadata?: {
    contentType?: string
  }
}

const DEFAULT_REPOSITORY = 'JiuZhou-ailab/storyflow'
const DEFAULT_LABELS = ['feedback', 'needs-triage']
const QUEUE_BASE_RETRY_DELAY_SECONDS = 30
const QUEUE_MAX_RETRY_DELAY_SECONDS = 3600
const GITHUB_API_TIMEOUT_MS = 15_000
const EMPTY_BYTES = new Uint8Array(0)

class GitHubApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
    readonly retryAfterSeconds?: number,
  ) {
    super(message)
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env, fetch)
  },
  queue(batch: QueueBatchLike<FeedbackQueueMessage>, env: Env): Promise<void> {
    return handleQueue(batch, env, fetch)
  },
}

export async function handleRequest(
  request: Request,
  env: Env,
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  const url = new URL(request.url)

  if (request.method === 'OPTIONS') return corsResponse(null, { status: 204 })
  if (url.pathname === '/health' && request.method === 'GET') {
    return corsJson({ status: 'ok' })
  }
  if (url.pathname.startsWith('/assets/') && request.method === 'GET') {
    return handleAssetRequest(url, env)
  }
  if (url.pathname !== '/api/feedback' || request.method !== 'POST') {
    return corsJson({ error: 'Not found' }, { status: 404 })
  }

  try {
    if (!env.FEEDBACK_RATE_LIMITER) throw new Error('Feedback submission failed')
    const { success } = await env.FEEDBACK_RATE_LIMITER.limit({
      key: `feedback:${request.headers.get('cf-connecting-ip') || 'unknown'}`,
    })
    if (!success) {
      await request.body?.cancel()
      return corsJson({ error: 'Feedback submission failed' }, { status: 429, headers: { 'retry-after': '60' } })
    }
    const payload = await parseFeedbackRequestStream(request)
    if (!resolveGitHubToken(env)) {
      throw new Error('Feedback GitHub token is not configured.')
    }
    const feedbackId = crypto.randomUUID()
    const uploadedAttachments = await uploadAttachments(payload.attachments, env, url.origin, feedbackId)

    if (env.FEEDBACK_ISSUE_QUEUE) {
      const queueMessage: FeedbackQueueMessage = {
        version: 1,
        feedbackId,
        title: payload.title,
        message: payload.message,
        ...(payload.email ? { email: payload.email } : {}),
        ...(payload.appVersion ? { appVersion: payload.appVersion } : {}),
        ...(payload.platform ? { platform: payload.platform } : {}),
        attachments: uploadedAttachments,
        enqueuedAt: new Date().toISOString(),
      }
      await env.FEEDBACK_ISSUE_QUEUE.send(queueMessage)
      const repository = readString(env.GITHUB_REPOSITORY) || DEFAULT_REPOSITORY
      return corsJson({
        ok: true,
        queued: true,
        feedbackId,
        url: `https://github.com/${repository}/issues`,
      }, { status: 202 })
    }

    const issue = await createGitHubIssue(payload, uploadedAttachments, env, fetchImpl, feedbackId)
    return corsJson({
      ok: true,
      url: issue.url,
      issueUrl: issue.url,
      issueNumber: issue.number,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Feedback submission failed'
    const status = error instanceof ValidationError ? error.status : 502
    return corsJson({ error: message }, { status })
  }
}

export async function handleQueue(
  batch: QueueBatchLike<FeedbackQueueMessage>,
  env: Env,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  // Process sequentially so a spike never triggers GitHub's concurrent content-creation secondary rate limit.
  for (const message of batch.messages) {
    const body = normalizeQueueMessage(message.body)
    if (!body) {
      console.error({
        event: 'feedback_queue_invalid_message',
        message_id: message.id,
        attempts: message.attempts,
      })
      message.ack()
      continue
    }

    try {
      const issue = await createGitHubIssue(
        {
          title: body.title,
          message: body.message,
          ...(body.email ? { email: body.email } : {}),
          ...(body.appVersion ? { appVersion: body.appVersion } : {}),
          ...(body.platform ? { platform: body.platform } : {}),
          attachments: [],
        },
        body.attachments,
        env,
        fetchImpl,
        body.feedbackId,
      )
      console.log({
        event: 'feedback_issue_created',
        feedback_id: body.feedbackId,
        issue_number: issue.number,
        attempts: message.attempts,
      })
      message.ack()
    } catch (error) {
      if (error instanceof GitHubApiError && !error.retryable) {
        console.error({
          event: 'feedback_issue_failed',
          feedback_id: body.feedbackId,
          status: error.status,
          attempts: message.attempts,
          retryable: false,
        })
        message.ack()
        continue
      }

      const delaySeconds = computeRetryDelaySeconds(
        message.attempts,
        error instanceof GitHubApiError ? error.retryAfterSeconds : undefined,
      )
      console.warn({
        event: 'feedback_issue_retry',
        feedback_id: body.feedbackId,
        ...(error instanceof GitHubApiError ? { status: error.status } : {}),
        attempts: message.attempts,
        delay_seconds: delaySeconds,
      })
      message.retry({ delaySeconds })
    }
  }
}

function normalizeQueueMessage(raw: unknown): FeedbackQueueMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const feedbackId = readString(record.feedbackId)
  const title = readString(record.title)
  const message = readString(record.message)
  if (record.version !== 1 || !feedbackId || !title || !message) return null
  const attachments: UploadedAttachment[] = Array.isArray(record.attachments)
    ? record.attachments.flatMap(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return []
        const att = item as Record<string, unknown>
        const name = readString(att.name)
        const mimeType = readString(att.mimeType)
        const size = typeof att.size === 'number' && Number.isFinite(att.size) && att.size >= 0 ? att.size : undefined
        const url = readString(att.url)
        if (!name || !mimeType || size === undefined) return []
        return [{ name, mimeType, size, ...(url ? { url } : {}) }]
      })
    : []
  return {
    version: 1,
    feedbackId,
    title,
    message,
    ...(readString(record.email) ? { email: readString(record.email) } : {}),
    ...(readString(record.appVersion) ? { appVersion: readString(record.appVersion) } : {}),
    ...(readString(record.platform) ? { platform: readString(record.platform) } : {}),
    attachments,
    enqueuedAt: readString(record.enqueuedAt) ?? new Date().toISOString(),
  }
}

function computeRetryDelaySeconds(attempts: number, retryAfterSeconds?: number): number {
  const exponent = Math.max(0, Math.min(10, Math.floor(attempts) - 1))
  const exponential = Math.min(
    QUEUE_MAX_RETRY_DELAY_SECONDS,
    QUEUE_BASE_RETRY_DELAY_SECONDS * (2 ** exponent),
  )
  if (retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds)) {
    return Math.min(QUEUE_MAX_RETRY_DELAY_SECONDS, Math.max(5, Math.ceil(retryAfterSeconds), exponential))
  }
  return exponential
}

function parseRetryAfterSeconds(headers: Headers): number | undefined {
  const retryAfter = headers.get('retry-after')?.trim()
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter)) {
      return Number(retryAfter)
    }
    const parsedDate = Date.parse(retryAfter)
    if (Number.isFinite(parsedDate)) {
      return Math.max(1, Math.ceil((parsedDate - Date.now()) / 1000))
    }
  }
  const remaining = headers.get('x-ratelimit-remaining')?.trim()
  const reset = headers.get('x-ratelimit-reset')?.trim()
  if (remaining === '0' && reset && /^\d+$/.test(reset)) {
    return Math.max(1, Number(reset) - Math.floor(Date.now() / 1000))
  }
  return undefined
}

function isRetryableGitHubStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 408 || status === 429 || status >= 500
}

async function handleAssetRequest(url: URL, env: Env): Promise<Response> {
  const bucket = env.FEEDBACK_ASSETS
  if (!bucket) return corsJson({ error: 'Feedback asset storage is not configured.' }, { status: 404 })

  const key = decodeURIComponent(url.pathname.slice('/assets/'.length))
  if (!key || collapseRepeatedDots(key) !== key) return corsJson({ error: 'Not found' }, { status: 404 })

  const object = await bucket.get(key)
  if (!object || !IMAGE_MIME_TYPES.has(object.httpMetadata?.contentType ?? '')) {
    return corsJson({ error: 'Not found' }, { status: 404 })
  }

  return corsResponse(object.body as BodyInit | null, {
    headers: {
      'content-type': object.httpMetadata?.contentType || 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': 'public, max-age=31536000, immutable',
    },
  })
}

async function uploadAttachments(
  attachments: FeedbackAttachment[],
  env: Env,
  workerOrigin: string,
  feedbackId: string,
): Promise<UploadedAttachment[]> {
  if (attachments.length === 0) return []
  const bucket = env.FEEDBACK_ASSETS
  const publicBaseUrl = readString(env.FEEDBACK_ASSET_PUBLIC_BASE_URL)
    || (bucket ? `${workerOrigin}/assets` : undefined)
  const datePrefix = new Date().toISOString().slice(0, 10)

  const uploaded: UploadedAttachment[] = []
  for (const [index, attachment] of attachments.entries()) {
    const key = `feedback/${datePrefix}/${feedbackId}/${index + 1}-${attachment.name}`
    const bytes = attachment.bytes
    // Release decoded bytes reference as soon as this screenshot finishes uploading.
    attachment.bytes = EMPTY_BYTES
    if (bucket) {
      await bucket.put(key, bytes, {
        httpMetadata: { contentType: attachment.mimeType },
        customMetadata: {
          originalName: attachment.name,
        },
      })
    }
    uploaded.push({
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: attachment.size,
      ...(publicBaseUrl && bucket ? { url: `${publicBaseUrl.replace(/\/+$/, '')}/${encodeURI(key)}` } : {}),
    })
  }
  return uploaded
}

function resolveGitHubToken(env: Env): string | undefined {
  return readString(env.FEEDBACK_GITHUB_TOKEN) || readString(env.GITHUB_TOKEN)
}

async function createGitHubIssue(
  payload: FeedbackPayload,
  attachments: UploadedAttachment[],
  env: Env,
  fetchImpl: FetchLike,
  feedbackId?: string,
): Promise<{ url: string, number: number }> {
  const token = resolveGitHubToken(env)
  if (!token) throw new Error('Feedback GitHub token is not configured.')

  const repository = readString(env.GITHUB_REPOSITORY) || DEFAULT_REPOSITORY
  const labels = parseLabels(env.FEEDBACK_GITHUB_LABELS)
  const response = await fetchImpl(`https://api.github.com/repos/${repository}/issues`, {
    method: 'POST',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'user-agent': 'storyflow-feedback-worker',
      'x-github-api-version': '2022-11-28',
    },
    body: JSON.stringify({
      title: `[Feedback] ${payload.title}`,
      body: buildIssueBody(payload, attachments, feedbackId),
      labels,
    }),
    signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
  })

  const body = await parseJsonObject(response)
  if (!response.ok) {
    const message = readString(body.message) || response.statusText
    throw new GitHubApiError(
      `GitHub issue creation failed (${response.status}): ${message}`,
      response.status,
      isRetryableGitHubStatus(response.status),
      parseRetryAfterSeconds(response.headers),
    )
  }

  const url = readString(body.html_url)
  const number = readPositiveInteger(body.number)
  if (!url || !number) throw new Error('GitHub did not return an issue URL.')
  return { url, number }
}

function buildIssueBody(
  payload: FeedbackPayload,
  attachments: UploadedAttachment[],
  feedbackId?: string,
): string {
  const lines = [
    '## Feedback',
    '',
    payload.message,
    '',
    '## Context',
    '',
    `- App version: ${payload.appVersion || 'unknown'}`,
    `- Platform: ${payload.platform || 'unknown'}`,
  ]

  if (payload.email) {
    lines.push('', '## Contact', '', payload.email)
  }

  if (attachments.length > 0) {
    lines.push('', '## Screenshots', '')
    for (const attachment of attachments) {
      const label = `${attachment.name} (${attachment.mimeType}, ${attachment.size} bytes)`
      lines.push(attachment.url ? `![${label}](${attachment.url})` : `- ${label}`)
    }
  }

  if (feedbackId) {
    lines.push('', `<!-- feedback-id: ${feedbackId} -->`)
  }

  return lines.join('\n')
}

function parseLabels(value: string | undefined): string[] {
  const labels = readString(value)
    ?.split(',')
    .map(label => label.trim())
    .filter(Boolean)
  return labels && labels.length > 0 ? labels : DEFAULT_LABELS
}

async function parseJsonObject(response: Response): Promise<Record<string, unknown>> {
  const value = await response.json().catch(() => null)
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function readString(value: unknown): string | undefined {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed || undefined
}

function readPositiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function corsJson(body: unknown, init: ResponseInit = {}): Response {
  return corsResponse(JSON.stringify(body), {
    ...init,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...(init.headers ?? {}),
    },
  })
}

function corsResponse(body: BodyInit | null, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers)
  headers.set('access-control-allow-origin', '*')
  headers.set('access-control-allow-methods', 'POST, OPTIONS')
  headers.set('access-control-allow-headers', 'content-type')
  return new Response(body, { ...init, headers })
}
