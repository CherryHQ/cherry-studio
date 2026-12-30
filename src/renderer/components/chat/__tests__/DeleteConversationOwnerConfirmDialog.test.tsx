// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { mockPreferenceState } from '@test-mocks/renderer/PreferenceService'
import { mockUsePreference, MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import type * as CherryStudioUi from '@cherrystudio/ui'
import { PopupHost } from '@renderer/components/PopupHost'
import i18n from '@renderer/i18n/resolver'
import { POPUP_EXIT_MS, popupService } from '@renderer/services/popup'
import { formatErrorMessage } from '@renderer/utils/error'

const { toastError, ipcRequest } = vi.hoisted(() => ({ toastError: vi.fn(), ipcRequest: vi.fn() }))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())
vi.mock('@renderer/services/popup', async (importOriginal) => await importOriginal())
vi.mock('@renderer/services/toast', () => ({
  toast: { error: toastError }
}))
vi.mock('@renderer/ipc', async (importOriginal) => ({
  ...(await importOriginal()),
  ipcApi: { request: ipcRequest }
}))

import {
  DeleteConversationOwnerConfirmDialog,
  deleteConversationOwnerPopup,
  PermanentConversationDeleteDialog,
  permanentDeletePopup
} from '../DeleteConversationOwnerConfirmDialog'

const preferenceKey = 'assistant.archive.related_topics'
const defaultPreferenceImplementation = mockUsePreference.getMockImplementation()!

interface HarnessProps {
  targetId?: string
}

function ControlledHarness({ targetId = 'agent-1' }: HarnessProps) {
  const [open, setOpen] = useState(true)

  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open deletion dialog
      </button>
      <DeleteConversationOwnerConfirmDialog
        key={targetId}
        type="agent"
        open={open}
        pending={false}
        onOpenChange={setOpen}
        onConfirm={() => {}}
      />
    </>
  )
}

beforeEach(async () => {
  mockUsePreference.mockImplementation(defaultPreferenceImplementation)
  MockUsePreferenceUtils.resetMocks()
  MockUsePreferenceUtils.setPreferenceValue(preferenceKey, false)
  await i18n.changeLanguage('en-US')
})

afterEach(() => {
  cleanup()
  vi.useFakeTimers()
  for (const entry of [...popupService.getSnapshot()]) {
    popupService.settle(entry.instanceId, false)
  }
  vi.advanceTimersByTime(POPUP_EXIT_MS)
  vi.useRealTimers()
  toastError.mockClear()
})

