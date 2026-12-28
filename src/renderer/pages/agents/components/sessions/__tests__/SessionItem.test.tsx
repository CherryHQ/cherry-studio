import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import type { menuEntries } from '@renderer/components/chat/actions/bindMenu'
import type * as RowMenus from '@renderer/components/chat/actions/ResourceListActionContextMenu'
import { ResourceList } from '@renderer/components/chat/resourceList/base'
import { SessionHoverPreviewGroup } from '@renderer/components/chat/resourceList/SessionHoverPreview'
import * as sessionHooks from '@renderer/hooks/agent/useSession'
import * as topicStreamStatus from '@renderer/hooks/useTopicStreamStatus'
import { commandService, menuRegistryService } from '@renderer/services/command'
import { AGENT_SESSION_READINESS_CACHE_KEY } from '@shared/ai/agentSessionReadiness'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import SessionItem, { type SessionItemMenuActions } from '../SessionItem'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('@renderer/components/chat/actions/ResourceListActionContextMenu', async (importOriginal) => ({
  ...(await importOriginal<typeof RowMenus>()),
  ResourceListActionContextMenu: ({
    children,
    binding: { target, contributions, location }
  }: {
    children: ReactNode
    binding: ReturnType<typeof menuEntries>
  }) => {
    const { items } = menuRegistryService.resolve(location, target, {}, contributions)
    const renderActions = (actions: typeof items): ReactNode =>
      actions.map((action) => {
        if (action.type === 'submenu') return renderActions(action.children)
        if (action.type !== 'command') return null
        return (
          <button
            key={action.command}
            type="button"
            role="menuitem"
            disabled={!action.enabled}
            onClick={() => void commandService.execute(action.command, target, action.args)}>
            {action.label}
            {action.shortcutLabel ? <span>{action.shortcutLabel}</span> : null}
          </button>
        )
      })
    return (
      <>
        {children}
        {renderActions(items)}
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
    i18n: { language: 'en-US' },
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

const sessionMenuActions: SessionItemMenuActions = {
  supported: new Set(['session.copy.title', 'session.copy.id', 'session.copy.workspace-path']),
  execute: vi.fn(),
  exportMenuOptions: {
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
}

describe('SessionItem', () => {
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
    expect(screen.getByText('message.tools.status.error')).toBeInTheDocument()

    rerender(row('⌘3'))
    expect(screen.getByText('⌘3')).toBeInTheDocument()
    expect(screen.queryByText('message.tools.status.error')).not.toBeInTheDocument()

    rerender(row())
    expect(screen.getByText('message.tools.status.error')).toBeInTheDocument()
  })

  it("ends a bound conversation's row with its task status, marking it unread, unless the stream needs attention", () => {
    using statusSpy = vi.spyOn(topicStreamStatus, 'useTopicStreamStatus')
    const Provider = ResourceList.Provider<AgentSessionEntity>
    const taskConversation = {
      task: {
        id: 'daily',
        agentId: 'agent-a',
        name: 'Daily digest',
        prompt: 'Report',
        trigger: { kind: 'cron', expr: '0 9 * * *' },
        timeoutMinutes: 10,
        workspace: { type: 'system' },
        reuseSession: true,
        reuseSessionId: session.id,
        enabled: false,
        status: 'paused',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }
    } as const
    const row = () => (
      <Provider items={[session]} selectedId="another-session">
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={sessionMenuActions}
            taskConversations={[taskConversation]}
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    const { rerender } = render(row())
    const taskStatus = screen.getByTestId('scheduled-task-conversation-status')
    expect(taskStatus).toHaveTextContent('agent.tasks.status.paused')
    expect(within(taskStatus).queryByRole('img')).not.toBeInTheDocument()

    statusSpy.mockReturnValue({
      status: 'done',
      activeExecutions: [],
      awaitingApprovalAnchors: [],
      isFulfilled: true,
      isPending: false,
      lastCompletedAt: null,
      markSeen: vi.fn()
    })
    rerender(row())
    expect(screen.getByTestId('scheduled-task-conversation-status')).toHaveTextContent('agent.tasks.status.paused')
    expect(
      within(screen.getByTestId('scheduled-task-conversation-status')).getByRole('img', {
        name: 'message.tools.status.done'
      })
    ).toBeInTheDocument()
    expect(screen.queryByTestId('agent-session-stream-indicator')).not.toBeInTheDocument()

    statusSpy.mockReturnValue({
      status: 'error',
      activeExecutions: [],
      awaitingApprovalAnchors: [],
      isFulfilled: false,
      isPending: false,
      lastCompletedAt: null,
      markSeen: vi.fn()
    })
    rerender(row())
    expect(screen.getByText('message.tools.status.error')).toBeInTheDocument()
    expect(screen.queryByTestId('scheduled-task-conversation-status')).not.toBeInTheDocument()
  })

  function renderArchiveRow(pinned = false) {
    const onDelete = vi.fn()
    const Provider = ResourceList.Provider<AgentSessionEntity>

    render(
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            pinned={pinned}
            onTogglePin={vi.fn()}
            session={session}
            sessionMenuActions={sessionMenuActions}
            onDelete={onDelete}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    return onDelete
  }

  it.each([false, true])('offers no inline pin or archive action (pinned=%s)', async (pinned) => {
    const user = userEvent.setup()
    const onDelete = renderArchiveRow(pinned)

    expect(screen.queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'common.more' })).toBeInTheDocument()
    await user.click(screen.getByRole('menuitem', { name: 'Archive' }))

    expect(onDelete).toHaveBeenCalledWith('session-a')
    expect(screen.queryByRole('menuitem', { name: /common.delete_permanently/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('disables archive in the context menu while streaming', async () => {
    using statusSpy = vi.spyOn(topicStreamStatus, 'useTopicStreamStatus')
    statusSpy.mockReturnValue({
      status: 'streaming',
      activeExecutions: [],
      awaitingApprovalAnchors: [],
      isFulfilled: false,
      isPending: true,
      lastCompletedAt: null,
      markSeen: vi.fn()
    })
    const user = userEvent.setup()
    const onDelete = renderArchiveRow()

    const archive = screen.getByRole('menuitem', { name: 'Archive' })
    expect(archive).toBeDisabled()
    await user.click(archive)
    expect(onDelete).not.toHaveBeenCalled()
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
      execute: (command, item) => {
        if (command === 'session.copy.id') onCopyId(item)
        if (command === 'session.copy.title') onCopyTitle(item)
        if (command === 'session.copy.workspace-path') onCopyWorkspacePath(item)
      }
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

  it.each([
    ['subagent', 'message.tools.status.running'],
    ['local_bash', 'agent.composer.background_running']
  ])('shows the activity of a %s after the parent is idle', (type, label) => {
    const key = 'agent.session.background_tasks.session-a'
    MockUseCacheUtils.setSharedCacheValue(key, [{ id: 'worker', type, description: 'Background task' }])
    try {
      const { row } = renderSessionRow(false)
      expect(within(row).getByRole('img', { name: label })).toBeVisible()
      if (type === 'local_bash') expect(within(row).queryByTestId('agent-session-stream-indicator')).toBeNull()
    } finally {
      MockUseCacheUtils.setSharedCacheValue(key, [])
    }
  })

  it('shows a child waiting for action as needing attention', () => {
    const key = 'agent.session.background_tasks.session-a'
    MockUseCacheUtils.setSharedCacheValue(key, [
      { id: 'child', type: 'subagent', description: 'Review', requiresAction: true }
    ])
    try {
      const { row } = renderSessionRow(false)
      expect(within(row).getByText('agent.session.group.status.needs_you')).toBeVisible()
    } finally {
      MockUseCacheUtils.setSharedCacheValue(key, [])
    }
  })

  it('shows the pending approval badge from readiness without a live stream', () => {
    const key = AGENT_SESSION_READINESS_CACHE_KEY('session-a')
    MockUseCacheUtils.setSharedCacheValue(key, { busy: true, reason: 'pending_approval' })
    try {
      const { row } = renderSessionRow(false)
      expect(within(row).getByTestId('agent-session-awaiting-approval-badge')).toBeVisible()
    } finally {
      MockUseCacheUtils.deleteSharedCacheValue(key)
    }
  })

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

  it('shows the agent logo in the leading slot unless a channel icon is bound or agent icons are hidden', () => {
    const Provider = ResourceList.Provider<AgentSessionEntity>
    const localAgent = {
      localRuntime: {
        enabled: true,
        presetId: 'antigravity-acp',
        args: [],
        env: {},
        providerId: 'local-agent:antigravity-acp'
      }
    }
    const emojiAgent = { configuration: { avatar: '🤖' } }

    const renderRow = (props: Partial<Parameters<typeof SessionItem>[0]> = {}) => (
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={sessionMenuActions}
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
            {...props}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    const { rerender } = render(renderRow({ agent: localAgent, agentIconType: 'emoji' }))
    const localIcon = screen.getByTestId('agent-session-agent-icon')
    expect(localIcon.querySelector('[data-slot="cli-icon"]')).toBeInTheDocument()

    rerender(renderRow({ agent: emojiAgent, agentIconType: 'emoji', reserveLeadingIconSlot: false }))
    expect(screen.getByTestId('agent-session-agent-icon')).toHaveTextContent('🤖')

    rerender(renderRow({ agent: localAgent, agentIconType: 'emoji', channelType: 'feishu' }))
    expect(screen.getByTestId('agent-session-agent-icon')).toBeInTheDocument()
    expect(screen.getByRole('option').querySelector('img')).toBeInTheDocument()

    rerender(renderRow({ agent: localAgent, agentIconType: 'emoji', showAgentAvatar: false }))
    expect(screen.queryByTestId('agent-session-agent-icon')).not.toBeInTheDocument()

    rerender(renderRow({ agent: localAgent, agentIconType: 'none' }))
    expect(screen.queryByTestId('agent-session-agent-icon')).not.toBeInTheDocument()
  })

  it('renders project, time, and model metadata row when enabled and hides project for system workspaces', () => {
    const Provider = ResourceList.Provider<AgentSessionEntity>
    const renderRow = (props: Partial<Parameters<typeof SessionItem>[0]> = {}) => (
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={sessionMenuActions}
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
            {...props}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    const { rerender } = render(renderRow())
    expect(screen.queryByTestId('agent-session-meta-row')).not.toBeInTheDocument()

    rerender(
      renderRow({
        showProject: true,
        showTime: true,
        showModel: true,
        timeValue: session.lastActivityAt,
        modelLabel: 'Claude Sonnet'
      })
    )
    expect(screen.getByTestId('agent-session-meta-project')).toHaveTextContent('Workspace A')
    expect(screen.getByTestId('agent-session-meta-time')).toBeInTheDocument()
    expect(screen.getByTestId('agent-session-meta-model')).toHaveTextContent('Claude Sonnet')

    rerender(
      renderRow({
        session: {
          ...session,
          workspace: { ...session.workspace, type: 'system', name: 'System' }
        },
        showProject: true
      })
    )
    expect(screen.queryByTestId('agent-session-meta-project')).not.toBeInTheDocument()
  })

  it('suppresses stale error indicators for completed sessions, toggles done only from context menu, and yields to approval', async () => {
    const user = userEvent.setup()
    const onToggleDone = vi.fn()
    const Provider = ResourceList.Provider<AgentSessionEntity>
    const statusSpy = vi.spyOn(topicStreamStatus, 'useTopicStreamStatus').mockReturnValue({
      status: 'error',
      activeExecutions: [],
      awaitingApprovalAnchors: [],
      isFulfilled: false,
      isPending: false,
      lastCompletedAt: null,
      markSeen: vi.fn()
    })

    const completedSession: AgentSessionEntity = {
      ...session,
      completedAt: '2026-12-19T10:00:00.000Z'
    }

    const { rerender } = render(
      <Provider items={[completedSession]} selectedId={completedSession.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={completedSession}
            sessionMenuActions={sessionMenuActions}
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
            onToggleDone={onToggleDone}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    expect(screen.queryByTestId('agent-session-stream-indicator')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'agent.session.mark_active' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('menuitem', { name: 'agent.session.mark_active' }))
    expect(onToggleDone).toHaveBeenCalledWith(completedSession, false)

    statusSpy.mockReturnValue({
      status: 'awaiting-approval',
      activeExecutions: [],
      awaitingApprovalAnchors: [],
      isFulfilled: false,
      isPending: false,
      lastCompletedAt: null,
      markSeen: vi.fn()
    })
    rerender(
      <Provider items={[completedSession]} selectedId={completedSession.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={completedSession}
            sessionMenuActions={sessionMenuActions}
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
            onToggleDone={onToggleDone}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )
    expect(screen.getByTestId('agent-session-awaiting-approval-badge')).toBeInTheDocument()
    expect(screen.queryByRole('img', { name: 'agent.session.group.status.done' })).not.toBeInTheDocument()
  })

  it('keeps the trailing agent icon visible on hover while expanding the pin action in-flow before it', () => {
    const Provider = ResourceList.Provider<AgentSessionEntity>
    const agent = { avatarSrc: 'data:image/png;base64,AAAA', configuration: { avatar: 'cherry-ip:sprout' } }

    const { rerender } = render(
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={sessionMenuActions}
            agent={agent}
            agentIconType="emoji"
            showAgentAvatar
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
            onTogglePin={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    const baseLayer = screen
      .getByTestId('agent-session-agent-icon')
      .closest('[data-resource-list-trailing-slot-layer="base"]')
    expect(baseLayer).not.toHaveClass('group-hover:opacity-0')
    const actionsLayer = screen
      .getByRole('button', { name: 'common.more' })
      .closest('[data-resource-list-trailing-slot-layer="actions"]')
    expect(actionsLayer).toHaveClass('grid-cols-[0fr]', 'group-hover:grid-cols-[1fr]')
    expect(actionsLayer).not.toHaveClass('right-full')
    expect(actionsLayer!.compareDocumentPosition(baseLayer!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)

    rerender(
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={sessionMenuActions}
            agent={agent}
            agentIconType="emoji"
            showAgentAvatar
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    const staticBaseLayer = screen
      .getByTestId('agent-session-agent-icon')
      .closest('[data-resource-list-trailing-slot-layer="base"]')
    expect(staticBaseLayer).not.toHaveClass('group-hover:opacity-0')
  })

  it('places the menu button directly in the trailing slot when no agent avatar is rendered', () => {
    using statusSpy = vi.spyOn(topicStreamStatus, 'useTopicStreamStatus')
    statusSpy.mockReturnValue({
      status: undefined,
      activeExecutions: [],
      awaitingApprovalAnchors: [],
      isFulfilled: false,
      isPending: false,
      lastCompletedAt: null,
      markSeen: vi.fn()
    })
    const Provider = ResourceList.Provider<AgentSessionEntity>
    const agent = { avatarSrc: 'data:image/png;base64,AAAA', configuration: { avatar: 'cherry-ip:sprout' } }

    const renderRow = (props: Partial<Parameters<typeof SessionItem>[0]> = {}) => (
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={sessionMenuActions}
            agent={agent}
            agentIconType="emoji"
            showAgentAvatar={false}
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
            onTogglePin={vi.fn()}
            {...props}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    const { container, rerender } = render(renderRow())
    const slot = () => container.querySelector('[data-resource-list-trailing-slot="true"]')
    const actionsLayer = () =>
      screen.getByRole('button', { name: 'common.more' }).closest('[data-resource-list-trailing-slot-layer="actions"]')

    expect(slot()).toHaveClass('size-5')
    expect(slot()?.querySelector('[data-resource-list-trailing-slot-layer="base"]')).toBeNull()
    expect(actionsLayer()).toHaveClass('inset-0')
    expect(actionsLayer()).not.toHaveClass('grid-cols-[0fr]')

    statusSpy.mockReturnValue({
      status: 'streaming',
      activeExecutions: [],
      awaitingApprovalAnchors: [],
      isFulfilled: false,
      isPending: true,
      lastCompletedAt: null,
      markSeen: vi.fn()
    })
    rerender(renderRow())

    const indicator = screen.getByTestId('agent-session-stream-indicator')
    const baseLayer = indicator.closest('[data-resource-list-trailing-slot-layer="base"]')
    expect(slot()).toContainElement(indicator)
    expect(baseLayer).toHaveClass('group-hover:opacity-0')
    expect(actionsLayer()).toHaveClass('inset-0')
  })

  it('gives the single trailing slot to the shortcut hint over the stream status and row actions', () => {
    using statusSpy = vi.spyOn(topicStreamStatus, 'useTopicStreamStatus')
    statusSpy.mockReturnValue({
      status: 'streaming',
      activeExecutions: [],
      awaitingApprovalAnchors: [],
      isFulfilled: false,
      isPending: true,
      lastCompletedAt: null,
      markSeen: vi.fn()
    })
    const Provider = ResourceList.Provider<AgentSessionEntity>
    const agent = { avatarSrc: 'data:image/png;base64,AAAA', configuration: { avatar: 'cherry-ip:sprout' } }
    const row = (shortcutHint?: string) => (
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={sessionMenuActions}
            shortcutHint={shortcutHint}
            agent={agent}
            agentIconType="emoji"
            showAgentAvatar
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
            onTogglePin={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    const { container, rerender } = render(row())
    const slot = () => container.querySelector('[data-resource-list-trailing-slot="true"]')
    expect(screen.getByTestId('agent-session-stream-indicator')).toBeInTheDocument()
    expect(slot()).toContainElement(screen.getByTestId('agent-session-agent-icon'))
    expect(slot()?.querySelector('[data-resource-list-trailing-slot-layer="actions"]')).toBeInTheDocument()

    rerender(row('⌘3'))
    const hintLayer = slot()?.querySelector('[data-resource-list-trailing-slot-layer="hint"]')
    expect(hintLayer).toHaveTextContent('⌘3')
    expect(slot()?.querySelector('[data-resource-list-trailing-slot-layer="base"]')).not.toBeInTheDocument()
    expect(slot()?.querySelector('[data-resource-list-trailing-slot-layer="actions"]')).not.toBeInTheDocument()
    expect(screen.queryByTestId('agent-session-stream-indicator')).not.toBeInTheDocument()
    expect(screen.queryByTestId('agent-session-agent-icon')).not.toBeInTheDocument()

    rerender(row())
    expect(screen.getByTestId('agent-session-stream-indicator')).toBeInTheDocument()
    expect(slot()).toContainElement(screen.getByTestId('agent-session-agent-icon'))
    expect(slot()?.querySelector('[data-resource-list-trailing-slot-layer="hint"]')).not.toBeInTheDocument()
    expect(slot()?.querySelector('[data-resource-list-trailing-slot-layer="actions"]')).toBeInTheDocument()
  })

  it('lets the shortcut hint cover the agent icon fallback in the trailing slot', () => {
    using statusSpy = vi.spyOn(topicStreamStatus, 'useTopicStreamStatus')
    statusSpy.mockReturnValue({
      status: undefined,
      activeExecutions: [],
      awaitingApprovalAnchors: [],
      isFulfilled: false,
      isPending: false,
      lastCompletedAt: null,
      markSeen: vi.fn()
    })
    const Provider = ResourceList.Provider<AgentSessionEntity>
    const agent = { avatarSrc: 'data:image/png;base64,AAAA', configuration: { avatar: 'cherry-ip:sprout' } }
    const row = (shortcutHint?: string) => (
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={sessionMenuActions}
            shortcutHint={shortcutHint}
            agent={agent}
            agentIconType="emoji"
            showAgentAvatar
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
            onTogglePin={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    const { rerender } = render(row())
    expect(screen.getByTestId('agent-session-agent-icon')).toBeInTheDocument()

    rerender(row('⌘1'))
    expect(screen.queryByTestId('agent-session-agent-icon')).not.toBeInTheDocument()
    expect(screen.getByText('⌘1')).toBeInTheDocument()

    rerender(row())
    expect(screen.getByTestId('agent-session-agent-icon')).toBeInTheDocument()
    expect(screen.queryByText('⌘1')).not.toBeInTheDocument()
  })

  it('shows the session status on the agent avatar and exposes details on hover', async () => {
    const user = userEvent.setup()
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
    render(
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={sessionMenuActions}
            agent={{ configuration: { avatar: 'cherry-ip:sprout' } }}
            agentIconType="emoji"
            showAgentAvatar
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    const slot = screen.getByTestId('agent-session-avatar-slot')
    expect(slot.querySelector('[data-cherry-ip-state="error"]')).not.toBeNull()
    const indicator = within(slot).getByRole('img', { name: 'message.tools.status.error' })
    expect(indicator).toHaveAttribute('data-testid', 'agent-session-stream-indicator')
    expect(indicator).toHaveTextContent('message.tools.status.error')

    await user.hover(slot)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('message.tools.status.error')
  })

  it('keeps the inline status before the avatar when the avatar cannot animate its state', () => {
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
    const { container } = render(
      <Provider items={[session]} selectedId={session.id}>
        <SessionHoverPreviewGroup>
          <SessionItem
            session={session}
            sessionMenuActions={sessionMenuActions}
            agent={{ configuration: { avatar: '🤖' } }}
            agentIconType="emoji"
            showAgentAvatar
            onDelete={vi.fn()}
            onOpenRenameDialog={vi.fn()}
            onPress={vi.fn()}
          />
        </SessionHoverPreviewGroup>
      </Provider>
    )

    const indicator = screen.getByTestId('agent-session-stream-indicator')
    const slot = container.querySelector('[data-resource-list-trailing-slot="true"]')
    expect(indicator).toHaveTextContent('message.tools.status.error')
    expect(screen.getByTestId('agent-session-agent-icon').querySelector('[data-cherry-ip-state]')).toBeNull()
    expect(slot).not.toBeNull()
    expect(indicator.compareDocumentPosition(slot!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
  })

  it('prefetches inactive session data on pointer down and debounced hover, skipping active rows', () => {
    vi.useFakeTimers()
    try {
      const prefetchSpy = vi.spyOn(sessionHooks, 'prefetchAgentSession').mockImplementation(() => {})
      const Provider = ResourceList.Provider<AgentSessionEntity>
      const { rerender } = render(
        <Provider items={[session]} selectedId="other-session">
          <SessionHoverPreviewGroup>
            <SessionItem
              session={session}
              sessionMenuActions={sessionMenuActions}
              agent={{ model: 'provider::agent-model', configuration: { avatar: '🤖' } }}
              onDelete={vi.fn()}
              onOpenRenameDialog={vi.fn()}
              onPress={vi.fn()}
            />
          </SessionHoverPreviewGroup>
        </Provider>
      )

      const row = screen.getByTestId('agent-session-row')
      // Leaving before debounce cancels hover prefetch.
      fireEvent.mouseEnter(row)
      vi.advanceTimersByTime(40)
      fireEvent.mouseLeave(row)
      vi.advanceTimersByTime(100)
      expect(prefetchSpy).not.toHaveBeenCalled()

      // Hovering past the debounce warms the session.
      fireEvent.mouseEnter(row)
      vi.advanceTimersByTime(80)
      expect(prefetchSpy).toHaveBeenCalledTimes(1)
      expect(prefetchSpy).toHaveBeenCalledWith({
        sessionId: session.id,
        agentId: session.agentId,
        modelId: 'provider::agent-model'
      })

      // Left mouse down warms immediately.
      fireEvent.mouseDown(row, { button: 0 })
      expect(prefetchSpy).toHaveBeenCalledTimes(2)

      // Active row does not prefetch.
      prefetchSpy.mockClear()
      rerender(
        <Provider items={[session]} selectedId={session.id}>
          <SessionHoverPreviewGroup>
            <SessionItem
              session={session}
              sessionMenuActions={sessionMenuActions}
              agent={{ model: 'provider::agent-model', configuration: { avatar: '🤖' } }}
              onDelete={vi.fn()}
              onOpenRenameDialog={vi.fn()}
              onPress={vi.fn()}
            />
          </SessionHoverPreviewGroup>
        </Provider>
      )
      fireEvent.mouseDown(screen.getByTestId('agent-session-row'), { button: 0 })
      expect(prefetchSpy).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
