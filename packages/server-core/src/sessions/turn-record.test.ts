// input: Replayed turns that reply, crash, stop, time out, redirect or meet a Host exit
// output: Regression proof that each leaves tool durations, model calls and a reason in session.jsonl
// pos: Acceptance for #688, using the C10 and C11 transcript shapes from #681

import { afterEach, expect, test } from 'bun:test'
import { AbortReason } from '@craft-agent/shared/agent/backend/types'
import { createReplay, findRecordGaps, replayTurns, type ReplayTurn } from './turn-record.fixture.ts'

let replay: ReturnType<typeof createReplay> | undefined
afterEach(async () => {
  await replay?.dispose()
  replay = undefined
})

test('C10 shape: completed and failed tools, then a subprocess exit during a call', async () => {
  const turns: ReplayTurn[] = [
    { steps: [{ text: true }, { error: true }, { text: true }], end: 'reply' },
    { steps: [{ text: true }, { text: true }], end: 'crash' },
    { steps: [], end: 'reply' },
  ]
  const messages = await replayTurns(turns)
  expect(findRecordGaps(messages, turns)).toEqual([])
  const error = messages.find(message => message.type === 'error')
  expect(error?.turnMetrics).toEqual({
    durationMs: expect.any(Number),
    usage: expect.objectContaining({ inputTokens: 200, outputTokens: 60, modelCalls: 2 }),
    modelCalls: [
      expect.objectContaining({ modelCallId: 'call-4', stopReason: 'toolUse' }),
      expect.objectContaining({ modelCallId: 'call-5', stopReason: 'toolUse' }),
      // The call in flight keeps its ID, so the gateway log can still be found.
      { modelCallId: 'call-6', attempt: 0, model: 'test-model' },
    ],
  })
})

test('C11 shape: one stop after a finished tool and one during a hung tool', async () => {
  const turns: ReplayTurn[] = [
    { steps: [{ text: true }], end: 'hang-call' },
    { steps: [{ text: true }, { error: true }], end: 'hang-tool' },
    { steps: [{ text: true }], end: 'reply' },
  ]
  const messages = await replayTurns(turns)
  expect(findRecordGaps(messages, turns)).toEqual([])
  expect(messages.filter(message => message.type === 'info').map(message => message.content))
    .toEqual(['Response interrupted', 'Response interrupted'])
})

test('a timeout records its reason, usage and calls on the timeout message', async () => {
  replay = createReplay([{ steps: [{}], end: 'hang-tool' }])
  const { running } = await replay.sendAndHang()
  ;(replay.manager as unknown as { handleTurnWatchdogTimeout(id: string, generation: number, timeout: object): void })
    .handleTurnWatchdogTimeout(replay.managed.id, replay.managed.processingGeneration, { reason: 'hard', elapsedMs: 60_000 })
  await running
  const messages = await replay.read()
  expect(messages.filter(message => message.interruptReason || message.turnMetrics)).toEqual([
    expect.objectContaining({
      type: 'error',
      errorCode: 'turn_timeout',
      interruptReason: AbortReason.Timeout,
      turnMetrics: expect.objectContaining({ usage: expect.anything(), modelCalls: expect.any(Array) }),
    }),
  ])
})

test('Host exit records one notice with its reason, whether or not the turn settles first', async () => {
  replay = createReplay([{ steps: [{}], end: 'hang-tool' }])
  const { running } = await replay.sendAndHang()
  await replay.manager.shutdown(running)
  const messages = await replay.read()
  expect(messages.filter(message => message.type === 'info')).toEqual([expect.objectContaining({
    content: 'Response interrupted',
    interruptReason: AbortReason.AppExit,
    turnMetrics: expect.objectContaining({ modelCalls: expect.any(Array) }),
  })])
  expect(messages.at(-1)?.type).toBe('info')
})

test('Host exit after Stop keeps the user as the reason', async () => {
  replay = createReplay([{ steps: [], end: 'hang-call' }])
  const { running } = await replay.sendAndHang()
  await Promise.all([replay.manager.cancelProcessing(replay.managed.id), replay.manager.shutdown(running)])
  const messages = await replay.read()
  expect(messages.filter(message => message.type === 'info').map(message => message.interruptReason))
    .toEqual([AbortReason.UserStop])
})

test('Stop with queued messages still puts the record on its notice', async () => {
  replay = createReplay([{ steps: [{}], end: 'hang-tool' }])
  const { running } = await replay.sendAndHang()
  await replay.manager.sendMessage(replay.managed.id, 'queued')
  await replay.manager.cancelProcessing(replay.managed.id)
  await running
  const messages = await replay.read()
  expect(messages.filter(message => message.turnMetrics || message.interruptReason)).toEqual([
    expect.objectContaining({ type: 'info', interruptReason: AbortReason.UserStop, turnMetrics: expect.anything() }),
  ])
})

test('sending a queued message now records the redirect on the last step', async () => {
  replay = createReplay([{ steps: [{}], end: 'hang-tool' }, { steps: [], end: 'reply' }])
  const { running } = await replay.sendAndHang()
  await replay.manager.sendMessage(replay.managed.id, 'queued', undefined, undefined, { optimisticMessageId: 'queued' })
  await replay.manager.sendQueuedMessageNow(replay.managed.id, 'queued')
  await running
  while (replay.managed.isProcessing || replay.managed.messageQueue.length > 0) await Bun.sleep(1)
  const messages = await replay.read()
  expect(messages.some(message => message.type === 'info')).toBe(false)
  expect(messages.filter(message => message.turnMetrics).map(message => [message.type, message.interruptReason])).toEqual([
    ['tool', AbortReason.Redirect],
    ['assistant', undefined],
  ])
})
