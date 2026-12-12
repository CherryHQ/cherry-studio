import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { agentTurnAfterHook, agentTurnBeforeHook } from '@cherrystudio/plugin-sdk/server/agent'
import { BaseService } from '@main/core/lifecycle'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'

import { extractTurnPromptExcerpt, notifyAgentTurnAfter, notifyAgentTurnBefore } from './pluginTurnHooks'

describe('pluginTurnHooks', () => {
  let registry: PluginRegistryService

  beforeEach(() => {
    BaseService.resetInstances()
    registry = new PluginRegistryService()
    vi.spyOn(application, 'getExisting').mockImplementation((name: string) =>
      name === 'PluginRegistryService' ? registry : undefined
    )
  })

  it('extracts collapsed and truncated prompt excerpts from text parts', () => {
    expect(extractTurnPromptExcerpt(undefined)).toBeUndefined()
    expect(extractTurnPromptExcerpt([{ type: 'file' }])).toBeUndefined()
    expect(
      extractTurnPromptExcerpt([
        { type: 'text', text: '  Fix   the\n\ndiff panel  ' },
        { type: 'file' },
        { type: 'text', text: 'please  ' }
      ])
    ).toBe('Fix the diff panel please')

    const long = 'a'.repeat(150)
    const excerpt = extractTurnPromptExcerpt([{ type: 'text', text: long }])
    expect(excerpt?.length).toBe(120)
    expect(excerpt?.endsWith('…')).toBe(true)
  })

  it('dispatches before and after observer hooks and isolates failing plugins', async () => {
    const beforeSeen: unknown[] = []
    const afterSeen: unknown[] = []

    await registry.registerPlugin(
      defineServerPlugin({
        id: 'fixture.turn-failing',
        setup: (ctx) => {
          ctx.hooks.tap(agentTurnBeforeHook, async () => {
            throw new Error('before boom')
          })
          ctx.hooks.tap(agentTurnAfterHook, async () => {
            throw new Error('after boom')
          })
        }
      }),
      { builtin: true }
    )

    await registry.registerPlugin(
      defineServerPlugin({
        id: 'fixture.turn-ok',
        setup: (ctx) => {
          ctx.hooks.tap(agentTurnBeforeHook, async (input) => {
            beforeSeen.push(input)
          })
          ctx.hooks.tap(agentTurnAfterHook, async (input) => {
            afterSeen.push(input)
          })
        }
      }),
      { builtin: true }
    )

    await notifyAgentTurnBefore({
      sessionId: 'sess-1',
      workspacePath: '/repo',
      assistantMessageId: 'msg-1',
      promptExcerpt: 'Hello world'
    })
    await notifyAgentTurnAfter({
      sessionId: 'sess-1',
      workspacePath: '/repo',
      assistantMessageId: 'msg-1',
      status: 'completed'
    })

    expect(beforeSeen).toEqual([
      {
        sessionId: 'sess-1',
        workspacePath: '/repo',
        assistantMessageId: 'msg-1',
        promptExcerpt: 'Hello world'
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
})
