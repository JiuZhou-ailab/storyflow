// input: Staging Wrangler configs and staging deployment workflow
// output: Hard regression guard preventing staging resources from ever touching production Workers, D1, or domains
// pos: CI contract guaranteeing strict isolation between staging perf environment and production (#321)

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')

function readRepoFile(path: string): string {
  return readFileSync(join(ROOT, path), 'utf8')
}

const STAGING_WRANGLER_FILES = [
  'apps/auth-broker-worker/wrangler.staging.toml',
  'apps/model-gateway-worker/wrangler.staging.toml',
  'apps/tool-gateway-worker/wrangler.staging.toml',
  'apps/staging-mock-upstream/wrangler.staging.toml',
] as const

const PROD_WORKER_NAMES = new Set([
  'storyflow-auth-broker',
  'storyflow-newapi',
  'storyflow-tools',
  'storyflow-feedback',
])

const FORBIDDEN_PROD_DOMAINS = [
  'zjding.com',
  'jzapi.duanju.com',
  'api.anysearch.com',
  'api.firecrawl.dev',
]

describe('staging performance environment isolation', () => {
  it('uses exclusively isolated -staging worker names, staging D1, staging Analytics Engine, and zero production domains', () => {
    for (const file of STAGING_WRANGLER_FILES) {
      const raw = readRepoFile(file)
      const config = Bun.TOML.parse(raw) as {
        name?: string
        workers_dev?: boolean
        routes?: unknown[]
        d1_databases?: Array<{ database_name?: string; database_id?: string }>
        services?: Array<{ service?: string }>
        analytics_engine_datasets?: Array<{ dataset?: string }>
        queues?: {
          producers?: Array<{ binding?: string; queue?: string }>
          consumers?: Array<{ queue?: string; max_concurrency?: number }>
        }
        ratelimits?: Array<{ namespace_id?: string }>
        vars?: Record<string, string>
      }

      expect(config.name, `${file} must have a -staging worker name`).toMatch(/-staging$|^storyflow-staging-/)
      expect(PROD_WORKER_NAMES.has(config.name ?? '')).toBe(false)
      expect(config.workers_dev).toBe(true)
      expect(config.routes).toBeUndefined()

      for (const domain of FORBIDDEN_PROD_DOMAINS) {
        expect(raw, `${file} must never reference production host ${domain}`).not.toContain(domain)
      }

      for (const db of config.d1_databases ?? []) {
        expect(db.database_name).toBe('storyflow-access-staging')
        expect(db.database_name).not.toBe('storyflow-access')
        expect(db.database_id).toBeUndefined()
      }

      for (const svc of config.services ?? []) {
        expect(svc.service).toMatch(/-staging$/)
        expect(PROD_WORKER_NAMES.has(svc.service ?? '')).toBe(false)
      }

      for (const ae of config.analytics_engine_datasets ?? []) {
        expect(ae.dataset).toBe('storyflow_metrics_staging')
        expect(ae.dataset).not.toBe('storyflow_metrics')
      }

      for (const producer of config.queues?.producers ?? []) {
        expect(producer.queue).toMatch(/-staging$/)
        expect(producer.queue).not.toBe('storyflow-payment-dispatch')
        expect(producer.queue).not.toBe('storyflow-usage-record-retry')
      }

      for (const consumer of config.queues?.consumers ?? []) {
        expect(consumer.queue).toMatch(/-staging$/)
        expect(consumer.queue).not.toBe('storyflow-payment-dispatch')
        expect(consumer.queue).not.toBe('storyflow-usage-record-retry')
      }

      for (const rl of config.ratelimits ?? []) {
        expect(['19001', '19002', '19003', '19004']).not.toContain(rl.namespace_id)
      }
    }

    const brokerStaging = Bun.TOML.parse(readRepoFile('apps/auth-broker-worker/wrangler.staging.toml')) as {
      vars?: Record<string, string>
    }
    const modelStaging = Bun.TOML.parse(readRepoFile('apps/model-gateway-worker/wrangler.staging.toml')) as {
      vars?: Record<string, string>
    }
    expect(brokerStaging.vars?.STORYFLOW_ACCESS_ENFORCEMENT).toBe('required')
    expect(modelStaging.vars?.STORYFLOW_ACCESS_ENFORCEMENT).toBe('required')
  })

  it('keeps scripts/backend-perf/deploy-staging.sh isolated from production configs, secrets, workers, and D1', () => {
    const script = readRepoFile('scripts/backend-perf/deploy-staging.sh')

    // Must never deploy production wrangler.toml files or touch production storyflow-access D1.
    expect(script).not.toContain('wrangler.toml')
    expect(script).not.toMatch(/d1\s+(?:migrations\s+apply|info|execute)\s+storyflow-access(?:\s|$)/)
    expect(script).not.toMatch(/queues\s+create\s+storyflow-payment-dispatch(?:\s|$)/)
    expect(script).not.toMatch(/queues\s+create\s+storyflow-usage-record-retry(?:\s|$)/)
    expect(script).toContain('storyflow-payment-dispatch-staging')
    expect(script).toContain('storyflow-usage-record-retry-staging')
    expect(script).toContain('d1 migrations apply storyflow-access-staging --remote')
    expect(script).toContain('apps/staging-mock-upstream/wrangler.staging.toml')
    expect(script).toContain('apps/auth-broker-worker/wrangler.staging.toml')
    expect(script).toContain('apps/model-gateway-worker/wrangler.staging.toml')
    expect(script).toContain('apps/tool-gateway-worker/wrangler.staging.toml')

    for (const domain of FORBIDDEN_PROD_DOMAINS) {
      expect(script).not.toContain(domain)
    }
  })
})