describe('DeleteConversationOwnerConfirmDialog', () => {
  it('defaults to deleting only the agent and submits the unchecked choice', async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()

    render(
      <DeleteConversationOwnerConfirmDialog
        type="agent"
        open
        pending={false}
        onOpenChange={() => {}}
        onConfirm={onConfirm}
      />
    )

    const checkbox = screen.getByRole('checkbox', {
      name: 'Also archive related sessions'
    })
    expect(checkbox).not.toBeChecked()

    await user.click(screen.getByRole('button', { name: 'Archive' }))

    expect(onConfirm).toHaveBeenCalledWith(false)
  })

  it('submits the checked choice for related sessions', async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()

    render(
      <DeleteConversationOwnerConfirmDialog
        type="agent"
        open
        pending={false}
        onOpenChange={() => {}}
        onConfirm={onConfirm}
      />
    )

    await user.click(
      screen.getByRole('checkbox', {
        name: 'Also archive related sessions'
      })
    )
    await user.click(screen.getByRole('button', { name: 'Archive' }))

    expect(onConfirm).toHaveBeenCalledWith(true)
  })

  it('labels the cascade choice as related topics for assistants', () => {
    render(
      <DeleteConversationOwnerConfirmDialog
        type="assistant"
        open
        pending={false}
        onOpenChange={() => {}}
        onConfirm={() => {}}
      />
    )

    expect(
      screen.getByRole('checkbox', {
        name: 'Also archive related topics'
      })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('checkbox', {
        name: 'Also archive related sessions'
      })
    ).not.toBeInTheDocument()
  })

  it('resets the cascade choice after closing and reopening', async () => {
    const user = userEvent.setup()
    render(<ControlledHarness />)

    const checkbox = screen.getByRole('checkbox', {
      name: 'Also archive related sessions'
    })
    await user.click(checkbox)
    expect(checkbox).toBeChecked()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Open deletion dialog' }))

    expect(
      screen.getByRole('checkbox', {
        name: 'Also archive related sessions'
      })
    ).not.toBeChecked()
  })

  it('resets the cascade choice when the deletion target is remounted', async () => {
    const user = userEvent.setup()
    const props = {
      type: 'agent' as const,
      open: true,
      pending: false,
      onOpenChange: () => {},
      onConfirm: () => {}
    }
    const { rerender } = render(<DeleteConversationOwnerConfirmDialog key="agent-1" {...props} />)

    await user.click(
      screen.getByRole('checkbox', {
        name: 'Also archive related sessions'
      })
    )

    rerender(<DeleteConversationOwnerConfirmDialog key="agent-2" {...props} />)

    expect(
      screen.getByRole('checkbox', {
        name: 'Also archive related sessions'
      })
    ).not.toBeChecked()
  })

  it('remembers assistant choices in both directions and saves changes even when canceled', async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    const props = {
      type: 'assistant' as const,
      open: true,
      pending: false,
      onOpenChange: vi.fn(),
      onConfirm
    }
    const first = render(<DeleteConversationOwnerConfirmDialog key="assistant-1" {...props} />)
    expect(screen.getByRole('checkbox')).not.toBeChecked()

    await user.click(screen.getByRole('checkbox'))
    first.rerender(<DeleteConversationOwnerConfirmDialog key="assistant-1" {...props} />)
    expect(screen.getByRole('checkbox')).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Archive' }))
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(true)
    first.unmount()

    const second = render(<DeleteConversationOwnerConfirmDialog key="assistant-2" {...props} />)
    expect(screen.getByRole('checkbox')).toBeChecked()
    await user.click(screen.getByRole('checkbox'))
    second.rerender(<DeleteConversationOwnerConfirmDialog key="assistant-2" {...props} />)
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Archive' }))
    expect(onConfirm).toHaveBeenNthCalledWith(2, false)
    second.unmount()

    onConfirm.mockClear()
    const third = render(<DeleteConversationOwnerConfirmDialog key="assistant-3" {...props} />)
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    await user.click(screen.getByRole('checkbox'))
    third.rerender(<DeleteConversationOwnerConfirmDialog key="assistant-3" {...props} />)
    expect(mockPreferenceState.get(preferenceKey)).toBe(true)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onConfirm).not.toHaveBeenCalled()
    third.unmount()

    const fourth = render(<DeleteConversationOwnerConfirmDialog key="assistant-4" {...props} />)
    expect(screen.getByRole('checkbox')).toBeChecked()
    await user.click(screen.getByRole('checkbox'))
    fourth.rerender(<DeleteConversationOwnerConfirmDialog key="assistant-4" {...props} />)
    expect(mockPreferenceState.get(preferenceKey)).toBe(false)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onConfirm).not.toHaveBeenCalled()
    fourth.unmount()

    render(<DeleteConversationOwnerConfirmDialog key="assistant-5" {...props} />)
    expect(screen.getByRole('checkbox')).not.toBeChecked()
  })

  it('follows changed hook values in an already-open assistant dialog', async () => {
    const user = userEvent.setup()
    const setter = vi.fn().mockResolvedValue(undefined)
    const props = {
      type: 'assistant' as const,
      open: true,
      pending: false,
      onOpenChange: vi.fn(),
      onConfirm: vi.fn()
    }
    MockUsePreferenceUtils.mockPreferenceReturn(preferenceKey, false, setter)
    const { rerender } = render(<DeleteConversationOwnerConfirmDialog {...props} />)
    expect(screen.getByRole('checkbox')).not.toBeChecked()

    MockUsePreferenceUtils.mockPreferenceReturn(preferenceKey, true, setter)
    rerender(<DeleteConversationOwnerConfirmDialog {...props} />)
    expect(screen.getByRole('checkbox')).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Archive' }))
    expect(props.onConfirm).toHaveBeenCalledExactlyOnceWith(true)

    MockUsePreferenceUtils.mockPreferenceReturn(preferenceKey, false, setter)
    rerender(<DeleteConversationOwnerConfirmDialog {...props} />)
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Archive' }))
    expect(props.onConfirm).toHaveBeenNthCalledWith(2, false)
  })

  it('keeps agent choices transient while the remembered assistant choice is true', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue(preferenceKey, true)
    const onConfirm = vi.fn()
    const props = {
      type: 'agent' as const,
      open: true,
      pending: false,
      onOpenChange: vi.fn(),
      onConfirm
    }
    const dialog = render(<DeleteConversationOwnerConfirmDialog {...props} />)
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    await user.click(screen.getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: 'Archive' }))
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(true)
    dialog.rerender(<DeleteConversationOwnerConfirmDialog {...props} open={false} />)
    dialog.rerender(<DeleteConversationOwnerConfirmDialog {...props} />)
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    await user.click(screen.getByRole('checkbox'))
    dialog.unmount()

    const remounted = render(<DeleteConversationOwnerConfirmDialog {...props} />)
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    expect(mockPreferenceState.get(preferenceKey)).toBe(true)
    remounted.unmount()
    render(<DeleteConversationOwnerConfirmDialog {...props} type="assistant" />)
    expect(screen.getByRole('checkbox')).toBeChecked()
  })

  it('consumes a rejected preference write and keeps the assistant dialog usable', async () => {
    const user = userEvent.setup()
    const error = new Error('write failed')
    MockUsePreferenceUtils.mockPreferenceError(preferenceKey, error)
    const onConfirm = vi.fn()
    const onOpenChange = vi.fn()
    render(
      <DeleteConversationOwnerConfirmDialog
        type="assistant"
        open
        pending={false}
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />
    )

    await user.click(screen.getByRole('checkbox'))
    await waitFor(() => {
      expect(toastError).toHaveBeenCalledWith({
        title: i18n.t('common.error'),
        description: formatErrorMessage(error)
      })
    })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByRole('checkbox')).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Archive' })).toBeEnabled()
    expect(onConfirm).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('blocks every dismissal path while deletion is pending', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const onConfirm = vi.fn()

    render(
      <DeleteConversationOwnerConfirmDialog
        type="agent"
        open
        pending
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />
    )

    const checkbox = screen.getByRole('checkbox', {
      name: 'Also archive related sessions'
    })
    expect(checkbox).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Archive' })).toBeDisabled()
    const cancelButton = screen.getByRole('button', { name: 'Cancel' })
    expect(cancelButton).toBeDisabled()

    await user.click(cancelButton)
    await user.keyboard('{Escape}')

    // The Radix overlay has no semantic role; data-slot is the maintained primitive contract.
    const overlay = document.body.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')
    expect(overlay).not.toBeNull()
    fireEvent.click(overlay!)

    expect(onOpenChange).not.toHaveBeenCalled()
    expect(onConfirm).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})

