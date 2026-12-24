// input: Interleavings between validation cleanup, session creation and history writes
// output: Regression coverage for late sessions and cancellation before model completion
// pos: Deterministic tests for the validation automation lifecycle

import { expect, it } from 'bun:test'
import { ValidationAutomations } from './validation-automations'

it('stops all validation turns before waiting for delayed history and rejects new work', async () => {
  const stopped = Promise.withResolvers<void>()
  const history = Promise.withResolvers<void>()
  const events: string[] = []
  const run = new ValidationAutomations(async id => {
    events.push(id)
    if (events.length === 2) stopped.resolve()
  })
  const batch = run.track(async () => {
    expect(run.onCreated('unrelated')).toBeUndefined()
    run.onCreated(run.matchers.pass)!('pass-session')
    run.onCreated(run.matchers.blocked)!('blocked-session')
    await stopped.promise
    await history.promise
    events.push('history')
  })
  const cleanup = run.stop().then(() => events.push('restored'))
  await stopped.promise
  await run.track(async () => { events.push('unexpected turn') })
  expect(events).toEqual(['pass-session', 'blocked-session'])
  history.resolve()
  await Promise.all([batch, cleanup, run.stop()])
  expect(events).toEqual(['pass-session', 'blocked-session', 'history', 'restored'])
})

it('deletes a session still being created at interruption without sending the prompt', async () => {
  const created = Promise.withResolvers<void>()
  const deleted: string[] = []
  const run = new ValidationAutomations(async id => { deleted.push(id) })
  const batch = run.track(async () => {
    await created.promise
    expect(run.onCreated(run.matchers.pass)!('late-session')).toBe(false)
  })
  const cleanup = run.stop()
  created.resolve()
  await Promise.all([batch, cleanup])
  expect(deleted).toEqual(['late-session'])
})

it('waits for other deletions and history before reporting a deletion failure', async () => {
  const failure = new Error('Could not delete Session')
  const deletion = Promise.withResolvers<void>()
  const history = Promise.withResolvers<void>()
  const events: string[] = []
  const run = new ValidationAutomations(async id => {
    if (id === 'locked') throw failure
    await deletion.promise
    events.push(id)
  })
  const batch = run.track(async () => {
    run.onCreated(run.matchers.pass)!('locked')
    run.onCreated(run.matchers.blocked)!('other')
    await history.promise
    events.push('history')
  })
  const cleanup = run.stop().catch(error => {
    events.push('error')
    return error
  })
  await Bun.sleep(0)
  deletion.resolve()
  await Bun.sleep(0)
  history.resolve()
  await batch
  expect(await cleanup).toBe(failure)
  expect(events).toEqual(['other', 'history', 'error'])
})
