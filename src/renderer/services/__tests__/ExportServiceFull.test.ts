import { beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@data/PreferenceService'
import type { MessageExportView } from '@renderer/types/messageExport'

vi.mock('@renderer/i18n/resolver', () => ({
  default: { t: vi.fn((k: string) => k) }
}))

vi.mock('@renderer/i18n/label', () => ({
  getProviderLabelKey: vi.fn((id: string) => id)
}))

vi.mock('i18next', () => ({
  default: { t: vi.fn((k: string) => k) }
}))

vi.mock('@renderer/utils/markdown', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...(actual as any), markdownToPlainText: vi.fn((s: string) => s) }
})

const TOOL_PART = {
  type: 'tool-bash',
  toolCallId: 'bash-1',
  state: 'output-available',
  input: { command: 'pnpm build' },
  output: 'built in 1s'
}

function createExportView(
  parts: any[],
  role: 'user' | 'assistant' = 'assistant',
  id: string = `export-${Math.random().toString(36).slice(7)}`
): MessageExportView {
  return {
    id,
    role,
    topicId: 'topic_default',
    createdAt: '2024-01-01T00:00:00Z',
    status: 'success',
    parts: parts as MessageExportView['parts']
  }
}

describe('full markdown export with tool calls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('excludes tools by default and includes them in full mode', async () => {
    const { messageToMarkdown, messageToMarkdownFull } = await import('../ExportService')
    vi.mocked(preferenceService.getMultiple).mockResolvedValue({
      excludeCitationsInExport: false,
      standardizeCitationsInExport: false
    })

    const message = createExportView([{ type: 'text', text: 'done' }, TOOL_PART])

    const plain = await messageToMarkdown(message)
    expect(plain).toContain('done')
    expect(plain).not.toContain('pnpm build')
    expect(plain).not.toContain('Tool calls')

    const full = await messageToMarkdownFull(message)
    expect(full).toContain('done')
    expect(full).toContain('pnpm build')
    expect(full).toContain('built in 1s')
    expect(full).toContain('Tool calls')
    expect(full).toContain('bash-1')
  })

  it('messagesToMarkdownFull includes reasoning and tools', async () => {
    const { messagesToMarkdownFull, messagesToMarkdown } = await import('../ExportService')
    vi.mocked(preferenceService.getMultiple).mockResolvedValue({
      excludeCitationsInExport: false,
      standardizeCitationsInExport: false
    })

    const messages = [
      createExportView([
        { type: 'reasoning', text: 'thinking about ls' },
        { type: 'text', text: 'result above' },
        {
          type: 'tool-bash',
          toolCallId: 'bash-2',
          state: 'output-available',
          input: { command: 'ls' },
          output: 'a.txt'
        }
      ])
    ]

    const normal = await messagesToMarkdown(messages, true)
    expect(normal).toContain('thinking about ls')
    expect(normal).not.toContain('Tool calls')

    const full = await messagesToMarkdownFull(messages)
    expect(full).toContain('thinking about ls')
    expect(full).toContain('Tool calls')
    expect(full).toContain('"ls"')
  })

  it('keeps plain and reasoning exports byte-identical when a tool part is present', async () => {
    const { messageToMarkdown, messageToMarkdownWithReasoning } = await import('../ExportService')
    vi.mocked(preferenceService.getMultiple).mockResolvedValue({
      excludeCitationsInExport: false,
      standardizeCitationsInExport: false
    })

    const withoutTool = createExportView([{ type: 'text', text: 'done' }], 'assistant', 'same-id')
    const withTool = createExportView([{ type: 'text', text: 'done' }, TOOL_PART], 'assistant', 'same-id')

    // Legacy outputs must not change at all just because the message carries
    // a tool part (AC2): compare the full bytes, not substrings. The literal
    // expectations pin the legacy layout independently of the current
    // serializer (title, empty reasoning spacer, content, trailing newline
    // from the empty citation), so a shared layout regression in both
    // fixtures cannot pass unnoticed.
    expect(await messageToMarkdown(withTool)).toBe(await messageToMarkdown(withoutTool))
    expect(await messageToMarkdownWithReasoning(withTool)).toBe(await messageToMarkdownWithReasoning(withoutTool))
    expect(await messageToMarkdown(withTool)).toBe('## 🤖 Assistant\n\ndone\n')
    expect(await messageToMarkdownWithReasoning(withTool)).toBe('## 🤖 Assistant\n\n\ndone\n')
  })

  it('preserves the blank line before the multi-message separator', async () => {
    const { messagesToMarkdown, messagesToMarkdownFull } = await import('../ExportService')
    vi.mocked(preferenceService.getMultiple).mockResolvedValue({
      excludeCitationsInExport: false,
      standardizeCitationsInExport: false
    })

    const first = createExportView([{ type: 'text', text: 'answer one' }, TOOL_PART], 'assistant', 'm1')
    const second = createExportView([{ type: 'text', text: 'answer two' }, TOOL_PART], 'assistant', 'm2')

    const plainFirst = await messagesToMarkdown([first])
    const plainSecond = await messagesToMarkdown([second])
    const joined = await messagesToMarkdown([first, second])
    expect(joined).toBe(`${plainFirst}\n---\n${plainSecond}`)
    // The legacy serializer's trailing newline from the empty citation keeps
    // `answer one\n\n---`; without it the answer would parse as a Setext heading.
    expect(joined).toContain('answer one\n\n---\n')
    expect(joined).not.toContain('answer one\n---\n')

    const fullFirst = await messagesToMarkdownFull([first])
    const fullSecond = await messagesToMarkdownFull([second])
    expect(await messagesToMarkdownFull([first, second])).toBe(`${fullFirst}\n---\n${fullSecond}`)
  })
})