describe('deleteConversationOwnerPopup', () => {
  it.each(['agent', 'assistant'] as const)('requires explicit confirmation for archiving an %s', async (type) => {
    const user = userEvent.setup()
    const action = vi.fn()
    render(<PopupHost />)
    let result!: Promise<boolean>
    act(() => {
      result = deleteConversationOwnerPopup.show({ type, action })
    })
    const checkbox = await screen.findByRole('checkbox')
    expect(checkbox).not.toBeChecked()
    expect(checkbox).toHaveAccessibleName(/Also archive related/)
    expect(screen.queryByRole('button', { name: 'Delete Permanently' })).not.toBeInTheDocument()
    expect(action).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await expect(result).resolves.toBe(false)
    expect(action).not.toHaveBeenCalled()
  })

  it('submits the archive cascade only after it is explicitly checked and confirmed', async () => {
    const user = userEvent.setup()
    const action = vi.fn()
    render(<PopupHost />)
    let result!: Promise<boolean>
    act(() => {
      result = deleteConversationOwnerPopup.show({ type: 'agent', action })
    })
    await user.click(await screen.findByRole('checkbox'))
    expect(action).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Archive' }))
    await expect(result).resolves.toBe(true)
    expect(action).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('shows an error, stays open, and resolves true after retrying the same single-flight popup', async () => {
    const user = userEvent.setup()
    const error = new Error('delete failed')
    const action = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(undefined)
    const ignoredAction = vi.fn()
    render(<PopupHost />)

    let result!: Promise<boolean>
    let duplicate!: Promise<boolean>
    act(() => {
      result = deleteConversationOwnerPopup.show({ type: 'assistant', action })
      duplicate = deleteConversationOwnerPopup.show({ type: 'agent', action: ignoredAction })
    })
    expect(duplicate).toBe(result)

    await user.click(await screen.findByRole('button', { name: 'Archive' }))

    await waitFor(() => {
      expect(toastError).toHaveBeenCalledWith({
        title: i18n.t('common.error'),
        description: formatErrorMessage(error)
      })
    })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(ignoredAction).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Archive' }))

    expect(action).toHaveBeenCalledTimes(2)
    await expect(result).resolves.toBe(true)
  })
})

describe('deleting a built-in Agent', () => {
  const archiveHint = "This agent isn't in the marketplace. Once archived, it can only be restored from Archive."
  const permanentHint = "This agent isn't in the marketplace, so you can't add it back later."

  it.each([
    { builtinRole: 'support', shown: true },
    { builtinRole: 'assistant', shown: false },
    { builtinRole: undefined, shown: false }
  ] as const)('says the marketplace cannot add it back only for Support ($builtinRole)', async (target) => {
    const user = userEvent.setup()
    render(<PopupHost />)

    act(() => {
      void deleteConversationOwnerPopup.show({ type: 'agent', builtinRole: target.builtinRole, action: vi.fn() })
    })
    expect(await screen.findByRole('dialog', { name: 'Archive' })).toBeInTheDocument()
    expect(screen.queryAllByText(archiveHint)).toHaveLength(target.shown ? 1 : 0)
    expect(screen.queryByText(permanentHint)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    act(() => {
      void permanentDeletePopup.show({
        kind: 'owner',
        type: 'agent',
        builtinRole: target.builtinRole,
        name: 'Helper',
        action: vi.fn()
      })
    })
    expect(await screen.findByRole('dialog', { name: 'Permanently delete agent "Helper"?' })).toBeInTheDocument()
    expect(screen.queryAllByText(permanentHint)).toHaveLength(target.shown ? 1 : 0)
    expect(screen.queryByText(archiveHint)).not.toBeInTheDocument()
  })
})

describe('permanent deletion confirmation', () => {
  it('names the assistant and states what is deleted and kept before confirm', async () => {
    const action = vi.fn()

    render(
      <DeleteConversationOwnerConfirmDialog
        mode="permanent"
        type="assistant"
        name="Field Notes"
        open
        pending={false}
        onOpenChange={() => {}}
        onConfirm={action}
      />
    )

    expect(screen.getByRole('dialog', { name: 'Permanently delete assistant "Field Notes"?' })).toBeInTheDocument()
    expect(screen.getByText(/Knowledge bases and MCP servers themselves are kept/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Delete Permanently' })).toHaveAttribute('data-variant', 'destructive')
    expect(
      screen.getByRole('checkbox', {
        name: 'Also permanently delete all of its topics, including archived and pinned ones'
      })
    ).not.toBeChecked()
    expect(screen.getByText('Its topics are kept and move to Unlinked Assistant.')).toBeInTheDocument()
    expect(action).not.toHaveBeenCalled()
  })

  it('keeps permanent agent deletion opt-in for related sessions even in minimal mode', async () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'minimal')
    const user = userEvent.setup()
    const unchecked = vi.fn()
    const checked = vi.fn()
    const { rerender } = render(
      <DeleteConversationOwnerConfirmDialog
        mode="permanent"
        type="agent"
        name="Dispatch"
        open
        pending={false}
        onOpenChange={() => {}}
        onConfirm={unchecked}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))
    expect(unchecked).toHaveBeenCalledExactlyOnceWith(false)

    rerender(
      <DeleteConversationOwnerConfirmDialog
        mode="permanent"
        type="agent"
        name="Dispatch"
        open
        pending={false}
        onOpenChange={() => {}}
        onConfirm={checked}
      />
    )
    expect(screen.getByRole('dialog', { name: 'Permanently delete agent "Dispatch"?' })).toBeInTheDocument()
    expect(screen.getByText(/all of its scheduled tasks will be deleted/)).toBeInTheDocument()
    expect(screen.getByText('Its conversations are kept and move to Unlinked Agent.')).toBeInTheDocument()
    await user.click(
      screen.getByRole('checkbox', {
        name: 'Also permanently delete all of its conversations, including archived and pinned ones'
      })
    )
    expect(screen.queryByText('Its conversations are kept and move to Unlinked Agent.')).not.toBeInTheDocument()
    expect(screen.getByText(/working folders the app created for them will be deleted too/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))
    expect(checked).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('blocks confirm and dismissal while a permanent owner delete is pending', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const onConfirm = vi.fn()

    render(
      <DeleteConversationOwnerConfirmDialog
        mode="permanent"
        type="agent"
        name="Dispatch"
        open
        pending
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />
    )

    expect(screen.getByRole('button', { name: 'Delete Permanently' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))
    await user.keyboard('{Escape}')
    fireEvent.click(document.body.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!)

    expect(onConfirm).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('confirms a topic or session by name with no cascade checkbox', async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    const onOpenChange = vi.fn()

    render(
      <PermanentConversationDeleteDialog
        target="topic"
        name="Notes"
        open
        pending={false}
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />
    )

    expect(screen.getByRole('dialog', { name: 'Permanently delete "Notes"?' })).toBeInTheDocument()
    expect(screen.getByText(/This topic and all of its messages will be permanently deleted/)).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(onConfirm).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onConfirm).not.toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('warns that a session in an app-managed workspace also deletes its folder from disk', () => {
    const { rerender } = render(
      <PermanentConversationDeleteDialog
        target="session"
        workspace={{ type: 'system', path: '/data/Agents/system/ws-1' }}
        name="Deploy"
        open
        pending={false}
        onOpenChange={() => {}}
        onConfirm={() => {}}
      />
    )

    expect(screen.getByText(/its sub-conversations will be permanently deleted/)).toBeInTheDocument()
    expect(screen.getByText(/working folder will also be deleted from disk/)).toBeInTheDocument()

    rerender(
      <PermanentConversationDeleteDialog
        target="session"
        workspace={{ type: 'user', path: '/Users/jd/project' }}
        name="Deploy"
        open
        pending={false}
        onOpenChange={() => {}}
        onConfirm={() => {}}
      />
    )

    expect(screen.queryByText(/working folder will also be deleted from disk/)).not.toBeInTheDocument()
    expect(screen.getByText(/\/Users\/jd\/project/)).toBeInTheDocument()
  })

  describe('session with an unreleased workspace environment', () => {
    const workspace = {
      type: 'user' as const,
      path: '/Users/jd/project'
    }
    const environment = {
      id: 'env-1',
      path: '/worktrees/feature',
      releasedAt: null
    }

    function inspectWith(result: { inUse?: boolean; risks?: Array<{ messageKey: string }> }) {
      ipcRequest.mockImplementation(async (route: string) =>
        route === 'agent.workspace.environment.inspect_release'
          ? {
              available: true,
              inUse: result.inUse ?? false,
              pluginId: 'vcs',
              risks: result.risks ?? [],
              options: [{ id: 'deleteBranch', labelKey: 'Delete branch', defaultChecked: true }]
            }
          : undefined
      )
    }

    function renderDialog(onConfirm: () => void) {
      render(
        <PermanentConversationDeleteDialog
          target="session"
          workspace={workspace}
          environment={environment}
          sessionId="session-1"
          name="Deploy"
          open
          pending={false}
          onOpenChange={() => {}}
          onConfirm={onConfirm}
        />
      )
    }

    beforeEach(() => ipcRequest.mockReset())

    it('removes a clean environment with the provisioner options after deleting the session', async () => {
      const user = userEvent.setup()
      const order: string[] = []
      ipcRequest.mockImplementation(async (route: string) => {
        order.push(route)
        return route === 'agent.workspace.environment.inspect_release'
          ? {
              available: true,
              inUse: false,
              pluginId: 'vcs',
              risks: [],
              options: [{ id: 'deleteBranch', labelKey: 'Delete branch', defaultChecked: true }]
            }
          : undefined
      })
      renderDialog(() => void order.push('delete'))

      expect(await screen.findByRole('checkbox', { name: 'Also remove the isolated copy' })).toBeChecked()
      await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))

      await waitFor(() =>
        expect(ipcRequest).toHaveBeenCalledWith('agent.workspace.environment.release', {
          environmentId: 'env-1',
          keepFiles: false,
          force: false,
          options: { deleteBranch: true }
        })
      )
      expect(order).toEqual([
        'agent.workspace.environment.inspect_release',
        'delete',
        'agent.workspace.environment.release'
      ])
    })

    it('keeps an environment with risks unless the user opts in, and forces removal only then', async () => {
      const user = userEvent.setup()
      inspectWith({ risks: [{ messageKey: 'Unpushed commits' }] })
      renderDialog(() => {})

      const remove = await screen.findByRole('checkbox', { name: 'Also remove the isolated copy' })
      expect(remove).not.toBeChecked()
      await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))
      await waitFor(() =>
        expect(ipcRequest).toHaveBeenCalledWith('agent.workspace.environment.release', {
          environmentId: 'env-1',
          keepFiles: true,
          force: false,
          options: {}
        })
      )

      cleanup()
      ipcRequest.mockClear()
      renderDialog(() => {})
      await user.click(await screen.findByRole('checkbox', { name: 'Also remove the isolated copy' }))
      expect(screen.getByText('Unpushed commits')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))
      await waitFor(() =>
        expect(ipcRequest).toHaveBeenCalledWith('agent.workspace.environment.release', {
          environmentId: 'env-1',
          keepFiles: false,
          force: true,
          options: { deleteBranch: true },
          confirmedRisks: [{ messageKey: 'Unpushed commits' }]
        })
      )
    })

    it('shows inspection failure with retry and records keepFiles on confirm when inspect_release fails', async () => {
      const user = userEvent.setup()
      const onConfirm = vi.fn()
      toastError.mockClear()
      ipcRequest.mockImplementation(async (route: string) => {
        if (route === 'agent.workspace.environment.inspect_release') {
          throw new Error('ipc failed')
        }
        if (route === 'agent.workspace.environment.release') {
          throw Object.assign(new Error('in use'), { code: 'WORKSPACE_ENVIRONMENT_IN_USE' })
        }
        return undefined
      })

      renderDialog(onConfirm)

      expect(await screen.findByText(/Could not inspect this isolated copy/)).toBeInTheDocument()
      expect(screen.queryByText(/Other conversations still use/)).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()

      // Confirm while failed must still record keepFiles and quietly ignore IN_USE if another session holds it.
      await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))
      await waitFor(() =>
        expect(ipcRequest).toHaveBeenCalledWith('agent.workspace.environment.release', {
          environmentId: 'env-1',
          keepFiles: true,
          force: false,
          options: {}
        })
      )
      expect(onConfirm).toHaveBeenCalled()
      expect(toastError).not.toHaveBeenCalled()

      // Clicking Retry re-invokes inspect_release and switches back to the normal UI once it succeeds.
      cleanup()
      ipcRequest.mockReset()
      let attempts = 0
      ipcRequest.mockImplementation(async (route: string) => {
        if (route === 'agent.workspace.environment.inspect_release') {
          attempts += 1
          if (attempts === 1) throw new Error('temporary failure')
          return {
            available: true,
            inUse: false,
            pluginId: 'vcs',
            risks: [],
            options: []
          }
        }
        return undefined
      })
      renderDialog(vi.fn())
      await user.click(await screen.findByRole('button', { name: 'Retry' }))
      expect(await screen.findByRole('checkbox', { name: 'Also remove the isolated copy' })).toBeChecked()
    })

    it('shows a dedicated notice when release rejects with new unconfirmed risks', async () => {
      const user = userEvent.setup()
      ipcRequest.mockImplementation(async (route: string) => {
        if (route === 'agent.workspace.environment.inspect_release') {
          return {
            available: true,
            inUse: false,
            pluginId: 'vcs',
            risks: [{ messageKey: 'Unpushed commits' }],
            options: []
          }
        }
        if (route === 'agent.workspace.environment.release') {
          throw Object.assign(new Error('Releasing would lose work'), {
            code: 'WORKSPACE_ENVIRONMENT_RELEASE_RISKS'
          })
        }
        return undefined
      })

      renderDialog(vi.fn())
      await user.click(await screen.findByRole('checkbox', { name: 'Also remove the isolated copy' }))
      await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))

      await waitFor(() =>
        expect(toastError).toHaveBeenCalledWith({
          title:
            'The conversation was deleted, but new unsaved changes were found in the isolated copy, so it was kept.'
        })
      )
    })

    it('updates mounted plugin risk and option labels when the plugin i18n bundle arrives late', async () => {
      const user = userEvent.setup()
      const ns = getPluginI18nNamespace('vcs')
      try {
        ipcRequest.mockImplementation(async (route: string) =>
          route === 'agent.workspace.environment.inspect_release'
            ? {
                available: true,
                inUse: false,
                pluginId: 'vcs',
                risks: [{ messageKey: 'vcs.risk.dirty' }],
                options: [{ id: 'deleteBranch', labelKey: 'vcs.option.delete_branch', defaultChecked: true }]
              }
            : undefined
        )
        renderDialog(vi.fn())

        await user.click(await screen.findByRole('checkbox', { name: 'Also remove the isolated copy' }))
        expect(screen.getByText('vcs.risk.dirty')).toBeInTheDocument()
        expect(screen.getByRole('checkbox', { name: 'vcs.option.delete_branch' })).toBeInTheDocument()

        act(() => {
          i18n.addResourceBundle(
            'en-US',
            ns,
            { 'vcs.risk.dirty': 'Uncommitted changes remain', 'vcs.option.delete_branch': 'Delete worktree branch' },
            true,
            true
          )
        })

        expect(await screen.findByText('Uncommitted changes remain')).toBeInTheDocument()
        expect(screen.getByRole('checkbox', { name: 'Delete worktree branch' })).toBeInTheDocument()
      } finally {
        i18n.removeResourceBundle('en-US', ns)
      }
    })

    it('leaves an environment that other conversations still use alone', async () => {
      const user = userEvent.setup()
      const onConfirm = vi.fn()
      inspectWith({ inUse: true })
      renderDialog(onConfirm)

      expect(await screen.findByText(/Other conversations still use this isolated copy/)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))

      await waitFor(() => expect(onConfirm).toHaveBeenCalled())
      expect(ipcRequest).not.toHaveBeenCalledWith('agent.workspace.environment.release', expect.anything())
    })

    it('forwards environment and sessionId through permanentDeletePopup to offer remove-or-keep and release', async () => {
      const user = userEvent.setup()
      const action = vi.fn().mockResolvedValue(undefined)
      inspectWith({ risks: [] })
      render(<PopupHost />)

      let result!: Promise<boolean>
      act(() => {
        result = permanentDeletePopup.show({
          kind: 'conversation',
          target: 'session',
          workspace,
          environment,
          sessionId: 'session-1',
          name: 'Deploy',
          action
        })
      })

      expect(await screen.findByRole('checkbox', { name: 'Also remove the isolated copy' })).toBeChecked()
      expect(ipcRequest).toHaveBeenCalledWith('agent.workspace.environment.inspect_release', {
        environmentId: 'env-1',
        excludeSessionId: 'session-1'
      })

      await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))
      await expect(result).resolves.toBe(true)
      expect(action).toHaveBeenCalledOnce()
      expect(ipcRequest).toHaveBeenCalledWith('agent.workspace.environment.release', {
        environmentId: 'env-1',
        keepFiles: false,
        force: false,
        options: { deleteBranch: true }
      })
    })
  })

  it('does not delete a conversation until the permanent action is confirmed', async () => {
    const user = userEvent.setup()
    const action = vi.fn()
    render(<PopupHost />)

    let result!: Promise<boolean>
    act(() => {
      result = permanentDeletePopup.show({ kind: 'conversation', target: 'topic', name: 'Notes', action })
    })

    expect(await screen.findByRole('dialog', { name: 'Permanently delete "Notes"?' })).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(action).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await expect(result).resolves.toBe(false)
    expect(action).not.toHaveBeenCalled()
  })

  it('runs the conversation action once when permanent delete is confirmed', async () => {
    const user = userEvent.setup()
    const action = vi.fn()
    render(<PopupHost />)

    let result!: Promise<boolean>
    act(() => {
      result = permanentDeletePopup.show({ kind: 'conversation', target: 'topic', name: 'Notes', action })
    })

    await user.click(await screen.findByRole('button', { name: 'Delete Permanently' }))
    await expect(result).resolves.toBe(true)
    expect(action).toHaveBeenCalledOnce()
  })

  it.each([false, true])(
    'offers to delete the task bound to a session and passes the choice (%s)',
    async (deleteBoundTask) => {
      const user = userEvent.setup()
      const action = vi.fn()
      render(<PopupHost />)

      let result!: Promise<boolean>
      act(() => {
        result = permanentDeletePopup.show({
          kind: 'conversation',
          target: 'session',
          name: 'Inbox',
          boundTaskNames: ['Daily digest'],
          action
        })
      })

      const checkbox = await screen.findByRole('checkbox', { name: 'Also delete this scheduled task' })
      expect(checkbox).not.toBeChecked()
      expect(document.body).toHaveTextContent(/This conversation is bound to scheduled task Daily digest/)
      if (deleteBoundTask) await user.click(checkbox)
      await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))
      await expect(result).resolves.toBe(true)
      expect(action).toHaveBeenCalledExactlyOnceWith(deleteBoundTask)
    }
  )

  it('keeps a second permanent-delete request on the same open confirmation', async () => {
    const user = userEvent.setup()
    const action = vi.fn()
    const ignored = vi.fn()
    render(<PopupHost />)

    let result!: Promise<boolean>
    let duplicate!: Promise<boolean>
    act(() => {
      result = permanentDeletePopup.show({ kind: 'conversation', target: 'topic', name: 'Notes', action })
      duplicate = permanentDeletePopup.show({
        kind: 'owner',
        type: 'agent',
        name: 'Dispatch',
        action: ignored
      })
    })
    expect(duplicate).toBe(result)
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()

    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    await expect(result).resolves.toBe(false)
    expect(action).not.toHaveBeenCalled()
    expect(ignored).not.toHaveBeenCalled()
  })

  it('submits one owner cascade when confirm is activated again before pending renders', async () => {
    let finish!: () => void
    const action = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    render(<PopupHost />)

    let result!: Promise<boolean>
    act(() => {
      result = permanentDeletePopup.show({ kind: 'owner', type: 'assistant', name: 'Field Notes', action })
    })

    const confirm = await screen.findByRole('button', { name: 'Delete Permanently' })
    expect(action).not.toHaveBeenCalled()
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    expect(action).toHaveBeenCalledExactlyOnceWith(false)

    finish()
    await expect(result).resolves.toBe(true)
    expect(action).toHaveBeenCalledOnce()
  })

  it('stays open when a permanent delete fails and completes on a later confirm', async () => {
    const user = userEvent.setup()
    const error = new Error('delete failed')
    const action = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(undefined)
    render(<PopupHost />)

    let result!: Promise<boolean>
    act(() => {
      result = permanentDeletePopup.show({ kind: 'conversation', target: 'topic', name: 'Notes', action })
    })

    await user.click(await screen.findByRole('button', { name: 'Delete Permanently' }))
    await waitFor(() => {
      expect(toastError).toHaveBeenCalledWith({
        title: i18n.t('common.error'),
        description: formatErrorMessage(error)
      })
    })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(action).toHaveBeenCalledOnce()

    await user.click(screen.getByRole('button', { name: 'Delete Permanently' }))
    await expect(result).resolves.toBe(true)
    expect(action).toHaveBeenCalledTimes(2)
  })

  it('dismisses on the first Cancel after a failed confirm without deleting again', async () => {
    const user = userEvent.setup()
    const error = new Error('delete failed')
    const action = vi.fn().mockRejectedValue(error)
    render(<PopupHost />)

    let result!: Promise<boolean>
    act(() => {
      result = permanentDeletePopup.show({ kind: 'conversation', target: 'topic', name: 'Notes', action })
    })

    await user.click(await screen.findByRole('button', { name: 'Delete Permanently' }))
    await waitFor(() => {
      expect(toastError).toHaveBeenCalledWith({
        title: i18n.t('common.error'),
        description: formatErrorMessage(error)
      })
    })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(action).toHaveBeenCalledOnce()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await expect(result).resolves.toBe(false)
    expect(action).toHaveBeenCalledOnce()
  })
})
