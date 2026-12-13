import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { ResourceList } from '@renderer/components/chat/resourceList/base'
import { SessionHoverPreviewGroup } from '@renderer/components/chat/resourceList/SessionHoverPreview'
import * as topicStreamStatus from '@renderer/hooks/useTopicStreamStatus'
import { AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY } from '@shared/ai/agentSessionBackgroundTasks'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import SessionItem, { type SessionItemMenuActions } from '../SessionItem'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('@renderer/components/chat/actions/ResourceListActionContextMenu', () => ({
  ResourceListActionContextMenu: ({
    children,
    getActions,
    onAction
  }: {
    children: ReactNode
    getActions: () => Array<{
      id: string
      label: string
      shortcut?: string
      availability: { enabled: boolean; visible: boolean }
      children?: Array<{
        id: string
        label: string
        shortcut?: string
        availability: { enabled: boolean; visible: boolean }
      }>
    }>
    onAction: (action: { id: string }) => void | Promise<void>
  }) => {
    const renderActions = (actions: ReturnType<typeof getActions>): ReactNode =>
      actions
        .filter((action) => action.availability.visible)
        .flatMap((action) => [
          <button
            key={action.id}
            type="button"
            role="menuitem"
            disabled={!action.availability.enabled}
            onClick={() => void onAction(action)}>
            {action.label}
            {action.shortcut ? <span>{action.shortcut}</span> : null}
          </button>,
          ...(action.children ? [renderActions(action.children)] : [])
        ])

    return (
      <>
        {children}
        {renderActions(getActions())}
      </>
    )
  }
}))

vi.mock('@renderer/components/chat/panes/Shell', () => ({
  useOptionalRightPanelActions: () => undefined,
  useOptionalRightPanelState: () => undefined
}))

vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: () => ({
    status: undefined,
    activeExecutions: [],
    awaitingApprovalAnchors: [],
    isFulfilled: false,
    isPending: false,
    markSeen: vi.fn()
  })
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        'common.cancel': 'Cancel',
        'common.archive': 'Archive',
        'recycle_bin.move.confirm_action': 'Move to Recycle Bin',
        'recycle_bin.move.confirm_title': 'Move to Recycle Bin?'
      })[key] ?? key
  })
}))

