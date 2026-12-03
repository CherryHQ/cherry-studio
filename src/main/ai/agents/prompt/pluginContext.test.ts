import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { type AgentContextItem, agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
import { BaseService } from '@main/core/lifecycle'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'

import { collectAgentPluginContext, PLUGIN_CONTEXT_TIMEOUT_MS } from './pluginContext'

describe('collectAgentPluginContext', () => {
  let registry: PluginRegistryService

  beforeEach(() => {
    BaseService.resetInstances()
    registry = new PluginRegistryService()
    vi.spyOn(application, 'getExisting').mockImplementation((name: string) =>
      name === 'PluginRegistryService' ? (registry as never) : undefined
    )
  })

  afterEach(() => vi.useRealTimers())

  function register(id: string, handler: (input: { workspacePath: string }, signal: AbortSignal) => Promise<unknown>) {
    return registry.registerPlugin(
      defineServerPlugin({
        id,
        setup: (ctx) =>
          void ctx.hooks.tap(
            agentContextProviderHook,
            async (input, call) => (await handler(input, call.signal)) as AgentContextItem | null
          )
      }),
      { builtin: true }
    )
  }

  it('orders plugin items by id and skips empty or failing contributions', async () => {
    await register('fixture.b', async ({ workspacePath }) => ({ id: 'zeta', content: `branch in ${workspacePath}` }))
    await register('fixture.a', async () => ({ id: 'alpha', content: 'isolated copy' }))
    await register('fixture.c', async () => null)
    await register('fixture.d', async () => {
      throw new Error('boom')
    })

    expect(await collectAgentPluginContext('/repo')).toBe(
      [
        '## Workspace Context from Plugins',
        '<plugin_context id="alpha">\nisolated copy\n</plugin_context>',
        '<plugin_context id="zeta">\nbranch in /repo\n</plugin_context>'
      ].join('\n\n')
    )
  })

  it('adds nothing when no plugin contributes', async () => {
    expect(await collectAgentPluginContext('/repo')).toBeUndefined()
  })

  it('stops waiting for a slow plugin and aborts its call', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    await register('fixture.slow', (_input, callSignal) => {
      signal = callSignal
      return new Promise(() => {})
    })

    const pending = collectAgentPluginContext('/repo')
    await vi.advanceTimersByTimeAsync(PLUGIN_CONTEXT_TIMEOUT_MS)

    expect(await pending).toBeUndefined()
    expect(signal?.aborted).toBe(true)
  })
})
