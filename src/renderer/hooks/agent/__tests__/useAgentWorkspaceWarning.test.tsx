import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import { setInlineFilePathHomePath } from '@renderer/utils/filePath'

import { useAgentWorkspaceWarning } from '../useAgentWorkspaceWarning'

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: vi.fn()
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) => (params?.path ? `${key}:${params.path}` : key)
  })
}))

describe('useAgentWorkspaceWarning', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setInlineFilePathHomePath('/Users/alice')
  })

  it('returns undefined for accessible broad directories so sending messages is never blocked', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue({ kind: 'directory' })

    const rootHook = renderHook(() => useAgentWorkspaceWarning('/'))
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledTimes(1))
    expect(rootHook.result.current).toBeUndefined()

    const homeHook = renderHook(() => useAgentWorkspaceWarning('/Users/alice'))
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledTimes(2))
    expect(homeHook.result.current).toBeUndefined()
  })

  it('returns an inaccessible blocking error when the workspace path is not a directory', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue(null)

    const { result } = renderHook(() => useAgentWorkspaceWarning('/missing/workspace'))
    await waitFor(() => expect(result.current).toBe('agent.session.workspace_status.inaccessible:/missing/workspace'))
  })
})
