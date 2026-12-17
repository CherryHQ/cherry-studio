import { expect, it, vi } from 'vitest'

import {
  createPluginApi,
  type AgentSessionSummary,
  type CreateAgentSessionInput,
  type HostApiContract,
  type HostApiTransport,
  type HostOperation,
  type WorkspaceEnvironmentProgress
} from '../../src/api'

function fixture() {
  const lifetime = new AbortController()
  const session: AgentSessionSummary = {
    id: 's',
    name: 'Test',
    agentId: 'a',
    workspaceId: null,
    workspacePath: null,
    environmentId: null,
    environmentName: null,
    updatedAt: 'now'
  }
  const pending = Promise.withResolvers<AgentSessionSummary>()
  const onAbort = vi.fn()
  let lastProgress: ((progress: WorkspaceEnvironmentProgress) => void) | undefined
  let submitResult = false
  const calls: Array<{ path: readonly string[]; input: unknown }> = []

  async function dispatch(
    path: readonly string[],
    input: unknown,
    options?: {
      readonly signal?: { addEventListener(type: 'abort', cb: () => void, opts?: { once?: boolean }): void }
      readonly onProgress?: (progress: WorkspaceEnvironmentProgress) => void
    }
  ): Promise<unknown> {
    calls.push({ path, input })
    const key = path.join('.')
    if (key === 'agent.list') return []
    if (key === 'agent.sessions.get') return null
    if (key === 'agent.sessions.create') {
      const createInput = input as CreateAgentSessionInput
      if (!createInput.provisioner) return session
      lastProgress = options?.onProgress
      options?.signal?.addEventListener('abort', onAbort, { once: true })
      return pending.promise
    }
    if (key === 'agent.turns.submit') return submitResult
    if (key === 'agent.turns.cancel') return undefined
    if (key === 'workspace.list') return []
    if (key === 'workspace.register') {
      const { path: dir, name } = input as { path: string; name?: string }
      return { id: 'w', path: dir, name: name ?? 'repo' }
    }
    throw new Error(`Unexpected path: ${key}`)
  }

  const transport = { call: dispatch } as unknown as HostApiTransport<HostApiContract>

  return {
    transport,
    lifetime,
    session,
    pending,
    onAbort,
    calls,
    emitProgress: (progress: WorkspaceEnvironmentProgress) => lastProgress?.(progress),
    setSubmitResult: (value: boolean) => {
      submitResult = value
    }
  }
}

it('runs domain commands through one typed HostApiTransport without Electron, database or React bindings', async () => {
  const { transport, lifetime, session, calls } = fixture()
  const { agent, workspace } = createPluginApi(transport, lifetime.signal)
  const input: CreateAgentSessionInput = { agentId: 'a', name: 'Test' }
  expect(await agent.sessions.create(input)).toEqual(session)
  expect(calls[0]).toEqual({ path: ['agent', 'sessions', 'create'], input })
  expect(await agent.turns.submit('s', 'Hello')).toBe(false)
  expect(await workspace.register('/repo')).toMatchObject({ path: '/repo', name: 'repo' })
  const list = workspace.list
  lifetime.abort()
  await expect(list()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  expect(calls.some((call) => call.path.join('.') === 'workspace.list')).toBe(false)
})

it('forwards CreateAgentSessionInput directly, cancels once, and isolates progress observer errors', async () => {
  const { transport, lifetime, onAbort, pending, calls, emitProgress } = fixture()
  const { agent } = createPluginApi(transport, lifetime.signal)
  const user = new AbortController()
  const observed: string[] = []
  const onProgress = vi.fn((progress: WorkspaceEnvironmentProgress) => {
    observed.push(progress.stageKey)
    if (progress.stageKey === 'boom') throw new Error('observer failure')
  })
  const provisionInput: CreateAgentSessionInput = {
    agentId: 'a',
    name: 'Test',
    workspaceId: 'w',
    provisioner: { pluginId: 'p', provisionerId: 'checkout', options: { branch: 'main' } }
  }
  const request = agent.sessions.create(provisionInput, { signal: user.signal, onProgress })
  expect(calls[0]).toEqual({ path: ['agent', 'sessions', 'create'], input: provisionInput })
  emitProgress({ stageKey: 'boom' })
  emitProgress({ stageKey: 'still-running' })
  user.abort()
  lifetime.abort()
  emitProgress({ stageKey: 'late' })
  pending.reject(new Error('cancelled'))
  await expect(request).rejects.toThrow('cancelled')
  expect(observed).toEqual(['boom', 'still-running'])
  expect(onAbort).toHaveBeenCalledOnce()
})

it('snapshots page context before dispatch, detaches listeners after completion, and scopes renderer window commands by domain', async () => {
  const { transport, lifetime, pending, session, onAbort, calls, emitProgress, setSubmitResult } = fixture()
  const open = vi.fn()
  const requestDeletion = vi.fn(async () => true)
  const pickDirectory = vi.fn(async () => '/picked')
  const notify = vi.fn()
  const openExternalUrl = vi.fn(async () => {})
  const api = createPluginApi(transport, lifetime.signal, {
    agent: { sessions: { open, requestDeletion } },
    files: { pickDirectory },
    window: { notify, openExternalUrl }
  })
  const progress = vi.fn()
  const created = api.agent.sessions.create(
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
  emitProgress({ stageKey: 'late' })
  expect(progress).not.toHaveBeenCalled()

  const page = [{ id: 'file', content: 'first' }]
  setSubmitResult(true)
  const accepted = api.agent.turns.submit('s', 'Review', page)
  page[0].content = 'changed'
  await expect(accepted).resolves.toBe(true)
  expect(calls.at(-1)).toEqual({
    path: ['agent', 'turns', 'submit'],
    input: { sessionId: 's', text: 'Review', context: [{ id: 'file', content: 'first' }] }
  })

  api.agent.sessions.open('s')
  expect(open).toHaveBeenCalledWith('s')
  expect(await api.agent.sessions.requestDeletion('s')).toBe(true)
  expect(await api.files.pickDirectory()).toBe('/picked')
  api.window.notify({ level: 'info', title: 'Saved' })
  expect(notify).toHaveBeenCalledWith({ level: 'info', title: 'Saved' })
  await expect(api.window.openExternalUrl('https://example.org/')).resolves.toBeUndefined()
  expect(openExternalUrl).toHaveBeenCalledWith('https://example.org/')

  lifetime.abort()
  expect(onAbort).not.toHaveBeenCalled()
  expect(() => api.agent.sessions.open('s')).toThrow()
  expect(() => api.window.notify({ level: 'warn', title: 'Late' })).toThrow()
  await expect(api.agent.sessions.requestDeletion('s')).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  await expect(api.files.pickDirectory()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  await expect(api.window.openExternalUrl('https://example.org/')).rejects.toMatchObject({ code: 'UNAVAILABLE' })
})

it('supports extending custom host domains via HostApiTransport without changing SDK root', async () => {
  type NotesContract = {
    readonly read: HostOperation<{ readonly id: string }, { readonly title: string }>
  }
  const seen: Array<{ path: readonly string[]; input: unknown }> = []
  const transport: HostApiTransport<{ readonly notes: NotesContract }> = {
    async call(path, input) {
      seen.push({ path, input })
      return { title: `Note ${input.id}` }
    }
  }
  await expect(transport.call(['notes', 'read'], { id: '42' })).resolves.toEqual({ title: 'Note 42' })
  expect(seen).toEqual([{ path: ['notes', 'read'], input: { id: '42' } }])
})
