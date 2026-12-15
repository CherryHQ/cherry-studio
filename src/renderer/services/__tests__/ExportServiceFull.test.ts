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

function createExportView(parts: any[], role: 'user' | 'assistant' = 'assistant'): MessageExportView {
  return {
    id: `export-${Math.random().toString(36).slice(7)}`,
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

    const message = createExportView([
      { type: 'text', text: 'done' },
      {
        type: 'tool-bash',
        toolCallId: 'bash-1',
        state: 'output-available',
        input: { command: 'pnpm build' },
        output: 'built in 1s'
      }
    ])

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
})
