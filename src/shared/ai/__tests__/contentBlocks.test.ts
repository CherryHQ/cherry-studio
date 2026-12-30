import MarkdownIt from 'markdown-it'
import { describe, expect, it } from 'vitest'

import { projectContentBlockToStandardPart } from '../contentBlocks'

describe('projectContentBlockToStandardPart', () => {
  it('keeps embedded resource text in one code block when the text contains Markdown fences', () => {
    const text = ['before', '```ts', 'const answer = 42', '```', 'after'].join('\n')
    const part = projectContentBlockToStandardPart({
      type: 'resource',
      resource: { uri: 'file:///tmp/example.md', text }
    })

    expect(part?.type).toBe('text')
    if (part?.type !== 'text') return

    const fences = new MarkdownIt().parse(part.text, {}).filter((token) => token.type === 'fence')
    expect(fences).toHaveLength(1)
    expect(fences[0]?.content).toBe(`${text}\n`)
  })
})
