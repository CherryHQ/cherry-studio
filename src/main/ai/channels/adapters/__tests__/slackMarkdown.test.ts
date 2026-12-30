import { describe, expect, it } from 'vitest'

import { toSlackMarkdown } from '../slack/slackMarkdown'

describe('toSlackMarkdown', () => {
  it('returns empty string unchanged', () => {
    expect(toSlackMarkdown('')).toBe('')
  })

  // ─── Bold ──────────────────────────────────────────────────

  it('converts **bold** to *bold*', () => {
    expect(toSlackMarkdown('Hello **world**')).toBe('Hello *world*')
  })

  it('handles multiple bold segments', () => {
    expect(toSlackMarkdown('**a** and **b**')).toBe('*a* and *b*')
  })

  // ─── Italic ────────────────────────────────────────────────

  it('converts *italic* to _italic_', () => {
    expect(toSlackMarkdown('Hello *world*')).toBe('Hello _world_')
  })

  // ─── Bold + Italic ────────────────────────────────────────

  it('handles bold and italic in the same text', () => {
    expect(toSlackMarkdown('**bold** and *italic*')).toBe('*bold* and _italic_')
  })

  // ─── Strikethrough ────────────────────────────────────────

  it('converts ~~strikethrough~~ to ~strikethrough~', () => {
    expect(toSlackMarkdown('~~deleted~~')).toBe('~deleted~')
  })

  // ─── Links ────────────────────────────────────────────────

  it('converts [text](url) to <url|text>', () => {
    expect(toSlackMarkdown('[Click here](https://example.com)')).toBe('<https://example.com|Click here>')
  })

  it('handles multiple links', () => {
    expect(toSlackMarkdown('[a](https://a.com) and [b](https://b.com)')).toBe('<https://a.com|a> and <https://b.com|b>')
  })

  it('preserves balanced and escaped parentheses in link destinations', () => {
    const page = 'https://en.wikipedia.org/wiki/Java_(programming_language)#History'
    const query = 'https://example.org/search?q=(one+(two))&lang=en'
    expect(toSlackMarkdown(`See [Java](${page}), [search](${query}) and [file](https://example.org/a\\).pdf).`)).toBe(
      `See <${page}|Java>, <${query}|search> and <https://example.org/a).pdf|file>.`
    )
  })

  it('does not interpret decoded URL characters as surrounding emphasis', () => {
    expect(toSlackMarkdown('[star](https://example.org/&#42;) *next*')).toBe('<https://example.org/*|star> _next_')
    expect(
      toSlackMarkdown('[**docs**](https://example.org/&#42;&#42;bold&#42;&#42;/&#126;&#126;tag&#126;&#126;) ~~old~~')
    ).toBe('<https://example.org/**bold**/~~tag~~|*docs*> ~old~')
  })

  it('preserves literal text alongside multiple link destinations', () => {
    expect(toSlackMarkdown('%%LINK_URL_0%% [a](https://example.org/&#42;) and [b](https://example.org/b)')).toBe(
      '%%LINK_URL_0%% <https://example.org/*|a> and <https://example.org/b|b>'
    )
  })

  it('converts links with multiline labels', () => {
    expect(toSlackMarkdown('[Java\nreference](https://example.org/docs)')).toBe(
      '<https://example.org/docs|Java\nreference>'
    )
  })

  it('leaves an incomplete link in a streaming draft untouched until the outer parenthesis arrives', () => {
    const draft = '[Plan](https://example.org/Plan_(final)'
    expect(toSlackMarkdown(draft)).toBe(draft)
    expect(toSlackMarkdown(draft + ')')).toBe('<https://example.org/Plan_(final)|Plan>')
  })

  it('keeps a title and surrounding punctuation out of the destination and skips code', () => {
    const url = 'https://example.org/docs (v2)?q=a&gt;b'
    const link = `[docs](<${url}> "Docs (v2)")`
    expect(toSlackMarkdown(`(${link}) and \`${link}\``)).toBe(
      `(<https://example.org/docs%20(v2)?q=a%3Eb|docs>) and \`${link}\``
    )
  })

  // ─── Headers ──────────────────────────────────────────────

  // ─── Code preservation ────────────────────────────────────

  it('preserves inline code', () => {
    expect(toSlackMarkdown('Use `**not bold**` here')).toBe('Use `**not bold**` here')
  })

  it('preserves fenced code blocks', () => {
    const input = 'Before\n```\n**bold** and *italic*\n```\nAfter **bold**'
    const expected = 'Before\n```\n**bold** and *italic*\n```\nAfter *bold*'
    expect(toSlackMarkdown(input)).toBe(expected)
  })

  it('preserves code blocks with language tag', () => {
    const input = '```typescript\nconst x = **y**\n```'
    expect(toSlackMarkdown(input)).toBe(input)
  })

  // ─── Blockquotes ──────────────────────────────────────────

  it('preserves blockquotes (same syntax)', () => {
    expect(toSlackMarkdown('> quoted text')).toBe('> quoted text')
  })

  // ─── Bullet lists ─────────────────────────────────────────

  it('preserves dash bullet lists', () => {
    expect(toSlackMarkdown('- item 1\n- item 2')).toBe('- item 1\n- item 2')
  })

  // ─── Mixed content ────────────────────────────────────────

  it('handles a complex mixed message', () => {
    const input = [
      'Here is **important** info and *note* this.',
      '',
      '```python',
      'x = **not_bold**',
      '```',
      '',
      'Visit [docs](https://docs.example.com) for ~~old~~ new details.'
    ].join('\n')

    const expected = [
      'Here is *important* info and _note_ this.',
      '',
      '```python',
      'x = **not_bold**',
      '```',
      '',
      'Visit <https://docs.example.com|docs> for ~old~ new details.'
    ].join('\n')

    expect(toSlackMarkdown(input)).toBe(expected)
  })
})
