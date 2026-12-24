// input: Real React 18, Radix Dialog, and preview overlay/block components in Chromium
// output: End-to-end regression verification for zoom, empty HTML caching, and race cancellation
// pos: Guards overlay portal wheel binding, own-key caching, and async cancellation boundaries

import { expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Linux CI runners lack a SUID chrome-sandbox; this test covers renderer boundaries, not the OS sandbox.
const LINUX_CI_SANDBOX_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []

it('supports wheel/pinch zoom on open overlays, reads empty HTML once, and cancels stale file reads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'preview-interactions-'))
  try {
    const repoRoot = join(import.meta.dir, '../../../../../..')
    const entrySource = `
      import React from 'react'
      import { createRoot } from 'react-dom/client'
      import i18n from 'i18next'
      import { I18nextProvider, initReactI18next } from 'react-i18next'
      import en from './packages/shared/src/i18n/locales/en.json'
      import { PlatformProvider } from './packages/ui/src/context/PlatformContext'
      import zh from './packages/shared/src/i18n/locales/zh-Hans.json'
      import { MultiDiffPreviewOverlay } from './packages/ui/src/components/overlay/MultiDiffPreviewOverlay'
      import { ImagePreviewOverlay } from './packages/ui/src/components/overlay/ImagePreviewOverlay'
      import { MermaidPreviewOverlay } from './packages/ui/src/components/overlay/MermaidPreviewOverlay'
      import { HTMLPreviewOverlay } from './packages/ui/src/components/overlay/HTMLPreviewOverlay'
      import { MarkdownHtmlBlock } from './packages/ui/src/components/markdown/MarkdownHtmlBlock'
      import { MarkdownPdfBlock } from './packages/ui/src/components/markdown/MarkdownPdfBlock'

      const testI18n = i18n.createInstance().use(initReactI18next)
      const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
      const SVG_SAMPLE = '<svg data-mermaid="1" xmlns="http://www.w3.org/2000/svg" width="240" height="120" viewBox="0 0 240 120"><rect width="240" height="120"/></svg>'

      function App() {
        const [imageOpen, setImageOpen] = React.useState(false)
        const [mermaidOpen, setMermaidOpen] = React.useState(false)
        const [htmlOverlayOpen, setHtmlOverlayOpen] = React.useState(false)
        const [htmlOverlayItems, setHtmlOverlayItems] = React.useState([{ src: '/empty.html', label: 'Empty' }])
        const [htmlOverlayKey, setHtmlOverlayKey] = React.useState(0)
        const [showEmptyHtmlBlock, setShowEmptyHtmlBlock] = React.useState(false)
        const [htmlBlockCode, setHtmlBlockCode] = React.useState(JSON.stringify({ src: '/slow-a.html' }))
        const [showHtmlRaceBlock, setShowHtmlRaceBlock] = React.useState(false)
        const [pdfBlockCode, setPdfBlockCode] = React.useState(JSON.stringify({ src: '/slow-a.pdf' }))
        const [showPdfRaceBlock, setShowPdfRaceBlock] = React.useState(false)

        const stats = React.useMemo(() => ({
          emptyBlockReads: 0,
          emptyOverlayReads: 0,
          pendingHtmlResolvers: [],
          pendingHtmlRejectors: [],
          pendingOverlayResolvers: [],
          pendingOverlayRejectors: [],
          pendingPdfResolvers: [],
          pendingPdfRejectors: [],
        }), [])

        React.useEffect(() => {
          window.__testApi = {
            stats,
            openImage: () => setImageOpen(true),
            closeImage: () => setImageOpen(false),
            openMermaid: () => setMermaidOpen(true),
            closeMermaid: () => setMermaidOpen(false),
            mountEmptyHtmlBlock: () => { stats.emptyBlockReads = 0; setShowEmptyHtmlBlock(true) },
            unmountEmptyHtmlBlock: () => setShowEmptyHtmlBlock(false),
            openEmptyHtmlOverlay: () => {
              stats.emptyOverlayReads = 0
              setHtmlOverlayItems([{ src: '/empty.html', label: 'Empty' }])
              setHtmlOverlayKey(k => k + 1)
              setHtmlOverlayOpen(true)
            },
            openRaceHtmlOverlay: () => {
              stats.pendingOverlayResolvers = []
              stats.pendingOverlayRejectors = []
              setHtmlOverlayItems([
                { src: '/race-a.html', label: 'File A' },
                { src: '/race-b.html', label: 'File B' },
              ])
              setHtmlOverlayKey(k => k + 1)
              setHtmlOverlayOpen(true)
            },
            reopenHtmlOverlay: () => {
              setHtmlOverlayOpen(true)
            },
            closeHtmlOverlay: () => setHtmlOverlayOpen(false),
            mountHtmlRaceBlock: (items) => {
              stats.pendingHtmlResolvers = []
              stats.pendingHtmlRejectors = []
              setHtmlBlockCode(JSON.stringify(items ? { items } : { src: '/slow-a.html' }))
              setShowHtmlRaceBlock(true)
            },
            switchHtmlRaceBlockTo: (src) => {
              setHtmlBlockCode(JSON.stringify({ src }))
            },
            unmountHtmlRaceBlock: () => setShowHtmlRaceBlock(false),
            mountPdfRaceBlock: () => {
              stats.pendingPdfResolvers = []
              stats.pendingPdfRejectors = []
              setPdfBlockCode(JSON.stringify({ src: '/slow-a.pdf' }))
              setShowPdfRaceBlock(true)
            },
            switchPdfRaceBlockTo: (src) => {
              setPdfBlockCode(JSON.stringify({ src }))
            },
            unmountPdfRaceBlock: () => setShowPdfRaceBlock(false),
          }
        }, [stats])

        const onReadFile = React.useCallback((path) => {
          if (path === '/empty.html') {
            stats.emptyBlockReads += 1
            return Promise.resolve('')
          }
          return new Promise((resolve, reject) => {
            stats.pendingHtmlResolvers.push({ path, resolve })
            stats.pendingHtmlRejectors.push({ path, reject })
          })
        }, [stats])

        const onReadFileBinary = React.useCallback((path) => {
          return new Promise((resolve, reject) => {
            stats.pendingPdfResolvers.push({ path, resolve })
            stats.pendingPdfRejectors.push({ path, reject })
          })
        }, [stats])

        const onLoadOverlayContent = React.useCallback((path) => {
          if (path === '/empty.html') {
            stats.emptyOverlayReads += 1
            return Promise.resolve('')
          }
          return new Promise((resolve, reject) => {
            stats.pendingOverlayResolvers.push({ path, resolve })
            stats.pendingOverlayRejectors.push({ path, reject })
          })
        }, [stats])

        return (
          <I18nextProvider i18n={testI18n}>
            <PlatformProvider actions={{ onReadFile, onReadFileBinary }}>
              <ImagePreviewOverlay
                isOpen={imageOpen}
                onClose={() => setImageOpen(false)}
                filePath="/test.png"
                loadDataUrl={async () => PNG_1X1}
              />
              <MermaidPreviewOverlay
                isOpen={mermaidOpen}
                onClose={() => setMermaidOpen(false)}
                svg={SVG_SAMPLE}
                code="graph TD; A-->B"
              />
              <HTMLPreviewOverlay
                key={htmlOverlayKey}
                isOpen={htmlOverlayOpen}
                onClose={() => setHtmlOverlayOpen(false)}
                items={htmlOverlayItems}
                onLoadContent={onLoadOverlayContent}
              />
              {showEmptyHtmlBlock && (
                <div data-testid="empty-html-block">
                  <MarkdownHtmlBlock code={JSON.stringify({ src: '/empty.html', title: 'Empty HTML' })} />
                </div>
              )}
              {showHtmlRaceBlock && (
                <div data-testid="race-html-block">
                  <MarkdownHtmlBlock code={htmlBlockCode} />
                </div>
              )}
              {showPdfRaceBlock && (
                <div data-testid="race-pdf-block">
                  <MarkdownPdfBlock code={pdfBlockCode} />
                </div>
              )}
            </PlatformProvider>
          </I18nextProvider>
        )
      }

      testI18n.init({ lng: 'en', keySeparator: false, resources: { en: { translation: en } } }).then(() => {
        const paragraph = '晨光照亮了远处的山峦。'.repeat(20)
        const changes = ['chapter.md', 'notes.TXT', 'code.ts'].map((filePath, index) => ({
          id: String(index), filePath, toolType: 'Edit', original: '旧文', modified: paragraph,
          unifiedDiff: index === 1 ? '@@ -1 +1 @@\\n-旧文\\n+' + paragraph + '\\n' : undefined,
        }))
        const diffI18n = i18n.createInstance()
        diffI18n.init({ lng: 'zh-Hans', keySeparator: false, resources: { 'zh-Hans': { translation: zh } } })
        const preview = document.body.appendChild(document.createElement('div'))
        preview.id = 'diff-preview'
        preview.style.width = '413px'
        createRoot(preview).render(
          <I18nextProvider i18n={diffI18n}>
            <MultiDiffPreviewOverlay embedded isOpen onClose={() => {}} changes={changes} />
          </I18nextProvider>
        )
        createRoot(document.getElementById('root')).render(<App />)
      })
    `

    // Build in a one-shot subprocess to avoid esbuild's shared service pipes under Bun.
    const buildRunner = `
      import { build } from 'esbuild';
      const r = await build({
        stdin: {
          contents: ${JSON.stringify(entrySource)},
          resolveDir: ${JSON.stringify(repoRoot)},
          loader: 'tsx',
          sourcefile: 'preview-interactions-entry.tsx',
        },
        bundle: true,
        platform: 'browser',
        format: 'iife',
        jsx: 'automatic',
        tsconfig: ${JSON.stringify(join(repoRoot, 'packages/ui/tsconfig.json'))},
        plugins: [{
          name: 'stub-assets',
          setup(b) {
            b.onResolve({ filter: /\\?url$/ }, (args) => ({ path: args.path, namespace: 'stub-url' }));
            b.onLoad({ filter: /.*/, namespace: 'stub-url' }, () => ({ contents: 'export default ""', loader: 'js' }));
            b.onResolve({ filter: /\\.css$/ }, (args) => ({ path: args.path, namespace: 'stub-css' }));
            b.onLoad({ filter: /.*/, namespace: 'stub-css' }, () => ({ contents: '', loader: 'js' }));
          },
        }],
        write: false,
      });
      process.stdout.write(r.outputFiles[0].text);
    `
    const bundle = Bun.spawnSync([process.execPath, '-e', buildRunner], {
      cwd: repoRoot,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 15_000,
    })
    expect(bundle.exitCode, bundle.stderr.toString()).toBe(0)

    const checks = `async () => {
      const pause = (ms = 25) => new Promise(r => setTimeout(r, ms));
      const wait = async (fn, ms = 3000) => {
        const start = Date.now();
        while (Date.now() - start < ms) {
          const val = fn();
          if (val) return val;
          await pause(15);
        }
        throw new Error('Timed out waiting');
      };
      await wait(() => window.__testApi);

      // 1. ImagePreviewOverlay mounted closed -> opened -> wheel & pinch zoom -> close -> reopen
      window.__testApi.openImage();
      const img = await wait(() => document.querySelector('[role="dialog"] img'));
      await pause(40);
      const imgContainer = img.parentElement;
      const imgRect = imgContainer.getBoundingClientRect();
      imgContainer.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -120, ctrlKey: false,
        clientX: imgRect.left + imgRect.width / 2 + 20,
        clientY: imgRect.top + imgRect.height / 2 + 10,
        bubbles: true, cancelable: true,
      }));
      await pause(30);
      const imgAfterWheel = img.style.transform;
      imgContainer.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -40, ctrlKey: true,
        clientX: imgRect.left + imgRect.width / 2,
        clientY: imgRect.top + imgRect.height / 2,
        bubbles: true, cancelable: true,
      }));
      await pause(30);
      const imgAfterPinch = img.style.transform;
      window.__testApi.closeImage();
      await pause(50);

      // Reopen ImagePreviewOverlay and verify zoom resets to 1 and wheel still works
      window.__testApi.openImage();
      const img2 = await wait(() => document.querySelector('[role="dialog"] img'));
      await pause(40);
      const imgReopenReset = img2.style.transform;
      img2.parentElement.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -80, ctrlKey: false,
        clientX: imgRect.left + imgRect.width / 2,
        clientY: imgRect.top + imgRect.height / 2,
        bubbles: true, cancelable: true,
      }));
      await pause(30);
      const imgReopenWheel = img2.style.transform;
      window.__testApi.closeImage();
      await pause(50);

      // 2. MermaidPreviewOverlay mounted closed -> opened -> wheel & pinch zoom
      window.__testApi.openMermaid();
      const svg = await wait(() => document.querySelector('[role="dialog"] svg[data-mermaid="1"]'));
      await pause(40);
      const transformEl = svg.parentElement;
      const mermaidContainer = transformEl.parentElement;
      const mRect = mermaidContainer.getBoundingClientRect();
      mermaidContainer.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -120, ctrlKey: false,
        clientX: mRect.left + mRect.width / 2,
        clientY: mRect.top + mRect.height / 2,
        bubbles: true, cancelable: true,
      }));
      await pause(30);
      const mermaidAfterWheel = transformEl.style.transform;
      mermaidContainer.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -40, ctrlKey: true,
        clientX: mRect.left + mRect.width / 2,
        clientY: mRect.top + mRect.height / 2,
        bubbles: true, cancelable: true,
      }));
      await pause(30);
      const mermaidAfterPinch = transformEl.style.transform;
      window.__testApi.closeMermaid();
      await pause(50);

      // 3. Empty .html preview reads only once in MarkdownHtmlBlock (and fullscreen overlay reuses cache) and HTMLPreviewOverlay
      window.__testApi.mountEmptyHtmlBlock();
      await pause(120);
      const emptyBlockReads = window.__testApi.stats.emptyBlockReads;
      const emptyBlockHasIframe = !!document.querySelector('[data-testid="empty-html-block"] iframe');
      const fullscreenBtn = document.querySelector('[data-testid="empty-html-block"] button[title="View Fullscreen"]');
      fullscreenBtn.click();
      await pause(120);
      const emptyBlockReadsAfterFullscreen = window.__testApi.stats.emptyBlockReads;
      const emptyBlockFullscreenHasIframe = !!document.querySelector('[role="dialog"] iframe');
      document.querySelector('[role="dialog"] button[title="Close (Esc)"]').click();
      await pause(50);
      window.__testApi.unmountEmptyHtmlBlock();
      await pause(40);

      window.__testApi.openEmptyHtmlOverlay();
      await pause(120);
      const emptyOverlayReads = window.__testApi.stats.emptyOverlayReads;
      const emptyOverlayHasIframe = !!document.querySelector('[role="dialog"] iframe');
      window.__testApi.closeHtmlOverlay();
      await pause(50);

      // 4. Stale race in HTMLPreviewOverlay (switch A -> B while A pending, then A rejects; close -> reopen cancels old A)
      window.__testApi.openRaceHtmlOverlay();
      await wait(() => window.__testApi.stats.pendingOverlayRejectors.some(x => x.path === '/race-a.html'));
      document.querySelector('[role="dialog"] button[title="Next item"]').click();
      await wait(() => window.__testApi.stats.pendingOverlayResolvers.some(x => x.path === '/race-b.html'));
      window.__testApi.stats.pendingOverlayRejectors.find(x => x.path === '/race-a.html').reject(new Error('STALE_OVERLAY_A_ERROR'));
      await pause(40);
      const overlayTextWhileBLoading = document.querySelector('[role="dialog"]').textContent;
      window.__testApi.stats.pendingOverlayResolvers.find(x => x.path === '/race-b.html').resolve('<h1>Overlay B</h1>');
      await pause(40);
      const overlaySrcdoc = document.querySelector('[role="dialog"] iframe')?.getAttribute('srcdoc') ?? '';
      window.__testApi.closeHtmlOverlay();
      await pause(50);

      // Close while A is pending, reopen same instance on A, resolve fresh A (#2) then stale A (#1)
      window.__testApi.openRaceHtmlOverlay();
      await wait(() => window.__testApi.stats.pendingOverlayResolvers.length >= 1);
      const staleClosedResolver = window.__testApi.stats.pendingOverlayResolvers.find(x => x.path === '/race-a.html');
      window.__testApi.closeHtmlOverlay();
      await pause(40);
      window.__testApi.reopenHtmlOverlay();
      await wait(() => window.__testApi.stats.pendingOverlayResolvers.filter(x => x.path === '/race-a.html').length >= 2);
      const reopenedAResolvers = window.__testApi.stats.pendingOverlayResolvers.filter(x => x.path === '/race-a.html');
      reopenedAResolvers[reopenedAResolvers.length - 1].resolve('<h1>Fresh Reopened A</h1>');
      await pause(40);
      staleClosedResolver.resolve('<h1>Stale Closed A</h1>');
      await pause(40);
      const overlayReopenedSrcdoc = document.querySelector('[role="dialog"] iframe')?.getAttribute('srcdoc') ?? '';
      window.__testApi.closeHtmlOverlay();
      await pause(50);

      // 5. Stale race in MarkdownHtmlBlock (reject overwrite & A->B->A stale resolve overwrite)
      window.__testApi.mountHtmlRaceBlock();
      await wait(() => window.__testApi.stats.pendingHtmlRejectors.some(x => x.path === '/slow-a.html'));
      window.__testApi.switchHtmlRaceBlockTo('/slow-b.html');
      await wait(() => window.__testApi.stats.pendingHtmlResolvers.some(x => x.path === '/slow-b.html'));
      window.__testApi.stats.pendingHtmlRejectors.find(x => x.path === '/slow-a.html').reject(new Error('STALE_HTML_A_ERROR'));
      await pause(40);
      const htmlTextWhileBLoading = document.querySelector('[data-testid="race-html-block"]').textContent;
      window.__testApi.unmountHtmlRaceBlock();
      await pause(40);

      window.__testApi.mountHtmlRaceBlock([
        { src: '/tab-a.html', label: 'Tab A' },
        { src: '/tab-b.html', label: 'Tab B' },
      ]);
      await wait(() => window.__testApi.stats.pendingHtmlResolvers.some(x => x.path === '/tab-a.html'));
      document.querySelector('[data-testid="race-html-block"] button[title="Next item"]').click();
      await wait(() => window.__testApi.stats.pendingHtmlResolvers.some(x => x.path === '/tab-b.html'));
      document.querySelector('[data-testid="race-html-block"] button[title="Previous item"]').click();
      await wait(() => window.__testApi.stats.pendingHtmlResolvers.filter(x => x.path === '/tab-a.html').length >= 2);
      const tabAResolvers = window.__testApi.stats.pendingHtmlResolvers.filter(x => x.path === '/tab-a.html');
      tabAResolvers[tabAResolvers.length - 1].resolve('<h1>FRESH A</h1>');
      await pause(40);
      tabAResolvers[0].resolve('<h1>STALE OLD A</h1>');
      await pause(40);
      const htmlFinalSrcdoc = document.querySelector('[data-testid="race-html-block"] iframe')?.getAttribute('srcdoc') ?? '';
      window.__testApi.unmountHtmlRaceBlock();
      await pause(40);

      // 6. Stale race in MarkdownPdfBlock (switch A -> B while A pending, then A rejects; unmount cancels)
      window.__testApi.mountPdfRaceBlock();
      await wait(() => window.__testApi.stats.pendingPdfRejectors.some(x => x.path === '/slow-a.pdf'));
      window.__testApi.switchPdfRaceBlockTo('/slow-b.pdf');
      await wait(() => window.__testApi.stats.pendingPdfResolvers.some(x => x.path === '/slow-b.pdf'));
      window.__testApi.stats.pendingPdfRejectors.find(x => x.path === '/slow-a.pdf').reject(new Error('STALE_PDF_A_ERROR'));
      await pause(40);
      const pdfTextWhileBLoading = document.querySelector('[data-testid="race-pdf-block"]').textContent;
      const pendingPdfBReject = window.__testApi.stats.pendingPdfRejectors.find(x => x.path === '/slow-b.pdf');
      window.__testApi.unmountPdfRaceBlock();
      await pause(30);
      pendingPdfBReject.reject(new Error('UNMOUNTED_PDF_ERROR'));
      await pause(30);

      const preview = document.getElementById('diff-preview');
      const overflow = await wait(() => {
        const modes = [...preview.querySelectorAll('diffs-container')].map(el =>
          el.shadowRoot?.querySelector('pre')?.getAttribute('data-overflow'));
        return modes.length === 3 && modes.every(Boolean) && modes;
      });
      return {
        overflow,
        diffHeader: preview.innerText,
        imgAfterWheel,
        imgAfterPinch,
        imgReopenReset,
        imgReopenWheel,
        mermaidAfterWheel,
        mermaidAfterPinch,
        emptyBlockReads,
        emptyBlockHasIframe,
        emptyBlockReadsAfterFullscreen,
        emptyBlockFullscreenHasIframe,
        emptyOverlayReads,
        emptyOverlayHasIframe,
        overlayTextWhileBLoading,
        overlaySrcdoc,
        overlayReopenedSrcdoc,
        htmlTextWhileBLoading,
        htmlFinalSrcdoc,
        pdfTextWhileBLoading,
      };
    }`

    const script = join(dir, 'run.cjs')
    await writeFile(script, `
      const { app, BrowserWindow } = require('electron');
      app.dock?.hide();
      app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))});
      app.whenReady().then(async () => {
        const win = new BrowserWindow({ width: 960, height: 720, show: false, webPreferences: { sandbox: true } });
        await win.loadURL('data:text/html,<div id="root"></div>');
        await win.webContents.executeJavaScript(${JSON.stringify(bundle.stdout.toString())});
        console.log('RESULT:' + JSON.stringify(await win.webContents.executeJavaScript(${JSON.stringify(`(${checks})()`)})));
        app.quit();
      }).catch(err => { console.error(err); app.exit(1); });
    `)

    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    // Other suites mock electron globally; resolve its binary in a fresh Bun process.
    const binary = Bun.spawnSync([process.execPath, '-e', "process.stdout.write(require('electron'))"])
    expect(binary.exitCode, binary.stderr.toString()).toBe(0)
    const child = Bun.spawn([binary.stdout.toString(), ...LINUX_CI_SANDBOX_ARGS, script], {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const timer = setTimeout(() => child.kill(), 25_000)
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    clearTimeout(timer)
    expect(exit, stderr).toBe(0)

    const result = JSON.parse(stdout.split('RESULT:')[1]!.trim())
    expect(result.overflow).toEqual(['wrap', 'wrap', 'scroll'])
    expect(result.diffHeader).toContain('3 个文件，3 处改动')
    const parseScale = (transform: string) => {
      const match = transform.match(/scale\(([^)]+)\)/)
      return match ? parseFloat(match[1]!) : 1
    }

    expect(parseScale(result.imgAfterWheel)).toBeGreaterThan(1)
    expect(parseScale(result.imgAfterPinch)).toBeGreaterThan(parseScale(result.imgAfterWheel))
    expect(parseScale(result.imgReopenReset)).toBe(1)
    expect(parseScale(result.imgReopenWheel)).toBeGreaterThan(1)

    expect(parseScale(result.mermaidAfterWheel)).toBeGreaterThan(1)
    expect(parseScale(result.mermaidAfterPinch)).toBeGreaterThan(parseScale(result.mermaidAfterWheel))

    expect(result.emptyBlockReads).toBe(1)
    expect(result.emptyBlockHasIframe).toBe(true)
    expect(result.emptyBlockReadsAfterFullscreen).toBe(1)
    expect(result.emptyBlockFullscreenHasIframe).toBe(true)
    expect(result.emptyOverlayReads).toBe(1)
    expect(result.emptyOverlayHasIframe).toBe(true)

    expect(result.overlayTextWhileBLoading).not.toContain('STALE_OVERLAY_A_ERROR')
    expect(result.overlaySrcdoc).toContain('Overlay B')
    expect(result.overlayReopenedSrcdoc).toContain('Fresh Reopened A')
    expect(result.overlayReopenedSrcdoc).not.toContain('Stale Closed A')
    expect(result.htmlTextWhileBLoading).not.toContain('STALE_HTML_A_ERROR')
    expect(result.htmlFinalSrcdoc).toContain('FRESH A')
    expect(result.htmlFinalSrcdoc).not.toContain('STALE OLD A')
    expect(result.pdfTextWhileBLoading).not.toContain('STALE_PDF_A_ERROR')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)
