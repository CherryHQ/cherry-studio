import { expect, it, vi } from 'vitest'

import { createPluginApi, type PluginHost } from '../../src/api'

function fixture() {
  const lifetime = new AbortController()
  const session = {
    id: 's',
    name: 'Test',
    agentId: 'a',
    workspaceId: null,
    workspacePath: null,
    environmentId: null,
    environmentName: null,
    updatedAt: 'now'
  }
  const pending = Promise.withResolvers<typeof session>()
  const cancel = vi.fn()
  const host: PluginHost = {
    listAgents: vi.fn(async () => []),
    getSession: vi.fn(async () => null),
    createSession: vi.fn(async () => session),
    provision: vi.fn(() => ({ result: pending.promise, cancel })),
    submit: vi.fn(async () => ({ mode: 'blocked' as const })),
    cancel: vi.fn(async () => {}),
    listWorkspaces: vi.fn(async () => []),
    registerWorkspace: vi.fn(async (path: string) => ({ id: 'w', path, name: 'repo' }))
  }
  return { host, lifetime, session, pending, cancel }
}

it('runs domain commands against a host with no Electron, database or React bindings', async () => {
  const { host, lifetime, session } = fixture()
  const { agent, workspace } = createPluginApi(host, lifetime.signal)
  const input = { agentId: 'a', name: 'Test' }
  expect(await agent.sessions.create(input)).toEqual(session)
  expect(host.createSession).toHaveBeenCalledWith(input)
  expect(host.provision).not.toHaveBeenCalled()
  expect(await agent.turns.submit('s', 'Hello')).toBe(false)
  expect(await workspace.register('/repo')).toMatchObject({ path: '/repo' })
  const list = workspace.list
  lifetime.abort()
  await expect(list()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  expect(host.listWorkspaces).not.toHaveBeenCalled()
})

it('forwards progress until cancelled and cancels the host operation only once', async () => {
  const { host, lifetime, cancel, pending } = fixture()
  const { agent } = createPluginApi(host, lifetime.signal)
  const user = new AbortController()
  const onProgress = vi.fn()
  const request = agent.sessions.create(
    {
      agentId: 'a',
      name: 'Test',
      workspaceId: 'w',
      provisioner: { pluginId: 'p', provisionerId: 'checkout', options: { branch: 'main' } }
    },
    { signal: user.signal, onProgress }
  )
  const [input, progress] = vi.mocked(host.provision).mock.calls[0]
  expect(input).toEqual({
    agentId: 'a',
    name: 'Test',
    workspaceId: 'w',
    pluginId: 'p',
    provisionerId: 'checkout',
    options: { branch: 'main' }
  })
  progress({ stageKey: 'starting' })
  user.abort()
  lifetime.abort()
  progress({ stageKey: 'late' })
  pending.reject(new Error('cancelled'))
  await expect(request).rejects.toThrow('cancelled')
  expect(cancel).toHaveBeenCalledOnce()
  expect(onProgress).toHaveBeenCalledOnce()
  expect(host.createSession).not.toHaveBeenCalled()
})

it('snapshots the selection before dispatch and releases provisioning listeners on completion', async () => {
  const { host, lifetime, pending, session, cancel } = fixture()
  const { agent } = createPluginApi(host, lifetime.signal)
  const progress = vi.fn()
  const created = agent.sessions.create(
    {
      agentId: 'a',
      name: 'Review',
      workspaceId: 'w',
      provisioner: { pluginId: 'p', provisionerId: 'checkout', options: {} }
    },
    { onProgress: progress }
  )
  pending.resolve(session)
  await expect(created).resolves.toBe(session)
  vi.mocked(host.provision).mock.calls[0][1]({ stageKey: 'late' })
  expect(progress).not.toHaveBeenCalled()
  const page = [{ id: 'file', content: 'first' }]
  vi.mocked(host.submit).mockResolvedValueOnce({ mode: 'started' })
  const accepted = agent.turns.submit('s', 'Review', page)
  page[0].content = 'changed'
  await expect(accepted).resolves.toBe(true)
  expect(host.submit).toHaveBeenCalledWith('s', 'Review', [{ id: 'file', content: 'first' }])
  lifetime.abort()
  expect(cancel).not.toHaveBeenCalled()
})
