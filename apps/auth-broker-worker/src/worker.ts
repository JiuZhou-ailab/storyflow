// input: Cloudflare HTTP requests, queue payment-dispatch & usage-record-retry batches, cron sweeps, and private service-binding RPCs
// output: Public identity routes, private current-access/billing RPCs, event-driven Jumeng payment dispatch, and idempotent usage registration recovery
// pos: Platform entrypoint; authorization and billing RPCs are never exposed over HTTP
import { WorkerEntrypoint } from 'cloudflare:workers'
import broker, { type Env } from './index'
import { authorizeAccess, consumeReleaseGeminiCanary } from './access-state'
import {
  admitBilling,
  billingReady,
  deferUsage,
  handlePaymentDispatchQueue,
  handleUsageRecordRetryQueue,
  isUsageRecordRetryQueue,
  maintainPayments,
  pendingUsage,
  recordUnchargedUsage,
  recordUsage,
  settleUsage,
  type PaymentDispatchMessage,
  type UsageRecordRetryMessage,
} from './billing'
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
  recordUnchargedUsage(input: BillingAdmission, requestId: string | null, usageId?: string) {
    return recordUnchargedUsage(this.env, input, requestId, usageId)
  }
  pendingUsage() { return pendingUsage(this.env) }
  settleUsage(id: string, requestId: string, receipt: unknown) { return settleUsage(this.env, id, requestId, receipt) }
  deferUsage(id: string) { return deferUsage(this.env, id) }
}

export default {
  fetch: broker.fetch,
  scheduled(_event: ScheduledController, env: Env) { return maintainPayments(env) },
  queue(batch: MessageBatch<PaymentDispatchMessage | UsageRecordRetryMessage>, env: Env) {
    if (isUsageRecordRetryQueue(batch.queue)) {
      return handleUsageRecordRetryQueue(batch as MessageBatch<UsageRecordRetryMessage>, env)
    }
    if (batch.queue === 'storyflow-payment-dispatch' || batch.queue.startsWith('storyflow-payment-dispatch-')) {
      return handlePaymentDispatchQueue(batch as MessageBatch<PaymentDispatchMessage>, env)
    }
    throw new Error(`Unknown queue: ${batch.queue}`)
  },
}
