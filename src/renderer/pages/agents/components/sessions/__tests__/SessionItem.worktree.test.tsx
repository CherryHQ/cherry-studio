import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { ResourceList } from '@renderer/components/chat/resourceList/base'
import { SessionHoverPreviewGroup } from '@renderer/components/chat/resourceList/SessionHoverPreview'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import SessionItem, { type SessionItemMenuActions } from '../SessionItem'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('@renderer/components/chat/actions/ResourceListActionContextMenu', () => ({
  ResourceListActionContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>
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
    t: (key: string) => key
  })
}))

const noopMenuActions = {
  exportMenuOptions: {},
  onAutoRename: vi.fn(),
  onCopyId: vi.fn(),
  onCopyImage: vi.fn(),
  onCopyMarkdown: vi.fn(),
  onCopyPlainText: vi.fn(),
  onCopyTitle: vi.fn(),
  onCopyWorkspacePath: vi.fn(),
  onExportImage: vi.fn(),
  onExportJoplin: vi.fn(),
  onExportMarkdown: vi.fn(),
  onExportMarkdownReason: vi.fn(),
  onExportNotion: vi.fn(),
  onExportObsidian: vi.fn(),
  onExportSiyuan: vi.fn(),
  onExportWord: vi.fn(),
  onExportYuque: vi.fn(),
  onSaveToKnowledge: vi.fn(),
  onSaveToNotes: vi.fn()
} as unknown as SessionItemMenuActions

function createSession(overrides: Partial<AgentSessionEntity> = {}): AgentSessionEntity {
  return {
    id: 'session-1',
    agentId: 'agent-1',
    name: 'Session',
    isNameManuallyEdited: true,
    workspaceId: 'ws-1',
    workspace: {
      id: 'ws-1',
      name: 'Workspace',
      path: '/tmp/workspace',
      type: 'user',
      orderKey: 'a',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    orderKey: 'a',
    lastActivityAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function renderRow(session: AgentSessionEntity) {
  const Provider = ResourceList.Provider<AgentSessionEntity>
  return render(
    <Provider items={[session]} selectedId={session.id}>
      <SessionHoverPreviewGroup>
        <SessionItem
          session={session}
          sessionMenuActions={noopMenuActions}
          onDelete={vi.fn()}
          onOpenRenameDialog={vi.fn()}
          onPress={vi.fn()}
        />
      </SessionHoverPreviewGroup>
    </Provider>
  )
}

describe('SessionItem worktree badge', () => {
  it('renders no worktree badge for regular user sessions', () => {
    renderRow(createSession())
    expect(screen.queryByTestId('agent-session-worktree-badge')).toBeNull()
  })

  it('renders branch name badge for active worktree sessions', () => {
    renderRow(
      createSession({
        workspaceId: 'ws-wt',
        workspace: {
          ...createSession().workspace,
          id: 'ws-wt',
          type: 'worktree'
        },
        worktree: {
          workspaceId: 'ws-wt',
          parentWorkspaceId: 'ws-1',
          repoCommonDir: '/tmp/repo/.git',
          branch: 'cherry/feat-ui',
          baseRef: 'main',
          branchCreatedByCherry: true,
          includeFiles: [],
          removedAt: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }
      })
    )

    expect(screen.getByTestId('agent-session-worktree-badge')).toHaveTextContent('cherry/feat-ui')
  })

  it('renders unavailable badge when the worktree copy has been removed', () => {
    renderRow(
      createSession({
        workspaceId: 'ws-wt',
        workspace: {
          ...createSession().workspace,
          id: 'ws-wt',
          type: 'worktree'
        },
        worktree: {
          workspaceId: 'ws-wt',
          parentWorkspaceId: 'ws-1',
          repoCommonDir: '/tmp/repo/.git',
          branch: 'cherry/removed',
          baseRef: 'main',
          branchCreatedByCherry: true,
          includeFiles: [],
          removedAt: '2026-01-02T00:00:00.000Z',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z'
        }
      })
    )

    expect(screen.getByTestId('agent-session-worktree-badge')).toHaveTextContent('agent.worktree.unavailable')
  })
})
