import { describe, expect, it } from 'vitest'

import { buildSearchSnippet, buildSearchSnippetFromParts, stripMarkdownFormatting } from '../searchSnippet'

const emailAutolinkText = 'Contact <314qa@example.invalid> if 41<42 and demand > 10.'
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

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

  it.each(['score < 100 and limit > 10', '1<2 && 3>0', 'count <= 10 && total >= 5'])(
    'keeps literal comparison text searchable: %s',
    (text) => {
      expect(stripMarkdownFormatting(text)).toBe(text)
      expect(buildSearchSnippet(text, ['limit'], 'substring')).toBe(text)
    }
  )

  it('preserves code inside formatted prose without exposing the link destination', () => {
    expect(stripMarkdownFormatting('**See** [`List<Order>`](https://example.com) and `unit * count * tax`.')).toBe(
      'See List<Order> and unit * count * tax.'
    )
  })

  it('keeps inline code searchable after an escaped backtick', () => {
    const text = 'Use \\` to show a backtick, then `<MCV_EscapedBeforeWidget />`.'

    expect(stripMarkdownFormatting(text)).toBe('Use \\` to show a backtick, then <MCV_EscapedBeforeWidget />.')
    expect(buildSearchSnippet(text, ['MCV_EscapedBeforeWidget'], 'substring')).toContain('<MCV_EscapedBeforeWidget />')
  })

  it('keeps markup literal inside tilde fences and strips tags in prose', () => {
    const text = '~~~html\n<input name="address">\n~~~\n<span class="label">Name</span>'
    expect(
      stripMarkdownFormatting(text)
        .trim()
        .split(/\s*\n\s*/)
    ).toEqual(['<input name="address">', 'Name'])
  })

  it.each([
    ['backtick', '```html\n<input name="address">\n````'],
    ['tilde', '~~~html\n<input name="address">\n~~~~']
  ])('keeps code literal when the %s closing fence is longer', (_, text) => {
    expect(stripMarkdownFormatting(text).trim()).toBe('<input name="address">')
  })

  it('keeps code identifiers searchable inside quoted fences', () => {
    const text = '> ```jsx\n> <MCV_QuotedCheckout />\n> ```'

    expect(stripMarkdownFormatting(text)).toBe('> <MCV_QuotedCheckout />\n')
    expect(buildSearchSnippet(text, ['MCV_QuotedCheckout'], 'substring')).toContain('<MCV_QuotedCheckout />')
  })

  it('preserves literal markers and backticks in a multi-backtick span', () => {
    expect(stripMarkdownFormatting('``<T> `value` end`` \uE0000\uE001')).toBe('<T> `value` end \uE0000\uE001')
  })

  it('keeps multiline code spans searchable', () => {
    const text = 'Use `std::pair<MCV_MultilineInvoice,\nMCV_MultilineSummary>` here.'

    expect(stripMarkdownFormatting(text)).toBe('Use std::pair<MCV_MultilineInvoice,\nMCV_MultilineSummary> here.')
    expect(buildSearchSnippet(text, ['MCV_MultilineSummary'], 'substring')).toContain('MCV_MultilineSummary')
  })

  it('still removes HTML tags, comments and declarations around searchable text', () => {
    const text = '<!DOCTYPE html><!-- note --><SPAN class="note">needle</SPAN><br/><?meta?>'

    expect(stripMarkdownFormatting(text)).toBe('needle')
  })

  it('unwraps digit-leading email autolinks while preserving literal comparisons', () => {
    const snippet = buildSearchSnippet(emailAutolinkText, ['314qa@example.invalid'], 'substring')

    expect(snippet).toBe('Contact 314qa@example.invalid if 41<42 and demand > 10.')
  })

  it('keeps the keyword after a tag-like comparison followed by an email autolink', () => {
    const text = 'If x<y, email <314qa@example.invalid>. Demand > 10.'

    expect(buildSearchSnippet(text, ['Demand'], 'substring')).toContain('Demand > 10.')
  })

  it('preserves email autolink brackets when the query includes them', () => {
    expect(buildSearchSnippet(emailAutolinkText, ['<314qa@example.invalid>'], 'substring')).toBe(emailAutolinkText)
  })

  it('unwraps an unbracketed email when another query term contains a comparison operator', () => {
    const text = 'Rule 41<42. Contact <919mcv19qa@example.invalid>.'

    expect(buildSearchSnippet(text, ['41<42', '919mcv19qa@example.invalid'], 'substring')).toBe(
      'Rule 41<42. Contact 919mcv19qa@example.invalid.'
    )
    expect(buildSearchSnippet(emailAutolinkText, ['>', '314qa@example.invalid'], 'substring')).toBe(
      'Contact 314qa@example.invalid if 41<42 and demand > 10.'
    )
  })

  it('preserves brackets when the query brackets only one side of the email', () => {
    expect(buildSearchSnippet(emailAutolinkText, ['<314qa@example.invalid'], 'substring')).toBe(emailAutolinkText)
    expect(buildSearchSnippet(emailAutolinkText, ['314qa@example.invalid>'], 'substring')).toBe(emailAutolinkText)
  })

  it('preserves brackets only for the email queried with them', () => {
    const text = 'Contact <314qa@example.invalid> and <919mcv19qa@example.invalid> if 41<42.'

    expect(
      buildSearchSnippet(text, ['41<42', '<314qa@example.invalid>', '919mcv19qa@example.invalid'], 'substring')
    ).toBe('Contact <314qa@example.invalid> and 919mcv19qa@example.invalid if 41<42.')
    expect(buildSearchSnippet(text, ['<314QA@EXAMPLE.INVALID>'], 'substring')).toBe(
      'Contact <314qa@example.invalid> and 919mcv19qa@example.invalid if 41<42.'
    )
  })

  it.each(['1<2 and 3@4>5', '<1@-host>', '<1@host.>', '<1@host', '<@scope/pkg>'])(
    'keeps angle brackets in text that is not an email autolink: %s',
    (text) => {
      const line = `Found ${text}`

      expect(buildSearchSnippet(line, ['Found'], 'substring')).toBe(line)
    }
  )

  it('unescapes rendered Markdown prose while preserving source escapes in plain text and backslash queries', () => {
    const text = 'If score \\< 100 and threshold \\> 10, continue.'

    expect(buildSearchSnippet(text, ['threshold'], 'substring', { markdown: true })).toBe(
      'If score < 100 and threshold > 10, continue.'
    )
    expect(buildSearchSnippet(text, ['threshold'], 'substring')).toBe(text)
    expect(buildSearchSnippet(text, ['\\<'], 'substring', { markdown: true })).toBe(text)
    expect(
      buildSearchSnippet(text, ['threshold'], 'substring', { markdown: true, preserveMarkdownEscapes: true })
    ).toBe(text)
    expect(buildSearchSnippet('a\\b and c\\d', ['and'], 'substring', { markdown: true })).toBe('a\\b and c\\d')
  })

  it.each([
    ['Use `pattern = /\\./` before matching.', 'pattern', 'Use pattern = /\\./ before matching.'],
    ['Run `C:\\Users\\docs\\report` now.', 'report', 'Run C:\\Users\\docs\\report now.'],
    ['Result `a \\< b` stays literal.', 'literal', 'Result a \\< b stays literal.'],
    ['Keep `**literal**` markers and score \\< 100.', 'literal', 'Keep **literal** markers and score < 100.'],
    ['Prose score \\< 100. Run ``a ` b /\\./`` now.', 'Prose', 'Prose score < 100. Run a ` b /\\./ now.']
  ])('keeps code spans literal while unescaping prose: %s', (text, term, expected) => {
    expect(buildSearchSnippet(text, [term], 'substring', { markdown: true })).toBe(expected)
  })

  it.each([
    [
      'fenced code',
      ['Prose score \\< 100.', '```ts', 'const pattern = /\\./; const path = "C:\\\\tmp"', '```', 'Done.']
    ],
    [
      'tilde fences',
      ['Prose score \\< 100.', '~~~js', 'const pattern = /\\./; const path = "C:\\\\tmp"', '~~~', 'Done.']
    ],
    [
      'longer fences around embedded fences',
      ['Prose score \\< 100.', '````md', '```js', 'const pattern = /\\./', '```', '````', 'Done.']
    ],
    ['indented code blocks', ['Prose score \\< 100.', '', '    const pattern = /\\./;', '', 'Done.']]
  ])('keeps %s literal while unescaping surrounding prose', (_name, lines) => {
    const text = lines.join('\n')
    const snippet = buildSearchSnippet(text, ['Prose', 'pattern'], 'substring', { markdown: true })

    expect(snippet).toContain('Prose score < 100.')
    expect(snippet).toContain('/\\./')
  })

  it.each([
    ['single-dollar math with spaces', '$ S = \\{ 1, 2 \\} $', 'done'],
    ['multiline single-dollar math', 'Inline $a\nb \\{ c$ end.', 'b'],
    ['unclosed display math block', '$$\n\\{ x \\}\nend.', 'x'],
    ['paren math', 'Inline \\(a \\\\ b\\)', 'Inline'],
    ['bracket math', 'Inline \\[a \\\\ b\\]', 'Inline'],
    ['inline double-dollar math', 'Cost $$a \\\\ b$$ done.', 'done'],
    ['latex environment', '\\begin{align}\nx&=1\\\\\ny&=2\n\\end{align}', 'a']
  ])('keeps %s literal in rendered Markdown snippets', (_name, mathText, term) => {
    expect(buildSearchSnippet(mathText, [term], 'substring', { markdown: true })).toBe(mathText)
  })

  it('keeps escaped punctuation inside math literal while unescaping prose', () => {
    const text = 'Formula \\(a \\{ b \\}\\) and score \\< 100.'

    expect(buildSearchSnippet(text, ['score'], 'substring', { markdown: true })).toBe(
      'Formula \\(a \\{ b \\}\\) and score < 100.'
    )
  })

  it('keeps LaTeX environment row separators literal while unescaping prose', () => {
    const text = ['Prose score \\< 100.', '\\begin{align}', 'x&=1\\\\', 'y&=2', '\\end{align}', 'Done.'].join('\n')
    const snippet = buildSearchSnippet(text, ['Prose', 'align'], 'substring', { markdown: true })

    expect(snippet).toContain('Prose score < 100.')
    expect(snippet).toContain('x&=1\\\\')
    expect(snippet).toContain('y&=2')
  })

  it('formats each message part independently so code fences do not bleed across parts', () => {
    const snippet = buildSearchSnippetFromParts(
      [
        { text: 'Run this first:\n```bash\necho hi', mode: 'markdown' },
        { text: 'Then run `tail` and score \\< 100.', mode: 'markdown' }
      ],
      ['Run', 'tail'],
      'substring'
    )

    expect(snippet).toBe('Run this first:\necho hi\nThen run tail and score < 100.')
  })

  it('formats literal, plain and markdown parts according to renderer semantics', () => {
    const snippet = buildSearchSnippetFromParts(
      [
        { text: 'const literalNeedle = /\\./;', mode: 'literal' },
        { text: 'Run `std::vector<order_item>` on \\\\server\\share.', mode: 'plain' },
        { text: '**ImportantThreshold** with $ S = \\{ 1, 2 \\} $ and score \\< 100.', mode: 'markdown' }
      ],
      ['literalNeedle', 'ImportantThreshold'],
      'substring'
    )

    expect(snippet).toBe(
      [
        'const literalNeedle = /\\./;',
        'Run std::vector<order_item> on \\\\server\\share.',
        'ImportantThreshold with $ S = \\{ 1, 2 \\} $ and score < 100.'
      ].join('\n')
    )
  })

  it('fragments long lines around search matches', () => {
    const line = `${'a'.repeat(90)}needle${'b'.repeat(90)}target${'c'.repeat(90)}`

    const snippet = buildSearchSnippet(line, ['needle', 'target'], 'substring')

    expect(snippet).toContain('needle')
    expect(snippet).toContain('target')
  })

  it('does not split surrogate pairs when truncating long lines', () => {
    const unmatched = buildSearchSnippet(`${'a'.repeat(159)}😀${'b'.repeat(40)}`, ['needle'], 'substring')

    expect(unmatched).toBe(`${'a'.repeat(159)}...`)
    expect(LONE_SURROGATE.test(unmatched)).toBe(false)
  })

  it('does not split surrogate pairs at fragment boundaries', () => {
    const line = `${'a'.repeat(120)}😀${'x'.repeat(39)}needle${'b'.repeat(80)}`
    const snippet = buildSearchSnippet(line, ['needle'], 'substring')

    expect(LONE_SURROGATE.test(snippet)).toBe(false)
    expect(snippet).toContain('😀')
    expect(snippet).toContain('needle')
  })

  it('does not split surrogate pairs when capping the combined snippet', () => {
    const snippet = buildSearchSnippet(`${'a'.repeat(159)}😀${'b'.repeat(120)}`, ['a'], 'substring')

    expect(LONE_SURROGATE.test(snippet)).toBe(false)
    expect(snippet.endsWith('...')).toBe(true)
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
