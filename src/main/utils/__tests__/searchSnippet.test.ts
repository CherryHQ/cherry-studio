import { describe, expect, it } from 'vitest'

import { buildSearchSnippet, stripMarkdownFormatting } from '../searchSnippet'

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

  it('still removes HTML tags, comments and declarations around searchable text', () => {
    const text = '<!DOCTYPE html><!-- note --><SPAN class="note">needle</SPAN><br/><?meta?>'

    expect(stripMarkdownFormatting(text)).toBe('needle')
  })

  it('strips an entire HTML comment containing comparison operators', () => {
    const text = '<!-- progress > 0 and score < 100 and hiddenTerm > 10 -->\n\nPublic status is ready.'

    expect(stripMarkdownFormatting(text)).toBe('\n\nPublic status is ready.')
  })

  it('omits HTML comments on the line immediately before a snippet match', () => {
    const text = '<!-- progress > 0 and score < 100 and hiddenTerm > 10 -->\nPublic status is ready.'

    expect(buildSearchSnippet(text, ['Public'], 'substring')).toBe('\nPublic status is ready.')
  })

  it('omits HTML comments on the same line as a snippet match', () => {
    const text = 'Prefix <!-- progress > 0 and hiddenTerm > 10 --> Public status is ready.'

    expect(buildSearchSnippet(text, ['Public'], 'substring')).toBe('Prefix  Public status is ready.')
  })

  it('keeps visible prose after an inline code comment opener', () => {
    const text = 'Write `<!--` when x > 0. Public status is ready. <!-- internal -->'
    const expected = 'Write  0. Public status is ready. '

    expect(stripMarkdownFormatting(text)).toBe(expected)
    expect(buildSearchSnippet(text, ['Public'], 'substring')).toBe(expected)
  })

  it('keeps visible prose across lines and after double-backtick code spans', () => {
    expect(stripMarkdownFormatting('Write `<!--` when x > 0.\nPublic status is ready.\n<!-- internal -->')).toBe(
      'Write  0.\nPublic status is ready.\n'
    )
    expect(stripMarkdownFormatting('Write ``<!--`` when x > 0. Public status is ready. <!-- internal -->')).toBe(
      'Write  0. Public status is ready. '
    )
  })

  it('keeps visible prose and strips a comparison comment after an inline code opener', () => {
    const text = 'Write `<!--` when x > 0. Public status is ready. <!-- progress > 0 and hiddenTerm > 10 -->'

    expect(stripMarkdownFormatting(text)).toBe('Write  0. Public status is ready. ')
  })

  it('strips simple comments and HTML tags after unwrapping fenced code', () => {
    expect(stripMarkdownFormatting('```html\n<!-- note -->\n<div>hi</div>\n```')).toBe('\nhi\n')
  })

  it('keeps searchable comparison text in inline and fenced code', () => {
    const comment = '<!-- progress > 0 and score < 100 and hiddenTerm > 10 -->'

    expect(stripMarkdownFormatting(`Use \`${comment}\` in HTML.`)).toBe(
      'Use  0 and score < 100 and hiddenTerm > 10 --> in HTML.'
    )
    expect(stripMarkdownFormatting(`\`\`\`html\n${comment}\n<div>hi</div>\n\`\`\``)).toBe(
      ' 0 and score < 100 and hiddenTerm > 10 -->\nhi\n'
    )
  })

  it('strips multiline HTML comments containing tags and comparisons', () => {
    const text = '<!--\nprogress > 0\n<div>hiddenTerm</div>\n-->\n\nPublic status is ready.'

    expect(stripMarkdownFormatting(text)).toBe('\n\nPublic status is ready.')
  })

  it('strips multiple HTML comments independently', () => {
    expect(stripMarkdownFormatting('<!-- a > 1 -->one<!-- b < 2 -->two')).toBe('onetwo')
  })

  it('strips comments before their unmatched delimiters can interfere with visible Markdown', () => {
    expect(stripMarkdownFormatting('<!-- **unclosed and `code --> **Visible** `ok`')).toBe(' Visible ok')
  })

  it.each(['<!-->', '<!--->'])('strips the abrupt empty comment %s independently', (comment) => {
    expect(stripMarkdownFormatting(`${comment} visible <!-- hidden > 0 -->`)).toBe(' visible ')
  })

  it('strips HTML comments closed with --!>', () => {
    expect(stripMarkdownFormatting('<!-- hidden > 0 --!>visible')).toBe('visible')
  })

  it('preserves a closing delimiter outside a comment', () => {
    expect(stripMarkdownFormatting('step 1 --> step 2')).toBe('step 1 --> step 2')
  })

  it('strips link and emphasis syntax around inline code when comments are present', () => {
    expect(stripMarkdownFormatting('<!-- hidden > 0 -->[`myFunc`](https://example.com)')).toBe('myFunc')
    expect(stripMarkdownFormatting('<!-- hidden > 0 -->*`code`*')).toBe('code')
  })

  it('keeps comparison text in a fence with literal triple backticks', () => {
    const text = ['```js', "const marker = '```'", '// <!-- progress > 0 and FenceNeedle > 10 -->', '```'].join('\n')

    expect(stripMarkdownFormatting(text)).toBe("const marker = ''\n//  0 and FenceNeedle > 10 -->\n`")
  })

  it('strips an outside comment after mid-line triple-backtick inline code', () => {
    const text = [
      'Use ```js``` in examples.',
      '',
      '<!-- progress > 0 and FenceNeedle > 10 -->',
      '',
      '```js',
      'const x = 1',
      '```'
    ].join('\n')

    expect(stripMarkdownFormatting(text)).toBe('Use \n\n\njs\nconst x = 1\n`')
  })

  it('strips an outside comment after line-start triple-backtick inline code', () => {
    const text = [
      '```js``` in examples.',
      '',
      '<!-- progress > 0 and FenceNeedle > 10 -->',
      '',
      '```js',
      'const x = 1',
      '```'
    ].join('\n')

    expect(stripMarkdownFormatting(text)).toBe('\n\n\njs\nconst x = 1\n`')
  })

  it('keeps comparison text in an unclosed fence', () => {
    const text = ['Here:', '```html', '<!-- progress > 0 and FenceNeedle > 10 -->', '<div>hi</div>'].join('\n')

    expect(stripMarkdownFormatting(text)).toBe('Here:\n`html\n 0 and FenceNeedle > 10 -->\nhi')
  })

  it('keeps comparison text in a three-space-indented fence with literal triple backticks', () => {
    const text = ['   ```js', "   const m = '```'", '   // <!-- progress > 0 and FenceNeedle > 10 -->', '   ```'].join(
      '\n'
    )

    expect(stripMarkdownFormatting(text)).toBe("      const m = ''\n   //  0 and FenceNeedle > 10 -->\n   `")
  })

  it('strips an outside comment after a longer closing fence', () => {
    const text = [
      '```js',
      '// <!-- progress > 0 and FenceNeedle > 10 -->',
      '````',
      '',
      '<!-- outside > 0 and SecretOut > 1 -->',
      'Public'
    ].join('\n')

    expect(stripMarkdownFormatting(text)).toBe('//  0 and FenceNeedle > 10 -->\n`\n\n\nPublic')
  })

  it('keeps comparison text after a shorter backtick line inside a fence', () => {
    const text = [
      '````md',
      '```',
      '// <!-- progress > 0 and FenceNeedle > 10 -->',
      '````',
      '',
      '<!-- outside > 0 and SecretOut > 1 -->',
      'Public'
    ].join('\n')

    expect(stripMarkdownFormatting(text)).toBe('\n//  0 and FenceNeedle > 10 -->\n\n\n\nPublic')
  })

  it('U22 keeps visible prose after an escaped backtick and an inline code opener', () => {
    const text = 'Write \\` as a literal and `<!--` when x > 0. Public status is ready. <!-- internal -->'

    expect(buildSearchSnippet(text, ['Public'], 'substring')).toBe(
      'Write \\ as a literal and  0. Public status is ready. '
    )
  })

  it('U23 keeps comparison text after an escaped comment opener', () => {
    const text = '\\<!-- progress > 0 and VisibleNeedle > 10 -->'

    expect(buildSearchSnippet(text, ['VisibleNeedle'], 'substring')).toBe('\\ 0 and VisibleNeedle > 10 -->')
  })

  it('U24 keeps comparison text in a bare-CR fence', () => {
    const text = ['```js', '<!-- progress > 0 and FenceNeedle > 10 -->', '```'].join('\r')

    expect(buildSearchSnippet(text, ['FenceNeedle'], 'substring')).toBe('js\n 0 and FenceNeedle > 10 -->\n')
  })

  it('U25 strips a real comment after an inline code span', () => {
    const text = '`code` <!-- hidden > 0 --> visible'

    expect(buildSearchSnippet(text, ['visible'], 'substring')).toBe('code  visible')
  })

  it('U26 strips a comment after an escaped backslash', () => {
    const text = 'Path separator \\\\<!-- h > 0 and HiddenNeedle > 10 --> is literal.'

    expect(stripMarkdownFormatting(text)).toBe('Path separator \\\\ is literal.')
  })

  it('U27 keeps visible prose after an inline code opener preceded by an escaped backslash', () => {
    const text = 'Write \\\\`<!--` when x > 0. Public status is ready. <!-- internal -->'
    const stripped = stripMarkdownFormatting(text)

    expect(stripped).toContain('Public status is ready.')
    expect(stripped).not.toContain('-->')
  })

  it('U28 keeps visible prose when inline code opens immediately after an escaped backtick', () => {
    const text = 'Write \\``<!--` when x > 0. Public status is ready. <!-- internal -->'
    const stripped = stripMarkdownFormatting(text)

    expect(stripped).toContain('Public status is ready.')
    expect(stripped).not.toContain('-->')
  })

  it('U29 preserves an escaped backslash in plain text', () => {
    const text = 'path \\\\ server'

    expect(stripMarkdownFormatting(text)).toBe(text)
  })

  it('U30 keeps visible prose after an unmatched double-backtick run and inline code', () => {
    const text =
      'The double-backtick delimiter (``) lets you write `<!--` when x > 0. Public status is ready. <!-- internal -->'
    const stripped = stripMarkdownFormatting(text)

    expect(stripped).toContain('Public status is ready.')
    expect(stripped).not.toContain('-->')
  })

  it('U31 keeps surrounding text intact when stripping double backticks without a comment', () => {
    const text = 'a `` b `` c'

    expect(stripMarkdownFormatting(text)).toBe('a  b  c')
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
