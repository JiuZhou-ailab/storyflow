import { describe, expect, it } from 'bun:test'
import {
  StagingMockStore,
  createInMemoryStateTransport,
  handleStagingMockRequest,
  type StagingMockAuthConfig,
} from './mock-core'

describe('staging-mock-upstream worker', () => {
  const env: StagingMockAuthConfig = {
    STAGING_ADMIN_TOKEN: 'stg-admin-token',
    MOCK_NEWAPI_API_KEY: 'stg-newapi-key',
    MOCK_JUMENG_INTERNAL_KEY: 'stg-jumeng-key',
  }

  it('tracks NewAPI receipts, Jumeng debits, fault injection, and duplicate debit replay detection', async () => {
    const store = new StagingMockStore()
    const transport = createInMemoryStateTransport(store)
    const req = (path: string, init?: RequestInit) =>
      handleStagingMockRequest(new Request(`https://mock.staging.test${path}`, init), env, transport)

    expect((await req('/__staging/ledger')).status).toBe(401)

    const seedRes = await req('/__staging/seed', {
      method: 'POST',
      headers: { authorization: 'Bearer stg-admin-token', 'content-type': 'application/json' },
      body: JSON.stringify({ users: [{ userId: 100001, nickName: 'User 1', balance: 50, feishuUuid: 'u-1' }] }),
    })
    expect(seedRes.status).toBe(200)

    const paidRes = await req('/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer stg-newapi-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'hi' }),
    })
    expect(paidRes.status).toBe(200)
    const paidReqId = paidRes.headers.get('x-oneapi-request-id')!
    expect(paidReqId).toMatch(/^stg-/)

    const freeRes = await req('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer stg-newapi-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4-flash', messages: [] }),
    })
    expect(freeRes.status).toBe(200)

    const receiptRes = await req(`/v1/chat/completions/usage/${paidReqId}`, {
      headers: { authorization: 'Bearer stg-newapi-key' },
    })
    expect(receiptRes.status).toBe(200)
    expect(await receiptRes.json()).toMatchObject({ success: true, data: { request_id: paidReqId, cost_currency: 'JM_POINT' } })

    const balRes = await req('/storyboard/internal/pointBalance', {
      method: 'POST',
      headers: { 'x-internal-key': 'stg-jumeng-key', 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 100001 }),
    })
    expect((await balRes.json() as { result: { balance: number } }).result.balance).toBe(50)

    const ded1 = await req('/storyboard/internal/pointDeduct', {
      method: 'POST',
      headers: { 'x-internal-key': 'stg-jumeng-key', 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 100001, amount: 3, requestId: 'debit-req-1', deductionType: 'storyflow_staging_test' }),
    })
    expect(ded1.status).toBe(200)
    await req('/storyboard/internal/pointDeduct', {
      method: 'POST',
      headers: { 'x-internal-key': 'stg-jumeng-key', 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 100001, amount: 3, requestId: 'debit-req-1', deductionType: 'storyflow_staging_test' }),
    })

    await req('/__staging/fault', {
      method: 'POST',
      headers: { authorization: 'Bearer stg-admin-token', 'content-type': 'application/json' },
      body: JSON.stringify({ jumengErrorRate: 1, jumengErrorStatus: 503 }),
    })
    const outageRes = await req('/storyboard/internal/pointBalance', {
      method: 'POST',
      headers: { 'x-internal-key': 'stg-jumeng-key', 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 100001 }),
    })
    expect(outageRes.status).toBe(503)

    const ledgerRes = await req('/__staging/ledger', {
      headers: { authorization: 'Bearer stg-admin-token' },
    })
    const ledger = await ledgerRes.json() as {
      totalModelRequests: number
      paidModelRequests: number
      freeModelRequests: number
      duplicateDebitAttempts: number
      duplicateDebitRequestIds: string[]
    }
    expect(ledger.totalModelRequests).toBe(2)
    expect(ledger.paidModelRequests).toBe(1)
    expect(ledger.freeModelRequests).toBe(1)
    expect(ledger.duplicateDebitAttempts).toBe(1)
    expect(ledger.duplicateDebitRequestIds).toEqual(['debit-req-1'])
  })
})
