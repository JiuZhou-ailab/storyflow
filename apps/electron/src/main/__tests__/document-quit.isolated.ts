// input: Main-process before-quit / update-prepare wiring and per-window document leave checks
// output: Regression coverage for slow confirmation dialogs (>3s), hung renderers, and retryable quit/update paths
// pos: Exercises the document-exit gate in both VM harnesses and a real Electron BrowserWindow

import { expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

// Linux CI runners lack a SUID chrome-sandbox; this test covers renderer leave checks, not the OS sandbox.
const LINUX_CI_SANDBOX_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []

const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
const wiring = index.slice(index.indexOf('const DOCUMENT_LEAVE_TIMEOUT_MS'), index.indexOf("process.on('uncaughtException'"))

type MockWebContents = {
  isDestroyed: () => boolean
  isLoading: () => boolean
  executeJavaScript: (code: string) => Promise<unknown>
}

type MockWindow = {
  isDestroyed: () => boolean
  readonly webContents: MockWebContents
}

function createMockWindow(options: {
  leave: (code: string) => Promise<unknown>
  isDestroyed?: () => boolean
  isWebContentsDestroyed?: () => boolean
}): MockWindow {
  const isWindowDestroyed = () => options.isDestroyed?.() ?? false
  const webContents: MockWebContents = {
    isDestroyed: () => options.isWebContentsDestroyed?.() ?? isWindowDestroyed(),
    isLoading: () => false,
    executeJavaScript: options.leave,
  }
  return {
    isDestroyed: isWindowDestroyed,
    get webContents() {
      if (isWindowDestroyed()) throw new TypeError('Object has been destroyed')
      return webContents
    },
  }
}

function runQuit(options: {
  leave?: (code: string) => Promise<unknown>
  windows?: MockWindow[]
  isUpdating?: boolean
  isDestroyed?: () => boolean
}) {
  const events: string[] = []
  const warnings: string[] = []
  const errors: unknown[] = []
  class TestUpdateInstallCancelledError extends Error {}
  const windows = options.windows ?? [
    createMockWindow({
      leave: options.leave ?? (async () => true),
      isWebContentsDestroyed: options.isDestroyed,
    }),
  ]
  const context = {
    DOCUMENT_LEAVE_TIMEOUT_MS: undefined as number | undefined,
    setTimeout,
    clearTimeout,
    BrowserWindow: { getAllWindows: () => windows },
    mainLog: {
      warn: (message: string) => { warnings.push(message) },
      error: (...args: unknown[]) => { errors.push(args) },
      info: () => {},
    },
    setUpdateInstallPreparation: (fn: () => Promise<void>) => { context.prepareUpdate = fn },
    UpdateInstallCancelledError: TestUpdateInstallCancelledError,
    isUpdating: () => options.isUpdating ?? false,
    quitCoordinator: {
      prepare: async () => { events.push('prepare') },
      handleBeforeQuit: async () => { events.push('exit') },
    },
    app: { on: (event: string, handler: (...args: never[]) => Promise<void>) => {
      if (event === 'before-quit') context.beforeQuit = handler as typeof context.beforeQuit
    } },
    beforeQuit: undefined as ((event: { preventDefault(): void }) => Promise<void>) | undefined,
    prepareUpdate: undefined as (() => Promise<void>) | undefined,
    checkWindowDocumentLeave: undefined as ((
      wc: Pick<MockWebContents, 'isDestroyed' | 'executeJavaScript'>,
      timeoutMs?: number,
      probeIntervalMs?: number,
    ) => Promise<boolean | 'timeout'>) | undefined,
  }
  runInNewContext(
    `${new Bun.Transpiler({ loader: 'ts' }).transformSync(wiring)}\nthis.checkWindowDocumentLeave = checkWindowDocumentLeave;`,
    context,
  )
  return {
    events,
    warnings,
    errors,
    UpdateInstallCancelledError: TestUpdateInstallCancelledError,
    beforeQuit: async () => {
      let prevented = false
      await context.beforeQuit!({ preventDefault() { prevented = true } })
      return prevented
    },
    prepareUpdate: () => context.prepareUpdate!(),
    checkWindowDocumentLeave: context.checkWindowDocumentLeave!,
  }
}

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms))
}

