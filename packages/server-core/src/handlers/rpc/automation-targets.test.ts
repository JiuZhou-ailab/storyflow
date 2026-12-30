import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { registerAutomationsHandlers } from './automations'

const handlers = new Map<string, Function>()
const channels = RPC_CHANNELS.automations
let rootPath: string
const run = (_: string, fn: Function) => fn({ rootPath, automationsEnabled: true })
const actions = ['a', 'b'].map(path => ({ type: 'webhook', url: 'https://example.org/' + path }))
const tasks = ['A', 'B', 'C'].map(id => ({ id, actions }))
const target = (index: number) => ({ event: 'Manual', id: tasks[index]!.id, snapshot: JSON.stringify(tasks[index]) })
const save = (items: unknown[]) => writeFileSync(join(rootPath, 'automations.json'), JSON.stringify({ automations: { Manual: items } }))
const read = () => JSON.parse(readFileSync(join(rootPath, 'automations.json'), 'utf8')).automations.Manual
const originalFetch = globalThis.fetch
const requests: string[] = []
const notified: string[][] = []

beforeEach(() => {
  rootPath = mkdtempSync(join(tmpdir(), 'automation-targets-'))
  registerAutomationsHandlers({ handle: (key: string, fn: Function) => handlers.set(key, fn) } as any, {
    platform: { logger: console }, sessionManager: {
      withProjectLifecycle: run, withProjectOperation: run,
      notifyConfigFileChange: (...args: string[]) => notified.push(args),
    },
  } as any)
  save(tasks)
  requests.length = 0
  notified.length = 0
  globalThis.fetch = (async (url: string) => {
    requests.push(url)
    return new Response('ok')
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = originalFetch
  rmSync(rootPath, { recursive: true, force: true })
})

it('deletes A then B from two copies of the original list, leaving C', async () => {
  const remove = handlers.get(channels.DELETE)!
  await Promise.all([remove(null, 'ws', target(0)), remove(null, 'ws', target(1))])
  expect(read()).toEqual([tasks[2]])
})

it('refuses missing, edited, duplicate and positional deletion targets', async () => {
  const remove = handlers.get(channels.DELETE)!
  for (const items of [[tasks[2]], [{ ...tasks[1], enabled: false }], [tasks[1], tasks[1]]]) {
    save(items)
    await expect(remove(null, 'ws', target(1))).rejects.toThrow()
    await expect(remove(null, 'ws', 'Manual', 0)).rejects.toThrow()
    expect(read()).toEqual(items)
  }
  expect(notified).toEqual([])
})

// Some Bun versions deliver the rename event anyway, so assert the explicit notification itself.
it('notifies the Host after each saved toggle, duplicate and delete', async () => {
  const change = [rootPath, 'automations.json']
  await handlers.get(channels.SET_ENABLED)!(null, 'ws', 'Manual', 0, false)
  expect(notified).toEqual([change])
  await handlers.get(channels.SET_ENABLED)!(null, 'ws', 'Manual', 0, true)
  expect(notified).toEqual([change, change])
  await handlers.get(channels.DUPLICATE)!(null, 'ws', 'Manual', 0)
  expect(notified).toEqual([change, change, change])
  await handlers.get(channels.DELETE)!(null, 'ws', target(1))
  expect(notified).toEqual([change, change, change, change])
})

const failure = { ts: 42, method: 'POST', url: actions[1]!.url }
function history() {
  writeFileSync(join(rootPath, 'automations-history.jsonl'), actions.map((action, index) =>
    JSON.stringify({ id: 'B', ts: 42, ok: !index, webhook: { method: 'POST', url: action.url } })).join('\n') + '\n')
}
it('replays only failed B even when A succeeded in the same millisecond', async () => {
  history()
  const replay = handlers.get(channels.REPLAY)!
  await replay(null, 'ws', target(1), failure)
  expect(requests).toEqual([failure.url])
  const rows = await handlers.get(channels.GET_HISTORY)!(null, 'ws', 'B')
  expect(rows).toHaveLength(3)
  expect(rows[0].webhook.url).toBe(failure.url)
})

it('rejects successful, stale and ambiguous rows before fetching', async () => {
  history()
  const replay = handlers.get(channels.REPLAY)!
  await expect(replay(null, 'ws', target(1), { ...failure, url: actions[0]!.url })).rejects.toThrow()
  await expect(replay(null, 'ws', target(1), { ...failure, ts: 43 })).rejects.toThrow()
  const changed = { id: 'B', actions: [actions[1], { ...actions[1], url: failure.url + '?other' }] }
  save([changed])
  await expect(replay(null, 'ws', target(1), failure)).rejects.toThrow('AUTOMATION_TARGET_CHANGED')
  await expect(replay(null, 'ws', { ...target(1), snapshot: JSON.stringify(changed) }, failure)).rejects.toThrow('AUTOMATION_WEBHOOK_AMBIGUOUS')
  // Two actions may complete in the same millisecond with identical redacted addresses.
  const row = JSON.stringify({ id: 'B', ts: failure.ts, ok: false, webhook: failure })
  writeFileSync(join(rootPath, 'automations-history.jsonl'), [row, row].join('\n'))
  await expect(replay(null, 'ws', { ...target(1), snapshot: JSON.stringify(changed) }, failure)).rejects.toThrow('AUTOMATION_WEBHOOK_AMBIGUOUS')
  expect(requests).toEqual([])
})

it('removes the event after deleting its last matcher', async () => {
  save([tasks[0]])
  await handlers.get(channels.DELETE)!(null, 'ws', target(0))
  expect(read()).toBeUndefined()
})

it('reports identical ID-less matches with a dedicated error code', async () => {
  const remove = handlers.get(channels.DELETE)!
  const duplicate = { actions }
  save([duplicate, JSON.parse(JSON.stringify(duplicate))])
  await expect(remove(null, 'ws', { event: 'Manual', snapshot: JSON.stringify(duplicate) }))
    .rejects.toThrow('AUTOMATION_IDLESS_DUPLICATE')
  expect(read()).toHaveLength(2)
})

it('matches ID-less batch targets by event and complete snapshot, never by position', async () => {
  const remove = handlers.get(channels.DELETE)!
  const [a, b, c] = ['A', 'B', 'C'].map(name => ({ name, actions }))
  const bySnapshot = (task: unknown) => ({ event: 'Manual', snapshot: JSON.stringify(task) })
  save([c, b, a])
  await remove(null, 'ws', bySnapshot(a))
  await remove(null, 'ws', bySnapshot(b))
  expect(read()).toEqual([c])
  for (const items of [[a, a], [{ ...a, enabled: false }], [{ ...a, id: 'new' }], [b]]) {
    save(items)
    await expect(remove(null, 'ws', bySnapshot(a))).rejects.toThrow()
    expect(read()).toEqual(items)
  }
})

it('reports duplicate IDs even across events and does not mutate either task', async () => {
  const path = join(rootPath, 'automations.json')
  const original = JSON.stringify({ automations: { Manual: tasks, LabelAdd: [tasks[0]] } })
  writeFileSync(path, original)
  await expect(handlers.get(channels.DELETE)!(null, 'ws', target(0))).rejects.toThrow('AUTOMATION_DUPLICATE_ID')
  expect(readFileSync(path, 'utf8')).toBe(original)
})

it('reports an unmatched recorded address when the current action uses a variable URL', async () => {
  const replay = handlers.get(channels.REPLAY)!
  const matcher = { id: 'B', actions: [{ type: 'webhook', url: 'https://example.org/$TOKEN' }] }
  save([matcher])
  writeFileSync(join(rootPath, 'automations-history.jsonl'), JSON.stringify({ id: 'B', ts: 42, ok: false, webhook: { method: 'POST', url: 'https://example.org/value' } }) + '\n')
  await expect(replay(null, 'ws', { event: 'Manual', id: 'B', snapshot: JSON.stringify(matcher) }, { ts: 42, method: 'POST', url: 'https://example.org/value' }))
    .rejects.toThrow('AUTOMATION_WEBHOOK_ADDRESS_UNMATCHED')
  expect(requests).toEqual([])
})
