import { mockRendererLoggerService } from '@test-mocks/RendererLoggerService'
import type * as Martian from '@tryfabric/martian'
import * as htmlToImage from 'html-to-image'
import type * as NotionHelper from 'notion-helper'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { visit } from 'unist-util-visit'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { preferenceService } from '@data/PreferenceService'
import i18n from '@renderer/i18n/resolver'
import { OPEN_MAIN_ROUTE_EVENT, type OpenMainRouteEvent } from '@renderer/services/mainWindowNavigation'
import { addNote } from '@renderer/services/NotesService'
import { toast } from '@renderer/services/toast'
import type { MessageExportView } from '@renderer/types/messageExport'
import type { Message, MessageBlock } from '@renderer/types/newMessage'
import { AssistantMessageStatus, MessageBlockStatus, MessageBlockType } from '@renderer/types/newMessage'
import { IMAGE_CAPTURE_ATTRIBUTE } from '@renderer/utils/image'
import type * as MessageFind from '@renderer/utils/message/find'
import { getTopicMessages } from '@renderer/utils/message/getTopicMessages'

// --- Mocks Setup ---

const notionMocks = vi.hoisted(() => ({
  moduleLoads: {
    client: 0,
    martian: 0,
    helper: 0
  },
  createPage: vi.fn(),
  markdownToBlocks: vi.fn((markdown: string, _options?: Parameters<typeof Martian.markdownToBlocks>[1]): unknown[] => [
    { markdown },
    { markdown: `${markdown}\n` }
  ]),
  appendBlocks: vi.fn()
}))

const imageCaptureMocks = vi.hoisted(() => ({ request: vi.fn() }))

vi.mock('@renderer/ipc', () => ({ ipcApi: imageCaptureMocks }))

vi.mock('html-to-image', () => ({
  toCanvas: vi.fn()
}))

vi.mock('@notionhq/client', () => {
  notionMocks.moduleLoads.client += 1
  return {
    Client: class {
      pages = { create: notionMocks.createPage }
    }
  }
})

vi.mock('@tryfabric/martian', () => {
  notionMocks.moduleLoads.martian += 1
  return { markdownToBlocks: notionMocks.markdownToBlocks }
})

vi.mock('notion-helper', () => {
  notionMocks.moduleLoads.helper += 1
  return { appendBlocks: notionMocks.appendBlocks }
})

// Mock window.api
beforeEach(() => {
  imageCaptureMocks.request.mockImplementation(async (route: string) =>
    route === 'vault.secret.reveal'
      ? { value: await preferenceService.get('data.integration.notion.api_key') }
      : undefined
  )
  Object.defineProperty(window, 'api', {
    value: {
      file: {
        read: vi.fn().mockResolvedValue('[]'),
        writeWithId: vi.fn(),
        save: vi.fn(),
        write: vi.fn()
      }
    },
    configurable: true
  })
})

// Mock i18n at the top level using vi.mock
vi.mock('@renderer/i18n/resolver', () => ({
  default: {
    t: vi.fn((k: string) => k) // Pass-through mock using vi.fn
  }
}))

vi.mock('i18next', () => ({
  default: {
    t: vi.fn((key: string) => key)
  }
}))

// Mock the find utility functions - crucial for the test
vi.mock('@renderer/utils/message/find', async (importOriginal) => ({
  // `[cite:id]` resolution is the behaviour under test in the tool-part cases below,
  // so keep the real implementation rather than restating it as a mock.
  getToolCitationExport: (await importOriginal<typeof MessageFind>()).getToolCitationExport,
  // Provide type safety for mocked message
  getMainTextContent: vi.fn((message: Message & { _fullBlocks?: MessageBlock[]; parts?: any[] }) => {
    if (message.parts?.length) {
      return message.parts
        .filter((part) => part.type === 'text')
        .map((part) => part.text || '')
        .filter((text) => text.trim().length > 0)
        .join('\n\n')
    }
    const mainTextBlock = message._fullBlocks?.find((b) => b.type === MessageBlockType.MAIN_TEXT)
    return mainTextBlock?.content || '' // Assuming content exists on MainTextBlock
  }),
  // Gated copy/naming variant — text-only here (the mock never synthesises
  // code/error/translation), which already matches dropping error/translation.
  getNamingTextContent: vi.fn((message: Message & { _fullBlocks?: MessageBlock[]; parts?: any[] }) => {
    if (message.parts?.length) {
      return message.parts
        .filter((part) => part.type === 'text')
        .map((part) => part.text || '')
        .filter((text) => text.trim().length > 0)
        .join('\n\n')
    }
    const mainTextBlock = message._fullBlocks?.find((b) => b.type === MessageBlockType.MAIN_TEXT)
    return mainTextBlock?.content || ''
  }),
  getThinkingContent: vi.fn((message: Message & { _fullBlocks?: MessageBlock[]; parts?: any[] }) => {
    if (message.parts?.length) {
      return message.parts
        .filter((part) => part.type === 'reasoning')
        .map((part) => part.text || '')
        .filter((text) => text.trim().length > 0)
        .join('\n\n')
    }
    const thinkingBlock = message._fullBlocks?.find((b) => b.type === MessageBlockType.THINKING)
    // Assuming content exists on ThinkingBlock
    // Need to cast block to access content if not on base type
    return (thinkingBlock as any)?.content || ''
  }),
  getCitationContent: vi.fn((message: Message & { _fullBlocks?: MessageBlock[]; parts?: any[] }) => {
    const citations = message.parts?.flatMap((part) => (part as any).providerMetadata?.cherry?.references || []) ?? []
    if (citations.length === 0) return ''
    return citations
      .map(
        (ref, index) =>
          // Mirrors the real `getCitationContent`: `[N] [title](url)`, title first.
          `[${ref.number ?? index + 1}] [${ref.title || `Example Citation ${index + 1}`}](${ref.url || `https://example${index + 1}.com`})`
      )
      .join('\n\n')
  })
}))

// Mock getTopicMessages for dynamic import
vi.mock('@renderer/utils/message/getTopicMessages', () => ({
  getTopicMessages: vi.fn()
}))

vi.mock('@renderer/services/NotesService', () => ({
  addNote: vi.fn()
}))

// PreferenceService is now mocked globally in tests/renderer.setup.ts

vi.mock('@renderer/utils/markdown', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...(actual as any),
    markdownToPlainText: vi.fn((str: string) => str) // Simple pass-through for testing export logic
  }
})

// Import the functions to test AFTER setting up mocks
import { type Topic, TopicType } from '@renderer/types/topic'
import { markdownToPlainText } from '@renderer/utils/markdown'
import { withPriorCitationParts } from '@renderer/utils/message/exportView'

import {
  exportMarkdownContentAsFile,
  exportMarkdownToObsidian,
  exportMessagesToNotion,
  exportMessageToNotion,
  exportNote,
  ExportService,
  exportService,
  exportContentToNotes,
  exportTopicToNotes,
  messagesToMarkdown,
  messageToMarkdown,
  messageToMarkdownWithReasoning,
  rewriteAlertQuotesToCallouts,
  topicToPlainText,
  topicToMarkdown
} from '../ExportService'

describe('Markdown export filenames', () => {
  it('keeps the extension and a complete title prefix in the save dialog', async () => {
    vi.mocked(preferenceService.get).mockResolvedValueOnce(null)
    const prefix = 'a'.repeat(251)

    await exportMarkdownContentAsFile(`${prefix}🎉 notes`, '# Notes')

    expect(window.api.file.save).toHaveBeenCalledWith(`${prefix}.md`, '# Notes')
  })

  it('keeps the timestamp and extension inside the filename budget in a preset directory', async () => {
    vi.mocked(preferenceService.get).mockResolvedValueOnce('/exports')
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date(2026, 11, 4, 13, 14, 15))

      await exportMarkdownContentAsFile('b'.repeat(300), '# Notes')

      expect(window.api.file.write).toHaveBeenCalledWith(
        `/exports/${'b'.repeat(232)} 2026-12-04-13-14-15.md`,
        '# Notes'
      )
    } finally {
      vi.useRealTimers()
    }
  })
})

// --- Helper Functions for Test Data ---

// Helper function: Create a message block
// Type for partialBlock needs to allow various block properties
// Remove messageId requirement from the input type, as it's passed separately
type PartialBlockInput = Partial<MessageBlock> & { type: MessageBlockType; content?: string }

// Add explicit messageId parameter to createBlock
function createBlock(messageId: string, partialBlock: PartialBlockInput): MessageBlock {
  const blockId = partialBlock.id || `block-${Math.random().toString(36).substring(7)}`
  // Base structure, assuming all required fields are provided or defaulted
  const baseBlock = {
    id: blockId,
    messageId: messageId, // Use the passed messageId
    type: partialBlock.type,
    createdAt: partialBlock.createdAt || '2024-01-01T00:00:00Z',
    status: partialBlock.status || MessageBlockStatus.SUCCESS
    // Add other base fields if they become required
  }

  // Conditionally add content if provided, satisfying MessageBlock union
  const blockData = { ...baseBlock }
  if ('content' in partialBlock && partialBlock.content !== undefined) {
    blockData['content'] = partialBlock.content
  }
  // Add logic for other block-specific required fields if needed

  // Use type assertion carefully, ensure the object matches one of the union types
  return blockData as MessageBlock
}

// Updated helper function: Create a complete Message object with blocks
// Define a type for the input partial message
type PartialMessageInput = Partial<Message> & { role: 'user' | 'assistant' | 'system' }

function createMessage(
  partialMsg: PartialMessageInput,
  blocksData: PartialBlockInput[] = []
): Message & { _fullBlocks: MessageBlock[] } {
  const messageId = partialMsg.id || `msg-${Math.random().toString(36).substring(7)}`
  // Create blocks first, passing the messageId explicitly to createBlock
  const blocks = blocksData.map((blockData, index) =>
    createBlock(messageId, {
      id: `block-${messageId}-${index}`,
      // No need to spread messageId from blockData here
      ...blockData
    })
  )

  const message: Message & { _fullBlocks: MessageBlock[] } = {
    // Core Message fields (provide defaults for required ones)
    id: messageId,
    role: partialMsg.role,
    assistantId: partialMsg.assistantId || 'asst_default',
    topicId: partialMsg.topicId || 'topic_default',
    createdAt: partialMsg.createdAt || '2024-01-01T00:00:00Z',
    status: partialMsg.status || AssistantMessageStatus.SUCCESS,
    blocks: blocks.map((b) => b.id),

    // --- Fields required by Message type definition (using defaults or from partialMsg) ---
    modelId: partialMsg.modelId,
    model: partialMsg.model,
    type: partialMsg.type,
    useful: partialMsg.useful,
    askId: partialMsg.askId,
    mentions: partialMsg.mentions,
    enabledMCPs: partialMsg.enabledMCPs,
    usage: partialMsg.usage,
    metrics: partialMsg.metrics,
    multiModelMessageStyle: partialMsg.multiModelMessageStyle,
    foldSelected: partialMsg.foldSelected,

    // --- Special property for test helpers ---
    _fullBlocks: blocks
  }
  // Manually assign remaining optional properties from partialMsg if needed
  Object.keys(partialMsg).forEach((key) => {
    // Avoid overwriting fields already set explicitly or handled by defaults
    if (!(key in message) || message[key] === undefined) {
      message[key] = partialMsg[key]
    }
  })

  return message
}