it('does not block quit when a renderer never answers the leave check', async () => {
  const quit = runQuit({ leave: () => new Promise(() => {}) })
  const started = Date.now()

  expect(await quit.beforeQuit()).toBe(true)

  expect(Date.now() - started).toBeLessThan(4_000)
  expect(quit.events).toEqual(['exit'])
  expect(quit.warnings).toEqual(['Document leave check timed out; allowing exit'])
}, 5_000)

it('waits past 3s while an alive renderer holds the quit confirmation dialog open', async () => {
  let probes = 0
  let pendingLeave = Promise.withResolvers<boolean>()
  const quit = runQuit({
    leave: (code) => {
      if (code.includes('typeof window.requestDocumentLeave')) {
        probes += 1
        return Promise.resolve(true)
      }
      return pendingLeave.promise
    },
  })

  const firstQuit = quit.beforeQuit()
  await sleep(3_400)

  // Still waiting on the user past the 3s hang timeout: must not force-exit.
  expect(quit.events).toEqual([])
  expect(quit.warnings).toEqual([])
  expect(probes).toBeGreaterThanOrEqual(3)

  pendingLeave.resolve(false)
  expect(await firstQuit).toBe(true)
  expect(quit.events).toEqual([])

  // Second quit waits again and exits once the user saves or discards.
  pendingLeave = Promise.withResolvers<boolean>()
  const secondQuit = quit.beforeQuit()
  await sleep(3_400)
  expect(quit.events).toEqual([])

  pendingLeave.resolve(true)
  expect(await secondQuit).toBe(true)
  expect(quit.events).toEqual(['exit'])
  expect(quit.warnings).toEqual([])
}, 10_000)

it('waits past 3s during update installation and still unblocks a hung renderer', async () => {
  let pendingLeave = Promise.withResolvers<boolean>()
  let hung = false
  const quit = runQuit({
    leave: (code) => {
      if (hung) return new Promise(() => {})
      if (code.includes('typeof window.requestDocumentLeave')) return Promise.resolve(true)
      return pendingLeave.promise
    },
  })

  const cancelledUpdate = quit.prepareUpdate()
  // Attach rejection handler before waiting so Bun never sees an unhandled rejection if anything rejects early.
  const cancelledResult = cancelledUpdate.then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  await sleep(3_400)
  expect(quit.events).toEqual([])

  pendingLeave.resolve(false)
  const outcome = await cancelledResult
  expect(outcome.ok).toBe(false)
  if (!outcome.ok) expect(outcome.error).toBeInstanceOf(quit.UpdateInstallCancelledError)
  expect(quit.events).toEqual([])

  pendingLeave = Promise.withResolvers<boolean>()
  const approvedUpdate = quit.prepareUpdate()
  await sleep(3_400)
  expect(quit.events).toEqual([])

  pendingLeave.resolve(true)
  await approvedUpdate
  expect(quit.events).toEqual(['prepare'])

  // Hung renderer during update installation must still unblock after timeout.
  hung = true
  const started = Date.now()
  await quit.prepareUpdate()
  expect(Date.now() - started).toBeLessThan(4_000)
  expect(quit.events).toEqual(['prepare', 'prepare'])
  expect(quit.warnings).toEqual(['Document leave check timed out; allowing exit'])
}, 15_000)

