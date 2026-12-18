import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import zh from '@renderer/i18n/locales/zh-cn.json'
import type { Topic } from '@renderer/types/topic'
import type { CherryMessagePart } from '@shared/data/types/message'
import { defaultLanguage } from '@shared/utils/languages'

import { MessageListProvider } from '../../MessageListProvider'
import {
  defaultMessageMenuConfig,
  defaultMessageRenderConfig,
  type MessageListActions,
  type MessageListItem,
  type MessageListProviderValue
} from '../../types'
import MessageFrame from '../MessageFrame'

vi.mock('../MessageContent', () => ({ default: () => null }))

vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))

vi.mock('@renderer/services/ExportService', () => ({
  exportService: { captureScrollableAsBlob: vi.fn(), captureScrollableAsDataUrl: vi.fn() },
  getMessageTitle: vi.fn(),
  messageToMarkdown: vi.fn()
}))

const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({
    lng: 'en-US',
    load: 'currentOnly',
    keySeparator: false,
    fallbackLng: defaultLanguage,
    resources: { 'zh-CN': { translation: zh }, 'en-US': { translation: en } },
    interpolation: { escapeValue: false }
  })
})
afterEach(cleanup)

const reasoning = { type: 'reasoning', text: 'thinking' } as const
const file = { type: 'file', mediaType: 'image/png', url: 'file:///image.png' } as const
const text = { type: 'text', text: 'answer' } as const

function renderReply(
  parts: CherryMessagePart[],
  mode: 'home' | 'agent' | 'readonly' | 'stream' | 'translation' = 'home'
) {
  const message: MessageListItem = {
    id: 'assistant-1',
    role: 'assistant',
    topicId: 'topic-1',
    parentId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'success'
  }
  const startEditing = vi.fn()
  const actions: MessageListActions = {
    copyText: vi.fn(),
    startMessageBranch: vi.fn(),
    ...(mode === 'agent'
      ? { canEditMessage: () => false, startEditing }
      : mode === 'readonly'
        ? {}
        : { editMessage: vi.fn(), startEditing })
  }
  const value: MessageListProviderValue = {
    state: {
      topic: { id: 'topic-1', name: 'Topic', messages: [] } as unknown as Topic,
      messages: [message],
      partsByMessageId: { [message.id]: parts },
      hasOlder: false,
      messageNavigation: 'none',
      estimateSize: 0,
      overscan: 0,
      loadOlderDelayMs: 0,
      loadingResetDelayMs: 0,
      renderConfig: defaultMessageRenderConfig,
      selection: { enabled: false, isMultiSelectMode: false, selectedMessageIds: [] },
      menuConfig: defaultMessageMenuConfig,
      isMessageTranslating: () => mode === 'translation',
      getMessageActivityState: () => ({
        isProcessing: mode === 'stream',
        isStreamTarget: mode === 'stream',
        isApprovalAnchor: false,
        isActiveTurnProcessing: mode === 'stream',
        isStreamLive: mode === 'stream'
      }),
      getMessageUiState: () => ({}),
      translationLanguages: []
    },
    actions,
    meta: { selectionLayer: false }
  }
  render(
    <I18nextProvider i18n={i18n}>
      <MessageListProvider value={value}>
        <MessageFrame message={message} messageParts={parts} isLatestAssistantMessage />
      </MessageListProvider>
    </I18nextProvider>
  )
  return startEditing
}

describe('assistant reply editing', () => {
  it.each([
    ['en-US', [reasoning], en, 'chat.message.edit.unavailable.no_text'],
    ['zh-CN', [file, text], zh, 'chat.message.edit.unavailable.misplaced_file'],
    ['xx-XX', [reasoning], en, 'chat.message.edit.unavailable.no_text']
  ] as const)('explains disabled Edit on hover in %s', async (language, parts, catalog, key) => {
    await i18n.changeLanguage(language)
    const user = userEvent.setup()
    const startEditing = renderReply([...parts])
    await user.click(screen.getByRole('button', { name: catalog['chat.message.more'] }))
    const edit = await screen.findByRole('menuitem', { name: catalog['common.edit'] })
    expect(edit).toHaveAttribute('aria-disabled', 'true')
    await user.hover(edit)
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip).toHaveTextContent(catalog[key])
    expect(tooltip).toHaveTextContent(/\S/)
    expect(tooltip).not.toHaveTextContent(key)
    await user.click(edit)
    expect(edit).toBeInTheDocument()
    expect(startEditing).not.toHaveBeenCalled()
  })

  it.each([
    reasoning,
    {
      type: 'dynamic-tool',
      toolCallId: 'tool-1',
      toolName: 'read',
      state: 'output-available',
      input: {},
      output: 'result'
    }
  ] as const)('opens the editor with text around $type', async (part) => {
    await i18n.changeLanguage('en-US')
    const user = userEvent.setup()
    const parts = [text, part, { type: 'text', text: 'after' } as const]
    const startEditing = renderReply(parts)
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Edit' }))
    await waitFor(() =>
      expect(startEditing).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'assistant-1' }),
        parts,
        expect.anything()
      )
    )
  })

  it.each(['agent', 'readonly', 'translation'] as const)('hides Edit during %s', async (mode) => {
    await i18n.changeLanguage('en-US')
    const user = userEvent.setup()
    renderReply([reasoning], mode)
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await screen.findByRole('menuitem', { name: 'New Branch' })
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull()
  })

  it('hides the toolbar for the stream target', async () => {
    await i18n.changeLanguage('en-US')
    renderReply([reasoning], 'stream')
    expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
  })
})
