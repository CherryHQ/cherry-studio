import { describe, expect, it } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { genUiFencesToMarkdown, genUiPartToMarkdown } from '../genUiText'

const metric = JSON.stringify({
  elements: [
    { id: 'card', type: 'Card', props: { title: 'Sales' }, children: ['revenue', 'city', 'go'] },
    { id: 'revenue', type: 'Metric', props: { label: 'Revenue', value: '$1.2M', delta: '+8%' } },
    { id: 'city', type: 'Input', props: { name: 'city', label: 'City' } },
    { id: 'go', type: 'Button', props: { label: 'Go', message: 'Show {city}' } }
  ]
})
const markdown = '**Sales**\n\nRevenue: $1.2M (+8%)'

describe('genUiFencesToMarkdown', () => {
  it('replaces a gen-ui fence with its Markdown at its place', () => {
    expect(genUiFencesToMarkdown(`Here it is.\n\n\`\`\`gen-ui\n${metric}\n\`\`\`\n\nDone.`)).toBe(
      `Here it is.\n\n${markdown}\n\nDone.`
    )
  })

  it('reads tilde fences and longer markers', () => {
    expect(genUiFencesToMarkdown(`~~~gen-ui\n${metric}\n~~~`)).toBe(markdown)
    expect(genUiFencesToMarkdown(`\`\`\`\`gen-ui\n${metric}\n\`\`\`\``)).toBe(markdown)
  })

  it.each([
    ['does not parse', '```gen-ui\n{"elements": [\n```'],
    ['is never closed', `\`\`\`gen-ui\n${metric}`],
    ['is quoted inside another fence', `\`\`\`\`markdown\n\`\`\`gen-ui\n${metric}\n\`\`\`\n\`\`\`\``],
    ['uses another language', `\`\`\`json\n${metric}\n\`\`\``]
  ])('leaves a fence as written when it %s', (_case, text) => {
    expect(genUiFencesToMarkdown(text)).toBe(text)
  })
})

describe('genUiPartToMarkdown', () => {
  const part = (overrides: Record<string, unknown>) =>
    ({
      type: 'tool-render_ui',
      toolCallId: 'call-1',
      state: 'output-available',
      input: JSON.parse(metric),
      output: 'ok',
      ...overrides
    }) as CherryMessagePart

  it.each([
    ['the Assistant', {}],
    ['an agent session', { type: 'dynamic-tool', toolName: 'mcp__cherry_tools__render_ui' }]
  ])('gives a stored render_ui part from %s as Markdown', (_source, overrides) => {
    expect(genUiPartToMarkdown(part(overrides))).toBe(markdown)
  })

  it.each([
    ['a failed render_ui call', { state: 'output-error', errorText: 'invalid' }],
    ['another tool', { type: 'tool-web_search' }],
    ['a text part', { type: 'text', text: 'hi' }]
  ])('leaves %s alone', (_case, overrides) => {
    expect(genUiPartToMarkdown(part(overrides))).toBeUndefined()
  })
})