const session: AgentSessionEntity = {
  id: 'session-a',
  agentId: 'agent-a',
  name: 'Session A',
  isNameManuallyEdited: true,
  workspaceId: 'workspace-a',
  workspace: {
    id: 'workspace-a',
    name: 'Workspace A',
    path: '/workspace-a',
    type: 'user',
    orderKey: 'a',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  },
  orderKey: 'a',
  lastActivityAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const sessionMenuActions = Object.fromEntries(
  [
    'onAutoRename',
    'onCopyId',
    'onCopyImage',
    'onCopyMarkdown',
    'onCopyPlainText',
    'onCopyTitle',
    'onCopyWorkspacePath',
    'onExportImage',
    'onExportJoplin',
    'onExportMarkdown',
    'onExportMarkdownReason',
    'onExportNotion',
    'onExportObsidian',
    'onExportSiyuan',
    'onExportWord',
    'onExportYuque',
    'onSaveToKnowledge',
    'onSaveToNotes'
  ].map((name) => [name, vi.fn()])
) as unknown as SessionItemMenuActions
sessionMenuActions.exportMenuOptions = {
  docx: false,
  image: false,
  joplin: false,
  markdown: false,
  markdown_reason: false,
  notion: false,
  obsidian: false,
  plain_text: false,
  siyuan: false,
  yuque: false
}

describe('SessionItem', () => {
  afterEach(() => MockUseCacheUtils.resetMocks())

  it.each([false, true])(
    'shows the running status after the reply settles only while background tasks run (%s)',
    (running) => {
      if (running)
        MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY(session.id), [
          { id: 'task-a', type: 'local_agent', description: 'Review the parser' }
        ])
      const Provider = ResourceList.Provider<AgentSessionEntity>
      render(
        <Provider items={[session]} selectedId={session.id}>
          <SessionHoverPreviewGroup>
            <SessionItem
              session={session}
              sessionMenuActions={sessionMenuActions}
              onDelete={vi.fn()}
              onOpenRenameDialog={vi.fn()}
              onPress={vi.fn()}
            />
          </SessionHoverPreviewGroup>
        </Provider>
      )

      expect(screen.queryByRole('img', { name: 'message.tools.status.running' }) !== null).toBe(running)
    }
  )

  it('shows the number shortcut in place of the stream status until the hint clears', () => {
    using statusSpy = vi.spyOn(topicStreamStatus, 'useTopicStreamStatus')
    statusSpy.mockReturnValue({
      status: 'error',
      activeExecutions: [],
      awaitingApprovalAnchors: [],
      isFulfilled: false,
      isPending: false,
      lastCompletedAt: null,
      markSeen: vi.fn()
    })
    const Provider = ResourceList.Provider<AgentSessionEntity>
    const row = (shortcutHint?: string) => (
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={sessionMenuActions}
            shortcutHint={shortcutHint}
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    const { rerender } = render(row())
    expect(screen.getByRole('img', { name: 'message.tools.status.error' })).toBeInTheDocument()

    rerender(row('⌘3'))
    expect(screen.getByText('⌘3')).toBeInTheDocument()
    expect(screen.queryByRole('img', { name: 'message.tools.status.error' })).not.toBeInTheDocument()

    rerender(row())
    expect(screen.getByRole('img', { name: 'message.tools.status.error' })).toBeInTheDocument()
  })

  it.each([false, true])('archives through the hover action without permanent deletion (pinned=%s)', async (pinned) => {
    const user = userEvent.setup()
    const onDelete = vi.fn()
    const Provider = ResourceList.Provider<AgentSessionEntity>

    render(
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            pinned={pinned}
            session={session}
            sessionMenuActions={sessionMenuActions}
            onDelete={onDelete}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    await user.click(screen.getByRole('button', { name: 'Archive' }))

    expect(onDelete).toHaveBeenCalledWith('session-a')
    expect(screen.queryByRole('menuitem', { name: /common.delete_permanently/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('offers permanent delete with the supplied shortcut and leaves archive untouched', async () => {
    const user = userEvent.setup()
    const onDelete = vi.fn()
    const onDeletePermanently = vi.fn()
    const Provider = ResourceList.Provider<AgentSessionEntity>

    render(
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={sessionMenuActions}
            onDelete={onDelete}
            onDeletePermanently={onDeletePermanently}
            permanentDeleteShortcut="Ctrl+Backspace"
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    const permanentDelete = screen.getByRole('menuitem', { name: /common.delete_permanently/ })
    expect(permanentDelete).toHaveTextContent('Ctrl+Backspace')
    expect(permanentDelete).toBeEnabled()

    await user.click(permanentDelete)

    expect(onDeletePermanently).toHaveBeenCalledOnce()
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('hides permanent delete on a pinned row and refuses it while a delete is in flight', async () => {
    const user = userEvent.setup()
    const onDelete = vi.fn()
    const onDeletePermanently = vi.fn()
    const Provider = ResourceList.Provider<AgentSessionEntity>

    const { rerender } = render(
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={sessionMenuActions}
            pinned
            onDelete={onDelete}
            onDeletePermanently={onDeletePermanently}
            permanentDeleteShortcut="Ctrl+Backspace"
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    expect(screen.queryByRole('menuitem', { name: /common.delete_permanently/ })).not.toBeInTheDocument()
    expect(onDeletePermanently).not.toHaveBeenCalled()

    rerender(
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={sessionMenuActions}
            isDeleting
            onDelete={onDelete}
            onDeletePermanently={onDeletePermanently}
            permanentDeleteShortcut="Ctrl+Backspace"
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    const permanentDelete = screen.getByRole('menuitem', { name: /common.delete_permanently/ })
    expect(permanentDelete).toBeDisabled()
    await user.click(permanentDelete)
    expect(onDeletePermanently).not.toHaveBeenCalled()
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('exposes metadata copy actions for user workspaces and hides workspace path for system workspaces', async () => {
    const user = userEvent.setup()
    const onCopyTitle = vi.fn()
    const onCopyId = vi.fn()
    const onCopyWorkspacePath = vi.fn()
    const menuActions: SessionItemMenuActions = {
      ...sessionMenuActions,
      onCopyId,
      onCopyTitle,
      onCopyWorkspacePath
    }
    const systemSession: AgentSessionEntity = {
      ...session,
      id: 'session-system',
      workspace: {
        ...session.workspace,
        type: 'system',
        path: '/internal/system-workspace'
      }
    }
    const Provider = ResourceList.Provider<AgentSessionEntity>

    const { rerender } = render(
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={menuActions}
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    await user.click(screen.getByRole('menuitem', { name: 'agent.session.copy.title' }))
    await user.click(screen.getByRole('menuitem', { name: 'agent.session.copy.id' }))
    await user.click(screen.getByRole('menuitem', { name: 'agent.session.copy.workspace_path' }))

    expect(onCopyTitle).toHaveBeenCalledWith(session)
    expect(onCopyId).toHaveBeenCalledWith(session)
    expect(onCopyWorkspacePath).toHaveBeenCalledWith(session)

    rerender(
      <Provider items={[systemSession]} selectedId={systemSession.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={systemSession}
            sessionMenuActions={menuActions}
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    expect(screen.getByRole('menuitem', { name: 'agent.session.copy.title' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'agent.session.copy.id' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'agent.session.copy.workspace_path' })).not.toBeInTheDocument()
  })

  function renderSessionRow(active: boolean, { withOpenInNewTab = true } = {}) {
    const onOpenInNewTab = vi.fn()
    const onPress = vi.fn()
    const Provider = ResourceList.Provider<AgentSessionEntity>

    render(
      <Provider items={[session]} selectedId={active ? session.id : null}>
        <SessionHoverPreviewGroup>
          <SessionItem
            active={active}
            session={session}
            sessionMenuActions={sessionMenuActions}
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onOpenInNewTab={withOpenInNewTab ? onOpenInNewTab : undefined}
            onPress={onPress}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    return { row: screen.getByRole('option'), onOpenInNewTab, onPress }
  }

  function dispatchMouseEvent(target: HTMLElement, type: 'mousedown' | 'mouseup' | 'auxclick', button: number) {
    const event = new MouseEvent(type, { button, bubbles: true, cancelable: true })
    fireEvent(target, event)
    return event
  }

  it('cancels middle-button press and release on an inactive row and opens the session once on auxclick', () => {
    const { row, onOpenInNewTab, onPress } = renderSessionRow(false)

    expect(dispatchMouseEvent(row, 'mousedown', 1).defaultPrevented).toBe(true)
    expect(onOpenInNewTab).not.toHaveBeenCalled()
    expect(onPress).not.toHaveBeenCalled()

    expect(dispatchMouseEvent(row, 'mouseup', 1).defaultPrevented).toBe(true)
    expect(onOpenInNewTab).not.toHaveBeenCalled()
    expect(onPress).not.toHaveBeenCalled()

    expect(dispatchMouseEvent(row, 'auxclick', 1).defaultPrevented).toBe(true)
    expect(onOpenInNewTab).toHaveBeenCalledExactlyOnceWith(session)
    expect(onPress).not.toHaveBeenCalled()
  })

  it('leaves non-middle mouse events uncancelled without opening the session', () => {
    const { row, onOpenInNewTab, onPress } = renderSessionRow(false)

    for (const button of [0, 2]) {
      expect(dispatchMouseEvent(row, 'mousedown', button).defaultPrevented).toBe(false)
      expect(dispatchMouseEvent(row, 'mouseup', button).defaultPrevented).toBe(false)
    }
    expect(dispatchMouseEvent(row, 'auxclick', 2).defaultPrevented).toBe(false)
    expect(onOpenInNewTab).not.toHaveBeenCalled()
    expect(onPress).not.toHaveBeenCalled()
  })

  it('cancels only middle-button release on the active row without opening another tab', () => {
    const { row, onOpenInNewTab, onPress } = renderSessionRow(true)

    expect(dispatchMouseEvent(row, 'mousedown', 1).defaultPrevented).toBe(false)
    expect(dispatchMouseEvent(row, 'mouseup', 1).defaultPrevented).toBe(true)
    expect(dispatchMouseEvent(row, 'auxclick', 1).defaultPrevented).toBe(false)
    expect(onOpenInNewTab).not.toHaveBeenCalled()
    expect(onPress).not.toHaveBeenCalled()
  })

  it('cancels only middle-button release on an inactive row without a new-tab callback', () => {
    const { row, onPress } = renderSessionRow(false, { withOpenInNewTab: false })

    expect(dispatchMouseEvent(row, 'mousedown', 1).defaultPrevented).toBe(false)
    expect(dispatchMouseEvent(row, 'mouseup', 1).defaultPrevented).toBe(true)
    expect(dispatchMouseEvent(row, 'auxclick', 1).defaultPrevented).toBe(false)
    expect(onPress).not.toHaveBeenCalled()
  })

  it('leaves middle-button events in the inline rename field uncancelled without opening a tab', async () => {
    const user = userEvent.setup()
    const { onOpenInNewTab } = renderSessionRow(false)

    await user.dblClick(screen.getByText(session.name))
    const textbox = screen.getByRole('textbox', { name: 'agent.session.edit.title' })

    expect(dispatchMouseEvent(textbox, 'mousedown', 1).defaultPrevented).toBe(false)
    expect(dispatchMouseEvent(textbox, 'mouseup', 1).defaultPrevented).toBe(false)
    expect(dispatchMouseEvent(textbox, 'auxclick', 1).defaultPrevented).toBe(false)
    expect(onOpenInNewTab).not.toHaveBeenCalled()
    expect(textbox).toBeInTheDocument()
  })
})
