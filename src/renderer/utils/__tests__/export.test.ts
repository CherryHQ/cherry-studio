import { beforeEach, describe, expect, it, test, vi } from 'vitest'

// Import Message, MessageBlock, and necessary enums
import type { MessageExportView } from '@renderer/types/messageExport'
import type { Message, MessageBlock } from '@renderer/types/newMessage'
import { AssistantMessageStatus, MessageBlockStatus, MessageBlockType } from '@renderer/types/newMessage'
import type * as MarkdownUtils from '@renderer/utils/markdown'
import type * as MessageFind from '@renderer/utils/message/find'

// --- Mocks Setup ---

const readTextMock = vi.fn()

beforeEach(() => {
  readTextMock.mockReset().mockResolvedValue('')
  Object.defineProperty(window, 'api', {
    value: {
      file: {
        read: vi.fn().mockResolvedValue('[]'),
        writeWithId: vi.fn()
      },
      ipcApi: {
        request: async (route: string, input: { path: string; detectEncoding?: boolean }) => {
          if (route !== 'file.read_text' || !input.detectEncoding) throw new Error(`Unexpected request: ${route}`)
          return { ok: true, data: await readTextMock(input.path) }
        }
      }
    },
    configurable: true
  })
})

// Mock the find utility functions - crucial for the test
vi.mock('@renderer/utils/message/find', async (importOriginal) => ({
  // `[cite:id]` resolution is the behaviour under test in the copy case below,
  // so keep the real implementation rather than restating it as a mock.
  getToolCitationExport: (await importOriginal<typeof MessageFind>()).getToolCitationExport,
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
  })
}))

vi.mock('@renderer/utils/markdown', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...(actual as any),
    markdownToPlainText: vi.fn((str: string) => str) // Simple pass-through for testing export logic
  }
})

vi.mock('i18next', () => ({
  default: {
    t: vi.fn((key: string) => key)
  }
}))

// Import the functions to test AFTER setting up mocks
import { markdownToPlainText } from '@renderer/utils/markdown'

import { getTitleFromString, messagesToPlainText, messageToPlainText, processCitations } from '../export'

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

/** User message whose composer file token resolves through a pasted-text attachment. */
function createPastedTextExportView(
  sourceId: string,
  fileUrl: string,
  options?: { label?: string; preface?: string }
): MessageExportView {
  const label = options?.label ?? 'Pasted text.txt'
  const preface = options?.preface ?? 'Look at this:'
  return createExportView(
    [
      {
        type: 'text',
        text: preface,
        providerMetadata: {
          cherry: {
            composer: {
              version: 1,
              tokens: [{ id: `file:${sourceId}`, kind: 'file', label, index: 0, textOffset: preface.length }]
            }
          }
        }
      },
      {
        type: 'file',
        mediaType: 'text/plain',
        url: fileUrl,
        filename: label,
        providerMetadata: { cherry: { fileTokenSourceId: sourceId, composerFileKind: 'pasted-text' } }
      }
    ],
    'user'
  )
}

// --- Global Test Setup ---

beforeEach(() => {
  // Reset mocks and modules before each test suite (describe block)
  vi.resetModules()
  vi.clearAllMocks()
})

// --- Test Suites ---

