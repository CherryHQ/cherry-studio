import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import type { RefObject } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import type { Topic } from '@renderer/types/topic'

import { MessageListProvider } from '../../MessageListProvider'
import {
  defaultMessageMenuConfig,
  defaultMessageRenderConfig,
  type MessageListActions,
  type MessageListItem,
  type MessageListProviderValue
} from '../../types'
import MessageMenuBar from '../MessageMenuBar'

const readMessageAloud = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))

vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))

vi.mock('@renderer/services/ExportService', () => ({
  exportService: { captureScrollableAsBlob: vi.fn(), captureScrollableAsDataUrl: vi.fn() },
  getMessageTitle: vi.fn(),
  messageToMarkdown: vi.fn()
}))

vi.mock('@renderer/services/voice', () => ({ readMessageAloud }))

const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({
    lng: 'en-US',
    load: 'currentOnly',
    keySeparator: false,
    resources: { 'en-US': { translation: en } },
    interpolation: { escapeValue: false }
  })
})

beforeEach(() => {
  readMessageAloud.mockClear()
})

afterEach(cleanup)

function parseSpacingPx(classList: DOMTokenList, prefix: string): number {
  for (const token of classList) {
    if (token.startsWith(prefix)) {
      const n = Number(token.slice(prefix.length))
      if (Number.isFinite(n)) return n * 4
    }
  }
  return 0
}

function renderAssistantToolbar(text = 'Yes') {
  const message: MessageListItem = {
    id: 'assistant-1',
    role: 'assistant',
    topicId: 'topic-1',
    parentId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'success'
  }
  const regenerateMessage = vi.fn().mockResolvedValue(undefined)
  const mentionModelTriggerClick = vi.fn()
  const actions: MessageListActions = {
    copyText: vi.fn(),
    regenerateMessage,
    renderRegenerateModelPicker: ({ trigger }) => <span onClick={mentionModelTriggerClick}>{trigger}</span>
  }
  const value: MessageListProviderValue = {
    state: {
      topic: { id: 'topic-1', name: 'Topic', messages: [] } as unknown as Topic,
      messages: [message],
      partsByMessageId: { [message.id]: [{ type: 'text', text }] },
      hasOlder: false,
      messageNavigation: 'none',
      estimateSize: 0,
      overscan: 0,
      loadOlderDelayMs: 0,
      loadingResetDelayMs: 0,
      renderConfig: defaultMessageRenderConfig,
      selection: { enabled: false, isMultiSelectMode: false, selectedMessageIds: [] },
      menuConfig: defaultMessageMenuConfig,
      getMessageUiState: () => ({}),
      translationLanguages: []
    },
    actions,
    meta: { selectionLayer: false }
  }
  render(
    <I18nextProvider i18n={i18n}>
      <MessageListProvider value={value}>
        <MessageMenuBar
          message={message}
          isLastMessage
          forceVisible
          isAssistantMessage
          isProcessing={false}
          messageContainerRef={{ current: null } as unknown as RefObject<HTMLDivElement>}
        />
      </MessageListProvider>
    </I18nextProvider>
  )
  return { message, regenerateMessage, mentionModelTriggerClick }
}

describe('MessageMenuBar read-aloud hit target and separation (#25232)', () => {
  it('enlarges the read-aloud target and enforces non-overlapping horizontal separation before regenerate actions', () => {
    renderAssistantToolbar()

    const readAloudBtn = screen.getByRole('button', { name: en['chat.message.read_aloud.label'] })
    const regenerateBtn = screen.getByRole('button', { name: en['common.regenerate'] })
    const mentionModelBtn = screen.getByRole('button', { name: en['message.mention.title'] })
    const toolbar = readAloudBtn.closest('[data-ui~="part:message-actions"]')

    expect(toolbar).not.toBeNull()
    // Regression contract (#25232): jsdom does not run CSS layout, so assert the real
    // Tailwind flex-row geometry, enlarged size-9 target, and margin separation tokens
    // that prevent mis-tapping Regenerate or Regenerate-with-model next to Read aloud.
    expect(toolbar!.classList.contains('flex')).toBe(true)
    expect(toolbar!.classList.contains('flex-row')).toBe(true)

    const flexGap = parseSpacingPx(toolbar!.classList, 'gap-')
    expect(flexGap).toBeGreaterThan(0)

    const readAloudSize = parseSpacingPx(readAloudBtn.classList, 'size-')
    const regenerateSize = parseSpacingPx(regenerateBtn.classList, 'size-')
    const mentionModelSize = parseSpacingPx(mentionModelBtn.classList, 'size-')

    expect(readAloudSize).toBe(36)
    expect(readAloudBtn.classList.contains('size-6.5')).toBe(false)
    expect(readAloudBtn.classList.contains('size-7')).toBe(false)
    expect(readAloudBtn.classList.contains('shrink-0')).toBe(true)
    expect(readAloudSize).toBeGreaterThan(regenerateSize)
    expect(readAloudSize).toBeGreaterThan(mentionModelSize)

    for (const button of [readAloudBtn, regenerateBtn, mentionModelBtn]) {
      expect(button.classList.contains('absolute')).toBe(false)
      expect([...button.classList].some((cls) => /^-m[lrtbxy]?-/.test(cls))).toBe(false)
    }

    expect(readAloudBtn.compareDocumentPosition(regenerateBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(regenerateBtn.compareDocumentPosition(mentionModelBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    const readAloudMarginLeft = parseSpacingPx(readAloudBtn.classList, 'ml-')
    const readAloudMarginRight = parseSpacingPx(readAloudBtn.classList, 'mr-')
    expect(readAloudMarginRight).toBeGreaterThanOrEqual(12)

    const readAloudLeft = readAloudMarginLeft
    const readAloudRight = readAloudLeft + readAloudSize
    const regenerateLeft = readAloudRight + readAloudMarginRight + flexGap
    const regenerateRight = regenerateLeft + regenerateSize
    const mentionModelLeft = regenerateRight + flexGap

    expect(regenerateLeft - readAloudRight).toBeGreaterThanOrEqual(18)
    expect(mentionModelLeft - regenerateRight).toBeGreaterThanOrEqual(flexGap)
  })

  it('keeps manual read-aloud working for short replies without triggering regenerate, and keeps regenerate unchanged', async () => {
    const user = userEvent.setup()
    const { message, regenerateMessage, mentionModelTriggerClick } = renderAssistantToolbar('Yes')

    await user.click(screen.getByRole('button', { name: en['chat.message.read_aloud.label'] }))
    await waitFor(() => expect(readMessageAloud).toHaveBeenCalledOnce())
    expect(readMessageAloud).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: message.id,
        parts: [{ type: 'text', text: 'Yes' }]
      })
    )
    expect(regenerateMessage).not.toHaveBeenCalled()
    expect(mentionModelTriggerClick).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: en['common.regenerate'] }))
    await waitFor(() => expect(regenerateMessage).toHaveBeenCalledExactlyOnceWith(message.id))
    expect(readMessageAloud).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: en['message.mention.title'] }))
    expect(mentionModelTriggerClick).toHaveBeenCalledOnce()
    expect(readMessageAloud).toHaveBeenCalledTimes(1)
  })
})