function createExportView(parts: any[], role: 'user' | 'assistant' | 'system' = 'assistant'): MessageExportView {
  return {
    id: `export-${Math.random().toString(36).substring(7)}`,
    role,
    topicId: 'topic_default',
    createdAt: '2024-01-01T00:00:00Z',
    status: 'success',
    parts: parts as MessageExportView['parts']
  }
}

function createTopic(partial: Partial<Topic> = {}): Topic {
  return {
    id: 'topic_default',
    name: 'Test Topic',
    assistantId: 'asst_default',
    messages: [],
    lastActivityAt: '',
    createdAt: '',
    updatedAt: '',
    type: TopicType.Chat,
    ...partial
  }
}

function toolSearchPart(results: unknown[]): any {
  return {
    type: 'tool-web_search',
    toolCallId: 'search-1',
    state: 'output-available',
    input: { query: 'q' },
    output: results
  }
}

function createRegionalAnswers() {
  return ['North', 'South'].map((region, index) => {
    const id = `3f2a1b9c-${index + 1}`
    const marker = `[cite:${id}]`
    const answer = region === 'North' ? `North ${marker} and again ${marker}.` : `South ${marker}.`
    return createExportView([
      toolSearchPart([{ id, title: region, url: `https://example.org/${region.toLowerCase()}`, content: 'snippet' }]),
      { type: 'reasoning', text: `Checking ${region}` },
      { type: 'text', text: answer }
    ])
  })
}

function expectFootnoteSources(markdown: string, expected: Record<string, string[]>) {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(markdown)
  const definitions = new Map<string, string | undefined>()
  visit(tree, 'footnoteDefinition', (definition) => {
    expect(definitions.has(definition.identifier)).toBe(false)
    let url: string | undefined
    visit(definition, 'link', (link) => {
      url = link.url
    })
    definitions.set(definition.identifier, url)
  })

  for (const [start, urls] of Object.entries(expected)) {
    const paragraph = tree.children.find(
      (node) =>
        node.type === 'paragraph' && node.children[0]?.type === 'text' && node.children[0].value.startsWith(start)
    )
    if (!paragraph) throw new Error(`Missing answer paragraph starting with ${start}`)

    const identifiers: string[] = []
    visit(paragraph, 'footnoteReference', (reference) => {
      identifiers.push(reference.identifier)
    })
    expect(identifiers.map((identifier) => definitions.get(identifier))).toEqual(urls)
    expect(new Set(identifiers).size).toBe(1)
  }
}

// --- Global Test Setup ---

// Store mocked messages generated in beforeEach blocks
let mockedMessages: (Message & { _fullBlocks: MessageBlock[] })[] = []

beforeEach(() => {
  // Reset mocks and modules before each test suite (describe block)
  vi.resetModules()
  vi.clearAllMocks()

  mockedMessages = [] // Clear messages for the next describe block
})

// --- Test Suites ---