describe('export', () => {
  describe('getTitleFromString', () => {
    // These tests are independent of message structure and remain unchanged
    it('should extract first line before punctuation', () => {
      expect(getTitleFromString('标题。其余内容')).toBe('标题')
      expect(getTitleFromString('标题，其余内容')).toBe('标题')
      expect(getTitleFromString('标题.其余内容')).toBe('标题')
      expect(getTitleFromString('标题,其余内容')).toBe('标题')
    })

    it('does not end the title at a period or comma inside a word or number', () => {
      expect(getTitleFromString('Node.js is a JavaScript runtime. It uses V8.')).toBe('Node.js is a JavaScript runtime')
      expect(getTitleFromString('Python 3.12 adds f-strings, and more')).toBe('Python 3.12 adds f-strings')
      expect(getTitleFromString('About 1,500 people attended, says the report')).toBe('About 1,500 people attended')
    })

    it('does not reduce the title to the number of a list item', () => {
      expect(getTitleFromString('1. Install the package\n2. Run it')).toBe('1. Install the package')
      expect(getTitleFromString('1.2. Install the package. Then run it')).toBe('1.2. Install the package')
    })

    it('should extract first line if no punctuation', () => {
      expect(getTitleFromString('第一行\n第二行')).toBe('第一行')
    })

    it('should truncate if too long', () => {
      expect(getTitleFromString('a'.repeat(100), 10)).toBe('a'.repeat(10))
    })

    it('should fall back to the original input when no title remains', () => {
      expect(getTitleFromString('', 5)).toBe('')
      expect(getTitleFromString('。', 5)).toBe('。')
      expect(getTitleFromString('   ', 2)).toBe('  ')
    })
  })

  describe('messageToPlainText', () => {
    it('should convert a single message content to plain text without role prefix', async () => {
      const testMessage = createMessage({ role: 'user', id: 'single_msg_plain' }, [
        { type: MessageBlockType.MAIN_TEXT, content: '### Single Message Content' }
      ])
      ;(markdownToPlainText as any).mockImplementation((str: string) => str.replace(/[#*_]/g, ''))

      const result = await messageToPlainText(testMessage)
      expect(result).toBe('Single Message Content')
      expect(markdownToPlainText).toHaveBeenCalledWith('### Single Message Content')
    })

    it('should copy composer skill tokens as pasteable markers instead of hidden prompt text', async () => {
      const testMessage = createExportView(
        [
          {
            type: 'text',
            text: 'Use the pdf skill. hello',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    {
                      id: 'skill:pdf',
                      kind: 'skill',
                      label: 'pdf',
                      index: 0,
                      textOffset: 0,
                      promptText: 'Use the pdf skill.'
                    }
                  ]
                }
              }
            }
          }
        ],
        'user'
      )
      ;(markdownToPlainText as any).mockImplementation((str: string) => str)

      const result = await messageToPlainText(testMessage)

      expect(result).toBe('/pdf/ hello')
      expect(markdownToPlainText).toHaveBeenCalledWith('/pdf/ hello')
    })

    it('copies an id re-cited from an earlier turn as a plain number', async () => {
      const testMessage: MessageExportView = {
        ...createExportView([{ type: 'text', text: 'Still true. [cite:3f2a1b9c-1]' }]),
        priorCitationParts: [
          {
            type: 'tool-web_search',
            toolCallId: 'earlier-turn',
            state: 'output-available',
            input: { query: 'q' },
            output: [{ id: '3f2a1b9c-1', title: 'First', url: 'https://a.com/x', content: 'alpha' }]
          }
        ] as MessageExportView['parts']
      }
      ;(markdownToPlainText as any).mockImplementation((str: string) => str)

      expect(await messageToPlainText(testMessage)).toBe('Still true. [1]')
    })

    it('should resolve tool citation markers to plain numbers before copying', async () => {
      // Left in place, `remove-markdown` mangles a chain of markers down to a bare
      // `cite:<id>` and the internal id lands on the clipboard.
      const testMessage = createExportView([
        {
          type: 'tool-web_search',
          toolCallId: 'search-1',
          state: 'output-available',
          input: { query: 'q' },
          output: [
            { id: '3f2a1b9c-1', title: 'First', url: 'https://a.com/x', content: 'alpha' },
            { id: '3f2a1b9c-2', title: 'Second', url: 'https://b.com/y', content: 'beta' }
          ]
        },
        { type: 'text', text: 'Prices rose. [cite:3f2a1b9c-1][cite:3f2a1b9c-2]' }
      ])
      ;(markdownToPlainText as any).mockImplementation((str: string) => str)

      const result = await messageToPlainText(testMessage)

      expect(result).toBe('Prices rose. [1][2]')
      expect(result).not.toContain('cite:')
    })

    it('keeps every number of adjacent linked citations once the markdown is stripped', async () => {
      const actual = await vi.importActual<typeof MarkdownUtils>('@renderer/utils/markdown')
      ;(markdownToPlainText as any).mockImplementation(actual.markdownToPlainText)
      const message = createExportView([
        { type: 'source-url', sourceId: 'a', url: 'https://s.com/1' },
        { type: 'source-url', sourceId: 'b', url: 'https://s.com/2' },
        { type: 'text', text: '**Rose**.[[1]](https://s.com/1)[[2]](https://s.com/2)' }
      ])

      expect(await messageToPlainText(message)).toBe('Rose.[1][2]')
    })

    it('should copy the stored pasted text instead of the file token label', async () => {
      // A long paste becomes a `.txt` attachment whose display name ("Pasted text.txt")
      // is the only thing the old copy produced — the actual pasted text must win.
      readTextMock.mockResolvedValue('the full pasted content')
      const testMessage = createExportView(
        [
          {
            type: 'text',
            text: 'Look at this:',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    { id: 'file:file-token-1', kind: 'file', label: 'Pasted text.txt', index: 0, textOffset: 13 }
                  ]
                }
              }
            }
          },
          {
            type: 'file',
            mediaType: 'text/plain',
            url: 'file:///tmp/pasted_text.txt',
            filename: 'Pasted text.txt',
            providerMetadata: { cherry: { fileTokenSourceId: 'file-token-1', composerFileKind: 'pasted-text' } }
          }
        ],
        'user'
      )
      ;(markdownToPlainText as any).mockImplementation((str: string) => str)

      const result = await messageToPlainText(testMessage)

      expect(result).toBe('Look at this:the full pasted content')
      expect(result).not.toContain('Pasted text.txt')
      expect(readTextMock).toHaveBeenCalledWith('/tmp/pasted_text.txt')
    })

    it('should keep the token label when the pasted text file is unreadable', async () => {
      readTextMock.mockRejectedValue(new Error('ENOENT'))
      const testMessage = createExportView(
        [
          {
            type: 'text',
            text: 'Look at this:',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    { id: 'file:file-token-2', kind: 'file', label: 'Pasted text.txt', index: 0, textOffset: 14 }
                  ]
                }
              }
            }
          },
          {
            type: 'file',
            mediaType: 'text/plain',
            url: 'file:///tmp/missing.txt',
            filename: 'Pasted text.txt',
            providerMetadata: { cherry: { fileTokenSourceId: 'file-token-2', composerFileKind: 'pasted-text' } }
          }
        ],
        'user'
      )
      ;(markdownToPlainText as any).mockImplementation((str: string) => str)

      const result = await messageToPlainText(testMessage)

      expect(result).toContain('Pasted text.txt')
    })
  })

  describe('messagesToPlainText', () => {
    it('labels an assistant row with the frozen snapshot author, not a generic "Assistant"', async () => {
      const message = createExportView([{ type: 'text', text: 'hi' }])
      message.messageSnapshot = {
        id: 'a1',
        name: 'My Assistant',
        emoji: '🤖',
        model: { id: 'gpt-5', name: 'GPT-5', provider: 'openai' }
      }
      expect(await messagesToPlainText([message])).toContain('My Assistant:')
    })

    it('falls back to "Assistant:" for a snapshot-less assistant row', async () => {
      expect(await messagesToPlainText([createExportView([{ type: 'text', text: 'hi' }])])).toContain('Assistant:')
    })

    // Catches a serial await waterfall: independent pasted-text reads must all
    // start before any resolve; out-of-order completion must not scramble export order.
    it('starts independent pasted-text reads concurrently and keeps message order', async () => {
      const started: string[] = []
      const resolvers = new Map<string, (value: string) => void>()
      readTextMock.mockImplementation((path: string) => {
        started.push(path)
        return new Promise<string>((resolve) => {
          resolvers.set(path, resolve)
        })
      })
      ;(markdownToPlainText as any).mockImplementation((str: string) => str)

      const messages = [
        createPastedTextExportView('src-a', 'file:///tmp/a.txt', { preface: 'A:' }),
        createPastedTextExportView('src-b', 'file:///tmp/b.txt', { preface: 'B:' }),
        createPastedTextExportView('src-c', 'file:///tmp/c.txt', { preface: 'C:' })
      ]
      const resultPromise = messagesToPlainText(messages)
      // One microtask is enough for concurrent starts; a serial await leaves started.length === 1.
      await Promise.resolve()

      expect(started).toEqual(['/tmp/a.txt', '/tmp/b.txt', '/tmp/c.txt'])

      resolvers.get('/tmp/c.txt')!('content-c')
      resolvers.get('/tmp/a.txt')!('content-a')
      resolvers.get('/tmp/b.txt')!('content-b')

      const result = await resultPromise
      expect(result).toBe('User:\nA:content-a\n\nUser:\nB:content-b\n\nUser:\nC:content-c')
    })

    // Catches eager dedupe that skips later paths after a failed first read for the same sourceId.
    it('retries the next path when a duplicate sourceId fails on the first read', async () => {
      readTextMock.mockImplementation((path: string) => {
        if (path === '/tmp/missing.txt') return Promise.reject(new Error('ENOENT'))
        return Promise.resolve(`from:${path}`)
      })
      ;(markdownToPlainText as any).mockImplementation((str: string) => str)

      const message = createPastedTextExportView('dup-src', 'file:///tmp/missing.txt', { preface: 'Dup:' })
      message.parts = [
        ...(message.parts ?? []),
        {
          type: 'file',
          mediaType: 'text/plain',
          url: 'file:///tmp/recovered.txt',
          filename: 'Pasted text.txt',
          providerMetadata: { cherry: { fileTokenSourceId: 'dup-src', composerFileKind: 'pasted-text' } }
        }
      ]

      const result = await messagesToPlainText([message])

      expect(result).toContain('from:/tmp/recovered.txt')
      expect(readTextMock).toHaveBeenCalledWith('/tmp/missing.txt')
      expect(readTextMock).toHaveBeenCalledWith('/tmp/recovered.txt')
    })

    // Catches fileUrlToPath throwing on a malformed or non-file pasted-text URL and
    // rejecting the whole export instead of leaving that token's display label.
    it('falls back to the token label when a pasted-text URL is malformed or not a file', async () => {
      readTextMock.mockImplementation((path: string) => {
        if (path === '/tmp/ok.txt') return Promise.resolve('recovered body')
        return Promise.reject(new Error(`unexpected read ${path}`))
      })
      ;(markdownToPlainText as any).mockImplementation((str: string) => str)

      const malformed = createPastedTextExportView('bad-src', 'file:///tmp/100%.txt', {
        label: 'Broken paste.txt',
        preface: 'Bad:'
      })
      const nonFile = createPastedTextExportView('http-src', 'https://example.com/paste.txt', {
        label: 'Remote paste.txt',
        preface: 'Remote:'
      })
      const readable = createPastedTextExportView('ok-src', 'file:///tmp/ok.txt', { preface: 'Ok:' })

      const result = await messagesToPlainText([malformed, nonFile, readable])

      expect(result).toContain('Bad:Broken paste.txt')
      expect(result).toContain('Remote:Remote paste.txt')
      expect(result).toContain('Ok:recovered body')
      expect(readTextMock).toHaveBeenCalledTimes(1)
      expect(readTextMock).toHaveBeenCalledWith('/tmp/ok.txt')
    })

    // Catches parallel fan-out that re-reads every duplicate path after the first success.
    it('does not re-read a duplicate sourceId after the first successful read', async () => {
      readTextMock.mockResolvedValue('first-success')
      ;(markdownToPlainText as any).mockImplementation((str: string) => str)

      const message = createPastedTextExportView('dup-src', 'file:///tmp/first.txt', { preface: 'Dup:' })
      message.parts = [
        ...(message.parts ?? []),
        {
          type: 'file',
          mediaType: 'text/plain',
          url: 'file:///tmp/second.txt',
          filename: 'Pasted text.txt',
          providerMetadata: { cherry: { fileTokenSourceId: 'dup-src', composerFileKind: 'pasted-text' } }
        }
      ]

      const result = await messagesToPlainText([message])

      expect(result).toContain('first-success')
      expect(readTextMock).toHaveBeenCalledTimes(1)
      expect(readTextMock).toHaveBeenCalledWith('/tmp/first.txt')
    })
  })
})

