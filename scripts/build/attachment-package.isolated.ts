// input: Production attachment storage bundled with locked document converters
// output: Bundled Office and PDF conversion, original preservation, and rollback coverage
// pos: Real attachment seam isolated from other suites' module mocks
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { build } from 'esbuild';
import { strToU8, zipSync } from 'fflate';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildXlsxBlob } from '../../packages/ui/src/components/markdown/table-export';
import type { storeAttachmentFiles } from '../../packages/server-core/src/services/attachment-storage';

// Small, authored PDF with a real cross-reference table and Unicode map. No font
// download or converter mock: the parser must recover each page's actual text.
function pdf(pages: string[]): Buffer<ArrayBuffer> {
  const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Identity-UCS def /CMapType 2 def
1 begincodespacerange <0000> <FFFF> endcodespacerange
1 beginbfrange <0000> <FFFF> <0000> endbfrange
endcmap CMapName currentdict /CMap defineresource pop end end`;
  const stream = (text: string) => `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${7 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /Identity-H /DescendantFonts [4 0 R] /ToUnicode 5 0 R >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 6 0 R >>',
    stream(cmap),
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 >>',
  ];
  pages.forEach((text, i) => {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${8 + i * 2} 0 R >>`);
    const hex = [...text].map(c => c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
    objects.push(stream(`BT /F1 12 Tf 50 700 Td <${hex}> Tj ET`));
  });
  let result = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((obj, i) => { offsets.push(Buffer.byteLength(result)); result += `${i + 1} 0 obj\n${obj}\nendobj\n`; });
  const xref = Buffer.byteLength(result);
  result += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  result += offsets.slice(1).map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('');
  result += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(result);
}

const dir = mkdtempSync(join(tmpdir(), 'storyflow-attachment-package-'));
let store: typeof storeAttachmentFiles;

afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeAll(async () => {
  const outfile = join(dir, 'attachments.cjs');
  const bundle = await build({
    entryPoints: [join(import.meta.dir, '../../packages/server-core/src/services/attachment-storage.ts')],
    bundle: true, platform: 'node', format: 'cjs', outfile, metafile: true, external: ['@aws-sdk/client-s3'],
    minifySyntax: true, minifyWhitespace: true, legalComments: 'inline',
  });
  const inputs = Object.keys(bundle.metafile!.inputs);
  const versions = inputs.filter(path => /pdf-parse.*\/build\/pdf\.js$/.test(path));
  expect(versions).toHaveLength(1);
  expect(versions[0]).toContain('/v1.10.100/');
  expect(inputs.some(path => /node-tesseract-ocr/i.test(path))).toBe(false);
  expect(readFileSync(outfile, 'utf8')).not.toContain('tesseract');
  store = (await import(outfile)).storeAttachmentFiles;
}, 30_000);

const mimeTypes = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf',
};

async function save(id: string, extension: keyof typeof mimeTypes, bytes: Buffer) {
  const name = `sample.${extension}`;
  const result = await store({
    attachment: {
      type: extension === 'pdf' ? 'pdf' : 'office', path: name, name,
      mimeType: mimeTypes[extension], size: bytes.length, base64: bytes.toString('base64'),
    },
    attachmentsDir: dir, id, safeName: name, validateWritePath: async path => path,
    imageProcessor: { getMetadata: async () => { throw new Error('No image processor'); }, process: async () => { throw new Error('No thumbnail'); } },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const { storedPath, representations, markdownPath } = result.attachment;
  expect(readFileSync(storedPath!)).toEqual(bytes);
  expect(representations?.find(r => r.kind === 'original')?.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  return markdownPath && readFileSync(markdownPath, 'utf8');
}

test('bundled DOCX conversion decodes XML entities and preserves the original', async () => {
  const docx = zipSync({
    'word/document.xml': strToU8(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body><w:p><w:r><w:t>第一章 &amp; Introduction</w:t></w:r></w:p></w:body></w:document>`),
  });
  expect(await save('word', 'docx', Buffer.from(docx))).toBe('第一章 & Introduction');
});

test('bundled XLSX conversion reads a Storyflow export from disk', async () => {
  const xlsx = buildXlsxBlob(
    [{ key: 'city', label: 'City' }, { key: 'count', label: 'Count' }],
    [{ city: '上海', count: 42 }],
  );
  expect(await save('excel', 'xlsx', Buffer.from(await xlsx.arrayBuffer()))).toBe('## Sheet1\n|City|Count\n----|-----\n|上海 | 42|');
});

test('bundled PPTX conversion resolves slide relationships and extracts text', async () => {
  const pptx = zipSync({
    'ppt/presentation.xml': strToU8('<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>'),
    'ppt/_rels/presentation.xml.rels': strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
    </Relationships>`),
    'ppt/slides/slide1.xml': strToU8(`<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
      xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>开场</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
    </p:sld>`),
  });
  expect(await save('slides', 'pptx', Buffer.from(pptx))).toBe('## slide1 - rId1\n开场');
});

test('failed Office conversion rolls back the attachment', async () => {
  await expect(save('broken-office', 'xlsx', Buffer.from('PK\x03\x04corrupt'))).rejects.toThrow('Failed to convert');
  expect(readdirSync(dir).filter(file => file.startsWith('broken-office_'))).toEqual([]);
});

test('bundled PDF parser preserves originals even when conversion fails', async () => {
  for (const pages of [['Hello PDF'], ['First page', 'Second page 中文']]) {
    const markdown = await save(`pdf-${pages.length}`, 'pdf', pdf(pages));
    for (const text of pages) expect(markdown).toContain(text);
    if (pages.length > 1) expect(markdown!.indexOf(pages[0]!)).toBeLessThan(markdown!.indexOf(pages[1]!));
  }
  expect(await save('broken-pdf', 'pdf', Buffer.from('%PDF-1.4\ncorrupt'))).toBeUndefined();
  expect(readdirSync(dir)).not.toContain('broken-pdf_sample.pdf.md');
}, 30_000);
