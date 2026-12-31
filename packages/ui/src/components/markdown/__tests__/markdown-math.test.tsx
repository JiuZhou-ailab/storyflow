import * as React from 'react'
import { beforeAll, describe, expect, it, mock } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))

let Markdown: typeof import('../Markdown').Markdown

beforeAll(async () => {
  Markdown = (await import('../Markdown')).Markdown
})

describe('Markdown math', () => {
  it('discards lone surrogates in math and renders the surrounding message', () => {
    const html = renderToStaticMarkup(<Markdown>{'前文 $$x\uD800\uD800+1\uDC00\uDC00$$ 后文'}</Markdown>)

    expect(html).toContain('前文')
    expect(html).toContain('encoding="application/x-tex">x+1</annotation>')
    expect(html).toContain('后文')
  })

  it('preserves emoji and renders valid math with KaTeX', () => {
    const html = renderToStaticMarkup(<Markdown>{'🚀 $$x^2$$ 🎉'}</Markdown>)

    expect(html).toContain('🚀')
    expect(html).toContain('class="katex"')
    expect(html).toContain('class="katex-base"')
    expect(html).toContain('class="katex-strut"')
    expect(html).not.toContain('class="base"')
    expect(html).not.toContain('class="strut"')
    expect(html).toContain('encoding="application/x-tex">x^2</annotation>')
    expect(html).toContain('🎉')
  })
})
