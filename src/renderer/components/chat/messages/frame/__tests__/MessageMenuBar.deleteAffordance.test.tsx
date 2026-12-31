import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import type { RefObject } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { PopupHost } from '@renderer/components/PopupHost'
import SelectionContextMenu from '@renderer/components/SelectionContextMenu'
import { CommandSharedPreferencesContext } from '@renderer/hooks/command'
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

vi.mock('@renderer/services/popup', (importOriginal) => importOriginal())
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
    resources: { 'en-US': { translation: en } },
    interpolation: { escapeValue: false }
  })
})
afterEach(cleanup)

const agentReplyDeleteDescription = en['agent.session.message.delete_context_warning']
const getAgentDeleteDescription = (message: MessageListItem) =>
  message.role === 'assistant' ? agentReplyDeleteDescription : undefined

function renderToolbar(
  role: MessageListItem['role'],
  getDeleteMessageConfirmationDescription?: MessageListActions['getDeleteMessageConfirmationDescription'],
  confirm = false,
  variant?: 'context',
  reply?: 'full' | 'details-only',
  { isProcessing = false, readOnly = false } = {}
) {
  const message: MessageListItem = {
    id: `${role}-1`,
    role,
    topicId: 'topic-1',
    parentId: null,
    createdAt: '2026-01-01T12:34:00',
    status: 'success',
    model: reply ? { id: 'model', name: 'Recorded model', provider: 'test' } : undefined,
    messageSnapshot: reply ? { id: 'agent-1', name: 'Recorded author' } : undefined
  }
  const deleteMessage = vi.fn().mockResolvedValue(undefined)
  const actions: MessageListActions = {
    deleteMessage: readOnly ? undefined : deleteMessage,
    getDeleteMessageConfirmationDescription,
    notifyError: vi.fn(),
    copyText: vi.fn(),
    saveTextFile: reply ? vi.fn().mockResolvedValue(true) : undefined
  }
  const value: MessageListProviderValue = {
    state: {
      topic: { id: 'topic-1', name: 'Topic', messages: [] } as unknown as Topic,
      messages: [message],
      partsByMessageId: { [message.id]: [{ type: 'text', text: 'hello' }] },
      hasOlder: false,
      messageNavigation: 'none',
      estimateSize: 0,
      overscan: 0,
      loadOlderDelayMs: 0,
      loadingResetDelayMs: 0,
      renderConfig:
        variant === 'context'
          ? { ...defaultMessageRenderConfig, presentation: 'simplified' }
          : defaultMessageRenderConfig,
      selection: { enabled: false, isMultiSelectMode: false, selectedMessageIds: [] },
      menuConfig: { ...defaultMessageMenuConfig, confirmDeleteMessage: confirm },
      getMessageUiState: () => ({}),
      translationLanguages: []
    },
    actions,
    meta: { selectionLayer: false }
  }
  const messageContainerRef = { current: null as HTMLDivElement | null }
  const menu = (
    <MessageMenuBar
      message={message}
      isLastMessage
      forceVisible
      isAssistantMessage={role === 'assistant'}
      isProcessing={isProcessing}
      messageContainerRef={messageContainerRef as RefObject<HTMLDivElement>}
      variant={variant}
      contextDetailsOnly={reply === 'details-only'}
    />
  )
  render(
    <I18nextProvider i18n={i18n}>
      <PopupHost />
      <MessageListProvider value={value}>
        {variant === 'context' ? (
          <CommandSharedPreferencesContext value={{ menuPresentationMode: 'cherry', shortcutPreferences: {} }}>
            <SelectionContextMenu>
              <div>
                <div ref={messageContainerRef}>Message content{menu}</div>
                <p>Outside the message</p>
              </div>
            </SelectionContextMenu>
          </CommandSharedPreferencesContext>
        ) : (
          menu
        )}
      </MessageListProvider>
    </I18nextProvider>
  )
  return { deleteMessage, message, actions }
}

