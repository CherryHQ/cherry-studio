import { oc } from '@orpc/contract'
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

import { type CallContext, implement, ORPCError, invokePluginRpc } from '../../src/server'
import {
  assertValidPluginId,
  assertValidPluginSettingKey,
  DisposableStore,
  isValidPluginSettingKey,
  MAX_PLUGIN_SETTING_KEY_LENGTH,
  PLUGIN_ID_PATTERN,
  PluginError,
  PluginErrorCode,
  type StandardSchemaV1
} from '../../src/shared'
import {
  createPluginRpcClient,
  type PluginUiHostBridge,
  PluginUiHostProvider,
  useOptionalPluginUiHostBridge
} from '../../src/ui'
import {
  type AgentSessionPluginBridgeValue,
  AgentSessionPluginProvider,
  type DiffReviewTarget
} from '../../src/ui/agent'

function stringObjectSchema<K extends string>(key: K): StandardSchemaV1<unknown, Record<K, string>> {
  return {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate(value: unknown) {
        if (
          typeof value === 'object' &&
          value !== null &&
          typeof (value as Record<string, unknown>)[key] === 'string'
        ) {
          return { value: value as Record<K, string> }
        }
        return { issues: [{ message: `Expected string field "${key}"` }] }
      }
    }
  }
}

describe('assertValidPluginId', () => {
  it('accepts safe lowercase identifiers and rejects malformed or path-traversal IDs', () => {
    for (const valid of ['a', 'fixture.alpha', 'my-plugin_v2']) {
      expect(PLUGIN_ID_PATTERN.test(valid)).toBe(true)
      expect(() => assertValidPluginId(valid)).not.toThrow()
    }

    for (const invalid of [
      '',
      'fixture:alpha',
      'Fixture.Alpha',
      '.leading',
      '-leading',
      'a..b',
      'a/b',
      'x'.repeat(129)
    ]) {
      expect(() => assertValidPluginId(invalid)).toThrowError(PluginError)
      try {
        assertValidPluginId(invalid)
      } catch (err) {
        expect(err).toMatchObject({ code: PluginErrorCode.INVALID_ARGUMENT })
      }
    }
  })
})

describe('DisposableStore', () => {
  it('runs cleanups in LIFO order, tolerates throwing cleanups, and disposes late additions immediately', () => {
    const order: string[] = []
    const store = new DisposableStore()
    store.addCleanup(() => order.push('first'))
    store.addCleanup(() => {
      order.push('throwing')
      throw new Error('boom')
    })
    store.addCleanup(() => order.push('third'))

    expect(() => store.dispose()).toThrow('boom')
    expect(order).toEqual(['third', 'throwing', 'first'])
    expect(store.isDisposed).toBe(true)

    store.dispose()
    const lateCleanup = vi.fn()
    store.addCleanup(lateCleanup)
    expect(lateCleanup).toHaveBeenCalledTimes(1)
  })
})

