// A real contender controlled over stdin by the isolated lease acceptance test.
import { createInterface } from 'node:readline'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { uptime } from 'node:os'
import { join } from 'node:path'
let listenAttempts = 0
if (process.env.CRAFT_TEST_KILL_DENIED === '1') {
  process.kill = () => { throw Object.assign(new Error('Injected permission denial'), { code: 'EPERM' }) }
}
if (process.env.CRAFT_TEST_LISTEN_FAILURES) {
  const { mock } = await import('bun:test')
  const net = { ...await import('node:net') }
  mock.module('node:net', () => ({ ...net, createServer(...args: any[]) {
    const server = (net.createServer as any)(...args)
    const listen = server.listen.bind(server)
    server.listen = (...args: any[]) => {
      if (++listenAttempts <= Number(process.env.CRAFT_TEST_LISTEN_FAILURES)) {
        queueMicrotask(() => server.emit('error', Object.assign(new Error('Injected listen refusal'), { code: 'EACCES' })))
        return server
      }
      return listen(...args)
    }
    return server
  } }))
}
const identityUnavailable = process.env.CRAFT_TEST_IDENTITY_UNAVAILABLE === '1'
if (identityUnavailable || process.env.CRAFT_TEST_FIXED_IDENTITY === '1') {
  const { mock } = await import('bun:test')
  const childProcess = { ...await import('node:child_process') }
  const fs = { ...await import('node:fs') }
  mock.module('node:child_process', () => ({ ...childProcess, execFileSync(file: string, ...args: any[]) {
    if (file === 'powershell.exe' || file === '/bin/ps') {
      if (identityUnavailable) throw new Error('Identity probe unavailable')
      return file === 'powershell.exe' ? '2025-01-01T00:00:00.0000000Z' : 'Wed Jan  1 00:00:00 2025'
    }
    return (childProcess.execFileSync as any)(file, ...args)
  } }))
  mock.module('node:fs', () => ({ ...fs, readFileSync(path: any, ...args: any[]) {
    if (typeof path === 'string' && path.startsWith('/proc/')) {
      if (identityUnavailable) throw new Error('Identity probe unavailable')
      if (/^\/proc\/\d+\/stat$/.test(path)) return `1 (bun) S${' 0'.repeat(18)} 1`
      if (path === '/proc/sys/kernel/random/boot_id') return 'test-boot'
    }
    return (fs.readFileSync as any)(path, ...args)
  } }))
}
const { acquireServerLock, releaseServerLock } = await import('./server-lock')
const errors: string[] = []
const logger = { info() {}, warn() {}, error(message: string) { errors.push(message) }, debug() {} }
for await (const line of createInterface({ input: process.stdin })) {
  try {
    if (['legacy-before-boot', 'legacy-after-boot', 'torn-before-boot'].includes(line)) {
      const root = process.env.CRAFT_CONFIG_DIR!
      const startedAt = line === 'legacy-after-boot' ? Date.now() : Date.now() - uptime() * 1000 - 600_000
      const acquisitionId = crypto.randomUUID()
      const owner = { pid: process.ppid, startedAt, acquisitionId, leaseVersion: 2 }
      const lease = join(root, '.server.lease')
      const marker = join(lease, `owner-${acquisitionId}.json`)
      const compatibility = join(root, '.server.lock')
      mkdirSync(lease)
      for (const path of [marker, compatibility]) {
        writeFileSync(path, line === 'torn-before-boot' ? '' : JSON.stringify(owner))
        utimesSync(path, new Date(startedAt), new Date(startedAt))
      }
      utimesSync(lease, new Date(startedAt), new Date(startedAt))
    }
    if (line === 'acquire') await acquireServerLock(logger)
    if (line === 'release') releaseServerLock()
    console.log(JSON.stringify({ ok: true, pid: process.pid, listenAttempts, errors }))
  } catch (error) { console.log(JSON.stringify({ ok: false, code: (error as { code?: string }).code, listenAttempts, errors })) }
}