it('unblocks if the renderer hangs, crashes, destroys, or unmounts mid-dialog', async () => {
  const harness = runQuit({ leave: async () => true })

  // 1. Answers the first probe, then freezes mid-dialog.
  let probeCount = 0
  expect(await harness.checkWindowDocumentLeave({
    isDestroyed: () => false,
    executeJavaScript: (code) => {
      if (code.includes('typeof window.requestDocumentLeave')) {
        probeCount += 1
        return probeCount === 1 ? Promise.resolve(true) : new Promise(() => {})
      }
      return new Promise(() => {})
    },
  }, 60, 20)).toBe('timeout')
  expect(probeCount).toBe(2)

  // 2. Renderer crashes / frame disposed while dialog is open.
  const crashLeave = Promise.withResolvers<boolean>()
  const crashCheck = harness.checkWindowDocumentLeave({
    isDestroyed: () => false,
    executeJavaScript: (code) => (
      code.includes('typeof window.requestDocumentLeave') ? Promise.resolve(true) : crashLeave.promise
    ),
  }, 60, 20)
  await sleep(35)
  crashLeave.reject(new Error('Render frame was disposed'))
  expect(await crashCheck).toBe('timeout')

  // 3. Window destroyed before next probe.
  let destroyed = false
  const destroyCheck = harness.checkWindowDocumentLeave({
    isDestroyed: () => destroyed,
    executeJavaScript: (code) => (
      code.includes('typeof window.requestDocumentLeave') ? Promise.resolve(true) : new Promise(() => {})
    ),
  }, 60, 20)
  await sleep(35)
  destroyed = true
  expect(await destroyCheck).toBe('timeout')

  // 4. Dialog host unmounts and cancels the leave promise during the grace window.
  const unmountLeave = Promise.withResolvers<boolean>()
  const unmountCheck = harness.checkWindowDocumentLeave({
    isDestroyed: () => false,
    executeJavaScript: (code) => {
      if (code.includes('typeof window.requestDocumentLeave')) {
        setTimeout(() => unmountLeave.resolve(false), 10)
        return Promise.resolve(false)
      }
      return unmountLeave.promise
    },
  }, 60, 20)
  expect(await unmountCheck).toBe(false)

  // 5. Dialog host vanishes without settling the leave promise.
  expect(await harness.checkWindowDocumentLeave({
    isDestroyed: () => false,
    executeJavaScript: (code) => (
      code.includes('typeof window.requestDocumentLeave') ? Promise.resolve(false) : new Promise(() => {})
    ),
  }, 60, 20)).toBe('timeout')
})

it('checks the document again after the user cancels the first quit', async () => {
  let approved = false
  let checks = 0
  const quit = runQuit({ leave: async () => { checks += 1; return approved } })

  expect(await quit.beforeQuit()).toBe(true)
  expect(quit.events).toEqual([])

  approved = true
  expect(await quit.beforeQuit()).toBe(true)
  expect(checks).toBe(2)
  expect(quit.events).toEqual(['exit'])
})

it('completes quit and update preparation when a second window is destroyed during confirmation', async () => {
  for (const mode of ['quit', 'update'] as const) {
    const firstLeaveStarted = Promise.withResolvers<void>()
    const firstLeaveDecision = Promise.withResolvers<boolean>()
    let secondDestroyed = false
    const firstWindow = createMockWindow({
      leave: (code) => {
        if (code.includes('typeof window.requestDocumentLeave')) return Promise.resolve(true)
        firstLeaveStarted.resolve()
        return firstLeaveDecision.promise
      },
    })
    const secondWindow = createMockWindow({
      isDestroyed: () => secondDestroyed,
      leave: async () => true,
    })
    const quit = runQuit({ windows: [firstWindow, secondWindow] })

    const pending = mode === 'quit' ? quit.beforeQuit() : quit.prepareUpdate()
    await firstLeaveStarted.promise

    secondDestroyed = true
    firstLeaveDecision.resolve(true)
    await pending

    expect(quit.errors).toEqual([])
    expect(quit.warnings).toEqual([])
    expect(quit.events).toEqual([mode === 'quit' ? 'exit' : 'prepare'])
  }
})

