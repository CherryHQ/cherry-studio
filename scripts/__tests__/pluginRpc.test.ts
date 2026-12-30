import { oc } from '@orpc/contract'
import { describe, expect, it } from 'vitest'

import { PluginError, PluginErrorCode, type StandardSchemaV1 } from '@cherrystudio/plugin-sdk'
import { type CallContext, implement, ORPCError, invokePluginRpc } from '@cherrystudio/plugin-sdk/server'
import { createPluginRpcClient } from '@renderer/hooks/plugins/pluginScope'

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
