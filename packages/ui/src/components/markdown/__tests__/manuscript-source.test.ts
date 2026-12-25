import { describe, expect, it } from 'bun:test'
import { joinFrontmatter, requiresSourceView, splitFrontmatter } from '../manuscript-source'

describe('splitFrontmatter', () => {
  it('cuts the header with its fences and blank lines and restores the file exactly', () => {
    const header = '---\ntitle: 第一章\ntags:\n  - a\n- b\n# note\ndate created: 2026\n\nempty:\n---\n\n'
    for (const body of ['正文。\n', '　　缩进\n\n---\n\nkey: value\n\n---\n', '']) {
      expect(splitFrontmatter(header + body)).toEqual({ header, body })
      expect(joinFrontmatter(header, body)).toBe(header + body)
    }
    expect(splitFrontmatter('\uFEFF---\r\ntitle: x\r\n...\r\n正文').body).toBe('正文')
  })

  it.each([
    'date created: 2026-01-01\ntitle: 春\n',
    'date created: 2026-01-01\n',
    '# 人物表\ntitle: 春\n',
    '# 人物表\n标题: 春\n',
    '\ntitle: 春\n',
    '{{meta}}\ntitle: 春\n',
    '',
  ])('keeps the original header when editing below %j', fields => {
    for (const newline of ['\n', '\r\n']) {
      const header = ('---\n' + fields + '---\n\n').replaceAll('\n', newline)
      const { header: saved, body } = splitFrontmatter(header + '正文')
      expect(body).toBe('正文')
      expect(joinFrontmatter(saved, body + 'Q')).toBe(header + '正文Q')
    }
  })

  it('separates prose added below a header that ends the file', () => {
    expect(splitFrontmatter('---\ntitle: x\n---')).toEqual({ header: '---\ntitle: x\n---', body: '' })
    expect(joinFrontmatter('---\ntitle: x\n---', '正文')).toBe('---\ntitle: x\n---\n正文')
  })

  it.each([
    '---\n\n林晚: 你来了。\n\n沈舟: 嗯，来了。\n\n---',
    '---\n\nHe said: go away.\n\n---',
    '---\r\n \r\n时间: 夜\r\n\r\n地点: 城外\r\n\t\r\n---',
    '---\n\n---',
    '---\n\n时间: 夜\n\n---\n\n正文',
    '---\n\n晚上 12:30，他推开门。\n\n---\n',
    '---\n12:30 他推开门。\n---\n',
    '---\nhttps://example.com\n---\n',
    '---\n时间: 夜\n他推开门。\n---\n',
    '---\n时间: 夜\n　　他推开门。\n---\n',
    '---\n出场 人物: 林晚\n---\n',
    '---\n时间：夜\n---\n',
    '---\ntitle: 没有结尾\n\n正文',
    '正文\n\n---\ntitle: x\n---\n',
  ])('leaves dividers and prose in the editor: %j', source => {
    expect(splitFrontmatter(source)).toEqual({ header: '', body: source })
  })
})

describe('requiresSourceView', () => {
  it.each([
    'Body <!-- comment -->',
    '<!-- block\ncomment -->\n\n正文',
    '- 列表 <!-- a -->',
    '| a |\n| --- |\n| <!-- b --> |',
    '---\ntitle: x\n---\n\n正文 <!-- a -->',
    'Body[^1]\n\n[^1]: note',
    'Body[^1]\n\n[^1]: a note with spaces',
    'Body[^注]\n[^注]: 说明',
  ])('protects comments and footnotes: %j', source => {
    expect(requiresSourceView(source)).toBe(true)
  })

  it.each([
    '---\ntitle: Chapter\n# <!-- yaml comment -->\n---\nBody',
    '---\n\n时间: 夜\n\n---\n',
    '写法是 ``<!-- a -->``，也可以 `<!-- b -->`',
    '```md\n<!-- example -->\n[^1]: note\n```',
    '- 项\n\n  ```md\n  <!-- example -->\n  ```',
    '~~~\n<!-- a -->\n~~~',
    '只有引用[^注]，<旁白>，<-- 这里 -->',
    '他写下 a <!-- b 就停了',
    'Ordinary **text**',
  ])('keeps everything else editable: %j', source => {
    expect(requiresSourceView(source)).toBe(false)
  })
})
