import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'

function convertDocx(styleMap?: string): string {
  const docx = zipSync({
    '[Content_Types].xml': strToU8(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
    'word/document.xml': strToU8(
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      '<w:p><w:r><w:t>第一段</w:t></w:r></w:p><w:p><w:r><w:t>第二段</w:t></w:r></w:p>' +
      '</w:body></w:document>',
    ),
    ...(styleMap ? { 'mammoth/style-map': strToU8(styleMap) } : {}),
  })
  const dir = mkdtempSync(join(tmpdir(), 'attachment-docx-'))
  try {
    writeFileSync(join(dir, 'source.docx'), docx)
    // A synchronous parser stall would also block an in-process timeout.
    execFileSync(process.execPath, [join(import.meta.dir, 'fixtures/store-docx.ts'), dir], {
      timeout: 10_000,
      killSignal: 'SIGKILL',
    })
    return readFileSync(join(dir, 'test_source.docx.md'), 'utf8').trim()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('DOCX conversion preserves both paragraphs', () => {
  expect(convertDocx()).toBe('第一段\n\n第二段')
}, 15_000)

test('DOCX conversion terminates with an unterminated embedded style string (GHSA-fp33-4hh4-xjj5)', () => {
  const styleMap = "p[style-name='" + '\\'.repeat(100)
  expect(convertDocx(styleMap)).toBe('第一段\n\n第二段')
}, 15_000)
