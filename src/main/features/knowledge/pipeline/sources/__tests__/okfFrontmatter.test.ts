import { describe, expect, it } from 'vitest'

import { serializeOkfFrontmatter, stripOkfFrontmatter } from '../okfFrontmatter'

describe('serializeOkfFrontmatter', () => {
  it('omits absent optional fields', () => {
    const block = serializeOkfFrontmatter({
      type: 'Note',
      title: 'Meeting notes',
      timestamp: '2026-06-11T10:00:00.000Z'
    })

    expect(block).not.toContain('resource')
  })

  it('keeps the classic four-key output byte-identical when no synthesis fields are present', () => {
    const block = serializeOkfFrontmatter({
      type: 'Note',
      title: 'Plain',
      timestamp: '2026-06-11T10:00:00.000Z'
    })
    expect(block).toBe('---\ntype: "Note"\ntitle: "Plain"\ntimestamp: "2026-06-11T10:00:00.000Z"\n---\n')
  })

  it('emits sources as a single-line YAML flow of JSON entries, after the classic keys', () => {
    const block = serializeOkfFrontmatter({
      type: 'Synthesis',
      title: 'Cross-source analysis',
      timestamp: '2026-06-11T10:00:00.000Z',
      sources: [{ resource: '/readme.md', title: 'README' }, { resource: 'kb://base2/policy.md' }]
    })
    expect(block).toContain('type: "Synthesis"')
    const sourcesLine = block.split('\n').find((line) => line.startsWith('sources: '))
    expect(sourcesLine).toBeDefined()
    expect(sourcesLine).not.toContain('\n')
    const parsed = JSON.parse(sourcesLine!.slice('sources: '.length))
    expect(parsed).toEqual([{ resource: '/readme.md', title: 'README' }, { resource: 'kb://base2/policy.md' }])
    // sources must not reorder the classic keys: type < title < timestamp < sources
    expect(block.indexOf('sources: ')).toBeGreaterThan(block.indexOf('timestamp: '))
  })

  it('emits generated and verified as single-line JSON objects', () => {
    const block = serializeOkfFrontmatter({
      type: 'Synthesis',
      generated: { by: 'cherry-agent', at: '2026-06-11T10:00:00.000Z' },
      verified: { by: 'human:owner', at: '2026-06-11T10:05:00.000Z' }
    })
    expect(block).toContain('generated: {"by":"cherry-agent","at":"2026-06-11T10:00:00.000Z"}')
    expect(block).toContain('verified: {"by":"human:owner","at":"2026-06-11T10:05:00.000Z"}')
    // title/resource/timestamp absent -> no lines for them
    expect(block).not.toContain('title:')
    expect(block).not.toContain('resource:')
    expect(block).not.toContain('timestamp:')
  })

  it('passes an entry id through for §5.1 footnote attribution', () => {
    const block = serializeOkfFrontmatter({
      type: 'Synthesis',
      sources: [{ resource: '/a.md', id: 'a-concept' }]
    })
    expect(block).toContain('sources: [{"resource":"/a.md","id":"a-concept"}]')
  })
})

describe('stripOkfFrontmatter', () => {
  const roundTrips = (body: string, resource = 'https://example.com/p') => {
    const file =
      serializeOkfFrontmatter({ type: 'URL', title: 'T', resource, timestamp: '2026-06-11T00:00:00.000Z' }) + body
    expect(stripOkfFrontmatter(file)).toBe(body)
  }

  it('is the exact inverse of serialize for a plain body', () => {
    roundTrips('# Title\n\nbody text\n')
  })

  it('strips only our leading block, leaving a body that itself starts with frontmatter intact', () => {
    roundTrips('---\ntags: [a, b]\n---\n# Doc\n')
  })

  it('round-trips a body containing a horizontal-rule --- line', () => {
    roundTrips('above\n\n---\n\nbelow\n')
  })

  it('round-trips a resource URL containing --- and # characters', () => {
    roundTrips('body\n', 'https://example.com/a---b#frag')
  })

  it('round-trips when title/resource carry quotes, newlines, --- and # (JSON.stringify keeps each on one line)', () => {
    const body = '# Real heading\n\nactual body\n'
    const file =
      serializeOkfFrontmatter({
        type: 'URL',
        title: 'a "quoted" --- # title\nwith newline',
        resource: 'https://example.com/p?q="x"#frag',
        timestamp: '2026-06-11T00:00:00.000Z'
      }) + body
    expect(stripOkfFrontmatter(file)).toBe(body)
  })

  it('round-trips with synthesis fields whose values carry ---, # and quotes', () => {
    const body = 'conclusion sentence\n\n---\n\nmore\n'
    const file =
      serializeOkfFrontmatter({
        type: 'Synthesis',
        title: 'a "---" title',
        timestamp: '2026-06-11T00:00:00.000Z',
        sources: [
          { resource: '/weird---name.md', id: 'id"with---dash', title: 'T #1' },
          { resource: 'kb://other base/x.md' }
        ],
        generated: { by: 'cherry-agent', at: '2026-06-11T00:00:00.000Z' },
        verified: { by: 'human:owner', at: '2026-06-11T00:01:00.000Z' }
      }) + body
    expect(stripOkfFrontmatter(file)).toBe(body)
  })

  it('round-trips an empty body', () => {
    roundTrips('')
  })

  it('leaves text without a leading frontmatter block untouched', () => {
    expect(stripOkfFrontmatter('# Just markdown\n')).toBe('# Just markdown\n')
  })

  it('leaves an unterminated frontmatter block untouched', () => {
    const text = '---\ntype: "URL"\nno closing delimiter\n'
    expect(stripOkfFrontmatter(text)).toBe(text)
  })

  it('strips only the leading block, never a later one', () => {
    roundTrips('intro\n---\ntype: "Note"\n---\nrest\n')
  })
})