describe('ExportService', () => {
  it('loads Notion dependencies only once when a Notion export starts', async () => {
    const unloaded = { client: 0, martian: 0, helper: 0 }
    const loaded = { client: 1, martian: 1, helper: 1 }

    expect(notionMocks.moduleLoads).toEqual(unloaded)

    const markdown = await messageToMarkdown(createExportView([{ type: 'text', text: 'Regular export' }]))

    expect(markdown).toContain('Regular export')
    expect(notionMocks.moduleLoads).toEqual(unloaded)

    await preferenceService.set('data.integration.notion.api_key', 'notion-key')
    await preferenceService.set('data.integration.notion.database_id', 'database-id')
    await preferenceService.set('data.integration.notion.page_name_key', 'Name')
    notionMocks.createPage.mockResolvedValue({ id: 'page-id' })
    notionMocks.appendBlocks.mockResolvedValue({ apiResponses: [{ results: [{ id: 'block-id' }] }], apiCallCount: 1 })

    await expect(exportMessageToNotion('First', 'First export')).resolves.toBe(true)
    expect(notionMocks.moduleLoads).toEqual(loaded)

    await expect(exportMessageToNotion('Second', 'Second export')).resolves.toBe(true)
    expect(notionMocks.moduleLoads).toEqual(loaded)
  })

  describe.each([
    ['single message', () => exportMessageToNotion('Message', 'Body')],
    ['multiple messages', () => exportMessagesToNotion('Topic', [createExportView([{ type: 'text', text: 'Body' }])])]
  ])('Notion write completion (%s)', (_name, exportToNotion) => {
    const success = { apiResponses: [{ results: [{ id: 'block-id' }] }], apiCallCount: 1 }

    beforeEach(async () => {
      await preferenceService.set('data.integration.notion.api_key', 'notion-key')
      await preferenceService.set('data.integration.notion.database_id', 'database-id')
      notionMocks.createPage.mockResolvedValue({ id: 'page-id' })
      notionMocks.appendBlocks.mockResolvedValue(success)
    })

    afterEach(async () => {
      await preferenceService.set('data.integration.notion.api_key', '')
      await preferenceService.set('data.integration.notion.database_id', '')
    })

    it('creates only one page when two Notion exports start together', async () => {
      const results = await Promise.all([exportToNotion(), exportToNotion()])

      expect(notionMocks.createPage).toHaveBeenCalledTimes(1)
      expect(notionMocks.appendBlocks).toHaveBeenCalledTimes(1)
      expect(results).toEqual([true, false])
    })

    it('allows a retry after block conversion fails', async () => {
      notionMocks.markdownToBlocks.mockImplementationOnce(() => {
        throw new Error('Conversion failed')
      })

      await expect(exportToNotion()).resolves.toBe(false)
      expect(notionMocks.createPage).not.toHaveBeenCalled()
      await expect(exportToNotion()).resolves.toBe(true)
    })

    it('keeps the export pending and blocks another export until the body is written', async () => {
      let finishWrite!: (result: object) => void
      notionMocks.appendBlocks.mockReturnValueOnce(new Promise<object>((resolve) => (finishWrite = resolve)))
      let settled = false
      const exportPromise = exportToNotion().then((result) => {
        settled = true
        return result
      })

      try {
        await vi.waitFor(() =>
          expect(toast.loading).toHaveBeenCalledWith(
            expect.objectContaining({ title: 'message.loading.notion.exporting_progress' })
          )
        )
        expect(settled).toBe(false)
        expect(toast.success).not.toHaveBeenCalled()
        await expect(exportToNotion()).resolves.toBe(false)
        expect(toast.warning).toHaveBeenCalledWith('message.warn.export.exporting')
        expect(notionMocks.createPage).toHaveBeenCalledTimes(1)
        expect(toast.closeToast).toHaveBeenCalledWith('notion-export:preparing')
        expect(toast.closeToast).not.toHaveBeenCalledWith('notion-export:exporting')
      } finally {
        finishWrite(success)
        await exportPromise
      }

      await expect(exportPromise).resolves.toBe(true)
      expect(toast.success).toHaveBeenCalledExactlyOnceWith('message.success.notion.export')
      expect(toast.closeToast).toHaveBeenCalledWith('notion-export:exporting')
      await expect(exportToNotion()).resolves.toBe(true)
    })

    it.each([
      ['first request failure', { apiResponses: null, apiCallCount: 1, error: 'Permission denied' }],
      ['later chunk failure', { apiResponses: null, apiCallCount: 2, error: 'Rate limited' }],
      ['empty error message', { apiResponses: null, apiCallCount: 1, error: '' }],
      ['missing error message', { apiResponses: null, apiCallCount: 1 }],
      ['error field alone', { error: 'Write failed' }]
    ])('reports %s as failure and allows a subsequent export', async (_case, result) => {
      notionMocks.appendBlocks.mockResolvedValueOnce(result)

      await expect(exportToNotion()).resolves.toBe(false)
      expect(toast.success).not.toHaveBeenCalled()
      expect(toast.error).toHaveBeenCalledExactlyOnceWith('message.error.notion.export')
      expect(toast.closeToast).toHaveBeenCalledWith('notion-export:exporting')
      await expect(exportToNotion()).resolves.toBe(true)
    })

    it.each(['createPage', 'appendBlocks'] as const)(
      'reports a rejected %s and releases the export lock',
      async (step) => {
        notionMocks[step].mockRejectedValueOnce(new Error('Network failure'))

        await expect(exportToNotion()).resolves.toBe(false)
        expect(toast.success).not.toHaveBeenCalled()
        expect(toast.error).toHaveBeenCalledExactlyOnceWith('message.error.notion.export')
        if (step === 'createPage') {
          expect(notionMocks.appendBlocks).not.toHaveBeenCalled()
          expect(toast.closeToast).toHaveBeenCalledWith('notion-export:preparing')
        } else {
          expect(toast.closeToast).toHaveBeenCalledWith('notion-export:exporting')
        }
        await expect(exportToNotion()).resolves.toBe(true)
      }
    )
  })

  describe('exportMessagesToNotion', () => {
    beforeEach(async () => {
      await preferenceService.set('data.integration.notion.api_key', 'notion-key')
      await preferenceService.set('data.integration.notion.database_id', 'database-id')
      await preferenceService.set('data.integration.notion.page_name_key', 'Name')
      await preferenceService.set('data.integration.notion.export_reasoning', true)
      notionMocks.createPage.mockResolvedValue({ id: 'page-id' })
      notionMocks.appendBlocks.mockResolvedValue({ apiResponses: [{ results: [{ id: 'block-id' }] }], apiCallCount: 1 })
    })

    afterEach(async () => {
      // Reset notion preferences so they don't leak into sibling suites (set writes to the
      // file-scoped mock singleton whose values survive vi.clearAllMocks).
      await preferenceService.set('data.integration.notion.export_reasoning', false)
      await preferenceService.set('data.integration.notion.api_key', '')
      await preferenceService.set('data.integration.notion.database_id', '')
      await preferenceService.set('data.integration.notion.page_name_key', '')
    })

    const messageWith = (body: string, thinking: string) =>
      createExportView([
        { type: 'reasoning', text: thinking },
        { type: 'text', text: body }
      ])

    async function exportWithMartian(markdown: string) {
      const { markdownToBlocks } = await vi.importActual<typeof Martian>('@tryfabric/martian')
      notionMocks.markdownToBlocks.mockImplementationOnce(markdownToBlocks)
      await expect(exportMessageToNotion('Note', markdown)).resolves.toBe(true)
      return notionMocks.appendBlocks.mock.calls[0][0].children
    }

    it('keeps reference links and images in Notion without rewriting code', async () => {
      const note =
        'Read [Guide][docs] or `[Guide][docs]`.\n\n![Chart][]\n\n[Docs]: https://example.org/guide\n[Chart]: https://example.org/chart.png'
      const [body, image] = await exportWithMartian(note)
      expect(body.paragraph.rich_text[1].text).toMatchObject({
        content: 'Guide',
        link: { url: 'https://example.org/guide' }
      })
      expect(body.paragraph.rich_text[3]).toMatchObject({
        annotations: { code: true },
        text: { content: '[Guide][docs]' }
      })
      expect(image.image.external.url).toBe('https://example.org/chart.png')
    })

    it('preserves GFM table columns and rich text when a reference label contains escaped pipes', async () => {
      const markdown =
        '| [A\\|B][docs] | Status |\n| --- | --- |\n| **[C\\|D][docs]** | Ready |\n\n[docs]: https://example.org/guide'
      const [block] = await exportWithMartian(markdown)
      expect(block.type).toBe('table')
      expect(block.table.table_width).toBe(2)
      const [header, body] = block.table.children.map((row) => row.table_row.cells)
      expect(header[0][0].text).toMatchObject({ content: 'A|B', link: { url: 'https://example.org/guide' } })
      expect(header[1][0].text.content).toBe('Status')
      expect(body[0][0]).toMatchObject({
        annotations: { bold: true },
        text: { content: 'C|D', link: { url: 'https://example.org/guide' } }
      })
      expect(body[1][0].text.content).toBe('Ready')
    })

    it('keeps unsupported image destinations as text while exporting valid reference images', async () => {
      const markdown =
        '![Chart][chart]\n\n![Document][document]\n\n> ![Relative](chart.png)\n\n' +
        '[chart]: https://example.org/chart.png?width=100\n[document]: https://example.org/document.pdf'
      const [image, unsupported, quote] = await exportWithMartian(markdown)
      expect(image.image.external.url).toBe('https://example.org/chart.png?width=100')
      expect(unsupported.paragraph.rich_text[0].text.content).toBe('https://example.org/document.pdf')
      expect(quote.quote.children[0].paragraph.rich_text[0].text.content).toBe('chart.png')
    })

    it('exports an unsupported reference image as bounded text without losing the note', async () => {
      const url = 'data:image/png;base64,' + 'a'.repeat(4200)
      const blocks = await exportWithMartian(`Opening paragraph\n\n![Screenshot][shot]\n\n[shot]: ${url}`)
      expect(blocks[0].paragraph.rich_text[0].text.content).toBe('Opening paragraph')
      const pieces = blocks.slice(1).flatMap((block) => block.paragraph.rich_text.map((part) => part.text.content))
      expect(pieces.every((piece) => piece.length <= 2000)).toBe(true)
      expect(pieces.join('')).toBe(url)
    })

    it('does not lose the final paragraph when resolving an image adds a 1001st block', async () => {
      const paragraphs = Array.from({ length: 1000 }, (_, index) => `Paragraph ${index + 1}`)
      const blocks = await exportWithMartian(
        ['![Chart][chart]', ...paragraphs, '[chart]: https://example.org/chart.png'].join('\n\n')
      )
      expect(blocks).toHaveLength(1001)
      expect(blocks[0].image.external.url).toBe('https://example.org/chart.png')
      expect(blocks.slice(1).map((block) => block.paragraph.rich_text[0].text.content)).toEqual(paragraphs)
    })

    it('preserves the note and reference label when image and link URLs exceed Notion limits', async () => {
      const longUrl = 'https://example.org/chart.png?token=' + 'a'.repeat(2100)
      const validUrl =
        'https://example.org/chart.png?token=' + 'b'.repeat(2000 - 'https://example.org/chart.png?token='.length)
      const blocks = await exportWithMartian(
        `Opening paragraph **[Guide][oversized]** [Valid][valid].\n\n![Chart][oversized]\n\n![Valid][valid]\n\n[oversized]: ${longUrl}\n[valid]: ${validUrl}`
      )
      expect(blocks[0].paragraph.rich_text[1]).toMatchObject({
        annotations: { bold: true },
        text: { content: 'Guide' }
      })
      expect(blocks[0].paragraph.rich_text[1].text.link).toBeUndefined()
      expect(blocks[0].paragraph.rich_text[3].text.link.url).toBe(validUrl)
      const pieces = blocks.slice(1, -1).flatMap((block) => block.paragraph.rich_text.map((part) => part.text.content))
      expect(pieces.every((piece) => piece.length <= 2000)).toBe(true)
      expect(pieces.join('')).toBe(longUrl)
      expect(blocks.at(-1).image.external.url).toBe(validUrl)
    })

    it('preserves dense linked text in paragraphs, list items and table cells within Notion array limits', async () => {
      const links = Array.from({ length: 51 }, (_, index) => `**[Guide ${index}][docs]**`).join(', ')
      const expected = Array.from({ length: 51 }, (_, index) => `Guide ${index}`).join(', ')
      const blocks = await exportWithMartian(
        `${links}\n\n- ${links}\n\n| Links | Status |\n| --- | --- |\n| ${links} | Ready |\n\n[docs]: https://example.org/guide`
      )
      const textOf = (parts: any[]) => {
        expect(parts.filter((part) => part.text.link)).toHaveLength(51)
        expect(parts.filter((part) => part.text.link).every((part) => part.annotations.bold)).toBe(true)
        return parts.map((part) => part.text.content).join('')
      }
      const paragraphs = blocks.filter((block) => block.type === 'paragraph')
      expect(paragraphs.every((block) => block.paragraph.rich_text.length <= 100)).toBe(true)
      expect(textOf(paragraphs.flatMap((block) => block.paragraph.rich_text))).toBe(expected)
      const item = blocks.find((block) => block.type === 'bulleted_list_item').bulleted_list_item
      expect(item.rich_text.length).toBeLessThanOrEqual(100)
      expect(textOf([...item.rich_text, ...item.children.flatMap((child) => child.paragraph.rich_text)])).toBe(expected)
      const table = blocks.find((block) => block.type === 'table').table
      const rows = table.children.slice(1).map((block) => block.table_row.cells)
      expect(rows.every((cells) => cells.length === 2 && cells.every((parts) => parts.length <= 100))).toBe(true)
      expect(textOf(rows.flatMap((cells) => cells[0]))).toBe(expected)
      expect(
        rows
          .flatMap((cells) => cells[1])
          .map((part) => part.text.content)
          .join('')
      ).toBe('Ready')
    })

    it('sends valid Notion append payloads for the reference boundary cases', async () => {
      const { appendBlocks } = await vi.importActual<typeof NotionHelper>('notion-helper')
      const requests: any[][] = []
      const validateText = (parts: any[]) => {
        expect(parts.length).toBeLessThanOrEqual(100)
        for (const part of parts) {
          if (part.type !== 'text') continue
          expect(part.text.content.length).toBeLessThanOrEqual(2000)
          if (part.text.link) expect(part.text.link.url.length).toBeLessThanOrEqual(2000)
        }
      }
      const validateBlocks = (blocks: any[]) => {
        expect(blocks.length).toBeLessThanOrEqual(100)
        for (const block of blocks) {
          const content = block[block.type]
          if (content.rich_text) validateText(content.rich_text)
          if (content.cells) content.cells.forEach(validateText)
          if (content.external) expect(content.external.url.length).toBeLessThanOrEqual(2000)
          if (content.children) validateBlocks(content.children)
        }
      }

      notionMocks.appendBlocks.mockImplementationOnce(({ children }) =>
        appendBlocks({
          block_id: 'page-id',
          children,
          apiCall: async ({ data }) => {
            validateBlocks(data.children)
            expect(new TextEncoder().encode(JSON.stringify(data)).length).toBeLessThanOrEqual(500_000)
            requests.push(data.children)
            return {
              results: data.children.map((block, index) => ({ id: `block-${requests.length}-${index}`, ...block }))
            }
          }
        })
      )
      const dense = Array.from({ length: 51 }, () => '[Guide][docs]').join(', ')
      const longUrl = 'https://example.org/chart.png?token=' + 'a'.repeat(2100)
      const pages = Array.from({ length: 1000 }, (_, index) => `Page text ${index + 1}`)
      await exportWithMartian(
        [
          dense,
          `> [!NOTE]\n> ${dense}`,
          `![Long][long]`,
          `[Label][long]`,
          ...pages,
          '[docs]: https://example.org/guide',
          `[long]: ${longUrl}`
        ].join('\n\n')
      )
      expect(requests.length).toBeGreaterThan(1)
      const exported = requests.flat()
      expect(exported.at(-1).paragraph.rich_text[0].text.content).toBe('Page text 1000')
      expect(
        exported
          .slice(0, 2)
          .flatMap((block) => block.paragraph.rich_text)
          .map((part) => part.text.content)
          .join('')
      ).toBe(Array.from({ length: 51 }, () => 'Guide').join(', '))
    })

    it('appends an oversized callout and its contents separately without flattening it', async () => {
      const { appendBlocks } = await vi.importActual<typeof NotionHelper>('notion-helper')
      const original = notionMocks.appendBlocks.getMockImplementation()!
      const requests: any[] = []
      const label = 'A'.repeat(1900)
      const url = 'https://example.org/?token=' + 'b'.repeat(1900)
      const links = Array.from({ length: 120 }, () => `[${label}][docs]`).join(', ')
      notionMocks.appendBlocks.mockImplementation(({ block_id, children }) =>
        appendBlocks({
          block_id,
          children,
          apiCall: async ({ data }) => {
            expect(new TextEncoder().encode(JSON.stringify(data)).length).toBeLessThanOrEqual(500_000)
            requests.push(data)
            return {
              results: data.children.map((block, index) => ({ id: `block-${requests.length}-${index}`, ...block }))
            }
          }
        })
      )
      try {
        await exportWithMartian(`> [!NOTE]\n> ${links}\n\n[docs]: ${url}`)
        expect(requests.length).toBeGreaterThan(1)
        const callout = requests[0].children[0]
        expect(callout.type).toBe('callout')
        expect(callout.callout.children).toEqual([])
        expect(requests.slice(1).every((request) => request.block_id === 'block-1-0')).toBe(true)
        const richText = [
          ...callout.callout.rich_text,
          ...requests
            .slice(1)
            .flatMap((request) => request.children)
            .flatMap((block) => block.paragraph.rich_text)
        ]
        expect(richText.filter((part) => part.text.link?.url === url)).toHaveLength(120)
        expect(richText.map((part) => part.text.content).join('')).toBe(
          Array.from({ length: 120 }, () => label).join(', ')
        )
      } finally {
        notionMocks.appendBlocks.mockImplementation(original)
      }
    }, 30000)

    it('keeps long reference labels intact at the UTF-16 rich-text boundary', async () => {
      const url = 'https://example.org/guide'
      const ascii = 'x'.repeat(4001)
      const unicode = 'x'.repeat(1999) + '🧪' + 'y'.repeat(2000)
      const blocks = await exportWithMartian(`[${ascii}][docs]\n\n**[${unicode}][docs]**\n\n[docs]: ${url}`)
      const labels = blocks.map((block) => block.paragraph.rich_text)
      expect(labels[0].map((part) => part.text.content).join('')).toBe(ascii)
      expect(labels[1].map((part) => part.text.content).join('')).toBe(unicode)
      expect(labels.flat().every((part) => part.text.content.length <= 2000 && part.text.content.isWellFormed())).toBe(
        true
      )
      expect(labels.flat().every((part) => part.text.link.url === url)).toBe(true)
      expect(labels[1].every((part) => part.annotations.bold)).toBe(true)
    })

    it('retains both source links when Notion receives standardized citations', async () => {
      const markdown =
        'Regions [^1][^2].\n[^1]: [North](https://example.org/north)\n\n[^2]: [South](https://example.org/south)'
      const [answer, source] = await exportWithMartian(markdown)
      expect(answer.paragraph.rich_text[0].text.content).toContain('Regions [^1][^2].')
      expect(answer.paragraph.rich_text[1].text.link.url).toBe('https://example.org/north')
      expect(source.paragraph.rich_text[1].text.link.url).toBe('https://example.org/south')
    })

    it('appends blocks in input order with reasoning spliced after the first body block', async () => {
      await expect(
        exportMessagesToNotion('Ordered Topic', [
          messageWith('body-one', 'thinking-one'),
          messageWith('body-two', 'thinking-two')
        ])
      ).resolves.toBe(true)

      const children = notionMocks.appendBlocks.mock.calls[0][0].children
      // title(2) + per message [body(2), reasoning spliced at index 1] x 2 => 8
      expect(children).toHaveLength(8)
      expect(children[0]).toEqual({ markdown: '# Ordered Topic' })
      expect(children[1].markdown).toEqual('# Ordered Topic\n')
      expect(children[2].markdown).toContain('body-one')
      expect(children[3].type).toBe('toggle') // spliced right after the first body block
      expect(children[3].toggle.children[0].markdown).toContain('thinking-one')
      expect(children[4].markdown).toContain('body-one')
      expect(children[5].markdown).toContain('body-two')
      expect(children[6].type).toBe('toggle')
      expect(children[6].toggle.children[0].markdown).toContain('thinking-two')
      expect(children[7].markdown).toContain('body-two')
    })

    it('starts every message conversion before any one completes', async () => {
      const originalImpl = vi.mocked(preferenceService.getMultiple).getMockImplementation()!
      const releaseGates: Array<() => void> = []
      const getMultipleSpy = vi.spyOn(preferenceService, 'getMultiple')
      getMultipleSpy.mockImplementation(async (keys) => {
        const values = await originalImpl(keys)
        // messageToMarkdown is the only caller requesting the standardize flag.
        const isMessageConversion = Object.values(keys).includes('data.export.markdown.standardize_citations')
        if (!isMessageConversion) {
          return values
        }
        return new Promise<Record<string, any>>((resolve) => releaseGates.push(() => resolve(values)))
      })

      try {
        const exportPromise = exportMessagesToNotion('Concurrent Topic', [
          messageWith('body-one', 'thinking-one'),
          messageWith('body-two', 'thinking-two'),
          messageWith('body-three', 'thinking-three')
        ])

        // All three message conversions must reach their gate while every gate is
        // still closed; a serial implementation would block message two on one's gate.
        await vi.waitFor(() => expect(releaseGates).toHaveLength(3))
        // Reasoning conversion also runs per message without waiting for any body;
        // waitFor covers its async hop through loadNotionDependencies on a cold cache.
        await vi.waitFor(() => {
          expect(notionMocks.markdownToBlocks).toHaveBeenCalledWith('thinking-one', {
            strictImageUrls: false,
            notionLimits: { truncate: false }
          })
          expect(notionMocks.markdownToBlocks).toHaveBeenCalledWith('thinking-two', {
            strictImageUrls: false,
            notionLimits: { truncate: false }
          })
        })

        releaseGates.forEach((release) => release())
        await expect(exportPromise).resolves.toBe(true)
      } finally {
        getMultipleSpy.mockRestore()
      }
    })
  })

  describe('messageToMarkdown', () => {
    beforeEach(() => {
      // Use the specific Block type required by createBlock
      const userMsg = createMessage({ role: 'user', id: 'u1' }, [
        { type: MessageBlockType.MAIN_TEXT, content: 'hello user' }
      ])
      const assistantMsg = createMessage({ role: 'assistant', id: 'a1' }, [
        { type: MessageBlockType.MAIN_TEXT, content: 'hi assistant' }
      ])
      mockedMessages = [userMsg, assistantMsg]
    })

    it('should format user and assistant message roles', async () => {
      const userMarkdown = await messageToMarkdown(mockedMessages.find((message) => message.id === 'u1')!)
      const assistantMarkdown = await messageToMarkdown(mockedMessages.find((message) => message.id === 'a1')!)

      expect(userMarkdown).toContain('User')
      expect(userMarkdown).toContain('hello user')
      expect(assistantMarkdown).toContain('Assistant')
      expect(assistantMarkdown).toContain('hi assistant')
    })

    it('should format parts-only export view text', async () => {
      const message = createExportView([{ type: 'text', text: 'Parts-only content' }])

      const markdown = await messageToMarkdown(message)
      expect(markdown).toContain('Parts-only content')
    })

    it('uses the frozen producing author for the header, surviving rename/delete', async () => {
      const message = createExportView([{ type: 'text', text: 'snapshotted reply' }])
      message.messageSnapshot = {
        id: 'a1',
        name: 'My Assistant',
        emoji: '🎯',
        model: { id: 'gpt-5', name: 'GPT-5', provider: 'openai' }
      }

      const markdown = await messageToMarkdown(message)

      expect(markdown).toContain('## 🎯 My Assistant')
    })

    it('should format composer skill tokens as pasteable markers instead of hidden prompt text', async () => {
      const message = createExportView(
        [
          {
            type: 'text',
            text: 'Use the find-skills skill. **hello**',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    {
                      id: 'skill:find-skills',
                      kind: 'skill',
                      label: 'find-skills',
                      index: 0,
                      textOffset: 0,
                      promptText: 'Use the find-skills skill.'
                    }
                  ]
                }
              }
            }
          }
        ],
        'user'
      )

      const markdown = await messageToMarkdown(message)

      expect(markdown).toContain('/find-skills/ **hello**')
      expect(markdown).not.toContain('Use the find-skills skill.')
    })

    it('should format parts-only export view citations', async () => {
      const message = createExportView([
        {
          type: 'text',
          text: 'Answer with citation [1]',
          providerMetadata: {
            cherry: {
              references: [{ category: 'citation', url: 'https://example.com', title: 'Example' }]
            }
          }
        }
      ])

      const markdown = await messageToMarkdown(message)

      expect(markdown).toContain('Answer with citation')
      expect(markdown).toContain('[^1]: [Example](https://example.com)')
    })

    it('resolves a [cite:id] re-cited from an earlier message in a topic export', async () => {
      const earlier = createExportView([
        toolSearchPart([{ id: '3f2a1b9c-1', title: 'Example', url: 'https://example.com', content: 'snippet' }]),
        { type: 'text', text: 'Prices rose 3%. [cite:3f2a1b9c-1]' }
      ])
      const followUp = createExportView([{ type: 'text', text: 'Still 3%. [cite:3f2a1b9c-1]' }])

      const markdown = await messagesToMarkdown(withPriorCitationParts([earlier, followUp]))

      expect(markdown).not.toContain('[cite:')
      expectFootnoteSources(markdown, {
        'Prices rose 3%.': ['https://example.com'],
        'Still 3%.': ['https://example.com']
      })
    })

    it('should resolve tool-part [cite:id] markers and list their sources', async () => {
      // Tool-derived citations carry no `cherry.references`; the marker lives in the
      // text, so an unresolved export leaks the internal id and lists no sources.
      const message = createExportView([
        toolSearchPart([{ id: '3f2a1b9c-1', title: 'Example', url: 'https://example.com', content: 'snippet' }]),
        { type: 'text', text: 'Prices rose 3%. [cite:3f2a1b9c-1]' }
      ])

      const markdown = await messageToMarkdown(message)

      expect(markdown).not.toContain('[cite:')
      expect(markdown).toContain('Prices rose 3%. [^1]')
      expect(markdown).toContain('[^1]: [Example](https://example.com)')
    })

    it('should list a URL-less knowledge citation by title', async () => {
      const message = createExportView([
        {
          type: 'tool-kb_search',
          toolCallId: 'kb1',
          state: 'output-available',
          input: { query: 'q', baseIds: ['b'] },
          output: [
            { id: '3f2a1b9c-1', baseId: 'b', conceptId: 'notes/one.md', title: 'One.md', content: 'kb', score: 0.9 }
          ]
        },
        { type: 'text', text: 'From my notes. [cite:3f2a1b9c-1]' }
      ])

      const markdown = await messageToMarkdown(message)

      expect(markdown).not.toContain('[cite:')
      expect(markdown).toContain('[^1]: One.md')
    })

    it('should strip tool-part markers entirely when citations are excluded', async () => {
      const message = createExportView([
        toolSearchPart([{ id: '3f2a1b9c-1', title: 'Example', url: 'https://example.com', content: 'snippet' }]),
        { type: 'text', text: 'Prices rose 3%. [cite:3f2a1b9c-1]' }
      ])

      const markdown = await messageToMarkdown(message, true)

      expect(markdown).not.toContain('[cite:')
      expect(markdown).not.toContain('example.com')
      expect(markdown).toContain('Prices rose 3%.')
    })

    it('should drop a marker whose id resolves to nothing', async () => {
      const message = createExportView([{ type: 'text', text: 'Unbacked claim. [cite:3f2a1b9c-9]' }])

      const markdown = await messageToMarkdown(message)

      expect(markdown).not.toContain('[cite:')
      expect(markdown).toContain('Unbacked claim.')
    })
  })

  describe('messageToMarkdownWithReasoning', () => {
    beforeEach(() => {
      // Use the specific Block type required by createBlock
      const msgWithReasoning = createMessage({ role: 'assistant', id: 'a2' }, [
        { type: MessageBlockType.MAIN_TEXT, content: 'Main Answer' },
        { type: MessageBlockType.THINKING, content: 'Detailed thought process' }
      ])
      const msgWithThinkTag = createMessage({ role: 'assistant', id: 'a3' }, [
        { type: MessageBlockType.MAIN_TEXT, content: 'Answer B' },
        { type: MessageBlockType.THINKING, content: '<think>\nLine1\nLine2</think>' }
      ])
      const msgWithoutReasoning = createMessage({ role: 'assistant', id: 'a4' }, [
        { type: MessageBlockType.MAIN_TEXT, content: 'Simple Answer' }
      ])
      const msgWithReasoningAndCitation = createMessage({
        role: 'assistant',
        id: 'a5',
        parts: [
          { type: 'reasoning', text: 'Some thinking' },
          {
            type: 'text',
            text: 'Answer with citation',
            providerMetadata: {
              cherry: {
                references: [{ category: 'citation', url: 'https://example1.com', title: 'Example Citation 1' }]
              }
            }
          }
        ] as any
      })
      mockedMessages = [msgWithReasoning, msgWithThinkTag, msgWithoutReasoning, msgWithReasoningAndCitation]
    })

    it('should include reasoning content from thinking block in details section', async () => {
      const msg = mockedMessages.find((m) => m.id === 'a2')
      expect(msg).toBeDefined()
      const markdown = await messageToMarkdownWithReasoning(msg!)
      expect(markdown).toContain('Main Answer')
      expect(markdown).toContain('<details')
      expect(markdown).toContain('Detailed thought process')

      // The format includes reasoning section, so should have at least 2 sections
      const sections = markdown.split('\n\n')
      expect(sections.length).toBeGreaterThanOrEqual(2)
    })

    it('should handle <think> tag and replace newlines with <br> in reasoning', async () => {
      const msg = mockedMessages.find((m) => m.id === 'a3')
      expect(msg).toBeDefined()
      const markdown = await messageToMarkdownWithReasoning(msg!)
      expect(markdown).toContain('Answer B')
      expect(markdown).toContain('<details')
      expect(markdown).toContain('Line1<br>Line2')
      expect(markdown).not.toContain('<think>')
    })

    it('should not include details section if no thinking block exists', async () => {
      const msg = mockedMessages.find((m) => m.id === 'a4')
      expect(msg).toBeDefined()
      const markdown = await messageToMarkdownWithReasoning(msg!)
      expect(markdown).toContain('Simple Answer')
      expect(markdown).not.toContain('<details')
    })

    it('should include both reasoning and citation content', async () => {
      const msg = mockedMessages.find((m) => m.id === 'a5')
      expect(msg).toBeDefined()
      const markdown = await messageToMarkdownWithReasoning(msg!)
      expect(markdown).toContain('Answer with citation')
      expect(markdown).toContain('<details')
      expect(markdown).toContain('Some thinking')
      expect(markdown).toContain('[^1]: [Example Citation 1](https://example1.com)')
    })

    it('should include reasoning from parts-only export view', async () => {
      const message = createExportView([
        { type: 'reasoning', text: 'Parts reasoning' },
        { type: 'text', text: 'Parts answer' }
      ])

      const markdown = await messageToMarkdownWithReasoning(message)

      expect(markdown).toContain('Parts answer')
      expect(markdown).toContain('Parts reasoning')
    })

    // The model cites while reasoning too. Those markers get stripped rather than resolved: the
    // `[N]` sequence belongs to the answer body, so numbering them here would contradict it.
    it('strips citation markers from reasoning instead of leaking them into the export', async () => {
      const message = createExportView([
        toolSearchPart([{ id: '3f2a1b9c-1', title: 'Example', url: 'https://example.com', content: 'snippet' }]),
        { type: 'reasoning', text: 'The source says prices rose. [cite:3f2a1b9c-1] So the answer is 3%.' },
        { type: 'text', text: 'Prices rose 3%. [cite:3f2a1b9c-1]' }
      ])

      const markdown = await messageToMarkdownWithReasoning(message)

      expect(markdown).not.toContain('[cite:')
      expect(markdown).toContain('The source says prices rose. So the answer is 3%.')
      // The answer body still resolves to a real number, so stripping is scoped to the trace.
      expect(markdown).toContain('Prices rose 3%. [^1]')
    })
  })

  describe('force dollar math', () => {
    beforeEach(async () => {
      await preferenceService.set('data.export.markdown.force_dollar_math', true)
    })

    afterEach(async () => {
      await preferenceService.set('data.export.markdown.force_dollar_math', false)
    })

    it('converts math delimiters in prose but leaves inline and fenced code untouched', async () => {
      const message = createExportView([
        {
          type: 'text',
          text: [
            'Euler: \\(e^{i\\pi}+1=0\\) and inline `re.match(r"\\(\\d+\\)", s)`',
            '```bash',
            'if \\[ -f x \\]; then echo "\\(ok\\)"; fi',
            '```',
            '\\[ a^2+b^2=c^2 \\]'
          ].join('\n')
        }
      ])

      const markdown = await messageToMarkdown(message)

      expect(markdown).toContain('Euler: $e^{i\\pi}+1=0$')
      expect(markdown).toContain('$$ a^2+b^2=c^2 $$')
      expect(markdown).toContain('`re.match(r"\\(\\d+\\)", s)`')
      expect(markdown).toContain('if \\[ -f x \\]; then echo "\\(ok\\)"; fi')
    })

    it('leaves code inside the reasoning trace untouched', async () => {
      const message = createExportView([
        { type: 'reasoning', text: 'Check \\(x\\) first\n```bash\nif \\[ -f x \\]; then echo hi; fi\n```' },
        { type: 'text', text: 'Answer' }
      ])

      const markdown = await messageToMarkdownWithReasoning(message)

      expect(markdown).toContain('Check $x$ first')
      expect(markdown).toContain('if \\[ -f x \\]; then echo hi; fi')
    })

    it('keeps a stray backtick in the reasoning trace from pairing with a later fence', async () => {
      const message = createExportView([
        { type: 'reasoning', text: 'the ` char\nmath \\(x\\)\n```bash\nif \\[ -f x \\]; fi\n```' },
        { type: 'text', text: 'Answer' }
      ])

      const markdown = await messageToMarkdownWithReasoning(message)

      expect(markdown).toContain('math $x$')
      expect(markdown).toContain('if \\[ -f x \\]; fi')
    })

    it('leaves a tilde-fenced block in the reasoning trace untouched', async () => {
      const message = createExportView([
        { type: 'reasoning', text: 'Check \\(x\\) first\n~~~bash\nif \\[ -f x \\]; then echo hi; fi\n~~~' },
        { type: 'text', text: 'Answer' }
      ])

      const markdown = await messageToMarkdownWithReasoning(message)

      expect(markdown).toContain('Check $x$ first')
      expect(markdown).toContain('if \\[ -f x \\]; then echo hi; fi')
    })

    it('converts prose between code blocks when the first block contains a literal fence', async () => {
      const message = createExportView([
        {
          type: 'text',
          text: [
            '```python',
            'print("```")',
            '```',
            '',
            'Formula: \\(x\\)',
            '',
            '```python',
            're.match(r"\\(\\d+\\)", s)',
            '```'
          ].join('\n')
        }
      ])

      const markdown = await messageToMarkdown(message)

      expect(markdown).toContain('Formula: $x$')
      expect(markdown).toContain('print("```")')
      expect(markdown).toContain('re.match(r"\\(\\d+\\)", s)')
    })
  })

  describe('messagesToMarkdown', () => {
    beforeEach(() => {
      // Use the specific Block type required by createBlock
      const userMsg = createMessage({ role: 'user', id: 'u3' }, [
        { type: MessageBlockType.MAIN_TEXT, content: 'User query A' }
      ])
      const assistantMsg = createMessage({ role: 'assistant', id: 'a5' }, [
        { type: MessageBlockType.MAIN_TEXT, content: 'Assistant response B' }
      ])
      mockedMessages = [userMsg, assistantMsg]
    })

    it('should include content from multiple messages', async () => {
      const msgs = mockedMessages.filter((m) => ['u3', 'a5'].includes(m.id))
      const markdown = await messagesToMarkdown(msgs)
      expect(markdown).toContain('User query A')
      expect(markdown).toContain('Assistant response B')
    })

    it.each([false, true])(
      'resolves each answer to its own source with exportReasoning=%s',
      async (exportReasoning) => {
        const messages = createRegionalAnswers()
        vi.mocked(getTopicMessages).mockResolvedValueOnce(messages)

        const exports = [
          await messagesToMarkdown(messages, exportReasoning),
          await topicToMarkdown(createTopic(), exportReasoning)
        ]
        for (const markdown of exports) {
          expect(markdown.includes('Checking North')).toBe(exportReasoning)
          expectFootnoteSources(markdown, {
            North: ['https://example.org/north', 'https://example.org/north'],
            South: ['https://example.org/south']
          })
        }
      }
    )

    it('keeps bracketed numbers and source lines when standardization is disabled', async () => {
      await preferenceService.set('data.export.markdown.standardize_citations', false)
      try {
        const markdown = await messagesToMarkdown(createRegionalAnswers())

        expect(markdown).toContain('North [1] and again [1].')
        expect(markdown).toContain('South [1].')
        expect(markdown).toContain('\n[1] [North](https://example.org/north)')
        expect(markdown).toContain('\n[1] [South](https://example.org/south)')
        expect(markdown).not.toContain('[^')
      } finally {
        await preferenceService.set('data.export.markdown.standardize_citations', true)
      }
    })

    // Catches plain `[1]` sources continuing the answer's last block, or becoming a setext heading.
    it('keeps plain source lines apart from the answer and the message separator', async () => {
      const createAnswer = (text: string) =>
        createExportView([
          {
            type: 'text',
            text,
            providerMetadata: {
              cherry: {
                references: [{ category: 'citation', number: 1, title: 'Prices', url: 'https://example.com/prices' }]
              }
            }
          }
        ])
      await preferenceService.set('data.export.markdown.standardize_citations', false)
      try {
        const markdown = await messagesToMarkdown([
          createAnswer('Tea costs 10 [1].'),
          createAnswer('| Item | Price |\n| --- | --- |\n| Tea | 10 [1] |')
        ])
        const { children } = unified().use(remarkParse).use(remarkGfm).parse(markdown)

        expect(children.map((node) => node.type)).toEqual([
          'heading',
          'paragraph',
          'paragraph',
          'thematicBreak',
          'heading',
          'table',
          'paragraph'
        ])
      } finally {
        await preferenceService.set('data.export.markdown.standardize_citations', true)
      }
    })

    it('preserves legacy citation numbering when exporting one message', async () => {
      const message = createExportView([
        {
          type: 'text',
          text: 'Legacy answer [3].',
          providerMetadata: {
            cherry: {
              references: [{ category: 'citation', number: 3, title: 'Example', url: 'https://example.com' }]
            }
          }
        }
      ])

      const markdown = await messagesToMarkdown([message])

      expect(markdown).toContain('Legacy answer [^3].')
      expect(markdown).toContain('\n[^3]: [Example](https://example.com)')
    })

    it('exports citations after a fence with U+2028 in its info string without rewriting code', async () => {
      const block = '```ts\u2028meta\nconst x = values[2]\n```'
      const message = createExportView([
        {
          type: 'text',
          text: `${block}\n\nBody [3].`,
          providerMetadata: {
            cherry: {
              references: [{ category: 'citation', number: 3, title: 'Example', url: 'https://example.com' }]
            }
          }
        }
      ])

      const normalized = await messagesToMarkdown([message], false, false)
      const removed = await messagesToMarkdown([message], false, true)

      expect(normalized).toContain(`${block}\n\nBody [^3].`)
      expect(normalized).toContain('\n[^3]: [Example](https://example.com)')
      expect(removed).toContain(`${block}\n\nBody .`)
      expect(removed).not.toContain('https://example.com')
    })

    it('should handle an empty array of messages', async () => {
      expect(await messagesToMarkdown([])).toBe('')
    })
  })

  describe('exportTopicToNotes', () => {
    beforeEach(() => {
      vi.clearAllMocks()
      vi.mocked(addNote).mockResolvedValue({ path: '/notes/Topic (1).md', name: 'Topic (1)' })
    })

    it('offers to open the actual saved note without navigating before the user clicks', async () => {
      const navigations: string[] = []
      const handleRoute = (event: Event) => {
        event.preventDefault()
        navigations.push((event as OpenMainRouteEvent).detail.path)
      }
      window.addEventListener(OPEN_MAIN_ROUTE_EVENT, handleRoute)
      try {
        await exportContentToNotes('Topic', 'Synthetic note content', '/notes')
        expect(navigations).toEqual([])
        const notification = vi.mocked(toast.success).mock.calls[0][0]
        expect(notification).toMatchObject({
          title: 'message.success.notes.export',
          action: { label: 'notes.open' }
        })
        if (typeof notification !== 'object' || !notification.action) throw new Error('Missing open-note action')
        await notification.action.onClick()
        expect(navigations).toEqual(['/app/notes?notePath=%2Fnotes%2FTopic+%281%29.md'])
      } finally {
        window.removeEventListener(OPEN_MAIN_ROUTE_EVENT, handleRoute)
      }
    })

    it('does not offer an open-note action when writing the note fails', async () => {
      vi.mocked(addNote).mockRejectedValueOnce(new Error('Write failed'))
      await expect(exportContentToNotes('Topic', 'Synthetic content', '/notes')).rejects.toThrow('Write failed')
      expect(toast.success).not.toHaveBeenCalled()
      expect(toast.error).toHaveBeenCalledWith('message.error.notes.export')
    })

    it('logs and toasts when topic markdown generation fails', async () => {
      const exportError = new Error('markdown failed')
      const loggerErrorSpy = vi.spyOn(mockRendererLoggerService, 'error').mockImplementation(() => {})
      const testTopic = createTopic({
        id: 'topic_markdown_failure',
        name: 'Topic Markdown Failure',
        assistantId: 'asst_test'
      })
      ;(getTopicMessages as any).mockRejectedValue(exportError)

      await expect(exportTopicToNotes(testTopic, '/notes')).rejects.toThrow(exportError)

      expect(addNote).not.toHaveBeenCalled()
      expect(toast.error).toHaveBeenCalledWith('message.error.notes.export')

      loggerErrorSpy.mockRestore()
    })
  })

  describe('exportMarkdownToObsidian', () => {
    beforeEach(() => {
      vi.clearAllMocks()
    })

    it('returns false and toasts an error when the title is empty', async () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)

      const result = await exportMarkdownToObsidian({ vault: 'MyVault', title: '' })

      expect(result).toBe(false)
      expect(toast.error).toHaveBeenCalledWith('chat.topics.export.obsidian_title_required')
      expect(openSpy).not.toHaveBeenCalled()

      openSpy.mockRestore()
    })

    it('returns false and toasts an error when no vault is selected', async () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)

      const result = await exportMarkdownToObsidian({ vault: '', title: 'Note' })

      expect(result).toBe(false)
      expect(toast.error).toHaveBeenCalledWith('chat.topics.export.obsidian_no_vault_selected')
      expect(openSpy).not.toHaveBeenCalled()

      openSpy.mockRestore()
    })

    it('returns true and opens Obsidian when the export succeeds', async () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)

      const result = await exportMarkdownToObsidian({ vault: 'MyVault', title: 'Note' })

      expect(result).toBe(true)
      expect(openSpy).toHaveBeenCalledTimes(1)
      expect(openSpy.mock.calls[0][0]).toContain('obsidian://new')
      expect(toast.success).toHaveBeenCalledWith('chat.topics.export.obsidian_export_success')

      openSpy.mockRestore()
    })
  })

  describe('topicToPlainText', () => {
    beforeEach(() => {
      vi.clearAllMocks() // Clear mocks before each test in this suite
    })

    it('should return plain text for a topic with messages', async () => {
      const msg1 = createMessage({ role: 'user', id: 'tp_u1' }, [
        { type: MessageBlockType.MAIN_TEXT, content: '**Hello**' }
      ])
      const msg2 = createMessage({ role: 'assistant', id: 'tp_a1' }, [
        { type: MessageBlockType.MAIN_TEXT, content: '_World_' }
      ])
      const testTopic = createTopic({
        id: 'topic1_plain',
        name: '# Topic One',
        assistantId: 'asst_test',
        messages: [msg1, msg2]
      })
      // Mock getTopicMessages to return the expected messages
      ;(getTopicMessages as any).mockResolvedValue([msg1, msg2])
      ;(markdownToPlainText as any).mockImplementation((str: string) => str.replace(/[#*_]/g, ''))

      const result = await topicToPlainText(testTopic)
      expect(markdownToPlainText).toHaveBeenCalledWith('# Topic One')
      expect(markdownToPlainText).toHaveBeenCalledWith('**Hello**')
      expect(markdownToPlainText).toHaveBeenCalledWith('_World_')
      expect(result).toBe('Topic One\n\nUser:\nHello\n\nAssistant:\nWorld')
    })

    it('should return only topic name if topic has no messages', async () => {
      const testTopic = createTopic({
        id: 'topic_empty_plain',
        name: '## Empty Topic',
        assistantId: 'asst_test'
      })
      // Mock getTopicMessages to return empty array
      ;(getTopicMessages as any).mockResolvedValue([])
      ;(markdownToPlainText as any).mockImplementation((str: string) => str.replace(/[#*_]/g, ''))

      const result = await topicToPlainText(testTopic)
      expect(result).toBe('Empty Topic')
      expect(markdownToPlainText).toHaveBeenCalledWith('## Empty Topic')
    })
  })
})

// --- Notion alert callout rewrite (issue #16388) ---

// martian renders "> [!TYPE] body" as a quote with an empty rich_text placeholder
// and the marker+body merged into the first paragraph child (soft break becomes \n)
const alertTextSegment = (content: string, annotations?: Record<string, unknown>) => ({
  type: 'text',
  annotations: {
    bold: false,
    italic: false,
    strikethrough: false,
    underline: false,
    code: false,
    color: 'default',
    ...annotations
  },
  text: { content }
})

const alertQuoteBlock = (marker: string, body?: string, extraChildren: any[] = []) => ({
  object: 'block',
  type: 'quote',
  quote: {
    rich_text: [alertTextSegment('')],
    children: [
      {
        object: 'block',
        type: 'paragraph',
        paragraph: {
          rich_text: [alertTextSegment(body ? `${marker}\n${body}` : marker)]
        }
      },
      ...extraChildren
    ]
  }
})

// Source markdown matching alertQuoteBlock's fixture shape
const alertQuoteSource = (marker: string, body?: string) => `> ${marker}${body ? `\n> ${body}` : ''}`

describe('rewriteAlertQuotesToCallouts', () => {
  it('converts a warning alert quote into a callout', () => {
    const [block] = rewriteAlertQuotesToCallouts(
      [alertQuoteBlock('[!WARNING]', 'Do not commit secrets')],
      alertQuoteSource('[!WARNING]', 'Do not commit secrets')
    )

    expect(block.type).toBe('callout')
    expect(block.callout.rich_text[0].text.content).toBe('Do not commit secrets')
    expect(block.callout.children).toEqual([])
  })

  it('leaves plain quotes untouched', () => {
    const plain = alertQuoteBlock('Just a quote')

    expect(rewriteAlertQuotesToCallouts([plain], alertQuoteSource('Just a quote'))).toEqual([plain])
  })

  it('preserves content for unknown alert types', () => {
    const [block] = rewriteAlertQuotesToCallouts(
      [alertQuoteBlock('[!CUSTOM]', 'custom alert')],
      alertQuoteSource('[!CUSTOM]', 'custom alert')
    )

    expect(block.type).toBe('callout')
    expect(block.callout.rich_text[0].text.content).toBe('custom alert')
  })

  it('drops a marker that occupies its own segment and keeps the following segment', () => {
    const plainMarkerQuote = {
      object: 'block',
      type: 'quote',
      quote: {
        rich_text: [alertTextSegment('')],
        children: [
          {
            object: 'block',
            type: 'paragraph',
            paragraph: {
              rich_text: [alertTextSegment('[!NOTE]'), alertTextSegment('\nstyled marker')]
            }
          }
        ]
      }
    }

    const [block] = rewriteAlertQuotesToCallouts([plainMarkerQuote], '> [!NOTE]\n> styled marker')

    expect(block.type).toBe('callout')
    expect(block.callout.rich_text).toHaveLength(1)
    expect(block.callout.rich_text[0].text.content).toBe('styled marker')
  })

  it('keeps a formatted marker (bold) as a plain quote', () => {
    const boldMarkerQuote = {
      object: 'block',
      type: 'quote',
      quote: {
        rich_text: [alertTextSegment('')],
        children: [
          {
            object: 'block',
            type: 'paragraph',
            paragraph: {
              rich_text: [alertTextSegment('[!NOTE]', { bold: true }), alertTextSegment('\nstyled marker')]
            }
          }
        ]
      }
    }

    expect(rewriteAlertQuotesToCallouts([boldMarkerQuote], '> **[!NOTE]**\n> styled marker')).toEqual([boldMarkerQuote])
  })

  it('keeps remaining children and an empty rich_text for a marker-only alert', () => {
    const bullet = {
      object: 'block',
      type: 'bulleted_list_item',
      bulleted_list_item: { rich_text: [alertTextSegment('bullet a')], children: [] }
    }

    const [block] = rewriteAlertQuotesToCallouts(
      [alertQuoteBlock('[!NOTE]', undefined, [bullet])],
      alertQuoteSource('[!NOTE]')
    )

    expect(block.type).toBe('callout')
    expect(block.callout.rich_text).toEqual([])
    expect(block.callout.children).toEqual([bullet])
  })

  it('rewrites alerts nested inside list items in place', () => {
    const listItem = {
      object: 'block',
      type: 'numbered_list_item',
      numbered_list_item: {
        rich_text: [alertTextSegment('Step one')],
        children: [alertQuoteBlock('[!IMPORTANT]', 'critical detail')]
      }
    }

    const [block] = rewriteAlertQuotesToCallouts([listItem], '1. Step one\n   > [!IMPORTANT]\n   > critical detail')

    expect(block.type).toBe('numbered_list_item')
    expect(block.numbered_list_item.children[0].type).toBe('callout')
  })

  it('keeps later paragraphs as callout children', () => {
    const secondPara = {
      object: 'block',
      type: 'paragraph',
      paragraph: { rich_text: [alertTextSegment('Second paragraph')] }
    }

    const [block] = rewriteAlertQuotesToCallouts(
      [alertQuoteBlock('[!NOTE]', 'First paragraph', [secondPara])],
      alertQuoteSource('[!NOTE]', 'First paragraph')
    )

    expect(block.callout.rich_text[0].text.content).toBe('First paragraph')
    expect(block.callout.children).toEqual([secondPara])
  })

  it('does not mutate the input blocks', () => {
    const original = alertQuoteBlock('[!WARNING]', 'Do not commit secrets')
    const snapshot = JSON.parse(JSON.stringify(original))

    rewriteAlertQuotesToCallouts([original], alertQuoteSource('[!WARNING]', 'Do not commit secrets'))

    expect(original).toEqual(snapshot)
  })
})

describe('rewriteAlertQuotesToCallouts with real martian output', () => {
  let markdownToBlocks: (markdown: string) => any[]

  beforeAll(async () => {
    const actual = await vi.importActual<{ markdownToBlocks: (md: string) => any[] }>('@tryfabric/martian')
    markdownToBlocks = actual.markdownToBlocks
  })

  const toBlocks = (markdown: string) => rewriteAlertQuotesToCallouts(markdownToBlocks(markdown), markdown)

  const plainText = (richText: any[]) => richText.map((segment) => segment.text?.content ?? '').join('')

  it('AC1: warning alert becomes a callout with no quote residue', () => {
    const blocks = toBlocks('> [!WARNING]\n> Do not commit secrets')

    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('callout')
    expect(plainText(blocks[0].callout.rich_text)).toBe('Do not commit secrets')
  })

  it('AC3: multi-line alert keeps inline formatting and nested bullets', () => {
    const blocks = toBlocks('> [!NOTE]\n> Line 1.\n> Line 2 with **bold**.\n> - bullet a\n> - bullet b')

    expect(blocks).toHaveLength(1)
    const { callout } = blocks[0]
    expect(plainText(callout.rich_text)).toBe('Line 1.\nLine 2 with bold.')
    expect(callout.rich_text.find((segment) => segment.annotations?.bold)?.text.content).toBe('bold')
    const bullets = callout.children
      .filter((block) => block.type === 'bulleted_list_item')
      .map((block) => plainText(block.bulleted_list_item.rich_text))
    expect(bullets).toEqual(['bullet a', 'bullet b'])
  })

  it('AC4: plain quote stays a quote while a following tip becomes a callout', () => {
    const blocks = toBlocks('> Just a quote\n\n> [!TIP]\n> Try this')

    expect(blocks).toHaveLength(2)
    expect(blocks[0].type).toBe('quote')
    expect(plainText(blocks[0].quote.children[0].paragraph.rich_text)).toBe('Just a quote')
    expect(blocks[1].type).toBe('callout')
    expect(plainText(blocks[1].callout.rich_text)).toBe('Try this')
  })

  it('AC5: unknown alert type remains a callout', () => {
    const blocks = toBlocks('> [!UNKNOWN]\n> custom alert')

    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('callout')
  })

  it('AC6: alert nested in a numbered list step stays inside the step', () => {
    const blocks = toBlocks('1. Step one\n   > [!IMPORTANT]\n   > critical detail\n2. Step two')

    expect(blocks[0].type).toBe('numbered_list_item')
    const nested = blocks[0].numbered_list_item.children[0]
    expect(nested.type).toBe('callout')
    expect(plainText(nested.callout.rich_text)).toBe('critical detail')
    expect(blocks[1].type).toBe('numbered_list_item')
  })

  it('keeps a code-formatted literal marker as a quote with the code style intact', () => {
    const blocks = toBlocks('> `[!NOTE]`\n> body')

    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('quote')
    const segments = blocks[0].quote.children[0].paragraph.rich_text
    expect(segments[0].annotations.code).toBe(true)
    expect(segments[0].text.content).toBe('[!NOTE]')
    expect(plainText(segments)).toBe('[!NOTE]\nbody')
  })

  it('keeps a link-text marker as a quote with the link intact', () => {
    const blocks = toBlocks('> [[!NOTE]](https://example.com)\n> body')

    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('quote')
    const segments = blocks[0].quote.children[0].paragraph.rich_text
    expect(segments[0].text.content).toBe('[!NOTE]')
    expect(segments[0].text.link).toEqual({ type: 'url', url: 'https://example.com' })
  })

  it('keeps a bolded marker as a quote with the bold style intact', () => {
    const blocks = toBlocks('> **[!NOTE]**\n> body')

    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('quote')
    const segments = blocks[0].quote.children[0].paragraph.rich_text
    expect(segments[0].annotations.bold).toBe(true)
    expect(segments[0].text.content).toBe('[!NOTE]')
  })

  it('keeps an HTML-code-wrapped marker as a quote with the literal marker intact', () => {
    const blocks = toBlocks('> <code>[!NOTE]</code>\n> body')

    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('quote')
    expect(plainText(blocks[0].quote.children[0].paragraph.rich_text)).toContain('[!NOTE]')
  })

  it('keeps an HTML-span-wrapped marker as a quote with the literal marker intact', () => {
    const blocks = toBlocks('> <span>[!NOTE]</span>\n> body')

    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('quote')
    expect(plainText(blocks[0].quote.children[0].paragraph.rich_text)).toContain('[!NOTE]')
  })

  it('converts an alert nested inside a plain quote while the outer quote stays a quote', () => {
    const blocks = toBlocks('> outer\n> > [!NOTE]\n> > inner')

    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('quote')
    const innerCallout = blocks[0].quote.children.find((child: any) => child.type === 'callout')
    expect(innerCallout).toBeDefined()
    expect(plainText(innerCallout.callout.rich_text)).toBe('inner')
  })

  it('keeps a plain quote nested inside an alert as a quote within the callout', () => {
    const blocks = toBlocks('> [!TIP]\n> tip text\n> > plain inner')

    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('callout')
    expect(plainText(blocks[0].callout.rich_text)).toBe('tip text')
    const nested = blocks[0].callout.children.find((child: any) => child.type === 'quote')
    expect(nested).toBeDefined()
    expect(plainText(nested.quote.children[0].paragraph.rich_text)).toBe('plain inner')
  })

  it('keeps flag order across interleaved plain and alert quotes', () => {
    const blocks = toBlocks('> plain one\n\n> [!WARNING]\n> careful\n\n> plain two')

    expect(blocks).toHaveLength(3)
    expect(blocks[0].type).toBe('quote')
    expect(blocks[1].type).toBe('callout')
    expect(blocks[2].type).toBe('quote')
  })

  it('converts an alert with body on the marker line', () => {
    const blocks = toBlocks('> [!NOTE] inline body')

    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('callout')
    expect(plainText(blocks[0].callout.rich_text)).toBe(' inline body')
  })
})

describe('Notion export alert callout wiring', () => {
  beforeEach(async () => {
    await preferenceService.set('data.integration.notion.api_key', 'notion-key')
    await preferenceService.set('data.integration.notion.database_id', 'database-id')
    await preferenceService.set('data.integration.notion.page_name_key', 'Name')
    notionMocks.createPage.mockResolvedValue({ id: 'page-id' })
    notionMocks.appendBlocks.mockResolvedValue({ apiResponses: [{ results: [{ id: 'block-id' }] }], apiCallCount: 1 })
    notionMocks.markdownToBlocks.mockImplementation((markdown: string): any[] =>
      typeof markdown === 'string' && markdown.includes('[!WARNING]')
        ? [alertQuoteBlock('[!WARNING]', 'Do not commit secrets')]
        : [{ markdown }, { markdown: `${markdown}\n` }]
    )
  })

  it('rewrites alert quotes on the message body path', async () => {
    await expect(exportMessageToNotion('Alerts', '> [!WARNING]\n> Do not commit secrets')).resolves.toBe(true)

    const blocks = notionMocks.appendBlocks.mock.calls[0][0].children
    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('callout')
    expect(blocks[0].callout.rich_text[0].text.content).toBe('Do not commit secrets')
  })

  it('rewrites alert quotes inside the reasoning toggle', async () => {
    await preferenceService.set('data.integration.notion.export_reasoning', true)
    const message = createExportView([{ type: 'reasoning', text: '> [!WARNING]\n> reasoning alert' }])

    await expect(exportMessageToNotion('Alerts', 'plain body', message)).resolves.toBe(true)

    const blocks = notionMocks.appendBlocks.mock.calls[0][0].children
    const toggle = blocks.find((block) => block.type === 'toggle')
    expect(toggle).toBeDefined()
    expect(toggle.toggle.children[0].type).toBe('callout')
  })
})

describe('ExportService image capture serialization', () => {
  let captureService: ExportService

  const createNoteSurface = (noteId: string) => {
    const editor = document.createElement('div')
    editor.dataset.noteId = noteId
    const scrollable = document.createElement('div')
    scrollable.style.overflowY = 'auto'
    scrollable.appendChild(Object.assign(document.createElement('div'), { className: 'ProseMirror' }))
    editor.appendChild(scrollable)
    return { editor, scrollable }
  }

  const deferred = <T>() => {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise
      reject = rejectPromise
    })
    return { promise, resolve, reject }
  }

  const flushMicrotasks = async () => {
    for (let index = 0; index < 6; index += 1) {
      await Promise.resolve()
    }
  }

  const captureMarker = (root: HTMLElement) => root.getAttribute(IMAGE_CAPTURE_ATTRIBUTE)

  const canvasStub = (dataUrl: string) => ({ toDataURL: vi.fn(() => dataUrl) }) as unknown as HTMLCanvasElement

  beforeEach(() => {
    captureService = new ExportService()
    vi.mocked(htmlToImage.toCanvas).mockReset()
    vi.mocked(htmlToImage.toCanvas).mockImplementation(async () => canvasStub('data:image/png;base64,xxx'))
  })

  it.each(['data-url', 'blob'] as const)(
    'keeps conversation and default backdrops separate in queued %s captures',
    async (format) => {
      const root = document.createElement('div')
      root.style.cssText = '--background: #191919; --chat-message-well-solid: #141414'
      const backgrounds: unknown[] = []
      vi.mocked(htmlToImage.toCanvas).mockImplementation(async (_element, options) => {
        backgrounds.push(options?.backgroundColor)
        return canvasStub('data:image/png;base64,xxx')
      })

      if (format === 'data-url') {
        await captureService.captureScrollableAsDataUrl({ current: root }, '--chat-message-well-solid')
        await captureService.captureScrollableAsDataUrl({ current: root })
      } else {
        await captureService.captureScrollableAsBlob({ current: root }, () => {}, '--chat-message-well-solid')
        await captureService.captureScrollableAsBlob({ current: root }, () => {})
      }

      expect(backgrounds).toEqual(['#141414', '#141414', '#191919', '#191919'])
    }
  )

  it('serializes capture lifecycles across roots and restores each root before the next starts', async () => {
    const rootA = document.createElement('div')
    rootA.setAttribute(IMAGE_CAPTURE_ATTRIBUTE, 'before-a')
    const rootB = document.createElement('div')
    const initialMarkerA = captureMarker(rootA)

    const firstCanvasStarted = deferred<void>()
    const releaseFirstCanvas = deferred<void>()
    let canvasCalls = 0
    let markerAWhenSecondCaptureStarted: string | null | undefined
    vi.mocked(htmlToImage.toCanvas).mockImplementation(async () => {
      canvasCalls += 1
      if (canvasCalls === 1) {
        firstCanvasStarted.resolve()
        await releaseFirstCanvas.promise
      }
      if (canvasCalls === 3) markerAWhenSecondCaptureStarted = captureMarker(rootA)
      return canvasStub(`data:image/png;base64,call-${canvasCalls}`)
    })

    const firstCapture = captureService.captureScrollableAsDataUrl({ current: rootA })
    await firstCanvasStarted.promise

    const secondCapture = captureService.captureScrollableAsDataUrl({ current: rootB })
    await flushMicrotasks()

    // The queued capture must not rasterize while the first one is in flight
    expect(canvasCalls).toBe(1)

    releaseFirstCanvas.resolve()
    await expect(firstCapture).resolves.toBe('data:image/png;base64,call-2')
    await expect(secondCapture).resolves.toBe('data:image/png;base64,call-4')

    // rootA's marker was already restored when rootB's rasterization started
    expect(markerAWhenSecondCaptureStarted).toBe(initialMarkerA)
    expect(captureMarker(rootA)).toBe(initialMarkerA)
    expect(captureMarker(rootB)).toBe(null)
  })

  it('serializes same-root captures and restores the original state after both complete', async () => {
    const root = document.createElement('div')
    root.setAttribute(IMAGE_CAPTURE_ATTRIBUTE, 'before-capture')
    const initialMarker = captureMarker(root)

    const firstCanvasStarted = deferred<void>()
    const releaseFirstCanvas = deferred<void>()
    let canvasCalls = 0
    vi.mocked(htmlToImage.toCanvas).mockImplementation(async () => {
      canvasCalls += 1
      if (canvasCalls === 1) {
        firstCanvasStarted.resolve()
        await releaseFirstCanvas.promise
      }
      return canvasStub(`data:image/png;base64,call-${canvasCalls}`)
    })

    const firstCapture = captureService.captureScrollableAsDataUrl({ current: root })
    await firstCanvasStarted.promise

    const secondCapture = captureService.captureScrollableAsDataUrl({ current: root })
    await flushMicrotasks()

    expect(canvasCalls).toBe(1)
    // The in-flight capture owns the marker; the queued one must not clear it
    expect(captureMarker(root)).toBe('')

    releaseFirstCanvas.resolve()
    // Each capture rasterizes twice (resource-cache warmup + final canvas)
    await expect(firstCapture).resolves.toBe('data:image/png;base64,call-2')
    await expect(secondCapture).resolves.toBe('data:image/png;base64,call-4')
    expect(captureMarker(root)).toBe(initialMarker)
  })

  it('continues with a later capture when an earlier queued capture rejects', async () => {
    const rootA = document.createElement('div')
    const rootB = document.createElement('div')

    let canvasCalls = 0
    vi.mocked(htmlToImage.toCanvas).mockImplementation(async () => {
      canvasCalls += 1
      if (canvasCalls === 1) throw new Error('rasterization failed')
      return canvasStub('data:image/png;base64,c2Vjb25k')
    })

    const firstCapture = captureService.captureScrollableAsDataUrl({ current: rootA })
    const secondCapture = captureService.captureScrollableAsDataUrl({ current: rootB })

    await expect(firstCapture).rejects.toThrow('rasterization failed')
    await expect(secondCapture).resolves.toBe('data:image/png;base64,c2Vjb25k')
    expect(canvasCalls).toBe(3)
  })

  it('resolves a queued note surface after a same-note rerender', async () => {
    const blocker = document.createElement('div')
    document.body.appendChild(blocker)

    const notesPage = document.createElement('div')
    notesPage.id = 'notes-page'
    const originalNote = createNoteSurface('note-a')
    notesPage.appendChild(originalNote.editor)
    document.body.appendChild(notesPage)

    const saveImage = vi.fn().mockResolvedValue(true)
    Object.defineProperty(window, 'api', {
      value: {
        ...window.api,
        file: { ...window.api.file, saveImage }
      },
      configurable: true
    })

    const firstCanvasStarted = deferred<void>()
    const releaseFirstCanvas = deferred<void>()
    let canvasCalls = 0
    let capturedNoteSurface: HTMLElement | undefined
    vi.mocked(htmlToImage.toCanvas).mockImplementation(async (element) => {
      canvasCalls += 1
      if (canvasCalls === 1) {
        firstCanvasStarted.resolve()
        await releaseFirstCanvas.promise
      } else {
        capturedNoteSurface = element
      }
      return canvasStub('data:image/png;base64,note')
    })

    try {
      const firstCapture = exportService.captureScrollableAsDataUrl({ current: blocker })
      await firstCanvasStarted.promise

      const noteCapture = exportNote({
        node: { id: 'note-a', name: 'Note', externalPath: '/notes/note.md' },
        platform: 'exportImage'
      })
      await flushMicrotasks()

      // The note capture stays queued behind the in-flight blocker capture
      expect(canvasCalls).toBe(1)

      const replacementNote = createNoteSurface('note-a')
      originalNote.editor.replaceWith(replacementNote.editor)

      releaseFirstCanvas.resolve()
      await firstCapture
      await noteCapture

      // The queued capture resolved its ref after the rerender, so it
      // rasterized the replacement surface, not the detached original
      expect(capturedNoteSurface).toBe(replacementNote.scrollable)
      expect(capturedNoteSurface).not.toBe(originalNote.scrollable)
      expect(saveImage).toHaveBeenCalledWith('Note', 'data:image/png;base64,note')
    } finally {
      releaseFirstCanvas.resolve()
      blocker.remove()
      notesPage.remove()
    }
  })

  it('does not capture a different note when the requested note changes while queued', async () => {
    const blocker = document.createElement('div')
    document.body.appendChild(blocker)

    const notesPage = document.createElement('div')
    notesPage.id = 'notes-page'
    const requestedNote = createNoteSurface('note-a')
    notesPage.appendChild(requestedNote.editor)
    document.body.appendChild(notesPage)

    const saveImage = vi.fn().mockResolvedValue(true)
    Object.defineProperty(window, 'api', {
      value: {
        ...window.api,
        file: { ...window.api.file, saveImage }
      },
      configurable: true
    })

    const firstCanvasStarted = deferred<void>()
    const releaseFirstCanvas = deferred<void>()
    let canvasCalls = 0
    vi.mocked(htmlToImage.toCanvas).mockImplementation(async () => {
      canvasCalls += 1
      if (canvasCalls === 1) {
        firstCanvasStarted.resolve()
        await releaseFirstCanvas.promise
      }
      return canvasStub('data:image/png;base64,YmxvY2tlcg==')
    })

    try {
      const firstCapture = exportService.captureScrollableAsDataUrl({ current: blocker })
      await firstCanvasStarted.promise

      const noteCapture = exportNote({
        node: { id: 'note-a', name: 'Note A', externalPath: '/notes/a.md' },
        platform: 'exportImage'
      })
      await flushMicrotasks()

      const activeNote = createNoteSurface('note-b')
      requestedNote.editor.replaceWith(activeNote.editor)

      releaseFirstCanvas.resolve()
      await firstCapture
      await noteCapture

      // Only the blocker capture rasterized; the queued note capture found
      // its note gone and skipped rasterization and saving entirely
      expect(canvasCalls).toBe(2)
      expect(saveImage).not.toHaveBeenCalled()
    } finally {
      releaseFirstCanvas.resolve()
      blocker.remove()
      notesPage.remove()
    }
  })
})

describe('Markdown provider label', () => {
  beforeEach(async () => {
    await preferenceService.set('data.export.markdown.show_model_name', true)
    await preferenceService.set('data.export.markdown.show_model_provider', true)
  })

  afterEach(async () => {
    await preferenceService.set('data.export.markdown.show_model_name', false)
    await preferenceService.set('data.export.markdown.show_model_provider', false)
  })

  const replyFrom = (provider: string) => {
    const reply = createExportView([{ type: 'text', text: 'Reply text' }])
    reply.model = { id: 'chat-model', name: 'Chat Model', provider, group: 'chat' }
    return reply
  }

  // BUG-20799: a custom provider id is not a translation key, so the header must use the configured name.
  it('names a custom provider by its configured name without a translation lookup of its id', async () => {
    const providerId = '0b6f6f0e-6c3d-4f0a-9d53-2f4f0d7c9a11'
    const translate = vi.mocked(i18n.t)
    translate.mockClear()
    vi.mocked(dataApiService.get).mockResolvedValueOnce({ id: providerId, name: 'Acme Gateway' })

    const markdown = await messageToMarkdown(replyFrom(providerId))

    expect(markdown).toContain('Chat Model | Acme Gateway')
    expect(markdown).not.toContain(providerId)
    expect(translate.mock.calls.map(([key]) => key)).not.toContain(providerId)
  })

  it('falls back to the provider id when the provider can no longer be read', async () => {
    vi.mocked(dataApiService.get).mockRejectedValueOnce(new Error('Provider not found'))

    expect(await messageToMarkdown(replyFrom('removed-provider'))).toContain('Chat Model | removed-provider')
  })

  it('keeps the localized label for a built-in provider without reading provider settings', async () => {
    const read = vi.mocked(dataApiService.get)
    read.mockClear()

    expect(await messageToMarkdown(replyFrom('openai'))).toContain('Chat Model | provider.openai')
    expect(read).not.toHaveBeenCalled()
  })
})

describe('Obsidian-only model attribution', () => {
  beforeEach(async () => {
    await preferenceService.set('data.export.markdown.show_model_name', false)
    await preferenceService.set('data.export.markdown.show_model_provider', false)
  })

  const frozenReply = () => {
    const reply = createExportView([
      { type: 'text', text: 'Frozen reply text' },
      { type: 'reasoning', text: 'Frozen reasoning' }
    ])
    reply.messageSnapshot = {
      id: 'frozen-author',
      name: 'Frozen Assistant',
      emoji: 'F',
      model: { id: 'frozen-model', name: 'Frozen Model', provider: 'openai' }
    }
    return reply
  }

  it.each([false, true])(
    'attributes the frozen model with reasoning=%s without enabling global export preferences',
    async (reasoning) => {
      const converter = reasoning ? messageToMarkdownWithReasoning : messageToMarkdown
      const reply = frozenReply()
      const markdown = await converter(reply, undefined, undefined, true)
      expect(markdown).toContain('## F Frozen Assistant\n\n**Frozen Model**')
      expect(markdown).toContain('Frozen reply text')
      if (reasoning) expect(markdown).toContain('Frozen reasoning')
      expect(await converter(reply)).not.toContain('**Frozen Model**')
    }
  )

  it.each(['user', 'system'] as const)('does not attribute %s messages even with a model snapshot', async (role) => {
    const reply = frozenReply()
    reply.role = role
    expect(await messageToMarkdown(reply, undefined, undefined, true)).not.toContain('**Frozen Model**')
  })

  it('does not invent an empty model label when no model is available', async () => {
    const reply = createExportView([{ type: 'text', text: 'No model reply' }])
    expect(await messageToMarkdown(reply, undefined, undefined, true)).not.toContain('****')
    expect(await messageToMarkdown(reply, undefined, undefined, true)).toContain('No model reply')
  })

  it('passes attribution through message-list and topic exporters and keeps raw overrides', async () => {
    const reply = frozenReply()
    const overrides = new Map([[reply.id, 'Overridden reply']])
    const list = await messagesToMarkdown([reply], false, undefined, overrides, true)
    expect(list).toContain('**Frozen Model**')
    expect(list).toContain('Overridden reply')
    expect(list).not.toContain('Frozen reply text')
    const topic = await topicToMarkdown(createTopic(), true, undefined, undefined, [reply], true)
    expect(topic).toContain('# Test Topic')
    expect(topic).toContain('**Frozen Model**')
    expect(topic).toContain('Frozen reasoning')
  })
})
