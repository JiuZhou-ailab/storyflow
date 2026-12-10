// input: Cloudflare Worker requests bound to the staging Durable Object
// output: Multi-isolate consistent mock upstream for remote Cloudflare Staging 10x load tests
// pos: Cloudflare Workers entrypoint for storyflow-staging-mock-upstream

import { DurableObject } from 'cloudflare:workers'
import {
  StagingMockStore,
  handleStagingMockRequest,
  type StagingMockAuthConfig,
  type StagingStateTransport,
} from './mock-core'

export interface StagingMockWorkerEnv extends StagingMockAuthConfig {
  STAGING_STATE?: DurableObjectNamespace<StagingMockState>
}

export class StagingMockState extends DurableObject<StagingMockWorkerEnv> {
  private readonly store = new StagingMockStore()

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const method = request.method === 'POST' ? 'POST' : 'GET'
    const body = method === 'POST' && request.headers.get('content-type')?.includes('application/json')
      ? await request.json()
      : undefined
    const result = this.store.handleInternal(url.pathname, method, body)
    if (result === null) return Response.json({ error: 'Not found' }, { status: 404 })
    return Response.json(result)
  }
}

function createDurableObjectTransport(env: StagingMockWorkerEnv): StagingStateTransport {
  if (!env.STAGING_STATE) throw new Error('STAGING_STATE Durable Object binding is not configured')
  const stub = env.STAGING_STATE.get(env.STAGING_STATE.idFromName('global-staging-ledger'))
  return {
    async call<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
      const res = await stub.fetch(`https://staging-state.internal${path}`, {
        method,
        ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
      })
      return res.json() as Promise<T>
    },
  }
}

export default {
  fetch(request: Request, env: StagingMockWorkerEnv): Promise<Response> {
    return handleStagingMockRequest(request, env, createDurableObjectTransport(env))
  },
}
