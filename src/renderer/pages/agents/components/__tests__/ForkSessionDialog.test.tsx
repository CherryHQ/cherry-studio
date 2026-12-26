import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import { dataApiService } from '@data/DataApiService'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { workspaceEnvironmentCatalogService as catalog } from '@renderer/services/agents'
import { menuRegistryService } from '@renderer/services/command'
import * as navigation from '@renderer/services/mainWindowNavigation'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { EventPayload } from '@shared/ipc/types'

import { forkChoices, type ForkSource } from '../../contributions/forkSession'
import { forkTargets, useForkTargets } from '../../contributions/forkTargets'
import { ForkSessionForm } from '../ForkSessionDialog'

vi.unmock('@cherrystudio/ui')

const timestamps = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }
const source: ForkSource = {
  id: 'session',
  agentId: 'agent',
  workspaceId: 'workspace',
  workspace: { id: 'workspace', path: '/project', name: 'project', type: 'user', orderKey: 'a', ...timestamps },
  environmentId: 'working',
  environment: {
    id: 'working',
    workspaceId: 'workspace',
    name: 'Other copy',
    path: '/copies/other',
    pluginId: 'isolate',
    provisionerId: 'copy',
    releasedAt: null,
    ...timestamps
  }
}
const provisioner = { pluginId: 'isolate', provisionerId: 'copy', labelKey: 'New copy' }

afterEach(() => vi.restoreAllMocks())

