import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { CommandMenuPresentationModeContext } from '@renderer/hooks/command'
import en from '@renderer/i18n/locales/en-us.json'
import zh from '@renderer/i18n/locales/zh-cn.json'
import type { Topic } from '@renderer/types/topic'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { NativePopupMenuModel, NativePopupMenuResult } from '@shared/types/command'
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

const request = vi.hoisted(() =>
  vi.fn<(channel: string, payload: { model: NativePopupMenuModel }) => Promise<NativePopupMenuResult>>()
)
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))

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
  mode: 'home' | 'agent' | 'readonly' | 'stream' | 'translation' = 'home',
  presentation: 'cherry' | 'native' = 'cherry'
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
      <CommandMenuPresentationModeContext value={presentation}>
        <MessageListProvider value={value}>
          <MessageFrame message={message} messageParts={parts} isLatestAssistantMessage />
        </MessageListProvider>
      </CommandMenuPresentationModeContext>
    </I18nextProvider>
  )
  return startEditing
}

describe('assistant reply editing', () => {
  const disabledReplies = [
    ['en-US', [reasoning], en, 'chat.message.edit.unavailable.no_text'],
    ['zh-CN', [file, text], zh, 'chat.message.edit.unavailable.misplaced_file'],
    ['xx-XX', [reasoning], en, 'chat.message.edit.unavailable.no_text']
  ] as const

  it.each(disabledReplies)(
    'explains disabled Edit during keyboard navigation in %s',
    async (language, parts, catalog, key) => {
      await i18n.changeLanguage(language)
      const user = userEvent.setup()
      const startEditing = renderReply([...parts])
      const more = screen.getByRole('button', { name: catalog['chat.message.more'] })
      more.focus()
      await user.keyboard('{Enter}')
      const edit = await screen.findByRole('menuitem', { name: catalog['common.edit'] })
      expect(edit).toHaveFocus()
      expect(edit).toHaveAttribute('aria-disabled', 'true')
      expect(edit).toHaveAccessibleDescription(catalog[key])
      expect(await screen.findByRole('tooltip')).toHaveTextContent(catalog[key])

      await user.keyboard('{ArrowDown}')
      await waitFor(() =>
        expect(screen.getByRole('menuitem', { name: catalog['chat.message.new.branch.label'] })).toHaveFocus()
      )
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())

      // jsdom lacks Chromium's keyboard focus-visible heuristic.
      const matches = edit.matches.bind(edit)
      using focusVisible = vi.spyOn(edit, 'matches')
      focusVisible.mockImplementation((selector) => selector === ':focus-visible' || matches(selector))
      await user.keyboard('{ArrowUp}')
      await waitFor(() => expect(edit).toHaveFocus())
      expect(await screen.findByRole('tooltip')).toHaveTextContent(catalog[key])
      await user.keyboard('{Enter}[Space]')
      expect(edit).toHaveFocus()
      expect(screen.getByRole('tooltip')).toHaveTextContent(catalog[key])
      await user.keyboard('{ArrowDown}')
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
      expect(startEditing).not.toHaveBeenCalled()
    }
  )

  it.each(disabledReplies)('explains disabled Edit on hover in %s', async (language, parts, catalog, key) => {
    await i18n.changeLanguage(language)
    const user = userEvent.setup()
    const startEditing = renderReply([...parts])
    await user.click(screen.getByRole('button', { name: catalog['chat.message.more'] }))
    const edit = await screen.findByRole('menuitem', { name: catalog['common.edit'] })
    expect(edit).toHaveAttribute('aria-disabled', 'true')
    expect(edit).toHaveAccessibleDescription(catalog[key])
    await user.hover(edit)
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip).toHaveTextContent(catalog[key])
    expect(tooltip).toHaveTextContent(/\S/)
    expect(tooltip).not.toHaveTextContent(key)
    await user.click(edit)
    expect(edit).toBeInTheDocument()
    expect(startEditing).not.toHaveBeenCalled()
  })

  it.each(disabledReplies)(
    'sends the native Edit reason and rejects a disabled selection in %s',
    async (language, parts, catalog, key) => {
      await i18n.changeLanguage(language)
      const user = userEvent.setup()
      const startEditing = renderReply([...parts], 'home', 'native')
      const selection = Promise.withResolvers<NativePopupMenuResult>()
      request.mockReturnValueOnce(selection.promise)

      await user.click(screen.getByRole('button', { name: catalog['chat.message.more'] }))
      expect(request).toHaveBeenCalledOnce()
      const [channel, { model }] = request.mock.calls[0]
      expect(channel).toBe('command.show_native_popup_menu')
      expect(model.location).toBe('chat.message.context')
      const edit = model.items.find((item) => item.type === 'custom' && item.label === catalog['common.edit'])
      if (edit?.type !== 'custom') throw new Error('Missing native Edit action')
      expect(edit).toMatchObject({ enabled: false, disabledReason: catalog[key] })

      await act(async () => selection.resolve({ type: 'custom', id: edit.id }))
      expect(startEditing).not.toHaveBeenCalled()
    }
  )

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
