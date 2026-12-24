import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { agentTurnAfterHook, agentTurnBeforeHook } from '@cherrystudio/plugin-sdk/server/agent'
import { BaseService } from '@main/core/lifecycle'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'

import { notifyAgentTurnAfter, notifyAgentTurnBefore } from './pluginTurnHooks'

describe('pluginTurnHooks', () => {
  let registry: PluginRegistryService

  beforeEach(() => {
    BaseService.resetInstances()
    registry = new PluginRegistryService()
    vi.spyOn(application, 'getExisting').mockImplementation((name: string) =>
      name === 'PluginRegistryService' ? registry : undefined
    )
  })

  it('dispatches before and after observer hooks without user prompt text and isolates failing plugins', async () => {
    const beforeSeen: unknown[] = []
    const afterSeen: unknown[] = []

    await registry.registerPlugin(
      defineServerPlugin({
        id: 'fixture.turn-failing',
        hooks: [agentTurnBeforeHook, agentTurnAfterHook].map(({ id }) => ({ id, onError: 'pass' })),
        setup: (ctx) => {
          ctx.hooks.tap(agentTurnBeforeHook, async () => {
            throw new Error('before boom')
          })
          ctx.hooks.tap(agentTurnAfterHook, async () => {
            throw new Error('after boom')
          })
        }
      })
    )

    await registry.registerPlugin(
      defineServerPlugin({
        id: 'fixture.turn-ok',
        hooks: [agentTurnBeforeHook, agentTurnAfterHook].map(({ id }) => ({ id, onError: 'pass' })),
        setup: (ctx) => {
          ctx.hooks.tap(agentTurnBeforeHook, async (input) => {
            beforeSeen.push(input)
          })
          ctx.hooks.tap(agentTurnAfterHook, async (input) => {
            afterSeen.push(input)
          })
        }
      })
    )

    const beforeOutcome = await notifyAgentTurnBefore({
      timing: 'before-send',
      sessionId: 'sess-1',
      workspacePath: '/repo',
      assistantMessageId: 'msg-1'
    })
    await notifyAgentTurnAfter({
      sessionId: 'sess-1',
      workspacePath: '/repo',
      assistantMessageId: 'msg-1',
      status: 'completed'
    })

    expect(beforeOutcome).toBe('completed')
    expect(beforeSeen).toEqual([
      {
        timing: 'before-send',
        sessionId: 'sess-1',
        workspacePath: '/repo',
        assistantMessageId: 'msg-1'
      }
    ])
    expect(afterSeen).toEqual([
      {
        sessionId: 'sess-1',
        workspacePath: '/repo',
        assistantMessageId: 'msg-1',
        status: 'completed'
      }
    ])
  })

  it('bounds slow before-turn observers with timeoutMs and aborts immediately when signal fires', async () => {
    const releaseSlow = Promise.withResolvers<void>()
    await registry.registerPlugin(
      defineServerPlugin({
        id: 'fixture.turn-slow',
        hooks: [{ id: agentTurnBeforeHook.id, onError: 'pass' }],
        setup: (ctx) => {
          ctx.hooks.tap(agentTurnBeforeHook, async () => {
            await releaseSlow.promise
          })
        }
      })
    )

    const timedOut = await notifyAgentTurnBefore(
      { timing: 'before-send', sessionId: 'sess-1', workspacePath: '/repo', assistantMessageId: 'msg-timeout' },
      { timeoutMs: 25 }
    )
    expect(timedOut).toBe('timed-out')

    const controller = new AbortController()
    const abortPromise = notifyAgentTurnBefore(
      { timing: 'before-send', sessionId: 'sess-1', workspacePath: '/repo', assistantMessageId: 'msg-abort' },
      { timeoutMs: 5_000, signal: controller.signal }
    )
    controller.abort()
    await expect(abortPromise).resolves.toBe('aborted')

    releaseSlow.resolve()
  })
})