it('handles slow confirmation dialogs and genuinely hung renderers in a real Electron BrowserWindow', () => {
  const directory = mkdtempSync(join(tmpdir(), 'storyflow-document-quit-'))
  try {
    const script = join(directory, 'electron-quit.cjs')
    const receipt = join(directory, 'result.json')
    writeFileSync(script, `
      const { app, BrowserWindow } = require('electron');
      const { writeFileSync } = require('node:fs');
      const events = [];
      const warnings = [];
      const mainLog = {
        warn: (msg) => warnings.push(msg),
        error: () => {},
        info: () => {},
      };
      const isUpdating = () => false;
      const setUpdateInstallPreparation = () => {};
      class UpdateInstallCancelledError extends Error {}
      const quitCoordinator = {
        prepare: async () => events.push('prepare'),
        handleBeforeQuit: async () => events.push('exit'),
      };
      // Keep the test process alive when destroying liveWin before creating hungWin.
      app.on('window-all-closed', () => {});
      ${new Bun.Transpiler({ loader: 'ts' }).transformSync(wiring)}

      app.whenReady().then(async () => {
        const beforeQuit = app.listeners('before-quit').at(-1);
        const loadHtml = async (win, html) => {
          const stopped = new Promise(resolve => win.webContents.once('did-stop-loading', resolve));
          await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
          if (win.webContents.isLoading()) await stopped;
        };

        // 1. Live renderer holding requestDocumentLeave open for >3s (cancel then approve).
        const liveWin = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true } });
        const liveHtml = '<script>window.requestDocumentLeave = () => new Promise(r => { window.__resolveLeave = r; });</script>';
        await loadHtml(liveWin, liveHtml);

        const slowCancel = beforeQuit({ preventDefault() {} });
        await new Promise(r => setTimeout(r, 3_300));
        const exitedDuringDialog = events.length > 0;
        await liveWin.webContents.executeJavaScript('window.__resolveLeave(false)');
        await slowCancel;
        const exitedAfterCancel = events.length > 0;

        const slowApprove = beforeQuit({ preventDefault() {} });
        await new Promise(r => setTimeout(r, 3_300));
        const exitedBeforeApprove = events.length > 0;
        await liveWin.webContents.executeJavaScript('window.__resolveLeave(true)');
        await slowApprove;
        const eventsAfterApprove = [...events];
        liveWin.destroy();

        // 2. Genuinely hung renderer (infinite loop on renderer JS thread).
        events.length = 0;
        const hungWin = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true } });
        const hungHtml = '<script>window.requestDocumentLeave = () => { while (true) {} };</script>';
        await loadHtml(hungWin, hungHtml);
        const hungStarted = Date.now();
        await beforeQuit({ preventDefault() {} });
        const hungElapsedMs = Date.now() - hungStarted;
        const eventsAfterHang = [...events];
        hungWin.destroy();

        writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({
          exitedDuringDialog,
          exitedAfterCancel,
          exitedBeforeApprove,
          eventsAfterApprove,
          eventsAfterHang,
          hungElapsedMs,
          warnings,
        }));
        app.exit(0);
      }).catch((error) => {
        console.error(error);
        app.exit(1);
      });
    `)

    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const result = spawnSync(require('electron') as string, [...LINUX_CI_SANDBOX_ARGS, script, `--user-data-dir=${directory}/profile`], {
      env, encoding: 'utf8', timeout: 25_000,
    })
    expect({ status: result.status, error: result.error, stderr: result.stderr }).toMatchObject({ status: 0, error: undefined })
    const summary = JSON.parse(readFileSync(receipt, 'utf8'))
    expect(summary.exitedDuringDialog).toBe(false)
    expect(summary.exitedAfterCancel).toBe(false)
    expect(summary.exitedBeforeApprove).toBe(false)
    expect(summary.eventsAfterApprove).toEqual(['exit'])
    expect(summary.eventsAfterHang).toEqual(['exit'])
    expect(summary.hungElapsedMs).toBeLessThan(4_500)
    expect(summary.warnings).toEqual(['Document leave check timed out; allowing exit'])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)

it.each(['quit', 'update'] as const)(
  'finishes native %s when a second BrowserWindow is destroyed while the first waits for confirmation',
  (mode) => {
    const directory = mkdtempSync(join(tmpdir(), `storyflow-two-window-${mode}-`))
    try {
      const coordinator = readFileSync(new URL('../quit-coordinator.ts', import.meta.url), 'utf8')
      const script = join(directory, `two-window-${mode}.cjs`)
      const receipt = join(directory, 'result.json')
      writeFileSync(script, `
        const { app, BrowserWindow } = require('electron');
        const { writeFileSync } = require('node:fs');
        const { BaseUpdater } = require(${JSON.stringify(require.resolve('electron-updater/out/BaseUpdater'))});
        const events = [];
        const warnings = [];
        const errors = [];
        let updating = false;
        let prepareUpdate = async () => {};
        const isUpdating = () => updating;
        const setUpdateInstallPreparation = (fn) => { prepareUpdate = fn; };
        class UpdateInstallCancelledError extends Error {}
        const mainLog = {
          warn: (msg) => warnings.push(String(msg)),
          error: (...args) => errors.push(args.map(a => a instanceof Error ? a.message : String(a))),
          info: () => {},
        };
        class TestUpdater extends BaseUpdater {
          doInstall(options) {
            events.push(['install', options.isSilent, options.isForceRunAfter]);
            return true;
          }
        }
        const updater = new TestUpdater();
        updater.logger = null;
        updater.downloadedUpdateHelper = { file: 'test-installer', downloadedFileInfo: {} };
        ${new Bun.Transpiler({ loader: 'ts' }).transformSync(coordinator.replace('export function', 'function'))}
        const quitCoordinator = createQuitCoordinator({
          isUpdating,
          prepare: async () => { events.push(['prepare']); },
          onPrepareIncomplete: (reason) => events.push([reason]),
          exit: (code) => app.exit(code),
        });
        ${new Bun.Transpiler({ loader: 'ts' }).transformSync(wiring)}

        app.on('quit', (_event, code) => {
          events.push(['quit', code]);
          writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ events, warnings, errors }));
        });

        app.whenReady().then(async () => {
          const loadHtml = async (win, html) => {
            const stopped = new Promise(resolve => win.webContents.once('did-stop-loading', resolve));
            await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
            if (win.webContents.isLoading()) await stopped;
          };

          const winA = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true } });
          const winB = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true } });
          await Promise.all([
            loadHtml(winA, '<!doctype html><p>a</p>'),
            loadHtml(winB, '<!doctype html><p>b</p>'),
          ]);

          const [firstWin, secondWin] = BrowserWindow.getAllWindows();
          await firstWin.webContents.executeJavaScript(\`
            window.__leavePending = false;
            window.requestDocumentLeave = () => new Promise(resolve => {
              window.__leavePending = true;
              window.__resolveLeave = resolve;
            });
            true;
          \`);

          const runFlow = ${JSON.stringify(mode)} === 'quit'
            ? Promise.resolve().then(() => { app.quit(); })
            : (async () => {
                await prepareUpdate();
                updating = true;
                updater.quitAndInstall(false, true);
              })();

          const deadline = Date.now() + 5_000;
          while (!(await firstWin.webContents.executeJavaScript('Boolean(window.__leavePending)'))) {
            if (Date.now() > deadline) throw new Error('Timed out waiting for first window confirmation');
            await new Promise(r => setTimeout(r, 20));
          }

          secondWin.destroy();
          if (!secondWin.isDestroyed()) throw new Error('Expected second window to be destroyed');

          // Approval closes this window, which rejects any script result still in flight.
          // Return first and approve in the next task, so every rejection here is a real failure.
          await firstWin.webContents.executeJavaScript(\`
            if (typeof window.__resolveLeave !== 'function') throw new Error('Leave resolver is missing');
            setTimeout(() => window.__resolveLeave(true), 0);
            true;
          \`);
          await runFlow;
        }).catch((error) => {
          console.error(error);
          errors.push([error instanceof Error ? error.message : String(error)]);
          writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ events, warnings, errors }));
          app.exit(1);
        });
      `)

      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      const result = spawnSync(require('electron') as string, [...LINUX_CI_SANDBOX_ARGS, script, `--user-data-dir=${directory}/profile`], {
        env, encoding: 'utf8', timeout: 15_000,
      })
      expect({ status: result.status, error: result.error, stderr: result.stderr }).toMatchObject({ status: 0, error: undefined })
      const summary = JSON.parse(readFileSync(receipt, 'utf8'))
      expect(summary.errors).toEqual([])
      expect(summary.warnings).toEqual([])
      expect(summary.events).toEqual(
        mode === 'quit'
          ? [['prepare'], ['quit', 0]]
          : [['prepare'], ['install', false, true], ['quit', 0]],
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  },
  20_000,
)

it('logs a GPU child process exit and ignores other child processes', () => {
  const logged: string[] = []
  const handlers: Record<string, (event: unknown, details: { type: string, reason: string }) => void> = {}
  runInNewContext(new Bun.Transpiler({ loader: 'ts' }).transformSync(wiring), {
    DOCUMENT_LEAVE_TIMEOUT_MS: 3_000,
    BrowserWindow: { getAllWindows: () => [] },
    mainLog: { warn: () => {}, info: () => {}, error: (message: string) => { logged.push(message) } },
    setUpdateInstallPreparation: () => {},
    UpdateInstallCancelledError: class UpdateInstallCancelledError extends Error {},
    isUpdating: () => false,
    quitCoordinator: { handleBeforeQuit: async () => {} },
    app: { on: (event: string, handler: (event: unknown, details: { type: string, reason: string }) => void) => {
      handlers[event] = handler
    } },
  })

  handlers['child-process-gone']!({}, { type: 'Utility', reason: 'crashed' })
  handlers['child-process-gone']!({}, { type: 'GPU', reason: 'killed' })

  expect(logged).toEqual(['[process] GPU process gone (killed)'])
})