describe('Fork targets', () => {
  it('offers only current checkout and provisioners, not existing environments', () => {
    const data = {
      workspacePath: '/project',
      workspaceId: 'workspace',
      loading: false,
      environments: [source.environment!],
      provisioners: [provisioner]
    }
    expect(forkChoices(i18n.t, source, data).map((choice) => choice.target)).toEqual([
      { kind: 'inherit' },
      { kind: 'provision', pluginId: 'isolate', provisionerId: 'copy', options: {} }
    ])
  })

  it('keeps the same subscription through menu state changes and releases it on workspace change', () => {
    const { result, rerender } = renderHook(
      ({ source, enabled }: { source: ForkSource; enabled: boolean }) =>
        useForkTargets(i18n.t, source)('checkpoint', enabled),
      { initialProps: { source, enabled: true } }
    )
    const subscribe = result.current?.subscribeContributions
    expect(subscribe).toBeTypeOf('function')
    rerender({ source: { ...source }, enabled: false })
    expect(result.current?.subscribeContributions).toBe(subscribe)
    rerender({ source: { ...source, workspaceId: 'another' }, enabled: true })
    expect(result.current?.subscribeContributions).not.toBe(subscribe)
  })

  it('does not query provisioners or environments for a system workspace', () => {
    const request = vi.spyOn(ipcApi, 'request')
    const system: ForkSource = {
      ...source,
      workspace: { ...source.workspace, type: 'system' },
      environment: null,
      environmentId: null
    }
    render(<ForkSessionForm source={system} messageId="checkpoint" initialChoice="inherit" open resolve={vi.fn()} />)
    expect(screen.getByRole('button', { name: i18n.t('agent_session_fork.label') })).toBeEnabled()
    expect(request).not.toHaveBeenCalled()
  })

  it('uses the session tip only for row commands and never substitutes the active message for a selected checkpoint', async () => {
    const request = vi.spyOn(ipcApi, 'request').mockResolvedValue({ sessionId: 'fork' })
    const open = vi.spyOn(navigation, 'openRoute').mockImplementation(() => {})
    const read = vi.spyOn(dataApiService, 'get').mockResolvedValue({
      items: [{ id: 'tip', role: 'assistant', status: 'success', historyActions: { fork: null } }]
    })
    vi.spyOn(catalog, 'getSnapshot').mockReturnValue({
      workspacePath: '/project',
      workspaceId: 'workspace',
      loading: false,
      environments: [],
      provisioners: []
    })
    const row = forkTargets(i18n.t, { ...source, environmentId: null, environment: null })
    const { items } = menuRegistryService.resolve('agent.session.context', row.target, {}, row.contributions)
    expect(items).toMatchObject([
      { type: 'command', label: i18n.t('agent_session_fork.label'), command: 'agent.session.fork', args: 'inherit' }
    ])
    await row.run(row.target, 'inherit')
    expect(request).toHaveBeenCalledWith('ai.agent.session.fork', {
      sourceSessionId: 'session',
      messageId: 'tip',
      targetEnvironment: { kind: 'inherit' }
    })
    const message = forkTargets(i18n.t, source, 'selected')
    const targets = menuRegistryService.resolve('agent.message.footer', message.target, {}, message.contributions)
    expect(targets.items).toMatchObject([
      {
        type: 'command',
        label: i18n.t('agent_session_fork.label'),
        command: 'agent.session.fork',
        args: 'inherit'
      }
    ])
    await message.run(message.target, 'inherit')
    expect(request).toHaveBeenLastCalledWith('ai.agent.session.fork', {
      sourceSessionId: 'session',
      messageId: 'selected',
      targetEnvironment: { kind: 'inherit' }
    })
    expect(read).toHaveBeenCalledOnce()
    expect(open).toHaveBeenCalledTimes(2)
  })
  it('keeps a disabled checkpoint disabled and refuses a stale native selection for another session', async () => {
    const request = vi.spyOn(ipcApi, 'request')
    vi.spyOn(catalog, 'getSnapshot').mockReturnValue({
      workspacePath: '/project',
      workspaceId: 'workspace',
      loading: false,
      environments: [],
      provisioners: []
    })
    const disabled = forkTargets(i18n.t, source, 'ineligible', false, 'Unsupported checkpoint')
    expect(
      menuRegistryService.resolve('agent.message.footer', disabled.target, {}, disabled.contributions).items
    ).toMatchObject([{ enabled: false, disabledReason: 'Unsupported checkpoint' }])
    await disabled.run(disabled.target, 'inherit')
    const active = forkTargets(i18n.t, source, 'eligible')
    await active.run({ ...active.target, sessionId: 'different' }, 'inherit')
    expect(request).not.toHaveBeenCalled()
  })
  it.each(['history_missing', 'cancelled'] as const)(
    'reports dialog failures except cancellation: %s',
    async (reason) => {
      const resolve = vi.fn()
      const onForkFailed = vi.fn()
      vi.spyOn(ipcApi, 'request').mockImplementation(async (route: string) => {
        if (route === 'agent.workspace.environment.list_provisioners') return []
        if (route === 'agent.workspace.environment.list_by_workspace')
          return { workspacePath: '/project', environments: [] }
        throw new IpcError(aiErrorCodes.AI_AGENT_SESSION_FORK_FAILED, 'fork failed', { reason })
      })
      render(
        <ForkSessionForm
          source={source}
          messageId="checkpoint"
          initialChoice="inherit"
          open
          resolve={resolve}
          onForkFailed={onForkFailed}
        />
      )
      const submit = screen.getByRole('button', { name: i18n.t('agent_session_fork.label') })
      await waitFor(() => expect(submit).toBeEnabled())
      await userEvent.setup().click(submit)
      if (reason === 'cancelled') {
        expect(resolve).toHaveBeenCalledWith(false)
        expect(onForkFailed).not.toHaveBeenCalled()
      } else {
        expect(await screen.findByText(i18n.t('agent_session_fork.history_missing'))).toBeVisible()
        expect(onForkFailed).toHaveBeenCalledTimes(1)
      }
    }
  )

  it('passes the source copy to the options slot, submits controlled options and cancels only its own operation', async () => {
    const user = userEvent.setup()
    const resolve = vi.fn()
    const events: Array<(event: EventPayload<'agent.workspace.environment.progress'>) => void> = []
    vi.spyOn(window.api.ipcApi, 'on').mockImplementation((event, listener) => {
      if (event === 'agent.workspace.environment.progress') events.push(listener)
      return () => {}
    })
    const result = Promise.withResolvers<{ sessionId: string }>()
    const request = vi.spyOn(ipcApi, 'request').mockImplementation(async (route: string) => {
      if (route === 'agent.workspace.environment.list_provisioners') return [provisioner]
      if (route === 'agent.workspace.environment.list_by_workspace')
        return { workspacePath: '/project', environments: [] }
      if (route === 'ai.agent.session.fork') return result.promise
      if (route === 'ai.agent.session.fork.cancel') return true
      throw new Error(route)
    })
    const registration = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: provisioner.pluginId,
        setup(ctx) {
          ctx.slots.register(agentWorkspaceProvisionerOptionsSlot, {
            id: 'select',
            provisionerId: 'copy',
            component: ({ intent, sourceWorkingDirectory, parentPath, onChange }) => (
              <button type="button" onClick={() => onChange({ baseRef: 'release' })}>
                {intent} {sourceWorkingDirectory} {parentPath}
              </button>
            )
          })
        }
      })
    )
    try {
      const view = render(
        <ForkSessionForm
          source={source}
          messageId="checkpoint"
          initialChoice={JSON.stringify(['isolate', 'copy'])}
          open
          resolve={resolve}
        />
      )
      await user.click(await screen.findByRole('button', { name: 'fork /copies/other /project' }))
      await user.click(screen.getByRole('button', { name: i18n.t('agent_session_fork.label') }))
      expect(request).toHaveBeenCalledWith('ai.agent.session.fork', {
        sourceSessionId: 'session',
        messageId: 'checkpoint',
        operationId: expect.any(String),
        targetEnvironment: {
          kind: 'provision',
          pluginId: 'isolate',
          provisionerId: 'copy',
          options: { baseRef: 'release' }
        }
      })
      const input = request.mock.calls.find(([name]) => name === 'ai.agent.session.fork')?.[1] as {
        operationId: string
      }
      act(() => {
        for (const event of events) {
          event({ operationId: input.operationId, progress: { stageKey: 'Preparing', completed: 1, total: 4 } })
          event({ operationId: 'other', progress: { stageKey: 'Wrong', completed: 3, total: 4 } })
        }
      })
      expect(screen.getByRole('status')).toHaveTextContent('1/4')
      await user.click(screen.getByRole('button', { name: i18n.t('common.cancel') }))
      expect(request).toHaveBeenLastCalledWith('ai.agent.session.fork.cancel', { operationId: input.operationId })
      expect(resolve).not.toHaveBeenCalled()
      result.reject(new Error('Provisioner stopped'))
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Provisioner stopped'))
      view.unmount()
    } finally {
      registration.dispose()
    }
  })
})
