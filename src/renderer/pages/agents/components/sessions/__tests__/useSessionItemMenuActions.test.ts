import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import { useSessionItemMenuActions } from '../useSessionItemMenuActions'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

vi.mock('@renderer/hooks/useNotesSettings', () => ({
  useNotesSettings: () => ({ notesPath: '' })
}))

vi.mock('@renderer/hooks/chat/useConversationExportMenuOptions', () => ({
  useConversationExportMenuOptions: () => ({
    docx: true,
    image: true,
    joplin: true,
    markdown: true,
    markdown_full: true,
    markdown_reason: true,
    notion: true,
    obsidian: true,
    plain_text: true,
    siyuan: true,
    yuque: true
  })
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn()
  }
}))

const baseSession: AgentSessionEntity = {
  id: 'session-123',
  agentId: 'agent-1',
  name: 'Fix login redirect',
  isNameManuallyEdited: true,
  workspaceId: 'workspace-1',
  workspace: {
    id: 'workspace-1',
    name: 'Workspace',
    path: '/Users/dev/project/',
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

describe('useSessionItemMenuActions metadata copy handlers', () => {
  const originalClipboard = navigator.clipboard

  afterEach(() => {
    vi.restoreAllMocks()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard
    })
  })

  function mockClipboard(writeText = vi.fn().mockResolvedValue(undefined)) {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
    return writeText
  }

  function renderMenuActions() {
    return renderHook(() =>
      useSessionItemMenuActions({
        getSessionExportOptions: () => ({}),
        queueImageCaptureTarget: vi.fn(),
        updateSession: vi.fn()
      })
    )
  }

  it('copies task title with new-task fallback, session id, and normalized user workspace path', async () => {
    const writeText = mockClipboard()
    const { result } = renderMenuActions()

    await result.current.execute('session.copy.title', baseSession)
    await result.current.execute('session.copy.title', { ...baseSession, name: '   ' })
    await result.current.execute('session.copy.id', baseSession)
    await result.current.execute('session.copy.workspace-path', baseSession)

    expect(writeText.mock.calls).toEqual([
      ['Fix login redirect'],
      ['agent.session.new'],
      ['session-123'],
      ['/Users/dev/project']
    ])
    expect(toast.success).toHaveBeenCalledTimes(4)
  })

  it('skips copying workspace path for system workspaces', async () => {
    const writeText = mockClipboard()
    const { result } = renderMenuActions()

    await result.current.execute('session.copy.workspace-path', {
      ...baseSession,
      workspace: {
        ...baseSession.workspace,
        type: 'system',
        path: '/internal/system-workspace'
      }
    })

    expect(writeText).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('shows copy_failed toast when clipboard write rejects', async () => {
    mockClipboard(vi.fn().mockRejectedValue(new Error('Clipboard unavailable')))
    const { result } = renderMenuActions()

    await result.current.execute('session.copy.id', baseSession)

    expect(toast.error).toHaveBeenCalledWith('common.copy_failed')
  })
})
