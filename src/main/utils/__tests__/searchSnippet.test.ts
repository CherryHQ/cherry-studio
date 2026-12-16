import { describe, expect, it } from 'vitest'

import { buildSearchSnippet, stripMarkdownFormatting } from '../searchSnippet'

const emailAutolinkText = 'Contact <314qa@example.invalid> if 41<42 and demand > 10.'

describe('searchSnippet', () => {
  it('strips markdown before snippet matching', () => {
    const snippet = buildSearchSnippet(
      [
        '# Heading',
        'Before the match',
        '**needle** appears in [docs](https://example.com) with `code` and <span>markup</span>.'
      ].join('\n'),
      ['needle'],
      'substring'
    )

    expect(stripMarkdownFormatting('**needle** [docs](https://example.com) `code` <span>markup</span>')).toBe(
      'needle docs code markup'
    )
    expect(snippet).toContain('needle appears in docs with code and markup.')
    expect(snippet).not.toContain('**needle**')
    expect(snippet).not.toContain('https://example.com')
  })

  it.each([
    'score < 100 and limit > 10',
    '1<2 && 3>0',
    'count <= 10 && total >= 5',
    'If x<y, print ">" and contact alice@example.invalid when z > 0.'
  ])('keeps literal comparison text searchable: %s', (text) => {
    expect(stripMarkdownFormatting(text)).toBe(text)
    expect(buildSearchSnippet(text, ['limit'], 'substring')).toBe(text)
  })

  it('still removes HTML tags, comments and declarations around searchable text', () => {
    const text = '<!DOCTYPE html><!-- note --><SPAN class="note">needle</SPAN><br/><?meta?>'

    expect(stripMarkdownFormatting(text)).toBe('needle')
  })

  it('unwraps digit-leading email autolinks while preserving literal comparisons', () => {
    const snippet = buildSearchSnippet(emailAutolinkText, ['314qa@example.invalid'], 'substring')

    expect(snippet).toBe('Contact 314qa@example.invalid if 41<42 and demand > 10.')
  })

  it('keeps both the comparison and the following email autolink', () => {
    const text = 'If x<y, email <314qa@example.invalid>. Demand > 10.'

    expect(buildSearchSnippet(text, ['314qa@example.invalid'], 'substring')).toBe(
      'If x<y, email 314qa@example.invalid. Demand > 10.'
    )
  })

  it('keeps addresses inside quoted HTML attributes out of search results', () => {
    const text = `<span title="x < y > z and <hidden@example.invalid>" data-note='other > value'>Contact</span>`

    expect(stripMarkdownFormatting(text)).toBe('Contact')
    expect(buildSearchSnippet(text, ['Contact'], 'substring')).toBe('Contact')
  })

  it('preserves a bracketed address query alongside HTML and literal comparisons', () => {
    const text = '<b>Contact</b> <alice@example.invalid> if 41<42 and demand > 10.'

    expect(buildSearchSnippet(text, ['<alice@example.invalid>'], 'substring')).toBe(
      'Contact <alice@example.invalid> if 41<42 and demand > 10.'
    )
  })

  it('preserves email autolink brackets when the query includes them', () => {
    expect(buildSearchSnippet(emailAutolinkText, ['<314qa@example.invalid>'], 'substring')).toBe(emailAutolinkText)
  })

  it.each(['1<2 and 3@4>5', '<1@-host>', '<1@host.>', '<1@host', '<@scope/pkg>'])(
    'keeps angle brackets in text that is not an email autolink: %s',
    (text) => {
      const line = `Found ${text}`

      expect(buildSearchSnippet(line, ['Found'], 'substring')).toBe(line)
    }
  )

  it.each([
    ['`<alice@example.invalid>`', '<alice@example.invalid>'],
    ['```text\n<alice@example.invalid>\n```', '<alice@example.invalid>'],
    [String.raw`\<alice@example.invalid>`, '<alice@example.invalid>'],
    [String.raw`\<alice@example.invalid\>`, '<alice@example.invalid>']
  ])('keeps literal email brackets in %s', (text, expected) => {
    expect(buildSearchSnippet(text, ['alice@example.invalid'], 'substring').trim()).toBe(expected)
  })

  it('distinguishes literal code and escaped brackets from autolinks on the same line', () => {
    const text = 'Code `<alice@example.invalid>`, escaped \\<alice@example.invalid>, link <alice@example.invalid>.'

    expect(buildSearchSnippet(text, ['alice@example.invalid'], 'substring')).toBe(
      'Code <alice@example.invalid>, escaped <alice@example.invalid>, link alice@example.invalid.'
    )
  })

  it('locates escaped addresses beyond the initial snippet window for plain and bracketed queries', () => {
    const literal = String.raw`\<alice@example.invalid\>`
    const text = `${'unrelated\n'.repeat(20)}${literal}\nend`

    for (const query of ['alice@example.invalid', '<alice@example.invalid>']) {
      expect(stripMarkdownFormatting(literal)).toBe('<alice@example.invalid>')
      const snippet = buildSearchSnippet(text, [query], 'substring')
      expect(snippet).toContain('<alice@example.invalid>')
      expect(snippet).not.toContain('\\')
    }
  })

  it('keeps snippet lines aligned when HTML attributes contain multiline Markdown', () => {
    const text = `${'unrelated\n'.repeat(20)}<span title="\`\`\`text\nhidden@example.invalid\n\`\`\`">Contact</span> <alice@example.invalid>`

    expect(buildSearchSnippet(text, ['alice@example.invalid'], 'substring')).toBe(
      '...\nunrelated\nContact alice@example.invalid'
    )
    expect(buildSearchSnippet(text, ['<alice@example.invalid>'], 'substring')).toBe(
      '...\nunrelated\nContact <alice@example.invalid>'
    )
    expect(stripMarkdownFormatting(text)).not.toContain('hidden@example.invalid')
  })

  it('fragments long lines around search matches', () => {
    const line = `${'a'.repeat(90)}needle${'b'.repeat(90)}target${'c'.repeat(90)}`

    const snippet = buildSearchSnippet(line, ['needle', 'target'], 'substring')

    expect(snippet).toContain('needle')
    expect(snippet).toContain('target')
  })

  it('keeps hashes inside the text when stripping markdown', () => {
    expect(stripMarkdownFormatting('我在用 C# 写一个爬虫')).toBe('我在用 C# 写一个爬虫')
    expect(stripMarkdownFormatting('F# 语言教程')).toBe('F# 语言教程')
    expect(stripMarkdownFormatting('标签 # 待办事项')).toBe('标签 # 待办事项')
    expect(stripMarkdownFormatting('####### 七个井号不是标题')).toBe('####### 七个井号不是标题')
  })

  it('strips ATX headings only at line start', () => {
    expect(stripMarkdownFormatting('# 标题一\n## 标题二\n正文')).toBe('标题一\n标题二\n正文')
    expect(stripMarkdownFormatting('###### 六级标题')).toBe('六级标题')
  })

  it('keeps messages searchable when the content contains hashes', () => {
    const message = '我在用 C# 写一个爬虫'

    const snippet = buildSearchSnippet(message, ['C#'], 'substring')

    expect(snippet).toContain('C#')
  })
})
