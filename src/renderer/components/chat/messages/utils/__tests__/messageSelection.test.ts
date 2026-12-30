import { describe, expect, it } from 'vitest'

import {
  COMPOSER_CLIPBOARD_FRAGMENT_MIME,
  readComposerClipboardFragment
} from '@renderer/utils/message/composerClipboard'
import type { CherryMessagePart } from '@shared/data/types/message'

import type { MessageListItem } from '../../types'
import {
  createSelectedMessageExportViews,
  getOrderedSelectedMessageIds,
  getSelectedMessagesPlainText,
  getSelectedMessagesRichClipboardContent
} from '../messageSelection'

const createMessage = (id: string, role: MessageListItem['role'] = 'assistant'): MessageListItem => ({
  id,
  role,
  topicId: 'topic-1',
  parentId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  status: 'success'
})

describe('messageSelection', () => {
  it('orders selected ids by visible message order and keeps unknown ids at the end', () => {
    const messages = [createMessage('a'), createMessage('b'), createMessage('c')]

    expect(getOrderedSelectedMessageIds(['c', 'missing', 'a'], messages)).toEqual(['a', 'c', 'missing'])
  })

  it('creates export views with parts in visible message order', () => {
    const messages = [createMessage('a', 'user'), createMessage('b')]
    const partsByMessageId: Record<string, CherryMessagePart[]> = {
      a: [{ type: 'text', text: 'prompt' }],
      b: [{ type: 'text', text: 'reply' }]
    }

    const views = createSelectedMessageExportViews(['b', 'a'], messages, partsByMessageId)

    expect(views.map((message) => message.id)).toEqual(['a', 'b'])
    expect(views[0].parts).toEqual(partsByMessageId.a)
    expect(views[1].parts).toEqual(partsByMessageId.b)
  })

  it('lets a selected message cite the tool results of an earlier, unselected message', () => {
    const messages = [createMessage('a'), createMessage('b')]
    const searchPart = {
      type: 'tool-web_search',
      toolCallId: 'search-1',
      state: 'output-available',
      input: { query: 'q' },
      output: [{ id: '3f2a1b9c-1', title: 'First', url: 'https://a.com/x', content: 'alpha' }]
    } as unknown as CherryMessagePart
    const partsByMessageId: Record<string, CherryMessagePart[]> = {
      a: [searchPart, { type: 'text', text: 'first [cite:3f2a1b9c-1]' }],
      b: [{ type: 'text', text: 'still [cite:3f2a1b9c-1]' }]
    }

    const views = createSelectedMessageExportViews(['b'], messages, partsByMessageId)

    expect(views).toHaveLength(1)
    expect(views[0].priorCitationParts).toEqual([searchPart])
  })

  it('copies selected message text in visible message order', () => {
    const messages = [createMessage('a'), createMessage('b')]
    const partsByMessageId: Record<string, CherryMessagePart[]> = {
      a: [{ type: 'text', text: 'first' }],
      b: [{ type: 'text', text: 'second' }]
    }

    expect(getSelectedMessagesPlainText(['b', 'a'], messages, partsByMessageId)).toBe('first\n\n---\n\nsecond')
  })

  it('copies final answers without commentary and keeps commentary-only replies', () => {
    const messages = [createMessage('a'), createMessage('b')]
    const partsByMessageId: Record<string, CherryMessagePart[]> = {
      a: [{ type: 'text', text: 'Still checking.', providerMetadata: { codex: { phase: 'commentary' } } }],
      b: [
        { type: 'text', text: 'Looking up the domain.', providerMetadata: { codex: { phase: 'commentary' } } },
        { type: 'text', text: 'Reading the sources.', providerMetadata: { codex: { phase: 'commentary' } } },
        {
          type: 'text',
          text: 'Example domains are for documentation.',
          providerMetadata: { codex: { phase: 'final_answer' } }
        }
      ]
    }

    expect(getSelectedMessagesPlainText(['b', 'a'], messages, partsByMessageId)).toBe(
      'Still checking.\n\n---\n\nExample domains are for documentation.'
    )
  })

  it('copies composer skill tokens as pasteable markers instead of hidden prompt text', () => {
    const messages = [createMessage('a', 'user')]
    const partsByMessageId: Record<string, CherryMessagePart[]> = {
      a: [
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
      ]
    }

    expect(getSelectedMessagesPlainText(['a'], messages, partsByMessageId)).toBe('/pdf/ hello')
  })

  it('copies composer knowledge tokens as pasteable id markers', () => {
    const messages = [createMessage('a', 'user')]
    const partsByMessageId: Record<string, CherryMessagePart[]> = {
      a: [
        {
          type: 'text',
          text: 'hello',
          providerMetadata: {
            cherry: {
              composer: {
                version: 1,
                tokens: [
                  {
                    id: 'knowledge:kb-1',
                    kind: 'knowledge',
                    label: 'Docs',
                    index: 0,
                    textOffset: 0
                  }
                ]
              }
            }
          }
        }
      ]
    }

    expect(getSelectedMessagesPlainText(['a'], messages, partsByMessageId)).toBe('#kb-1#hello')
  })

  it('copies quote token messages with the underlying quote text intact', () => {
    const messages = [createMessage('a', 'user')]
    const quotedPromptText = '<blockquote>\n\nSelected message text\n</blockquote>'
    const partsByMessageId: Record<string, CherryMessagePart[]> = {
      a: [
        {
          type: 'text',
          text: `${quotedPromptText} Reply`,
          providerMetadata: {
            cherry: {
              composer: {
                version: 1,
                tokens: [
                  {
                    id: 'quote-1',
                    kind: 'quote',
                    label: 'Quote',
                    description: 'Selected message text',
                    index: 0,
                    textOffset: 0,
                    promptText: quotedPromptText
                  }
                ]
              }
            }
          }
        }
      ]
    }

    expect(getSelectedMessagesPlainText(['a'], messages, partsByMessageId)).toBe(`${quotedPromptText} Reply`)
  })

  it('copies reply token messages with the expanded quote and reply text intact', () => {
    const messages = [createMessage('a', 'user')]
    const replyPromptText = '<blockquote>\n\nSelected message text\n</blockquote>\nReply text'
    const partsByMessageId: Record<string, CherryMessagePart[]> = {
      a: [
        {
          type: 'text',
          text: replyPromptText,
          providerMetadata: {
            cherry: {
              composer: {
                version: 1,
                tokens: [
                  {
                    id: 'reply-1',
                    kind: 'reply',
                    label: 'Reply',
                    description: 'Selected message text',
                    index: 0,
                    textOffset: 0,
                    promptText: replyPromptText
                  }
                ]
              }
            }
          }
        }
      ]
    }

    expect(getSelectedMessagesPlainText(['a'], messages, partsByMessageId)).toBe(replyPromptText)
  })

  it('copies composer tokens and final answers without commentary in rich clipboard content', () => {
    const messages = [createMessage('a', 'user'), createMessage('b')]
    const partsByMessageId: Record<string, CherryMessagePart[]> = {
      a: [
        {
          type: 'text',
          text: 'Use the pdf skill. first',
          providerMetadata: {
            cherry: {
              composer: {
                version: 1,
                tokens: [
                  {
                    id: 'skill:pdf',
                    kind: 'skill',
                    label: 'PDF',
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
      b: [
        { type: 'text', text: 'Checking first.', providerMetadata: { codex: { phase: 'commentary' } } },
        { type: 'text', text: 'second', providerMetadata: { codex: { phase: 'final_answer' } } }
      ]
    }

    const content = getSelectedMessagesRichClipboardContent(['b', 'a'], messages, partsByMessageId)

    expect(content?.plainText).toBe('/pdf/ first\n\n---\n\nsecond')
    expect(content?.html).not.toContain('data-composer-token')
    expect(readComposerClipboardFragment(content!.customFormats![COMPOSER_CLIPBOARD_FRAGMENT_MIME])?.segments).toEqual([
      {
        type: 'token',
        fallbackText: '/pdf/',
        token: {
          id: 'skill:pdf',
          kind: 'skill',
          label: 'PDF',
          promptText: 'Use the pdf skill.'
        }
      },
      { type: 'text', text: ' first\n\n---\n\nsecond' }
    ])
  })

  it('does not create rich clipboard content when selected messages have no composer tokens', () => {
    const messages = [createMessage('a', 'user')]
    const partsByMessageId: Record<string, CherryMessagePart[]> = {
      a: [{ type: 'text', text: 'plain' }]
    }

    expect(getSelectedMessagesRichClipboardContent(['a'], messages, partsByMessageId)).toBeNull()
  })

  it('excludes marker and hidden-only-part messages from multi-select exports and clipboard copies', () => {
    const scheduledRun = {
      taskId: 'task-1',
      taskName: 'Digest',
      runId: 'run-1',
      firedAt: '2026-12-14T08:00:00.000Z'
    }
    const messages: MessageListItem[] = [
      { ...createMessage('report-marker', 'user'), presentation: 'marker' },
      createMessage('hidden-report', 'user'),
      createMessage('clear-boundary', 'user'),
      createMessage('reply-1', 'assistant')
    ]
    const partsByMessageId: Record<string, CherryMessagePart[]> = {
      'report-marker': [{ type: 'data-scheduled-run-report', data: { ...scheduledRun, report: 'Raw secret report.' } }],
      'hidden-report': [
        { type: 'data-scheduled-run-report', data: { ...scheduledRun, report: 'Forked secret report.' } }
      ],
      'clear-boundary': [{ type: 'data-clear', data: {} }],
      'reply-1': [{ type: 'text', text: 'Agent summary for user' }]
    }

    expect(
      createSelectedMessageExportViews(
        ['report-marker', 'hidden-report', 'clear-boundary', 'reply-1'],
        messages,
        partsByMessageId
      ).map((m) => m.id)
    ).toEqual(['reply-1'])
    expect(
      getSelectedMessagesPlainText(
        ['report-marker', 'hidden-report', 'clear-boundary', 'reply-1'],
        messages,
        partsByMessageId
      )
    ).toBe('Agent summary for user')
    expect(
      getSelectedMessagesRichClipboardContent(
        ['report-marker', 'hidden-report', 'clear-boundary', 'reply-1'],
        messages,
        partsByMessageId
      )
    ).toBeNull()
  })
})
