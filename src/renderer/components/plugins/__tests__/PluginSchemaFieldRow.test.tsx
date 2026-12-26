import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Activity } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { requestMock, ipcHandlers, clearPersistMock } = vi.hoisted(() => ({
  requestMock: vi.fn(),
  ipcHandlers: new Map<string, (payload: unknown) => void>(),
  clearPersistMock: vi.fn()
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: requestMock
  },
  useIpcOn: (event: string, handler: (payload: unknown) => void) => {
    ipcHandlers.set(event, handler)
  }
}))

vi.mock('@renderer/services/plugins/uiPluginRegistry', () => ({
  clearPluginUiPersistCache: clearPersistMock,
  usePluginNamespaceTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@renderer/components/SettingsPrimitives', () => ({
  SettingDivider: () => <hr />,
  SettingGroup: ({ children, id }: { children: React.ReactNode; id?: string }) => <section id={id}>{children}</section>,
  SettingRow: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SettingRowTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SettingTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}))

import { PluginSchemaSettingsSection } from '../PluginSchemaSettingsSection'

describe('PluginSchemaSettingsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ipcHandlers.clear()
  })

  it('reloads generation on plugin.storage_cleared, notifies parent, and ignores stale same-generation reads overlapping a newer edit', async () => {
    const onStorageCleared = vi.fn()
    let resolveDelayedReload!: (value: { generation: number; values: Record<string, unknown> }) => void
    const delayedReload = new Promise<{ generation: number; values: Record<string, unknown> }>((resolve) => {
      resolveDelayedReload = resolve
    })

    requestMock
      .mockResolvedValueOnce({ generation: 1, values: { 'worktree.branchPrefix': 'old/' } })
      .mockImplementationOnce(() => delayedReload)
      .mockResolvedValueOnce(undefined)

    render(
      <PluginSchemaSettingsSection
        pluginId="builtin.vcs"
        onStorageCleared={onStorageCleared}
        schema={[
          {
            key: 'worktree.branchPrefix',
            type: 'string',
            labelKey: 'settings.worktree.branch_prefix',
            defaultValue: 'wt/'
          }
        ]}
      />
    )

    const input = await screen.findByDisplayValue('old/')
    ipcHandlers.get('plugin.storage_cleared')?.({ pluginId: 'builtin.vcs', scope: 'data', generation: 2 })

    await waitFor(() => expect(clearPersistMock).toHaveBeenCalledWith('builtin.vcs', 'data'))
    expect(onStorageCleared).toHaveBeenCalledOnce()
    await waitFor(() => expect(requestMock).toHaveBeenCalledTimes(2))

    fireEvent.change(input, { target: { value: 'feat/' } })
    fireEvent.blur(input)

    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith('plugin.settings.set', {
        pluginId: 'builtin.vcs',
        key: 'worktree.branchPrefix',
        value: 'feat/',
        generation: 2
      })
    )

    // Delayed pre-edit snapshot under generation 2 must not overwrite the newly saved value.
    resolveDelayedReload({ generation: 2, values: { 'worktree.branchPrefix': '' } })
    await Promise.resolve()
    expect(screen.getByDisplayValue('feat/')).toBeInTheDocument()
  })

  it('rolls back only the failed key on overlapping saves and recovers after saves settle', async () => {
    let rejectFirstSave!: (reason: Error) => void
    let resolveSecondSave!: () => void
    const firstSave = new Promise<void>((_resolve, reject) => {
      rejectFirstSave = reject
    })
    const secondSave = new Promise<void>((resolve) => {
      resolveSecondSave = resolve
    })

    requestMock.mockImplementation((route: string, input?: { key?: string }) => {
      if (route === 'plugin.settings.get') {
        const callCount = requestMock.mock.calls.filter(([r]) => r === 'plugin.settings.get').length
        return Promise.resolve(
          callCount === 1
            ? { generation: 1, values: { 'worktree.branchPrefix': 'init/', 'worktree.rootDir': '/init' } }
            : { generation: 1, values: { 'worktree.branchPrefix': 'init/', 'worktree.rootDir': '/next' } }
        )
      }
      if (route === 'plugin.settings.set' && input?.key === 'worktree.branchPrefix') return firstSave
      if (route === 'plugin.settings.set' && input?.key === 'worktree.rootDir') return secondSave
      return Promise.resolve(undefined)
    })

    render(
      <PluginSchemaSettingsSection
        pluginId="builtin.vcs"
        schema={[
          {
            key: 'worktree.branchPrefix',
            type: 'string',
            labelKey: 'settings.worktree.branch_prefix',
            defaultValue: 'wt/'
          },
          {
            key: 'worktree.rootDir',
            type: 'string',
            labelKey: 'settings.worktree.root_dir',
            defaultValue: ''
          }
        ]}
      />
    )

    const prefixInput = await screen.findByDisplayValue('init/')
    const rootInput = await screen.findByDisplayValue('/init')

    fireEvent.change(prefixInput, { target: { value: 'bad/' } })
    fireEvent.blur(prefixInput)
    fireEvent.change(rootInput, { target: { value: '/next' } })
    fireEvent.blur(rootInput)

    resolveSecondSave()
    rejectFirstSave(new Error('save failed'))

    await waitFor(() => expect(screen.getByDisplayValue('init/')).toBeInTheDocument())
    expect(screen.getByDisplayValue('/next')).toBeInTheDocument()
    await waitFor(() => expect(requestMock.mock.calls.filter(([r]) => r === 'plugin.settings.get')).toHaveLength(2))
  })

  it('does not revert a newer pending save to the same key when an earlier write fails', async () => {
    let rejectFirstSave!: (reason: Error) => void
    let resolveSecondSave!: () => void
    const firstSave = new Promise<void>((_resolve, reject) => {
      rejectFirstSave = reject
    })
    const secondSave = new Promise<void>((resolve) => {
      resolveSecondSave = resolve
    })

    requestMock.mockImplementation((route: string, input?: { value?: unknown }) => {
      if (route === 'plugin.settings.get') {
        const callCount = requestMock.mock.calls.filter(([r]) => r === 'plugin.settings.get').length
        return Promise.resolve(
          callCount === 1
            ? { generation: 1, values: { 'worktree.branchPrefix': 'init/' } }
            : { generation: 1, values: { 'worktree.branchPrefix': 'good/' } }
        )
      }
      if (route === 'plugin.settings.set' && input?.value === 'bad/') return firstSave
      if (route === 'plugin.settings.set' && input?.value === 'good/') return secondSave
      return Promise.resolve(undefined)
    })

    render(
      <PluginSchemaSettingsSection
        pluginId="builtin.vcs"
        schema={[
          {
            key: 'worktree.branchPrefix',
            type: 'string',
            labelKey: 'settings.worktree.branch_prefix',
            defaultValue: 'wt/'
          }
        ]}
      />
    )

    const input = await screen.findByDisplayValue('init/')
    fireEvent.change(input, { target: { value: 'bad/' } })
    fireEvent.blur(input)
    fireEvent.change(input, { target: { value: 'good/' } })
    fireEvent.blur(input)

    // First write fails while second write is still pending: UI must keep 'good/' and defer recovery read.
    rejectFirstSave(new Error('oversized'))
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.getByDisplayValue('good/')).toBeInTheDocument()
    expect(requestMock.mock.calls.filter(([r]) => r === 'plugin.settings.get')).toHaveLength(1)

    // Once the newer write settles, recovery read runs and preserves 'good/'.
    resolveSecondSave()
    await waitFor(() => expect(requestMock.mock.calls.filter(([r]) => r === 'plugin.settings.get')).toHaveLength(2))
    expect(screen.getByDisplayValue('good/')).toBeInTheDocument()
  })

  it('disables fields when re-shown from <Activity mode="hidden"> until the fresh settings snapshot resolves', async () => {
    let resolveResumedRead!: (value: { generation: number; values: Record<string, unknown> }) => void
    const resumedRead = new Promise<{ generation: number; values: Record<string, unknown> }>((resolve) => {
      resolveResumedRead = resolve
    })

    requestMock
      .mockResolvedValueOnce({ generation: 1, values: { 'worktree.branchPrefix': 'init/' } })
      .mockImplementationOnce(() => resumedRead)

    const view = (visible: boolean) => (
      <Activity mode={visible ? 'visible' : 'hidden'}>
        <PluginSchemaSettingsSection
          pluginId="builtin.vcs"
          schema={[
            {
              key: 'worktree.branchPrefix',
              type: 'string',
              labelKey: 'settings.worktree.branch_prefix',
              defaultValue: 'wt/'
            }
          ]}
        />
      </Activity>
    )

    const rendered = render(view(true))
    const input = await screen.findByDisplayValue('init/')
    expect(input).toBeEnabled()

    rendered.rerender(view(false))
    rendered.rerender(view(true))
    expect(input).toBeDisabled()

    await act(async () => {
      resolveResumedRead({ generation: 2, values: {} })
    })
    await waitFor(() => expect(input).toBeEnabled())
    expect(input).toHaveValue('wt/')
  })
})
