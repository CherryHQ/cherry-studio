import { projectionIpc } from '@test-mocks/renderer/ProjectionIpc'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { RotateCcw } from 'lucide-react'
import type { ComponentProps, MouseEvent, ReactElement, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

import tasks from '@cherrystudio/gen-ui-protocol/fixtures/tasks.json'
import { defaultMessageMenuConfig, type MessageListActions } from '@renderer/components/chat/messages/types'
import { messageProjectionService } from '@renderer/services/aiTransport'
import { commandService, menuRegistryService } from '@renderer/services/command'
import { fixture } from '@renderer/services/command/__tests__/fixtures'
import { exportService, getMessageTitle } from '@renderer/services/ExportService'
import { COMPOSER_CLIPBOARD_FRAGMENT_MIME } from '@renderer/utils/message/composerClipboard'

import { menuEntries, type MenuCommandBinding } from '../../../actions/bindMenu'

const readMessageAloud = vi.hoisted(() => vi.fn())

vi.mock('@cherrystudio/ui', async () => {
  return {
    Button: ({ children, type = 'button', ...props }: ComponentProps<'button'>) => (
      <button type={type} {...props}>
        {children}
      </button>
    ),
    ConfirmDialog: ({ open, title }: { open?: boolean; title?: ReactNode }) =>
      open ? <div role="dialog">{title}</div> : null,
    Tooltip: ({ children }: { children?: ReactNode }) => children
  }
})

vi.mock('@renderer/components/command', async () => {
  const React = await import('react')

  return {
    CommandPopupMenu: ({
      children,
      contributions,
      location,
      target,
      resolveContributions,
      onOpenChange
    }: Partial<MenuCommandBinding> & {
      location?: 'agent.message.footer' | 'chat.message.context'
      children: ReactNode
      resolveContributions?: () => Array<{ id: string; label: ReactNode; run?: () => void }>
      onOpenChange?: (open: boolean) => void
    }) => {
      const [open, setOpen] = React.useState(false)
      const resolvedItems = !open
        ? []
        : contributions && target
          ? menuRegistryService
              .resolve(location ?? 'agent.message.footer', target, {}, contributions)
              .items.flatMap((item) =>
                item.type === 'command'
                  ? [
                      {
                        id: item.command,
                        label: item.label,
                        run: () => commandService.execute(item.command, target, item.args)
                      }
                    ]
                  : []
              )
          : resolveContributions
            ? resolveContributions()
            : []
      const child = React.isValidElement<{ onClick?: (event: MouseEvent) => void }>(children) ? children : null
      const trigger = child
        ? // eslint-disable-next-line @eslint-react/no-clone-element -- Mirrors CommandPopupMenu's asChild trigger path.
          React.cloneElement(child as ReactElement<{ onClick?: (event: MouseEvent) => void }>, {
            onClick: (event: MouseEvent) => {
              child.props.onClick?.(event)
              setOpen(true)
              onOpenChange?.(true)
            }
          })
        : children

      return (
        <>
          {trigger}
          {open && (
            <div role="menu">
              <button
                type="button"
                data-testid="mock-menu-close"
                onClick={() => {
                  setOpen(false)
                  onOpenChange?.(false)
                }}
              />
              {resolvedItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setOpen(false)
                    onOpenChange?.(false)
                    item.run?.()
                  }}>
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </>
      )
    }
  }
})

vi.mock('@renderer/services/ExportService', () => ({
  exportService: {
    captureScrollableAsBlob: vi.fn(),
    captureScrollableAsDataUrl: vi.fn()
  },
  getMessageTitle: vi.fn(),
  messageToMarkdown: vi.fn()
}))

vi.mock('@renderer/services/voice', () => ({ readMessageAloud }))

vi.mock('@renderer/utils/export', () => ({
  messageToPlainText: vi.fn(() => 'plain text')
}))

import type { MessageMenuBarActionContext } from '../messageMenuBarActions'
import {
  executeMessageMenuBarAction,
  resolveMessageInvocation,
  resolveMessageMenuBarMenuActions,
  resolveMessageMenuBarToolbarActions,
  resolveMessageMenuBarTranslationItems
} from '../messageMenuBarActions'
import {
  renderDefaultToolbarAction,
  renderModelPickerToolbarAction,
  renderMoreMenuToolbarAction,
  renderTranslateToolbarAction
} from '../MessageMenuBarToolbarRenderers'

const t = ((key: string) => key) as any

function createActionContext(overrides: Partial<MessageMenuBarActionContext> = {}): MessageMenuBarActionContext {
  const baseActions = {
    copyText: vi.fn(),
    copyImage: vi.fn(),
    notifySuccess: vi.fn(),
    notifyWarning: vi.fn(),
    notifyError: vi.fn()
  } as MessageListActions

  return {
    message: {
      id: 'message-1',
      role: 'assistant',
      topicId: 'topic-1',
      parentId: 'parent-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    },
    messageParts: [],
    messageForExport: {
      id: 'message-1',
      role: 'assistant',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success',
      parts: []
    } as any,
    messageContainerRef: { current: null } as any,
    mainTextContent: 'hello',
    menuConfig: defaultMessageMenuConfig,
    copied: false,
    setCopied: vi.fn(),
    isAssistantMessage: true,
    isLastMessage: false,
    isProcessing: false,
    isRegenerating: false,
    isTranslating: false,
    hasTranslationBlocks: false,
    isUserMessage: false,
    isSelectedForContext: false,
    isEditable: true,
    translateLanguages: [],
    startEditingMessage: vi.fn(),
    t,
    ...overrides,
    actions: {
      ...baseActions,
      ...overrides.actions
    }
  }
}

describe('messageMenuBarActions', () => {
  it.each(['agent.message.footer', 'chat.message.context'] as const)(
    'makes plugin-only items reachable in %s and removes the trigger on unload',
    (location) => {
      const context = createActionContext()
      const action = resolveMessageMenuBarToolbarActions(context).find((item) => item.id === 'more-menu')!
      render(
        renderMoreMenuToolbarAction({
          action,
          actionContext: context,
          hasMenuActions: false,
          menu: menuEntries(location, { messageId: context.message.id }, () => []),
          executeAction: vi.fn(),
          softHoverBg: false,
          hasTranslationItems: false,
          getTranslationItems: () => []
        })
      )
      expect(screen.queryByRole('button', { name: 'chat.message.more' })).toBeNull()
      const execute = vi.fn()
      const dispose = fixture.command('plugin.example.inspect', execute)
      let remove = () => {}
      act(() => {
        remove = fixture.menu(location, {
          type: 'command',
          command: 'plugin.example.inspect',
          label: 'Inspect'
        })
      })
      try {
        fireEvent.click(screen.getByRole('button', { name: 'chat.message.more' }))
        fireEvent.click(screen.getByRole('button', { name: 'Inspect' }))
        expect(execute).toHaveBeenCalledWith({ messageId: context.message.id }, undefined)
      } finally {
        act(() => remove())
        dispose()
      }
      expect(screen.queryByRole('button', { name: 'chat.message.more' })).toBeNull()
    }
  )

  it('uses the injected fork label and availability without owning session policy', async () => {
    const forkSession = vi.fn()
    const availability = vi.fn(() => ({ visible: true, enabled: true, reason: undefined as string | undefined }))
    const context = createActionContext({
      actions: { forkSession: { label: 'Fork this conversation', availability, run: forkSession } },
      isProcessing: true,
      isLastMessage: false
    })
    const forkAction = () => resolveMessageMenuBarMenuActions(context).find((action) => action.id === 'fork-session')!
    expect(forkAction().availability.enabled).toBe(true)
    expect(forkAction().label).toBe('Fork this conversation')
    await executeMessageMenuBarAction('fork-session', context)
    expect(forkSession).toHaveBeenCalledWith(context.message.id)
    forkSession.mockClear()
    availability.mockReturnValue({ visible: true, enabled: false, reason: 'Wait for the turn to finish' })
    expect(forkAction().availability.enabled).toBe(false)
    expect(forkAction().availability.reason).toBe('Wait for the turn to finish')
    await executeMessageMenuBarAction('fork-session', context)
    expect(forkSession).not.toHaveBeenCalled()
    availability.mockReturnValue({ visible: true, enabled: true, reason: undefined })
    expect(forkAction().availability.enabled).toBe(true)
    await executeMessageMenuBarAction('fork-session', context)
    expect(forkSession).toHaveBeenCalledWith(context.message.id)
    expect(resolveMessageMenuBarMenuActions(context).some((action) => action.id === 'new-branch')).toBe(false)
  })

  it('exposes and runs Fork from the user-message toolbar when available', async () => {
    const forkSession = vi.fn()
    const context = createActionContext({
      message: {
        id: 'message-1',
        role: 'user',
        topicId: 'topic-1',
        parentId: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        status: 'success'
      },
      actions: {
        forkSession: {
          label: 'Fork this conversation',
          availability: () => ({ visible: true, enabled: true }),
          run: forkSession
        }
      },
      isAssistantMessage: false,
      isUserMessage: true
    })
    const toolbarActions = resolveMessageMenuBarToolbarActions(context)
    expect(toolbarActions.some((action) => action.id === 'user-fork-session')).toBe(true)
    await executeMessageMenuBarAction('user-fork-session', context)
    expect(forkSession).toHaveBeenCalledWith('message-1')
  })

  it('keeps write actions hidden when capabilities are absent', () => {
    const toolbarActions = resolveMessageMenuBarToolbarActions(
      createActionContext({
        message: {
          id: 'message-1',
          role: 'user',
          topicId: 'topic-1',
          parentId: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          status: 'success'
        },
        isAssistantMessage: false,
        isUserMessage: true
      })
    )

    expect(toolbarActions.map((action) => action.id)).toEqual(['copy'])
  })

  it('disables deletion while the target message is unavailable', () => {
    const context = createActionContext({
      actions: {
        getMessageDeleteAvailability: vi.fn(() => ({ enabled: false, reason: 'not-loaded' })),
        deleteMessage: vi.fn()
      } as MessageListActions
    })
    const toolbarActions = resolveMessageMenuBarToolbarActions(context)

    const deleteAction = toolbarActions.find((action) => action.id === 'delete')
    expect(deleteAction?.availability).toEqual({
      visible: true,
      enabled: false,
      reason: 'message.delete.root_unavailable'
    })

    render(
      renderDefaultToolbarAction({
        action: deleteAction!,
        actionContext: context,
        executeAction: vi.fn(),
        hasMenuActions: false,
        softHoverBg: false,
        hasTranslationItems: false,
        getTranslationItems: () => []
      })
    )

    const deleteButton = screen.getByRole('button')
    expect(deleteButton).toBeDisabled()
  })

  it.each(['inline', 'resend', 'blocked'])('respects the root user message edit capability: %s', (mode) => {
    const context = createActionContext({
      message: {
        id: 'message-1',
        role: 'user',
        topicId: 'topic-1',
        parentId: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        status: 'success'
      },
      actions: {
        editMessage: mode === 'resend' ? undefined : vi.fn(),
        canEditMessage: mode === 'inline' ? undefined : () => mode === 'resend'
      },
      isAssistantMessage: false,
      isUserMessage: true
    })
    expect(resolveMessageMenuBarToolbarActions(context).map((action) => action.id)).toEqual(
      mode === 'blocked' ? ['copy'] : ['copy', 'user-edit']
    )
    expect(resolveMessageMenuBarMenuActions(context).some((action) => action.id === 'edit')).toBe(mode !== 'blocked')
  })

  it.each([
    { parts: [{ type: 'reasoning', text: 'thinking' }], reason: 'no_text' },
    {
      parts: [
        { type: 'file', mediaType: 'image/png', url: 'file:///image.png' },
        { type: 'text', text: 'answer' }
      ],
      reason: 'misplaced_file'
    },
    { parts: [{ type: 'text', text: 'answer' }], reason: 'generic' }
  ] as const)('blocks editing an unsupported reply ($reason)', async ({ parts, reason }) => {
    const context = createActionContext({
      actions: { editMessage: vi.fn(), startMessageBranch: vi.fn() },
      isEditable: false,
      messageParts: [...parts]
    })
    const menu = resolveMessageMenuBarMenuActions(context)
    expect(menu.find((action) => action.id === 'edit')?.availability).toEqual({
      visible: true,
      enabled: false,
      reason: `chat.message.edit.unavailable.${reason}`
    })
    expect(menu.find((action) => action.id === 'new-branch')?.availability.enabled).toBe(true)
    expect(resolveMessageInvocation(context, 'message.edit', 'edit')).toBeUndefined()
    expect(await executeMessageMenuBarAction('edit', context)).toBe(false)
    expect(context.startEditingMessage).not.toHaveBeenCalled()
  })

  it.each([{ canEditMessage: () => false }, {}])(
    'hides unsupported edits without assistant edit capability (%o)',
    (actions) => {
      const context = createActionContext({ actions, isEditable: false })
      expect(resolveMessageMenuBarMenuActions(context).some((action) => action.id === 'edit')).toBe(false)
    }
  )

  it('hides edit actions while an assistant reply is being translated', () => {
    const context = createActionContext({
      actions: {
        editMessage: vi.fn()
      },
      isTranslating: true
    })

    expect(resolveMessageMenuBarToolbarActions(context).map((action) => action.id)).not.toContain('user-edit')
    expect(resolveMessageMenuBarMenuActions(context).map((action) => action.id)).not.toContain('edit')
  })

  it('offers regenerate for user messages when the action is available', async () => {
    const regenerateMessage = vi.fn()
    const context = createActionContext({
      message: {
        id: 'message-1',
        role: 'user',
        topicId: 'topic-1',
        parentId: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        status: 'success'
      },
      actions: { regenerateMessage },
      isAssistantMessage: false,
      isUserMessage: true
    })
    const action = resolveMessageMenuBarToolbarActions(context).find((item) => item.id === 'assistant-regenerate')

    expect(action?.availability).toMatchObject({ visible: true, enabled: true })

    await executeMessageMenuBarAction('assistant-regenerate', context)

    expect(regenerateMessage).toHaveBeenCalledWith('message-1')
  })

  it('labels a failed assistant reply as Retry and retries it in place instead of regenerating', async () => {
    const regenerateMessage = vi.fn()
    const retryFailedMessage = vi.fn()
    const context = createActionContext({
      message: {
        id: 'message-1',
        role: 'assistant',
        topicId: 'topic-1',
        parentId: 'parent-1',
        createdAt: '2026-01-01T00:00:00.000Z',
        status: 'error',
        recordedModelId: 'openai::gpt-test'
      },
      actions: { regenerateMessage, retryFailedMessage }
    })
    const action = resolveMessageMenuBarToolbarActions(context).find((item) => item.id === 'assistant-regenerate')

    expect(action?.availability).toMatchObject({ visible: true, enabled: true })
    expect(action?.label).toBe('common.retry')
    expect((action?.icon as ReactElement)?.type).toBe(RotateCcw)

    await executeMessageMenuBarAction('assistant-regenerate', context)

    expect(retryFailedMessage).toHaveBeenCalledWith('message-1')
    expect(regenerateMessage).not.toHaveBeenCalled()
  })

  it('keeps Regenerate for a successful assistant reply even when retry is available', async () => {
    const regenerateMessage = vi.fn()
    const retryFailedMessage = vi.fn()
    const context = createActionContext({
      actions: { regenerateMessage, retryFailedMessage },
      messageParts: [{ type: 'text', text: 'Answer' } as any]
    })
    const action = resolveMessageMenuBarToolbarActions(context).find((item) => item.id === 'assistant-regenerate')

    expect(action?.label).toBe('common.regenerate')
    expect((action?.icon as ReactElement)?.type).not.toBe(RotateCcw)

    await executeMessageMenuBarAction('assistant-regenerate', context)

    expect(regenerateMessage).toHaveBeenCalledWith('message-1')
    expect(retryFailedMessage).not.toHaveBeenCalled()
  })

  it('shows Retry for a failed reply with only the retry action, and falls back to Regenerate without it', async () => {
    const retryFailedMessage = vi.fn()
    const failedContext = (actions: MessageListActions) =>
      createActionContext({
        message: {
          id: 'message-1',
          role: 'assistant',
          topicId: 'topic-1',
          parentId: 'parent-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          status: 'error',
          recordedModelId: 'openai::gpt-test'
        },
        actions
      })

    const retryOnly = failedContext({ retryFailedMessage })
    const retryOnlyAction = resolveMessageMenuBarToolbarActions(retryOnly).find(
      (item) => item.id === 'assistant-regenerate'
    )
    expect(retryOnlyAction?.availability).toMatchObject({ visible: true, enabled: true })
    expect(retryOnlyAction?.label).toBe('common.retry')
    await executeMessageMenuBarAction('assistant-regenerate', retryOnly)
    expect(retryFailedMessage).toHaveBeenCalledWith('message-1')

    const regenerateMessage = vi.fn()
    const regenerateOnly = failedContext({ regenerateMessage })
    const regenerateOnlyAction = resolveMessageMenuBarToolbarActions(regenerateOnly).find(
      (item) => item.id === 'assistant-regenerate'
    )
    expect(regenerateOnlyAction?.label).toBe('common.regenerate')
    await executeMessageMenuBarAction('assistant-regenerate', regenerateOnly)
    expect(regenerateMessage).toHaveBeenCalledWith('message-1')
  })

  it('keeps ordinary Regenerate for a paused partial reply and an error reply without a persisted model', async () => {
    const regenerateMessage = vi.fn()
    const retryFailedMessage = vi.fn()
    const contextWith = (message: Record<string, unknown>) =>
      createActionContext({
        message: {
          id: 'message-1',
          role: 'assistant',
          topicId: 'topic-1',
          parentId: 'parent-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          ...message
        } as any,
        actions: { regenerateMessage, retryFailedMessage },
        messageParts: [{ type: 'text', text: 'Partial answer' } as any]
      })

    // Paused: a user-stopped partial answer must not be discarded by an in-place retry
    // after a model switch; ordinary regenerate preserves it as a sibling.
    const paused = contextWith({ status: 'paused', recordedModelId: 'openai::model-a' })
    expect(resolveMessageMenuBarToolbarActions(paused).find((item) => item.id === 'assistant-regenerate')?.label).toBe(
      'common.regenerate'
    )
    await executeMessageMenuBarAction('assistant-regenerate', paused)
    expect(regenerateMessage).toHaveBeenCalledWith('message-1')
    expect(retryFailedMessage).not.toHaveBeenCalled()

    // Error without a persisted row model (snapshot only, e.g. the model was deleted and
    // re-added): a snapshot-reconstructed id cannot retry in place, so stay on Regenerate.
    const snapshotOnly = contextWith({
      status: 'error',
      modelId: 'openai::model-a',
      model: { id: 'model-a', name: 'Model A', provider: 'openai' }
    })
    expect(
      resolveMessageMenuBarToolbarActions(snapshotOnly).find((item) => item.id === 'assistant-regenerate')?.label
    ).toBe('common.regenerate')
    await executeMessageMenuBarAction('assistant-regenerate', snapshotOnly)
    expect(retryFailedMessage).not.toHaveBeenCalled()
  })

  it('keeps ordinary Regenerate for an error reply with partial output so a model switch preserves it', async () => {
    const regenerateMessage = vi.fn()
    const retryFailedMessage = vi.fn()
    const partialParts = [
      [
        { type: 'text', text: 'Partial answer' },
        { type: 'data-error', data: { message: 'failed' } }
      ],
      [
        { type: 'dynamic-tool', toolCallId: 'tool-1', toolName: 'read', state: 'output-available', output: {} },
        { type: 'data-error', data: { message: 'failed' } }
      ]
    ] as any[]

    for (const parts of partialParts) {
      const context = createActionContext({
        message: {
          id: 'message-1',
          role: 'assistant',
          topicId: 'topic-1',
          parentId: 'parent-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          status: 'error',
          recordedModelId: 'openai::model-a'
        },
        actions: { regenerateMessage, retryFailedMessage },
        messageParts: parts
      })
      const action = resolveMessageMenuBarToolbarActions(context).find((item) => item.id === 'assistant-regenerate')

      expect(action?.label).toBe('common.regenerate')
      expect((action?.icon as ReactElement)?.type).not.toBe(RotateCcw)

      await executeMessageMenuBarAction('assistant-regenerate', context)
    }

    expect(regenerateMessage).toHaveBeenCalledTimes(2)
    expect(retryFailedMessage).not.toHaveBeenCalled()
  })

  it('exposes read aloud only for completed assistant messages with natural-language text', () => {
    const completed = createActionContext({ messageParts: [{ type: 'text', text: 'Answer' }] as any })
    const pending = createActionContext({
      message: { ...completed.message, status: 'pending' },
      messageParts: completed.messageParts
    })
    const user = createActionContext({
      message: { ...completed.message, role: 'user' },
      messageParts: completed.messageParts,
      isAssistantMessage: false,
      isUserMessage: true
    })
    const toolOnly = createActionContext({
      messageParts: [{ type: 'dynamic-tool', toolCallId: 'tool-1', toolName: 'read', state: 'output-available' }] as any
    })

    expect(resolveMessageMenuBarToolbarActions(completed).map((action) => action.id)).toContain('read-aloud')
    expect(resolveMessageMenuBarToolbarActions(pending).map((action) => action.id)).not.toContain('read-aloud')
    expect(resolveMessageMenuBarToolbarActions(user).map((action) => action.id)).not.toContain('read-aloud')
    expect(resolveMessageMenuBarToolbarActions(toolOnly).map((action) => action.id)).not.toContain('read-aloud')
  })

  it('keeps read aloud discoverable without Voice configuration and invokes the shared helper with trigger focus', async () => {
    const trigger = document.createElement('button')
    document.body.appendChild(trigger)
    trigger.focus()
    const messageParts = [{ type: 'text', text: 'Answer' }] as any
    const context = createActionContext({ messageParts })

    const action = resolveMessageMenuBarToolbarActions(context).find((item) => item.id === 'read-aloud')

    expect(action).toMatchObject({
      label: 'chat.message.read_aloud.label',
      availability: { visible: true, enabled: true }
    })
    await executeMessageMenuBarAction('read-aloud', context)
    expect(readMessageAloud).toHaveBeenCalledWith({
      messageId: 'message-1',
      parts: messageParts,
      focusOnClose: expect.any(Function)
    })

    trigger.blur()
    vi.mocked(readMessageAloud).mock.calls[0]?.[0].focusOnClose()
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
  })

  it('does not bubble mention-model picker trigger or portal clicks to the message card', () => {
    const renderRegenerateModelPicker = vi.fn(({ trigger }) => (
      <div data-testid="model-picker">
        {trigger}
        {createPortal(<button type="button">model-a</button>, document.body)}
      </div>
    ))
    const onCardClick = vi.fn()
    const context = createActionContext({
      actions: { renderRegenerateModelPicker } as unknown as MessageListActions
    })
    const action = resolveMessageMenuBarToolbarActions(context).find((item) => item.id === 'assistant-mention-model')

    expect(action).toBeTruthy()

    render(
      <div onClick={onCardClick}>
        {renderModelPickerToolbarAction({
          action: action!,
          actionContext: context,
          executeAction: vi.fn(),
          hasMenuActions: false,
          softHoverBg: false,
          hasTranslationItems: false,
          getTranslationItems: () => []
        })}
      </div>
    )

    expect(screen.getByTestId('model-picker')).toBeInTheDocument()
    const trigger = screen.getByRole('button', { name: 'message.mention.title' })

    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: 'model-a' }))

    expect(onCardClick).not.toHaveBeenCalled()
  })

  it('opens the more menu and executes its command', () => {
    const context = createActionContext()
    const action = resolveMessageMenuBarToolbarActions(context).find((item) => item.id === 'more-menu')
    const executeAction = vi.fn()
    const dispose = commandService.registerView('toolbar-fixture', executeAction, ['message.copy'])
    expect(action).toBeTruthy()
    render(
      renderMoreMenuToolbarAction({
        action: action!,
        actionContext: context,
        executeAction,
        hasMenuActions: true,
        menu: menuEntries('agent.message.footer', { viewId: 'toolbar-fixture', messageId: context.message.id }, () => [
          {
            id: 'copy',
            commandId: 'message.copy',
            label: 'Copy',
            icon: null,
            danger: false,
            availability: { visible: true, enabled: true },
            children: []
          }
        ]),
        softHoverBg: false,
        hasTranslationItems: false,
        getTranslationItems: () => []
      })
    )

    // Click to open the more menu
    fireEvent.click(screen.getByRole('button', { name: 'chat.message.more' }))

    expect(screen.getByRole('menu')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))

    dispose()
    expect(executeAction).toHaveBeenCalledWith(
      'message.copy',
      { viewId: 'toolbar-fixture', messageId: context.message.id },
      'copy'
    )
  })

  it('opens the translation menu and selects a language', () => {
    const context = createActionContext({
      actions: {
        translateMessage: vi.fn()
      } as unknown as MessageListActions,
      translateLanguages: [{ langCode: 'fr', label: 'French' } as any]
    })
    const action = resolveMessageMenuBarToolbarActions(context).find((item) => item.id === 'translate')
    const onSelect = vi.fn()

    expect(action).toBeTruthy()

    render(
      renderTranslateToolbarAction({
        action: action!,
        actionContext: context,
        executeAction: vi.fn(),
        hasMenuActions: false,
        softHoverBg: false,
        hasTranslationItems: true,
        getTranslationItems: () => [{ key: 'fr', label: 'French', onSelect }]
      })
    )

    // Click to open the translate menu by its accessible name
    fireEvent.click(screen.getByRole('button', { name: 'chat.translate' }))

    expect(screen.getByRole('menu')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'French' }))

    expect(onSelect).toHaveBeenCalled()
  })

  it('keeps translate available and requests languages when its menu first opens', () => {
    const requestTranslationLanguages = vi.fn()
    const context = createActionContext({
      actions: {
        requestTranslationLanguages,
        translateMessage: vi.fn()
      }
    })
    const action = resolveMessageMenuBarToolbarActions(context).find((item) => item.id === 'translate')
    const translationItems = resolveMessageMenuBarTranslationItems(context)

    expect(action).toBeTruthy()
    expect(translationItems).toEqual([
      expect.objectContaining({ key: 'translate-loading', label: 'common.loading', enabled: false })
    ])

    render(
      renderTranslateToolbarAction({
        action: action!,
        actionContext: context,
        executeAction: vi.fn(),
        hasMenuActions: false,
        softHoverBg: false,
        hasTranslationItems: true,
        getTranslationItems: () => translationItems
      })
    )

    expect(requestTranslationLanguages).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'chat.translate' }))

    expect(requestTranslationLanguages).toHaveBeenCalledOnce()
    expect(screen.getByRole('menu')).toHaveTextContent('common.loading')
  })

  it('offers an actionable retry item when the language load failed, then recovers', async () => {
    const retryTranslationLanguages = vi.fn()
    const failedContext = createActionContext({
      translationLanguagesStatus: 'error',
      actions: {
        requestTranslationLanguages: vi.fn(),
        retryTranslationLanguages,
        translateMessage: vi.fn()
      }
    })

    const failedItems = resolveMessageMenuBarTranslationItems(failedContext)
    expect(failedItems).toEqual([expect.objectContaining({ key: 'translate-retry', label: 'common.retry' })])

    const retryItem = failedItems[0]
    expect('onSelect' in retryItem).toBe(true)
    if ('onSelect' in retryItem) {
      await retryItem.onSelect()
    }
    expect(retryTranslationLanguages).toHaveBeenCalledOnce()

    const recoveredItems = resolveMessageMenuBarTranslationItems(
      createActionContext({
        translationLanguagesStatus: 'ready',
        translateLanguages: [{ langCode: 'en', emoji: '🇺🇸', label: 'English' } as any],
        actions: {
          requestTranslationLanguages: vi.fn(),
          retryTranslationLanguages,
          translateMessage: vi.fn()
        }
      })
    )
    expect(recoveredItems.map((item) => item.key)).toEqual(['en'])
  })

  it('copies the selected assistant path from beside the new branch action', async () => {
    const copyBranchToNewTopic = vi.fn()
    const notifySuccess = vi.fn()
    const context = createActionContext({
      actions: {
        copyBranchToNewTopic,
        notifySuccess,
        startMessageBranch: vi.fn()
      }
    })

    await executeMessageMenuBarAction('copy-to-new-topic', context)

    expect(copyBranchToNewTopic).toHaveBeenCalledWith('message-1')
  })

  it('disables streaming-unsafe toolbar actions while keeping copy enabled', () => {
    const toolbarActions = resolveMessageMenuBarToolbarActions(
      createActionContext({
        actions: {
          deleteMessage: vi.fn(),
          regenerateMessage: vi.fn()
        },
        isProcessing: true
      })
    )

    expect(toolbarActions.find((action) => action.id === 'copy')?.availability.enabled).toBe(true)
    expect(toolbarActions.find((action) => action.id === 'assistant-regenerate')?.availability.enabled).toBe(false)
    expect(toolbarActions.find((action) => action.id === 'delete')?.availability).toMatchObject({
      enabled: false,
      reason: 'message.delete.generating_unavailable'
    })
  })

  it('resolves translation language items through the injected translate action', async () => {
    const translateMessage = vi.fn()
    const language = { langCode: 'fr', label: 'French' } as any
    const translationItems = resolveMessageMenuBarTranslationItems(
      createActionContext({
        actions: { translateMessage },
        translateLanguages: [language],
        getTranslationLanguageLabel: () => 'French'
      })
    )

    expect(translationItems).toHaveLength(1)
    expect(translationItems[0]).toMatchObject({ key: 'fr', label: 'French' })

    const item = translationItems[0]
    if (!item || 'type' in item) {
      throw new Error('Expected a translation action item')
    }

    await item.onSelect()

    expect(translateMessage).toHaveBeenCalledWith('message-1', language, 'hello')
  })

  it('keeps copy-translation item available without translate capability', () => {
    const translationItems = resolveMessageMenuBarTranslationItems(
      createActionContext({
        hasTranslationBlocks: true,
        messageParts: [{ type: 'data-translation', data: { content: 'translated text' } }] as any
      })
    )

    expect(translationItems.map((item) => item.key)).toEqual(['translate-copy'])
  })

  it('adds a close-translation item that removes the translation and notifies', async () => {
    const removeMessageTranslation = vi.fn()
    const notifySuccess = vi.fn()
    const translationItems = resolveMessageMenuBarTranslationItems(
      createActionContext({
        hasTranslationBlocks: true,
        messageParts: [{ type: 'data-translation', data: { content: 'translated text' } }] as any,
        actions: { copyText: vi.fn(), removeMessageTranslation, notifySuccess }
      })
    )

    const closeItem = translationItems.find((item) => item.key === 'translate-close')
    if (!closeItem || 'type' in closeItem) {
      throw new Error('Expected a translate-close action item')
    }

    await closeItem.onSelect()

    expect(removeMessageTranslation).toHaveBeenCalledWith('message-1')
  })

  it('enables the translate toolbar action as abort while translation is running', () => {
    const toolbarActions = resolveMessageMenuBarToolbarActions(
      createActionContext({
        actions: { abortMessageTranslation: vi.fn() },
        isTranslating: true
      })
    )

    expect(toolbarActions.find((action) => action.id === 'translate')?.availability.enabled).toBe(true)
  })

  it('routes copy through the injected clipboard action', async () => {
    const copyText = vi.fn()
    const setCopied = vi.fn()
    const context = createActionContext({
      actions: { copyText },
      messageParts: [{ type: 'text', text: 'hello' }],
      setCopied
    })

    await executeMessageMenuBarAction('copy', context)

    expect(copyText).toHaveBeenCalledWith('hello', { successMessage: 'message.copied' })
    expect(setCopied).toHaveBeenCalledWith(true)
  })

  it('copies task titles and badge values without host actions', async () => {
    const copyText = vi.fn()
    const context = createActionContext({
      actions: { copyText },
      messageParts: [{ type: 'tool-render_ui', toolCallId: 'ui', state: 'output-available', input: tasks, output: {} }]
    })
    await executeMessageMenuBarAction('copy', context)
    expect(copyText.mock.calls[0][0]).toMatch(/Build[\s\S]*Failed[\s\S]*Test[\s\S]*Passed/)
    expect(copyText.mock.calls[0][0]).not.toContain('open-build')
  })

  it.each([false, true])('copies Inline UI metrics with optional reply text (%s)', async (withText) => {
    const copyText = vi.fn()
    const context = createActionContext({
      actions: { copyText },
      messageParts: [
        {
          type: 'tool-render_ui',
          toolCallId: 'render-1',
          state: 'output-available',
          input: {
            elements: [
              { id: 'card', type: 'Card', props: { title: 'Quarterly report' }, children: ['revenue', 'progress'] },
              { id: 'revenue', type: 'Metric', props: { label: 'Revenue', value: '$1234' } },
              { id: 'progress', type: 'Progress', props: { label: 'Complete', value: 65 } }
            ]
          },
          output: {}
        },
        ...(withText ? [{ type: 'text' as const, text: 'Mock complete.' }] : [])
      ]
    })

    await executeMessageMenuBarAction('copy', context)

    const dashboard = 'Quarterly report\nRevenue: $1234\nComplete: 65%'
    expect(copyText).toHaveBeenCalledWith(withText ? dashboard + '\n\nMock complete.' : dashboard, {
      successMessage: 'message.copied'
    })
  })

  it.each([false, true])('does not report an empty Inline UI reply as copied (rich clipboard: %s)', async (rich) => {
    const copyText = vi.fn()
    const copyRichContent = vi.fn()
    const setCopied = vi.fn()
    const context = createActionContext({
      actions: { copyText, ...(rich ? { copyRichContent } : {}) },
      setCopied,
      messageParts: [
        {
          type: 'tool-render_ui',
          toolCallId: 'render-1',
          state: 'output-available',
          input: {
            elements: [{ id: 'button', type: 'Button', props: { label: 'Continue', message: 'Continue the task' } }]
          },
          output: {}
        }
      ]
    })

    await executeMessageMenuBarAction('copy', context)

    expect(copyText).not.toHaveBeenCalled()
    expect(copyRichContent).not.toHaveBeenCalled()
    expect(setCopied).not.toHaveBeenCalled()
  })

  it('saves the original main text through the local file action', async () => {
    const saveTextFile = vi.fn()
    const context = createActionContext({
      actions: { saveTextFile }
    })

    await executeMessageMenuBarAction('save.file', context)

    expect(saveTextFile).toHaveBeenCalledWith(expect.stringMatching(/\.md$/), 'hello')
  })

  it('keeps copy-as-image source ownership through a queued capture', async () => {
    const currentElement = document.createElement('div')
    const imageBlob = new Blob(['image'], { type: 'image/png' })
    const copyImage = vi.fn()
    const releaseLease = vi.fn()
    const acquireLease = vi.fn(() => releaseLease)
    const captureRef = {
      get current() {
        return currentElement
      }
    }
    const captureScrollableAsBlobMock = vi.mocked(exportService.captureScrollableAsBlob)
    captureScrollableAsBlobMock.mockImplementation(async (ref, callback) => {
      expect(ref.current).toBe(currentElement)
      callback(imageBlob)
    })

    const context = createActionContext({
      actions: { copyImage },
      messageContainerRef: captureRef,
      acquireMessageCaptureLease: acquireLease,
      menuConfig: {
        ...defaultMessageMenuConfig,
        exportMenuOptions: { ...defaultMessageMenuConfig.exportMenuOptions, image: true }
      }
    })

    await expect(executeMessageMenuBarAction('export.copy-image', context)).resolves.toBe(true)

    expect(acquireLease).toHaveBeenCalledWith(context.message.id)
    expect(copyImage).toHaveBeenCalledWith(imageBlob)
    expect(releaseLease).toHaveBeenCalledTimes(1)
  })

  it('reports a queued copy-as-image failure when a topic switch removes its source', async () => {
    const currentElement = document.createElement('div')
    let renderedElement: HTMLElement | null = currentElement
    const copyImage = vi.fn()
    const notifyError = vi.fn()
    const releaseLease = vi.fn()
    const acquireLease = vi.fn(() => releaseLease)
    const getRenderedMessageElement = vi.fn(() => renderedElement)
    let captureQueued!: () => void
    let startQueuedCapture!: () => void
    const captureQueuedPromise = new Promise<void>((resolve) => {
      captureQueued = resolve
    })
    const startQueuedCapturePromise = new Promise<void>((resolve) => {
      startQueuedCapture = resolve
    })
    const captureScrollableAsBlobMock = vi.mocked(exportService.captureScrollableAsBlob)
    captureScrollableAsBlobMock.mockImplementation(async (ref) => {
      captureQueued()
      await startQueuedCapturePromise
      ref.current
    })

    const context = createActionContext({
      actions: { copyImage, notifyError },
      acquireMessageCaptureLease: acquireLease,
      getRenderedMessageElement,
      menuConfig: {
        ...defaultMessageMenuConfig,
        exportMenuOptions: { ...defaultMessageMenuConfig.exportMenuOptions, image: true }
      }
    })

    const actionPromise = executeMessageMenuBarAction('export.copy-image', context)
    await captureQueuedPromise

    renderedElement = null
    startQueuedCapture()

    await expect(actionPromise).resolves.toBe(false)

    expect(getRenderedMessageElement).toHaveBeenCalledWith(context.message.id)
    expect(copyImage).not.toHaveBeenCalled()
    expect(notifyError).toHaveBeenCalledWith(expect.stringContaining('Message is no longer available'))
    expect(releaseLease).toHaveBeenCalledTimes(1)
  })

  it('keeps save-as-image source ownership through capture failure cleanup', async () => {
    const releaseLease = vi.fn()
    const acquireLease = vi.fn(() => releaseLease)
    const notifyError = vi.fn()
    const captureScrollableAsDataUrlMock = vi.mocked(exportService.captureScrollableAsDataUrl)
    captureScrollableAsDataUrlMock.mockRejectedValue(new Error('capture failed'))

    const context = createActionContext({
      actions: { notifyError, saveImage: vi.fn() },
      acquireMessageCaptureLease: acquireLease,
      menuConfig: {
        ...defaultMessageMenuConfig,
        exportMenuOptions: { ...defaultMessageMenuConfig.exportMenuOptions, image: true }
      }
    })

    await expect(executeMessageMenuBarAction('export.image', context)).resolves.toBe(false)

    expect(acquireLease).toHaveBeenCalledWith(context.message.id)
    expect(releaseLease).toHaveBeenCalledTimes(1)
    expect(getMessageTitle).not.toHaveBeenCalled()
  })

  it('sanitizes the message-derived title before handing it to the save dialog', async () => {
    const saveImage = vi.fn(async () => true)
    const releaseLease = vi.fn()
    const acquireLease = vi.fn(() => releaseLease)
    vi.mocked(exportService.captureScrollableAsDataUrl).mockResolvedValue('data:image/png;base64,AAAA')
    vi.mocked(getMessageTitle).mockResolvedValue('**bold** start: a/b?')

    const context = createActionContext({
      actions: { saveImage },
      acquireMessageCaptureLease: acquireLease,
      menuConfig: {
        ...defaultMessageMenuConfig,
        exportMenuOptions: { ...defaultMessageMenuConfig.exportMenuOptions, image: true }
      }
    })

    await expect(executeMessageMenuBarAction('export.image', context)).resolves.toBe(true)

    expect(saveImage).toHaveBeenCalledWith('__bold__ start_ a_b_', 'data:image/png;base64,AAAA')
    expect(releaseLease).toHaveBeenCalledTimes(1)
  })

  it('copies user composer tokens through rich clipboard when available', async () => {
    const copyText = vi.fn()
    const copyRichContent = vi.fn()
    const setCopied = vi.fn()
    const context = createActionContext({
      actions: { copyText, copyRichContent } as unknown as MessageListActions,
      message: {
        id: 'message-1',
        role: 'user',
        topicId: 'topic-1',
        parentId: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        status: 'success'
      },
      messageParts: [
        {
          type: 'text',
          text: ' Use the pdf skill. hello  \nworld',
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
                    textOffset: 1,
                    promptText: 'Use the pdf skill.'
                  }
                ]
              }
            }
          }
        }
      ] as any,
      isAssistantMessage: false,
      isUserMessage: true,
      setCopied
    })

    await executeMessageMenuBarAction('copy', context)

    expect(copyText).not.toHaveBeenCalled()
    expect(copyRichContent).toHaveBeenCalledWith(
      expect.objectContaining({
        plainText: '/pdf/ hello\nworld',
        customFormats: expect.objectContaining({
          [COMPOSER_CLIPBOARD_FRAGMENT_MIME]: expect.stringContaining('"kind":"skill"')
        })
      }),
      { successMessage: 'message.copied' }
    )
    expect(setCopied).toHaveBeenCalledWith(true)
  })

  it('reports command failures without marking copy as complete', async () => {
    const copyText = vi.fn().mockRejectedValue(new Error('clipboard denied'))
    const notifyError = vi.fn()
    const setCopied = vi.fn()
    const context = createActionContext({
      actions: { copyText, notifyError },
      setCopied
    })

    await expect(executeMessageMenuBarAction('copy', context)).resolves.toBe(false)

    expect(notifyError).toHaveBeenCalledWith(expect.stringContaining('clipboard denied'))
    expect(setCopied).not.toHaveBeenCalled()
  })

  it('excludes commentary parts when copying an assistant reply that has a final answer', async () => {
    const copyText = vi.fn()
    const setCopied = vi.fn()
    const context = createActionContext({
      actions: { copyText },
      messageParts: [
        { type: 'text', text: 'Checking files first.', providerMetadata: { codex: { phase: 'commentary' } } },
        { type: 'text', text: 'Final answer.', providerMetadata: { codex: { phase: 'final_answer' } } }
      ] as any,
      setCopied
    })

    await executeMessageMenuBarAction('copy', context)
    expect(copyText).toHaveBeenCalledWith('Final answer.', { successMessage: 'message.copied' })
    expect(setCopied).toHaveBeenCalledWith(true)

    copyText.mockClear()
    const commentaryOnly = createActionContext({
      actions: { copyText },
      messageParts: [
        { type: 'text', text: 'Only commentary.', providerMetadata: { codex: { phase: 'commentary' } } }
      ] as any,
      setCopied
    })
    await executeMessageMenuBarAction('copy', commentaryOnly)
    expect(copyText).toHaveBeenCalledWith('Only commentary.', { successMessage: 'message.copied' })
  })

  describe('Work mode live projection export', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

    async function setupWorkModeProjection() {
      const ipc = projectionIpc()
      const target = { kind: 'topic', topicId: 'agent_session_session-1' } as const
      const release = messageProjectionService.subscribe(target, () => {})
      const attachment = ipc.attachments[0]
      attachment.resolve({
        kind: 'topic',
        topicId: target.topicId,
        revision: 0,
        executions: [],
        messages: [{ id: 'message-1', role: 'assistant', parts: [], partIds: [] }]
      })
      await flush()

      ipc.emit(attachment.subscriptionId, {
        kind: 'topic',
        type: 'parts',
        revision: 1,
        patches: [
          { type: 'part-open', messageId: 'message-1', partId: 'reason-1', kind: 'reasoning', pos: 1 },
          { type: 'part-append', partId: 'reason-1', text: 'Work mode thought' },
          { type: 'part-finish', partId: 'reason-1' },
          { type: 'part-open', messageId: 'message-1', partId: 'text-1', kind: 'text', pos: 2 },
          { type: 'part-append', partId: 'text-1', text: 'Work mode answer' },
          { type: 'part-finish', partId: 'text-1' }
        ]
      })

      const shellParts = messageProjectionService.getSnapshot(target).view!.messages[0].parts
      return { shellParts, release }
    }

    it('resolves live reasoning and text parts when exporting Work mode messages to Markdown', async () => {
      const { shellParts, release } = await setupWorkModeProjection()
      try {
        expect(shellParts).toEqual([])
        const exportMessageAsMarkdown = vi.fn()
        const saveTextFile = vi.fn()
        const context = createActionContext({
          actions: { exportMessageAsMarkdown, saveTextFile },
          menuConfig: {
            ...defaultMessageMenuConfig,
            exportMenuOptions: {
              ...defaultMessageMenuConfig.exportMenuOptions,
              markdown: true,
              markdown_reason: true
            }
          },
          messageParts: shellParts,
          messageForExport: {
            id: 'message-1',
            role: 'assistant',
            assistantId: 'assistant-1',
            topicId: 'agent_session_session-1',
            createdAt: '2026-01-01T00:00:00.000Z',
            status: 'success',
            parts: shellParts
          },
          mainTextContent: ''
        })

        const expectedParts = [
          { type: 'reasoning', text: 'Work mode thought', state: 'done' },
          { type: 'text', text: 'Work mode answer', state: 'done' }
        ]

        await executeMessageMenuBarAction('export.markdown-reason', context)
        expect(exportMessageAsMarkdown).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ id: 'message-1', parts: expectedParts }),
          true
        )

        await executeMessageMenuBarAction('export.markdown', context)
        expect(exportMessageAsMarkdown).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({ id: 'message-1', parts: expectedParts })
        )
        expect(exportMessageAsMarkdown.mock.calls[1]?.[1]).toBeUndefined()

        await executeMessageMenuBarAction('save.file', context)
        expect(saveTextFile).toHaveBeenCalledWith(expect.stringMatching(/\.md$/), 'Work mode answer')

        const readAloud = resolveMessageMenuBarToolbarActions(context).find((action) => action.id === 'read-aloud')
        expect(readAloud?.availability).toEqual({ visible: true, enabled: true })
      } finally {
        release()
      }
    })

    it('keeps Chat mode snapshot parts intact for both Markdown export options', async () => {
      const exportMessageAsMarkdown = vi.fn()
      const chatParts = [
        { type: 'reasoning' as const, text: 'Chat mode thought', state: 'done' as const },
        { type: 'text' as const, text: 'Chat mode answer', state: 'done' as const }
      ]
      const context = createActionContext({
        actions: { exportMessageAsMarkdown },
        menuConfig: {
          ...defaultMessageMenuConfig,
          exportMenuOptions: {
            ...defaultMessageMenuConfig.exportMenuOptions,
            markdown: true,
            markdown_reason: true
          }
        },
        messageParts: chatParts,
        messageForExport: {
          id: 'message-1',
          role: 'assistant',
          assistantId: 'assistant-1',
          topicId: 'topic-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          status: 'success',
          parts: chatParts
        },
        mainTextContent: 'Chat mode answer'
      })

      await executeMessageMenuBarAction('export.markdown-reason', context)
      expect(exportMessageAsMarkdown).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ id: 'message-1', parts: chatParts }),
        true
      )

      await executeMessageMenuBarAction('export.markdown', context)
      expect(exportMessageAsMarkdown).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ id: 'message-1', parts: chatParts })
      )
      expect(exportMessageAsMarkdown.mock.calls[1]?.[1]).toBeUndefined()
    })
  })
})