describe('processCitations', () => {
  // Tests for 'remove' mode
  test('should remove basic citation format [<sup data-citation="...">...</sup>](...)', () => {
    const input = "This is a test with a citation [<sup data-citation='test'>1</sup>](http://example.com)"
    const expected = 'This is a test with a citation'
    expect(processCitations(input, 'remove')).toBe(expected)
  })

  test('should remove citation format [<sup>...</sup>](...)', () => {
    const input = 'Another test with [<sup>2</sup>](http://example.com)'
    const expected = 'Another test with'
    expect(processCitations(input, 'remove')).toBe(expected)
  })

  test('should remove standalone sup tag <sup data-citation="...">...</sup>', () => {
    const input = "A third test with a standalone <sup data-citation='test'>3</sup> citation."
    const expected = 'A third test with a standalone citation.'
    expect(processCitations(input, 'remove')).toBe(expected)
  })

  test('should remove simple bracketed number format [1]', () => {
    const input = 'This is a test with a simple citation [1].'
    const expected = 'This is a test with a simple citation .'
    expect(processCitations(input, 'remove')).toBe(expected)
  })

  test('should not remove bracketed numbers that are not citations, e.g., part of a link', () => {
    const input = 'This is a link to [a document](http://example.com/doc[1])'
    const expected = 'This is a link to [a document](http://example.com/doc)'
    expect(processCitations(input, 'remove')).toBe(expected)
  })

  // Tests for 'normalize' mode
  test('should normalize basic citation format to [^1]', () => {
    const input = "This is a test with a citation [<sup data-citation='test'>1</sup>](http://example.com)"
    const expected = 'This is a test with a citation [^1]'
    expect(processCitations(input, 'normalize')).toBe(expected)
  })

  test('should normalize [<sup>...</sup>](...) format to [^2]', () => {
    const input = 'Another test with [<sup>2</sup>](http://example.com)'
    const expected = 'Another test with [^2]'
    expect(processCitations(input, 'normalize')).toBe(expected)
  })

  test('should normalize standalone sup tag to [^3]', () => {
    const input = "A third test with a standalone <sup data-citation='test'>3</sup> citation."
    const expected = 'A third test with a standalone [^3] citation.'
    expect(processCitations(input, 'normalize')).toBe(expected)
  })

  test('should normalize simple bracketed number format [1] to [^1]', () => {
    const input = 'This is a test with a simple citation [1].'
    const expected = 'This is a test with a simple citation [^1].'
    expect(processCitations(input, 'normalize')).toBe(expected)
  })

  test('uses the custom footnote label for every citation form', () => {
    const input =
      "[<sup data-citation='a'>1</sup>](https://example.com) [<sup>2</sup>](https://example.com) " +
      "<sup data-citation='b'>3</sup> [4]"

    expect(processCitations(input, 'normalize', (num) => `answer-${num}`)).toBe(
      '[^answer-1] [^answer-2] [^answer-3] [^answer-4]'
    )
  })

  test('should not normalize bracketed numbers in links', () => {
    const input = 'This is a link to [a document](http://example.com/doc[1])'
    const expected = 'This is a link to [a document](http://example.com/doc[^1])'
    expect(processCitations(input, 'normalize')).toBe(expected)
  })

  // Test for multiple citations
  test('should handle multiple citations in a single string', () => {
    const input =
      "This is a test with multiple citations [<sup data-citation='test'>1</sup>](http://example.com) and [2]."
    const expectedRemove = 'This is a test with multiple citations and .'
    const expectedNormalize = 'This is a test with multiple citations [^1] and [^2].'
    expect(processCitations(input, 'remove')).toBe(expectedRemove)
    expect(processCitations(input, 'normalize')).toBe(expectedNormalize)
  })

  // Test for no citations
  test('should return the original string if no citations are present', () => {
    const input = 'This is a string with no citations.'
    expect(processCitations(input, 'remove')).toBe(input)
    expect(processCitations(input, 'normalize')).toBe(input)
  })

  // Test with code blocks
  test('should correctly process citations within and outside code blocks', () => {
    const input =
      "Some text [<sup data-citation='test'>1</sup>](http://example.com)\n```javascript\nconst a = [1]; // This [1] should not be touched\n```\nMore text [2]."
    const expectedRemove =
      'Some text\n```javascript\nconst a = [1]; // This [1] should not be touched\n```\nMore text .'
    const expectedNormalize =
      'Some text [^1]\n```javascript\nconst a = [1]; // This [1] should not be touched\n```\nMore text [^2].'

    expect(processCitations(input, 'remove')).toBe(expectedRemove)
    expect(processCitations(input, 'normalize')).toBe(expectedNormalize)
  })

  test.each([
    { name: 'LF', newline: '\n' },
    { name: 'CRLF', newline: '\r\n' }
  ])('preserves array subscripts in a fenced C++ example with $name line endings', ({ newline }) => {
    const code = ['```c++', 'int first = values[1];', '```'].join(newline)
    const input = `Example [2].\n${code}`

    expect(processCitations(input, 'remove')).toBe(`Example .\n${code}`)
    expect(processCitations(input, 'normalize')).toBe(`Example [^2].\n${code}`)
  })

  test('preserves bracketed numbers inside inline code spans while processing surrounding citations', () => {
    const input = 'Compare `values[1]` and `` `items[2]` `` [3].'

    expect(processCitations(input, 'remove')).toBe('Compare `values[1]` and `` `items[2]` `` .')
    expect(processCitations(input, 'normalize')).toBe('Compare `values[1]` and `` `items[2]` `` [^3].')
  })

  test('preserves inline and fenced code when formatting footnote labels', () => {
    const code = '```js\nconst arr = [1]\n```'
    const input = `Read \`arr[1]\` [1].\n${code}`

    expect(processCitations(input, 'normalize', (num) => `answer-${num}`)).toBe(`Read \`arr[1]\` [^answer-1].\n${code}`)
  })

  test('should handle multiple code blocks and citations', () => {
    const input =
      "Text [1].\n```python\nprint('hello [2]')\n```\nMore text [3].\n```typescript\nconst b = [4];\n```\nFinal text [5]."
    const expectedRemove =
      "Text .\n```python\nprint('hello [2]')\n```\nMore text .\n```typescript\nconst b = [4];\n```\nFinal text ."
    const expectedNormalize =
      "Text [^1].\n```python\nprint('hello [2]')\n```\nMore text [^3].\n```typescript\nconst b = [4];\n```\nFinal text [^5]."

    expect(processCitations(input, 'remove')).toBe(expectedRemove)
    expect(processCitations(input, 'normalize')).toBe(expectedNormalize)
  })

  test('should preserve line breaks and formatting in markdown structures', () => {
    const input = `# Header [1]

> Quote with citation [<sup data-citation='test'>2</sup>](url)

- List item [3]
  - Nested item [4]

Text with **bold** [5] and *italic* [6] formatting.

    Code block with [7] should not be processed

Final paragraph [8].`

    const expectedRemove = `# Header

> Quote with citation

- List item
  - Nested item

Text with **bold** and *italic* formatting.

    Code block with should not be processed

Final paragraph .`

    const expectedNormalize = `# Header [^1]

> Quote with citation [^2]

- List item [^3]
  - Nested item [^4]

Text with **bold** [^5] and *italic* [^6] formatting.

    Code block with [^7] should not be processed

Final paragraph [^8].`

    expect(processCitations(input, 'remove')).toBe(expectedRemove)
    expect(processCitations(input, 'normalize')).toBe(expectedNormalize)
  })

  test('leaves a fenced code block nested in a list item unchanged', () => {
    const code = ['   ```python', '   def last(xs):', '       return xs[2]', '   ```'].join('\n')
    const input = `1. Run this [1]:\n${code}\n2. Done [2].`

    expect(processCitations(input, 'remove')).toBe(`1. Run this :\n${code}\n2. Done .`)
    expect(processCitations(input, 'normalize')).toBe(`1. Run this [^1]:\n${code}\n2. Done [^2].`)
  })

  test.each([
    { marker: '-', code: '  ```js\n  arr[2]', gap: '\n\n' },
    { marker: '1.', code: '   ```js\n   arr[2]', gap: '\n' }
  ])('ends an unclosed fence when prose leaves the $marker list', ({ marker, code, gap }) => {
    const input = `${marker} Run [1].\n${code}${gap}Top [3].`

    expect.soft(processCitations(input, 'normalize')).toBe(`${marker} Run [^1].\n${code}${gap}Top [^3].`)
    expect.soft(processCitations(input, 'remove')).toBe(`${marker} Run .\n${code}${gap}Top .`)
  })

  test.each([
    { name: 'closed', code: '- ```js\n  arr[2]\n  ```', gap: '\n' },
    { name: 'closed with CRLF', code: '1. ~~~ts\r\n   arr[2]\r\n   ~~~', gap: '\n' },
    { name: 'unclosed before a blank line', code: '- ```js\n  arr[2]', gap: '\n\n' },
    { name: 'unclosed before prose', code: '- ~~~ts\n  arr[2]', gap: '\n' }
  ])('preserves a $name fence starting on the list marker line', ({ code, gap }) => {
    const input = `${code}${gap}Top [5].`

    expect.soft(processCitations(input, 'normalize', (num) => `answer-${num}`)).toBe(`${code}${gap}Top [^answer-5].`)
    expect.soft(processCitations(input, 'remove')).toBe(`${code}${gap}Top .`)
  })

  test('ends an unclosed fence at the next sibling list item', () => {
    const code = '- Run\n  ```js\n  arr[2]'
    const input = `${code}\n- Next [4].\n\nTop [6].`

    expect.soft(processCitations(input, 'normalize')).toBe(`${code}\n- Next [^4].\n\nTop [^6].`)
    expect.soft(processCitations(input, 'remove')).toBe(`${code}\n- Next .\n\nTop .`)
  })

  test('keeps code after a blank line inside an unclosed nested list fence', () => {
    const code = '- Outer\n  - Inner\n    ```js\n    arr[2]\n\n    arr[3]'
    const input = `${code}\n\nTop [8].`

    expect.soft(processCitations(input, 'normalize')).toBe(`${code}\n\nTop [^8].`)
    expect.soft(processCitations(input, 'remove')).toBe(`${code}\n\nTop .`)
  })

  test('protects four-space fences while processing citations in ordinary indented code', () => {
    const code = '    ```js\n    a[1]\n    ```'
    const input = `Intro [4]\n\n${code}\n\n    Code [7]\n\nTop [3].`

    expect.soft(processCitations(input, 'normalize')).toBe(`Intro [^4]\n\n${code}\n\n    Code [^7]\n\nTop [^3].`)
    expect.soft(processCitations(input, 'remove')).toBe(`Intro\n\n${code}\n\n    Code\n\nTop .`)
  })

  test('keeps a top-level fence after an indented HTML line', () => {
    const fence = '~~~js\nconst value = items[2]\n~~~'
    const input = `Intro\n\n    <div>example</div>\n${fence}\nTop [3].`

    expect.soft(processCitations(input, 'normalize')).toBe(`Intro\n\n    <div>example</div>\n${fence}\nTop [^3].`)
    expect.soft(processCitations(input, 'remove')).toBe(`Intro\n\n    <div>example</div>\n${fence}\nTop .`)
  })

  test.each([
    {
      name: 'a div immediately after a paragraph',
      prefix: 'Intro [1]\n    <div>example</div>',
      normalized: 'Intro [^1]\n    <div>example</div>',
      removed: 'Intro\n    <div>example</div>',
      marker: '~~~'
    },
    {
      name: 'a tab-indented div',
      prefix: 'Intro\n\n\t<div>example</div>',
      normalized: 'Intro\n\n<div>example</div>',
      removed: 'Intro\n\n<div>example</div>',
      marker: '~~~'
    },
    {
      name: 'an indented pre tag',
      prefix: 'Intro\n\n    <pre>example',
      normalized: 'Intro\n\n    <pre>example',
      removed: 'Intro\n\n    <pre>example',
      marker: '```'
    }
  ])('protects a top-level fence after $name', ({ prefix, normalized, removed, marker }) => {
    const fence = `${marker}js\nconst value = items[2]\n${marker}`
    const input = `${prefix}\n${fence}\nTop [3].`

    expect.soft(processCitations(input, 'normalize')).toBe(`${normalized}\n${fence}\nTop [^3].`)
    expect.soft(processCitations(input, 'remove')).toBe(`${removed}\n${fence}\nTop .`)
  })

  test('keeps a three-space HTML block from opening a literal fence', () => {
    const input = 'Intro\n\n   <pre>\n~~~\n</pre>\n\nTop [3].'

    expect.soft(processCitations(input, 'normalize')).toBe('Intro\n\n<pre>\n~~~\n</pre>\n\nTop [^3].')
    expect.soft(processCitations(input, 'remove')).toBe('Intro\n\n<pre>\n~~~\n</pre>\n\nTop .')
  })

  test('preserves a fence after inline HTML with an indented child in a paragraph', () => {
    const html = '<button>\n    <span>Hello</span>\n</button>'
    const fence = '~~~js\nitems[2]\n~~~'
    const input = `Example [1]:\n${html}\n${fence}\nTop [3].\n`

    expect.soft(processCitations(input, 'normalize')).toBe(`Example [^1]:\n${html}\n${fence}\nTop [^3].`)
    expect.soft(processCitations(input, 'remove')).toBe(`Example :\n${html}\n${fence}\nTop .`)
  })

  test('should handle complex nested HTML-like citation formats', () => {
    const input = `Text with [<sup data-citation='{"source": "test", "page": 1}'>1</sup>](http://example.com) citation.`
    const expectedRemove = 'Text with citation.'
    const expectedNormalize = 'Text with [^1] citation.'

    expect(processCitations(input, 'remove')).toBe(expectedRemove)
    expect(processCitations(input, 'normalize')).toBe(expectedNormalize)
  })

  test('should handle whitespace around citations correctly', () => {
    const input = `Text before [1] text after.\nNew line [2] more text.\n\nNew paragraph [3] end.`
    const expectedRemove = `Text before text after.\nNew line more text.\n\nNew paragraph end.`
    const expectedNormalize = `Text before [^1] text after.\nNew line [^2] more text.\n\nNew paragraph [^3] end.`

    expect(processCitations(input, 'remove')).toBe(expectedRemove)
    expect(processCitations(input, 'normalize')).toBe(expectedNormalize)
  })

  test('should handle edge case with only code blocks and no regular content', () => {
    const input = `\`\`\`python
# Code with [1] citation
def test():
    return [2]
\`\`\`

\`\`\`javascript
const arr = [3, 4, 5];
\`\`\``

    // Content inside code blocks should remain unchanged
    expect(processCitations(input, 'remove')).toBe(input)
    expect(processCitations(input, 'normalize')).toBe(input)
  })

  test('preserves nested fenced code blocks opened with longer backtick fences', () => {
    const outer = ['````markdown', '```js', 'const a = items[1]', '```', 'const b = items[2]', '````'].join('\n')
    const tail = ['```ts', 'const c = items[4]', '```'].join('\n')
    const input = `${outer}\nSee reference [3].\n${tail}`

    expect(processCitations(input, 'remove')).toBe(`${outer}\nSee reference .\n${tail}`)
    expect(processCitations(input, 'normalize')).toBe(`${outer}\nSee reference [^3].\n${tail}`)
  })

  test('preserves nested backtick code blocks inside tilde fences', () => {
    const outer = ['~~~markdown', '```js', 'const a = items[1]', '```', 'const b = items[2]', '~~~'].join('\n')
    const input = `${outer}\nSee reference [3].`

    expect(processCitations(input, 'remove')).toBe(`${outer}\nSee reference .`)
    expect(processCitations(input, 'normalize')).toBe(`${outer}\nSee reference [^3].`)
  })

  test('processes prose citations after an empty fenced code block', () => {
    const emptyFence = ['```', '```'].join('\n')
    const secondFence = ['```js', 'const arr = [2]', '```'].join('\n')
    const input = `${emptyFence}\nImportant fact [1].\n${secondFence}`

    expect(processCitations(input, 'remove')).toBe(`${emptyFence}\nImportant fact .\n${secondFence}`)
    expect(processCitations(input, 'normalize')).toBe(`${emptyFence}\nImportant fact [^1].\n${secondFence}`)
  })

  test('leaves an unclosed fenced code block at the end of the message unchanged', () => {
    const code = ['```python', 'return xs[2]', '    indented = ys[3]'].join('\n')
    const input = `Intro [1].\n${code}`

    expect(processCitations(input, 'remove')).toBe(`Intro .\n${code}`)
    expect(processCitations(input, 'normalize')).toBe(`Intro [^1].\n${code}`)
  })

  test('does not treat a line-leading inline triple-backtick span as a fenced code block', () => {
    const input = '```values[1]``` [2].'

    expect(processCitations(input, 'remove')).toBe('```values[1]``` .')
    expect(processCitations(input, 'normalize')).toBe('```values[1]``` [^2].')
  })
})
