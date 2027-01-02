import path from 'node:path'

import { Agent, Cursor, type AgentOptions } from '@cursor/sdk'
import { afterEach, expect, it, vi } from 'vitest'

import {
  completeCursorCompaction,
  cursorCommandCatalog,
  listCursorModels,
  openCursorSession,
  sendCursorTurn,
  type SDKAgent
} from '../src/adapter'

const env = {}
const readShellEnv = async () => ({})
const signal = new AbortController().signal

afterEach(() => vi.restoreAllMocks())

it.each([false, true])('keeps the completed Cursor summary only when fallback is %s', async (fallback) => {
  const outcome = await completeCursorCompaction({
    id: 'compact',
    async *stream() {
      yield { type: 'summary', agent_id: 'agent', run_id: 'compact', status: 'completed', fallback }
    },
    async wait() {
      return { id: 'compact', status: 'finished', result: '## Continue from the retained plan' }
    }
  })
  expect(outcome).toEqual({
    status: 'confirmed',
    value: fallback ? undefined : { summary: '## Continue from the retained plan' }
  })
})

it('uses the workspace Skill when an enabled user directory contains the same name', async () => {
  const workspace = path.resolve('project')
  const home = path.resolve('home')
  const catalog = await cursorCommandCatalog.listOffline({
    workspace,
    home,
    async readSkills(root) {
      if (root === path.join(workspace, '.cursor', 'skills'))
        return [{ name: 'review', description: 'Project review.', filePath: path.join(root, 'review', 'SKILL.md') }]
      if (root === path.join(home, '.agents', 'skills'))
        return [
          { name: 'review', description: 'User review.', filePath: path.join(root, 'review', 'SKILL.md') },
          { name: 'test', description: 'Run tests.', filePath: path.join(root, 'test', 'SKILL.md') }
        ]
      return []
    }
  })
  expect(catalog.map(({ name, description }) => ({ name, description }))).toEqual([
    { name: 'skill:review', description: 'Project review.' },
    { name: 'skill:test', description: 'Run tests.' }
  ])
})

it('sends a prepared user prompt through the existing SDK tool policy', async () => {
  const text = 'Read the selected Skill instructions and review the staged changes.'
  const host = { modelCallCompleted: vi.fn(), append: vi.fn(), toolStarted: vi.fn(), toolCompleted: vi.fn() }
  const accepted = new Error('Observed SDK send')
  const send: SDKAgent['send'] = async (message, options) => {
    expect(message.text).toBe(text)
    expect(options?.mode).toBe('plan')
    expect(options?.local?.customTools).toBeUndefined()
    throw accepted
  }
  await expect(sendCursorTurn({ send }, { text, images: [] }, 'plan', host)).rejects.toBe(accepted)
})

it.each([undefined, 'saved-agent'])('opens %s with the native workspace, toolset and permissions', async (agentId) => {
  const cwd = '/selected/workspace'
  const browser = { type: 'http' as const, url: 'http://localhost/automation' }
  const opened = new Error('Captured SDK options')
  const inspect = async (options?: Partial<AgentOptions>): Promise<never> => {
    expect(options?.local?.cwd).toBe(cwd)
    expect(options?.local?.autoReview).toBe(true)
    expect(options?.local?.fs).toBeUndefined()
    expect(options?.local?.customTools).toBeUndefined()
    expect(options?.tools).toBeUndefined()
    expect(options?.disallowedTools).toBeUndefined()
    expect(options?.mcpServers?.automation).toEqual(browser)
    throw opened
  }
  if (agentId) {
    vi.spyOn(Agent, 'create').mockRejectedValue(new Error('Opened a replacement agent'))
    vi.spyOn(Agent, 'resume').mockImplementation(async (id, options) => {
      expect(id).toBe(agentId)
      return inspect(options)
    })
  } else {
    vi.spyOn(Agent, 'create').mockImplementation(inspect)
    vi.spyOn(Agent, 'resume').mockRejectedValue(new Error('Tried to resume a new chat'))
  }
  await expect(
    openCursorSession({ cwd, model: 'composer', browser, agentId, headless: true, env, readShellEnv })
  ).rejects.toBe(opened)
})

it('sends the default Cursor variant even when the model has no effort control', async () => {
  const params = [{ id: 'fast', value: 'false' }]
  vi.spyOn(Cursor.models, 'list').mockResolvedValue([
    {
      id: 'composer-2.5',
      displayName: 'Composer 2.5',
      parameters: [{ id: 'fast', values: [{ value: 'true' }, { value: 'false' }] }],
      variants: [
        { displayName: 'Fast', params: [{ id: 'fast', value: 'true' }] },
        { displayName: 'Default', isDefault: true, params }
      ]
    }
  ])
  const recorded = new Error('Recorded SDK request')
  const send: SDKAgent['send'] = async (_message, options) => {
    expect(options?.model).toEqual({ id: 'composer-2.5', params })
    throw recorded
  }
  vi.spyOn(Agent, 'create').mockResolvedValue({ model: { id: 'composer-2.5' }, send } as SDKAgent)
  const session = await openCursorSession({ cwd: '/workspace', model: 'composer-2.5', env, readShellEnv })
  expect(session.effort).toBeUndefined()
  const host = { modelCallCompleted: vi.fn(), append: vi.fn(), toolStarted: vi.fn(), toolCompleted: vi.fn() }
  await expect(sendCursorTurn(session.agent, { text: 'inspect' }, 'plan', host, session.defaultModel)).rejects.toBe(
    recorded
  )
})