describe('oRPC contract-first server + client roundtrip', () => {
  const sampleContract = {
    items: {
      echo: oc.input(stringObjectSchema('name')).output(stringObjectSchema('greeting')),
      failDomain: oc.input(stringObjectSchema('name')),
      slow: oc.input(stringObjectSchema('name'))
    }
  }

  it('routes typed calls, validates Standard Schema input, preserves open domain errors, and cancels via AbortSignal', async () => {
    const osContract = implement(sampleContract).$context<CallContext>()
    const router = osContract.router({
      items: {
        echo: osContract.items.echo.handler(async ({ input, context }) => ({
          greeting: `${context.pluginId}@${context.generation}:${input.name}`
        })),
        failDomain: osContract.items.failDomain.handler(async ({ input }) => {
          throw new ORPCError('DEMO_CONFLICT', {
            message: `Conflict in ${input.name}`,
            data: { item: input.name }
          })
        }),
        slow: osContract.items.slow.handler(async ({ context }) => {
          if (context.signal.aborted) throw new Error('aborted')
          await new Promise<void>((_, reject) => {
            context.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
          return { ok: true }
        })
      }
    })

    const client = createPluginRpcClient<typeof sampleContract>(
      'fixture.alpha',
      async (pluginId, path, input, signal) => {
        const response = await invokePluginRpc(router, path, input, {
          signal: signal ?? new AbortController().signal,
          pluginId,
          generation: 3
        })
        if (response.ok) return response.data
        throw PluginError.fromJSON(response.error)
      }
    )

    expect(await client.items.echo({ name: 'hello' })).toEqual({ greeting: 'fixture.alpha@3:hello' })

    const invalidRes = await invokePluginRpc(
      router,
      ['items', 'echo'],
      { name: 123 },
      {
        signal: new AbortController().signal,
        pluginId: 'fixture.alpha',
        generation: 3
      }
    )
    expect(invalidRes.ok).toBe(false)
    if (!invalidRes.ok) {
      expect(invalidRes.error.code).toBe(PluginErrorCode.INVALID_ARGUMENT)
    }

    await expect(client.items.failDomain({ name: 'doc.txt' })).rejects.toMatchObject({
      name: 'PluginError',
      code: 'DEMO_CONFLICT',
      data: { item: 'doc.txt' }
    })

    const protoRes = await invokePluginRpc(router, ['__proto__', 'toString'], undefined, {
      signal: new AbortController().signal,
      pluginId: 'fixture.alpha',
      generation: 3
    })
    expect(protoRes.ok).toBe(false)
    if (!protoRes.ok) expect(protoRes.error.code).toBe(PluginErrorCode.NOT_FOUND)

    const controller = new AbortController()
    const pending = client.items.slow({ name: 'long' }, { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({
      name: 'PluginError',
      code: PluginErrorCode.CANCELLED
    })
  })
})

describe('plugin setting key contract', () => {
  it('accepts keys up to MAX_PLUGIN_SETTING_KEY_LENGTH and rejects empty, oversized, and reserved keys', () => {
    const maxKey = 'k'.repeat(MAX_PLUGIN_SETTING_KEY_LENGTH)
    expect(isValidPluginSettingKey(maxKey)).toBe(true)
    expect(() => assertValidPluginSettingKey(maxKey)).not.toThrow()
    expect(isValidPluginSettingKey('section.field-1_ok')).toBe(true)

    for (const badKey of ['', 'k'.repeat(MAX_PLUGIN_SETTING_KEY_LENGTH + 1), '__proto__', 'constructor', 'prototype']) {
      expect(isValidPluginSettingKey(badKey)).toBe(false)
      expect(() => assertValidPluginSettingKey(badKey)).toThrowError(PluginError)
    }
  })
})

describe('AgentSessionPluginProvider', () => {
  it('provides a default no-op openDiffReview action and preserves custom overrides', () => {
    const defaultTree = AgentSessionPluginProvider({
      scope: null,
      children: null
    }) as ReactElement<{ value: AgentSessionPluginBridgeValue }>

    expect(() => defaultTree.props.value.actions.openDiffReview({ kind: 'turn', turnId: 'turn-1' })).not.toThrow()

    const customOpen = vi.fn<(target?: DiffReviewTarget) => void>()
    const customTree = AgentSessionPluginProvider({
      scope: { sessionId: 's1', workspaceId: null, workspacePath: '/tmp/ws', isStreaming: false },
      actions: { openDiffReview: customOpen },
      children: null
    }) as ReactElement<{ value: AgentSessionPluginBridgeValue }>

    customTree.props.value.actions.openDiffReview({ kind: 'tool-call', toolCallId: 'tc-1', filePath: 'a.ts' })
    expect(customOpen).toHaveBeenCalledWith({ kind: 'tool-call', toolCallId: 'tc-1', filePath: 'a.ts' })
  })

  it('returns null from useOptionalPluginUiHostBridge outside PluginUiHostProvider and resolves bridge inside it', () => {
    let outsideBridge: PluginUiHostBridge | null | undefined
    let insideBridge: PluginUiHostBridge | null | undefined

    function CaptureOutside() {
      outsideBridge = useOptionalPluginUiHostBridge()
      return null
    }

    function CaptureInside() {
      insideBridge = useOptionalPluginUiHostBridge()
      return null
    }

    const hostBridge: PluginUiHostBridge = {
      useHostActions: () => {
        throw new Error('Unexpected host action request')
      },
      invokeRpc: vi.fn(async () => null),
      subscribeEvent: () => () => {},
      usePersistCache: (_pluginId, _key, initialValue) => [initialValue, vi.fn()] as const,
      useContextKey: () => {},
      useTranslation: () => ({ t: (key) => key })
    }

    renderToStaticMarkup(createElement(CaptureOutside))
    renderToStaticMarkup(
      createElement(PluginUiHostProvider, { bridge: hostBridge, children: createElement(CaptureInside) })
    )

    expect(outsideBridge).toBeNull()
    expect(insideBridge).toBe(hostBridge)
  })
})
