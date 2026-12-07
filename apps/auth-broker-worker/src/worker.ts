// input: Cloudflare HTTP requests and private service-binding authorization calls
// output: Public identity routes and private current-access decisions
// pos: Platform entrypoint; authorization RPC is never exposed over HTTP
import { WorkerEntrypoint } from 'cloudflare:workers'
import broker, { type Env } from './index'
import { authorizeAccess, consumeReleaseGeminiCanary } from './access-state'
import { admitBilling, billingReady, deferUsage, maintainPayments, pendingUsage, recordUnchargedUsage, recordUsage, settleUsage } from './billing'
import type { BillingAdmission, BillingAuthority as BillingContract } from '../../../packages/shared/src/billing'
import type { AccessIdentity } from '../../../packages/shared/src/auth/managed-access'

export class AccessAuthority extends WorkerEntrypoint<Env> {
  authorize(identity: AccessIdentity, scope?: string, model?: string) {
    return authorizeAccess(this.env, identity, scope, model)
  }
  consumeReleaseGeminiCanary(tokenHash: string) { return consumeReleaseGeminiCanary(this.env, tokenHash) }
}
export class BillingAuthority extends WorkerEntrypoint<Env> implements BillingContract {
  ready() { return billingReady(this.env) }
  admit(input: BillingAdmission) { return admitBilling(this.env, input) }
  recordUsage(id: string, requestId: string | null) { return recordUsage(this.env, id, requestId) }
  recordUnchargedUsage(input: BillingAdmission, requestId: string | null) {
    return recordUnchargedUsage(this.env, input, requestId)
  }
  pendingUsage() { return pendingUsage(this.env) }
  settleUsage(id: string, requestId: string, receipt: unknown) { return settleUsage(this.env, id, requestId, receipt) }
  deferUsage(id: string) { return deferUsage(this.env, id) }
}

export default {
  fetch: broker.fetch,
  scheduled(_event: ScheduledController, env: Env) { return maintainPayments(env) },
}
