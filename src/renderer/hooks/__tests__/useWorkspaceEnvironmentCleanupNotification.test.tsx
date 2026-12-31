// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import ToastHost from '@renderer/components/ToastHost'
import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import { getPluginI18nNamespace } from '@renderer/utils/pluginUi'
import type { WorkspaceEnvironmentCleanupFailedEvent } from '@shared/ipc/schemas/agent'

const { ipcRequest, listeners } = vi.hoisted(() => ({
  ipcRequest: vi.fn(),
  listeners: new Set<(payload: WorkspaceEnvironmentCleanupFailedEvent) => void>()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())
vi.mock('@renderer/services/toast', async (importOriginal) => importOriginal())
vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequest },
  useIpcOn: (_event: string, handler: (payload: WorkspaceEnvironmentCleanupFailedEvent) => void) => {
    listeners.clear()
    listeners.add(handler)
  }
}))

import { useWorkspaceEnvironmentCleanupNotification } from '../useWorkspaceEnvironmentCleanupNotification'

function Harness() {
  useWorkspaceEnvironmentCleanupNotification()
  return <ToastHost />
}

function emitFailure(event: WorkspaceEnvironmentCleanupFailedEvent) {
  act(() => {
    for (const listener of listeners) listener(event)
  })
}

beforeEach(async () => {
  ipcRequest.mockReset()
  listeners.clear()
  await i18n.changeLanguage('en-US')
})

afterEach(() => {
  toast.closeAll()
  cleanup()
  vi.restoreAllMocks()
})

describe('useWorkspaceEnvironmentCleanupNotification', () => {
  it('shows translated plugin risks and force-deletes when the user clicks Delete anyway', async () => {
    const user = userEvent.setup()
    const ns = getPluginI18nNamespace('cherry.git')
    i18n.addResourceBundle(
      'en-US',
      ns,
      { 'worktree.risk.uncommitted': '{{count}} uncommitted or untracked files' },
      true,
      true
    )
    ipcRequest.mockResolvedValue(undefined)

    try {
      render(<Harness />)
      emitFailure({
        environmentId: 'env-risky',
        name: 'cherry/feat-1',
        path: '/tmp/worktrees/feat-1',
        pluginId: 'cherry.git',
        reason: 'risks',
        risks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 3 } }]
      })

      expect(await screen.findByText('Could not remove workspace "cherry/feat-1"')).toBeInTheDocument()
      expect(screen.getByText('3 uncommitted or untracked files')).toBeInTheDocument()
      expect(screen.getByText('/tmp/worktrees/feat-1')).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Delete anyway' }))

      await waitFor(() =>
        expect(ipcRequest).toHaveBeenCalledWith('agent.workspace.environment.release', {
          environmentId: 'env-risky',
          keepFiles: false,
          force: true,
          options: {}
        })
      )
      expect(await screen.findByText('Removed workspace "cherry/feat-1"')).toBeInTheDocument()
    } finally {
      i18n.removeResourceBundle('en-US', ns)
    }
  })

  it('shows timeout and git error messages and surfaces force-delete failures', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    emitFailure({
      environmentId: 'env-timeout',
      name: 'cherry/slow',
      path: '/tmp/worktrees/slow',
      pluginId: 'cherry.git',
      reason: 'timeout'
    })
    expect(
      await screen.findByText('Timed out while checking or removing the workspace environment.')
    ).toBeInTheDocument()

    emitFailure({
      environmentId: 'env-error',
      name: 'cherry/broken',
      path: '/tmp/worktrees/broken',
      pluginId: 'cherry.git',
      reason: 'error',
      errorMessage: 'fatal: permission denied'
    })
    expect(await screen.findByText('fatal: permission denied')).toBeInTheDocument()

    ipcRequest.mockRejectedValueOnce(new Error('disk locked'))
    const brokenTitle = screen.getByText('Could not remove workspace "cherry/broken"')
    const brokenToast = brokenTitle.closest('[role="alert"]')!
    await user.click(brokenToast.querySelector('button')!)

    expect(await screen.findByText('Failed to remove workspace "cherry/broken"')).toBeInTheDocument()
    expect(screen.getByText('disk locked')).toBeInTheDocument()
  })
})