it.each(['selected', 'default'])('sets the requested effort and preserves the %s context on send', async (source) => {
  const context = source === 'selected' ? 'short' : 'long'
  vi.spyOn(Cursor.models, 'list').mockResolvedValue([
    {
      id: 'composer',
      displayName: 'Composer',
      parameters: [
        { id: 'thinking', values: [{ value: 'true' }, { value: 'false' }] },
        { id: 'reasoning_effort', values: [{ value: 'low' }, { value: 'xhigh', displayName: 'Extra high' }] }
      ],
      variants: [
        {
          displayName: 'Default',
          isDefault: true,
          params: [
            { id: 'context', value: 'long' },
            { id: 'reasoning_effort', value: 'low' }
          ]
        },
        {
          displayName: 'Extra high',
          params: [
            { id: 'context', value: 'long' },
            { id: 'reasoning_effort', value: 'xhigh' }
          ]
        },
        {
          displayName: 'Short',
          params: [
            { id: 'context', value: 'short' },
            { id: 'reasoning_effort', value: 'xhigh' }
          ]
        }
      ]
    }
  ])
  expect(await listCursorModels(env, readShellEnv, signal)).toMatchObject([
    {
      id: 'composer',
      effort: {
        id: 'reasoning_effort',
        defaultValue: 'low',
        options: [{ value: 'low' }, { value: 'xhigh', name: 'Extra high' }]
      }
    }
  ])
  const recorded = new Error('Recorded SDK request')
  const send: SDKAgent['send'] = async (_message, input) => {
    expect(input?.model).toEqual({
      id: 'composer',
      params: [
        { id: 'context', value: context },
        { id: 'reasoning_effort', value: 'xhigh' }
      ]
    })
    throw recorded
  }
  vi.spyOn(Agent, 'create').mockResolvedValue({
    model: { id: 'composer', params: source === 'selected' ? [{ id: 'context', value: context }] : undefined },
    send
  } as SDKAgent)
  const { agent, effort } = await openCursorSession({ cwd: '/workspace', model: 'composer', env, readShellEnv })
  expect(effort?.control).toMatchObject({
    modelId: 'composer',
    currentValue: source === 'selected' ? 'xhigh' : 'low',
    options: [...(source === 'selected' ? [] : [{ value: 'low', name: 'low' }]), { value: 'xhigh', name: 'Extra high' }]
  })
  const host = { modelCallCompleted: vi.fn(), append: vi.fn(), toolStarted: vi.fn(), toolCompleted: vi.fn() }
  await expect(sendCursorTurn(agent, { text: 'inspect' }, 'plan', host, effort?.modelFor('xhigh'))).rejects.toBe(
    recorded
  )
})

it('reports a native shell permission denial on the original tool call', async () => {
  const host = { modelCallCompleted: vi.fn(), append: vi.fn(), toolStarted: vi.fn(), toolCompleted: vi.fn() }
  const denied = { message: 'Denied by Cursor policy' }
  const stopped = new Error('End of recorded turn')
  const send: SDKAgent['send'] = async (_message, options) => {
    expect(options?.mode).toBe('plan')
    expect(options?.local?.customTools).toBeUndefined()
    const call = { callId: 'shell-1', modelCallId: 'turn-1' }
    const tool = { type: 'shell' as const, args: { command: 'pwd' } }
    await options?.onDelta?.({ update: { type: 'tool-call-started', ...call, toolCall: tool } })
    const completedTool = { ...tool, result: { status: 'error' as const, error: denied } }
    await options?.onDelta?.({
      update: {
        type: 'tool-call-completed',
        ...call,
        toolCall: completedTool
      }
    })
    throw stopped
  }
  await expect(sendCursorTurn({ send }, { text: 'inspect' }, 'plan', host)).rejects.toBe(stopped)
  expect(host.toolStarted).toHaveBeenCalledWith(
    'shell-1',
    'Shell',
    { command: 'pwd' },
    { type: 'shell', args: { command: 'pwd' } }
  )
  expect(host.toolCompleted).toHaveBeenCalledWith('shell-1', denied, true, {
    type: 'shell',
    args: { command: 'pwd' },
    result: { status: 'error', error: denied }
  })
})

it('closes the owned SDK agent once when consumers release concurrently', async () => {
  const close = vi.fn()
  vi.spyOn(Agent, 'create').mockResolvedValue({ close } as unknown as SDKAgent)
  const { lease } = await openCursorSession({ cwd: '/workspace', model: 'composer', env, readShellEnv, headless: true })
  expect(lease.placement).toBe('in-process')
  await Promise.all([lease.release(), lease.release()])
  expect(close).toHaveBeenCalledTimes(1)
})
