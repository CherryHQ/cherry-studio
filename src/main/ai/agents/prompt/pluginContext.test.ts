import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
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
    mockMainLoggerService.warn.mockClear()
    registry = new PluginRegistryService()
    vi.spyOn(application, 'getExisting').mockImplementation((name: string) =>
      name === 'PluginRegistryService' ? registry : undefined
    )
  })

  afterEach(() => vi.useRealTimers())

  function register(id: string, handler: (input: { workspacePath: string }, signal: AbortSignal) => Promise<unknown>) {
    return registry.registerPlugin(
      defineServerPlugin({
        hooks: [{ id: agentContextProviderHook.id, onError: 'pass' }],
        id,
        setup: (ctx) =>
          void ctx.hooks.tap(
            agentContextProviderHook,
            async (input, call) => (await handler(input, call.signal)) as AgentContextItem | null
          )
      })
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

  it('keeps an astral character whole when item content hits the truncation limit', async () => {
    const prefix = 'a'.repeat(3999)
    await register('fixture.astral', async () => ({ id: 'astral', content: `${prefix}😀tail` }))

    const result = await collectAgentPluginContext('/repo')
    const content = result?.match(/<plugin_context id="astral">\n([\s\S]*)\n<\/plugin_context>/)?.[1]
    expect(content?.length).toBe(prefix.length)
    expect(content).toBe(prefix)
  })

  it('drops a late contribution after the source plugin has been reactivated', async () => {
    const pending = Promise.withResolvers<AgentContextItem>()
    const entered = Promise.withResolvers<void>()
    await register('fixture.late', async () => {
      entered.resolve()
      return pending.promise
    })
    const first = collectAgentPluginContext('/repo')
    await entered.promise
    await registry.deactivatePlugin('fixture.late')
    await registry.activatePlugin('fixture.late')
    pending.resolve({ id: 'stale', content: 'from the old activation' })
    expect(await first).toBeUndefined()
  })

  it('adds nothing when no plugin contributes', async () => {
    expect(await collectAgentPluginContext('/repo')).toBeUndefined()
  })

  it('stops waiting for a slow plugin and aborts only its call without dropping fast plugins', async () => {
    vi.useFakeTimers()
    let slowSignal: AbortSignal | undefined
    await register('fixture.fast', async () => ({ id: 'fast', content: 'branch=feat' }))
    await register('fixture.slow', (_input, callSignal) => {
      slowSignal = callSignal
      return new Promise(() => {})
    })

    const pending = collectAgentPluginContext('/repo')
    await vi.advanceTimersByTimeAsync(PLUGIN_CONTEXT_TIMEOUT_MS)

    expect(await pending).toBe(
      '## Workspace Context from Plugins\n\n<plugin_context id="fast">\nbranch=feat\n</plugin_context>'
    )
    expect(slowSignal?.aborted).toBe(true)
  })

  it('logs only a timeout warning when a slow plugin rejects synchronously on abort', async () => {
    vi.useFakeTimers()
    await register('fixture.fast', async () => ({ id: 'fast', content: 'branch=feat' }))
    await registry.registerPlugin(
      defineServerPlugin({
        hooks: [{ id: agentContextProviderHook.id, onError: 'pass' }],
        id: 'fixture.slow',
        setup: (ctx) =>
          void ctx.hooks.tap(
            agentContextProviderHook,
            (_input, call) =>
              new Promise<AgentContextItem | null>((_resolve, reject) => {
                call.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
                  once: true
                })
              })
          )
      })
    )

    const pending = collectAgentPluginContext('/repo')
    await vi.advanceTimersByTimeAsync(PLUGIN_CONTEXT_TIMEOUT_MS)

    expect(await pending).toBe(
      '## Workspace Context from Plugins\n\n<plugin_context id="fast">\nbranch=feat\n</plugin_context>'
    )
    expect(mockMainLoggerService.warn).toHaveBeenCalledTimes(1)
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith('Agent context from plugin "fixture.slow" timed out')
  })
})
