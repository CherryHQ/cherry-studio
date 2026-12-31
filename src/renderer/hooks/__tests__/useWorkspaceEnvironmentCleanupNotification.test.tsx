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
  it('forwards confirmedRisks and refreshes the notification when new risks appear before Delete anyway', async () => {
    const user = userEvent.setup()
    const ns = getPluginI18nNamespace('cherry.git')
    i18n.addResourceBundle(
      'en-US',
      ns,
      { 'worktree.risk.uncommitted': '{{count}} uncommitted or untracked files' },
      true,
      true
    )

    // First click rejects because a second file was saved; second click confirms the refreshed risk count.
    ipcRequest
      .mockRejectedValueOnce(
        Object.assign(new Error('Releasing would lose work'), {
          code: 'WORKSPACE_ENVIRONMENT_RELEASE_RISKS',
          data: { risks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 2 } }] }
        })
      )
      .mockResolvedValueOnce(undefined)

    try {
      render(<Harness />)
      emitFailure({
        environmentId: 'env-risky',
        name: 'cherry/feat-1',
        path: '/tmp/worktrees/feat-1',
        pluginId: 'cherry.git',
        reason: 'risks',
        risks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 1 } }]
      })

      expect(await screen.findByText('Could not remove workspace "cherry/feat-1"')).toBeInTheDocument()
      expect(screen.getByText('1 uncommitted or untracked files')).toBeInTheDocument()
      expect(screen.getByText('/tmp/worktrees/feat-1')).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Delete anyway' }))

      await waitFor(() =>
        expect(ipcRequest).toHaveBeenNthCalledWith(1, 'agent.workspace.environment.release', {
          environmentId: 'env-risky',
          keepFiles: false,
          force: true,
          options: {},
          confirmedRisks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 1 } }]
        })
      )

      // Toast refreshes with the updated risk count instead of deleting unconfirmed changes.
      expect(await screen.findByText('2 uncommitted or untracked files')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Delete anyway' }))

      await waitFor(() =>
        expect(ipcRequest).toHaveBeenNthCalledWith(2, 'agent.workspace.environment.release', {
          environmentId: 'env-risky',
          keepFiles: false,
          force: true,
          options: {},
          confirmedRisks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 2 } }]
        })
      )
      expect(await screen.findByText('Removed workspace "cherry/feat-1"')).toBeInTheDocument()
    } finally {
      i18n.removeResourceBundle('en-US', ns)
    }
  })

  it('refreshes to an inspection-failure notice instead of deleting when risk revalidation fails', async () => {
    const user = userEvent.setup()
    ipcRequest
      .mockRejectedValueOnce(
        Object.assign(new Error('Timed out'), {
          code: 'WORKSPACE_ENVIRONMENT_INSPECT_FAILED',
          data: { timedOut: true }
        })
      )
      .mockResolvedValueOnce(undefined)

    render(<Harness />)
    emitFailure({
      environmentId: 'env-recheck-timeout',
      name: 'cherry/feat-2',
      path: '/tmp/worktrees/feat-2',
      pluginId: 'cherry.git',
      reason: 'risks',
      risks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 1 } }]
    })

    await user.click(await screen.findByRole('button', { name: 'Delete anyway' }))
    expect(
      await screen.findByText('Timed out while checking or removing the workspace environment.')
    ).toBeInTheDocument()

    // Now the user explicitly confirms from the timeout notice, enabling allowUninspectedForce.
    await user.click(screen.getByRole('button', { name: 'Delete anyway' }))
    await waitFor(() =>
      expect(ipcRequest).toHaveBeenNthCalledWith(2, 'agent.workspace.environment.release', {
        environmentId: 'env-recheck-timeout',
        keepFiles: false,
        force: true,
        options: {},
        confirmedRisks: [],
        allowUninspectedForce: true
      })
    )
    expect(await screen.findByText('Removed workspace "cherry/feat-2"')).toBeInTheDocument()
  })

  it('shows timeout and git error messages, sends allowUninspectedForce, and surfaces force-delete failures', async () => {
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

    await waitFor(() =>
      expect(ipcRequest).toHaveBeenCalledWith('agent.workspace.environment.release', {
        environmentId: 'env-error',
        keepFiles: false,
        force: true,
        options: {},
        confirmedRisks: [],
        allowUninspectedForce: true
      })
    )
    expect(await screen.findByText('Failed to remove workspace "cherry/broken"')).toBeInTheDocument()
    expect(screen.getByText('disk locked')).toBeInTheDocument()
  })
})
