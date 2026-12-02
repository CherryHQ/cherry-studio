// @vitest-environment node
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { createRegistry, defineExtension, defineTool, MemoryStorage } from '@earendil-works/pi-durable'
import { obj } from '@earendil-works/pi-schema'
import { expect, it, onTestFinished } from 'vitest'

import {
  isLivePartInput,
  runtimeId,
  ThreadFeed,
  type OperationResult,
  type RuntimeMessage
} from '@cherrystudio/agent-runtime'
import { createPiDurableRuntime } from '@cherrystudio/agent-runtime-pi-durable'

import { convertMcpResult } from '../../../../../../../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/tools.js'
import { buildToolResponseFromPart, PI_AGENT_TRANSPORT } from '../../toolResponse'
import { getAutomationCell, parseAutomationReplOutput } from '../automationRepl'

function confirmed<T>(result: OperationResult<T>): T {
  if (result.status !== 'confirmed') throw new Error(result.error.message)
  return result.value
}

it.each([false, true])(
  'retains the REPL cell through Pi conversion, live Durable projection and restored history (error=%s)',
  async (isError) => {
    const cell = '12345678-1234-4234-8234-123456789abc'
    const result = {
      content: [
        { type: 'text' as const, text: isError ? 'Script failed' : 'Script completed' },
        {
          type: 'text' as const,
          text: `REPL_CONTEXT ${JSON.stringify({ cell })}`,
          annotations: { audience: ['assistant' as const] }
        }
      ],
      structuredContent: { replContext: { cell } },
      isError
    }
    const converted = await convertMcpResult('automation', 'js', result)
    const faux = fauxProvider({ tokensPerSecond: 1000 })
    const models = createModels()
    models.setProvider(faux.provider)
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('mcp__automation__js', {}, { id: 'call' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Done')
    ])

    const registry = createRegistry()
    const tool = defineTool({
      name: 'mcp__automation__js',
      description: 'Execute',
      parameters: obj({}),
      execute: async () => ({
        output: converted.content.filter((part): part is { type: 'text'; text: string } => part.type === 'text'),
        details: converted.details,
        isError
      })
    })
    registry.install(defineExtension({ name: 'automation', tools: [tool] }))

    const errors: unknown[] = []
    const runtime = confirmed(
      await createPiDurableRuntime({
        backendId: runtimeId('durable'),
        openStorage: async () => new MemoryStorage(),
        harness: { models, registry, onReport: (error) => errors.push(error) },
        onError: (error) => errors.push(error)
      })
    )
    onTestFinished(async () => {
      await runtime.shutdown()
    })

    const root = confirmed(
      await runtime.create({
        ownership: { kind: 'ownerless' },
        agent: { model: { provider: 'faux', modelId: 'faux-1' }, tools: [tool] }
      })
    )

    const collectFeed = async () => {
      const feed = new ThreadFeed(
        { type: 'snapshot', messages: [], inputs: [], activity: { state: 'unknown' } },
        (error) => {
          errors.push(error)
        }
      )
      const obs = confirmed(
        await root.observe((event) => {
          if (isLivePartInput(event)) feed.publishPart(event)
          else feed.publish(event)
        })
      )
      onTestFinished(async () => {
        await obs.stop()
      })
      return {
        parts: () => feed.snapshot.messages.flatMap((m: RuntimeMessage) => m.parts)
      }
    }

    const live = await collectFeed()
    const check = (parts: readonly RuntimeMessage['parts'][number][]) => {
      const part = parts.find((p) => p.type === 'dynamic-tool')
      expect(part).toBeDefined()
      if (!part || part.type !== 'dynamic-tool') throw new Error('Missing tool part')
      const response = buildToolResponseFromPart({
        ...part,
        callProviderMetadata: { cherry: { transport: PI_AGENT_TRANSPORT } }
      })?.response
      expect(getAutomationCell(response)).toBe(cell)
      const parsed = parseAutomationReplOutput(response)
      expect(parsed.isError).toBe(isError)
      expect(parsed.text).toContain(isError ? 'Script failed' : 'Script completed')
      expect(response).not.toHaveProperty('_meta')
      expect(response).not.toHaveProperty('apps')
    }

    await root.input.submit!({ inputId: runtimeId('turn-1'), text: 'Run the cell' })
    await expect
      .poll(() =>
        live
          .parts()
          .some(
            (part) => part.type === 'dynamic-tool' && part.state === (isError ? 'output-error' : 'output-available')
          )
      )
      .toBe(true)
    check(live.parts())

    const restored = await collectFeed()
    await expect.poll(() => restored.parts().some((part) => part.type === 'dynamic-tool')).toBe(true)
    check(restored.parts())
    expect(errors).toEqual([])
  }
)