describe('MessageMenuBar delete affordance', () => {
  it('places Details before Save and shows only the reply time and recorded model', async () => {
    renderToolbar('assistant', getAgentDeleteDescription, false, 'context', 'full')
    fireEvent.contextMenu(screen.getByText('Message content'))
    const details = screen.getByRole('menuitem', { name: 'Details' })
    const items = screen.getAllByRole('menuitem')
    expect(items[items.indexOf(details) + 1]).toBe(screen.getByRole('menuitem', { name: 'Save' }))
    fireEvent.keyDown(details, { key: 'ArrowRight' })

    const model = await screen.findByRole('menuitem', { name: 'Model · Recorded model' })
    const submenu = model.closest('[role="menu"]')!
    const detailItems = within(submenu as HTMLElement).getAllByRole('menuitem')
    expect(detailItems).toHaveLength(2)
    const [time, recordedModel] = detailItems
    expect(time).toHaveAccessibleName('Time · 2026-01-01 12:34')
    expect(recordedModel).toHaveAccessibleName('Model · Recorded model')
    expect(recordedModel).toHaveAttribute('aria-disabled', 'true')
  })

  it('keeps the reply details available on a segment without message actions', async () => {
    renderToolbar('assistant', getAgentDeleteDescription, false, 'context', 'details-only')
    fireEvent.contextMenu(screen.getByText('Message content'))
    expect(screen.queryByRole('menuitem', { name: 'Copy' })).not.toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Details' }), { key: 'ArrowRight' })

    expect(await screen.findByRole('menuitem', { name: 'Model · Recorded model' })).toBeInTheDocument()
  })

  it('copies an Agent reply from its context menu without showing a footer or Delete action', async () => {
    const { actions } = renderToolbar('assistant', getAgentDeleteDescription, false, 'context')
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
    fireEvent.contextMenu(screen.getByText('Outside the message'))
    expect(screen.queryByRole('menuitem', { name: 'Copy' })).toBeNull()
    fireEvent.contextMenu(screen.getByText('Message content'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy' }))
    await waitFor(() => expect(actions.copyText).toHaveBeenCalledWith('hello', expect.anything()))
  })

  it('requires confirmation with the context warning for an Agent reply even when global confirmation is off', async () => {
    const user = userEvent.setup()
    const { deleteMessage, message } = renderToolbar('assistant', getAgentDeleteDescription)
    const button = screen.getByRole('button', { name: 'Delete' })
    expect(button).toBeEnabled()
    await user.click(button)
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveAccessibleDescription(agentReplyDeleteDescription)
    expect(deleteMessage).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(deleteMessage).not.toHaveBeenCalled()
    await user.click(button)
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(deleteMessage).toHaveBeenCalledExactlyOnceWith(message.id, { modelName: undefined }))
  })

  it('requires the same confirmation when deleting an Agent reply from the simplified context menu', async () => {
    const { deleteMessage } = renderToolbar('assistant', getAgentDeleteDescription, false, 'context')
    fireEvent.contextMenu(screen.getByText('Message content'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveAccessibleDescription(agentReplyDeleteDescription)
    expect(deleteMessage).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('reports a rejected Agent reply deletion and keeps the reply actions available', async () => {
    const user = userEvent.setup()
    const { actions, deleteMessage } = renderToolbar('assistant', getAgentDeleteDescription)
    deleteMessage.mockRejectedValueOnce(new Error('Message locked'))
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(actions.notifyError).toHaveBeenCalledWith(expect.stringContaining('Message locked')))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled()
  })

  it('disables Delete for a generating Agent reply', () => {
    renderToolbar('assistant', getAgentDeleteDescription, false, undefined, undefined, { isProcessing: true })
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled()
  })

  it('offers no Delete in a read-only Agent view', () => {
    renderToolbar('assistant', getAgentDeleteDescription, false, undefined, undefined, { readOnly: true })
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  })

  it('keeps enabled Delete for an Agent user message and deletes that id once without confirmation', async () => {
    const user = userEvent.setup()
    const { deleteMessage, message } = renderToolbar('user', getAgentDeleteDescription)
    const button = screen.getByRole('button', { name: 'Delete' })
    expect(button).toBeEnabled()
    await user.click(button)
    await waitFor(() => expect(deleteMessage).toHaveBeenCalledExactlyOnceWith(message.id, { modelName: undefined }))
  })

  it('keeps enabled Delete for a completed Home-like assistant reply without a custom confirmation', () => {
    renderToolbar('assistant')
    expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled()
  })

  it('confirms user deletion with the real dialog, preserving cancellation and accepting confirmation', async () => {
    const user = userEvent.setup()
    const { deleteMessage, message } = renderToolbar('user', getAgentDeleteDescription, true)
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('dialog')
    expect(deleteMessage).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(deleteMessage).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(deleteMessage).toHaveBeenCalledExactlyOnceWith(message.id, { modelName: undefined }))
  })
})
