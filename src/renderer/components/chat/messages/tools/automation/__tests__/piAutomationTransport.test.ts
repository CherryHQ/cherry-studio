// @vitest-environment node
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { createRegistry, defineExtension, defineTool, MemoryStorage } from '@earendil-works/pi-durable'
import { obj } from '@earendil-works/pi-schema'
import { expect, it, onTestFinished } from 'vitest'

import { isLivePartInput, runtimeId, ThreadFeed, type RuntimeMessage } from '@cherrystudio/agent-runtime'
import { createPiDurableRuntime } from '@cherrystudio/agent-runtime-pi-durable'

import { projectToolCall } from '../../model/projectToolCall'
import { getToolCallRawOutput } from '../../model/toolCallView'
import { getAutomationCell, parseAutomationReplOutput } from '../automationRepl'

it.each([false, true])(
  'retains the REPL cell through Pi Durable execution, live projection and restored archive (error=%s)',
  async (isError) => {
    const cell = '12345678-1234-4234-8234-123456789abc'
    const storage = new MemoryStorage()
    const faux = fauxProvider({ tokensPerSecond: 1000 })
    const models = createModels()
    models.setProvider(faux.provider)
    const registry = createRegistry()
    registry.install(
      defineExtension({
        name: 'automation',
        tools: [
          defineTool({
            name: 'mcp__automation__js',
            description: 'Execute',
            parameters: obj({}),
            async execute() {
              return {
                output: [
                  { type: 'text' as const, text: isError ? 'Script failed' : 'Script completed' },
                  { type: 'text' as const, text: `REPL_CONTEXT ${JSON.stringify({ cell })}` }
                ],
                isError,
                details: { replContext: { cell } }
              }
            }
          })
        ]
      })
    )
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('mcp__automation__js', {}, { id: 'call' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Done')
    ])

    storage.close = async () => {}
    const startRuntime = async () => {
      const errors: unknown[] = []
      const created = await createPiDurableRuntime({
        backendId: runtimeId('pi-durable'),
        openStorage: async () => storage,
        harness: { models, registry, onReport: (error) => errors.push(error) },
        onError: (error) => errors.push(error)
      })
      if (created.status !== 'confirmed') throw new Error(created.error.message)
      return { runtime: created.value, errors }
    }

    const check = (messages: readonly RuntimeMessage[]) => {
      const part = messages.flatMap((message) => message.parts).find((part) => part.type === 'dynamic-tool')
      expect(part).toBeDefined()
      if (!part || part.type !== 'dynamic-tool') throw new Error('Missing tool part')
      const view = projectToolCall({
        ...part,
        callProviderMetadata: {
          cherry: {
            transport: 'pi-agent',
            canonicalTool: {
              kind: 'custom',
              customType: 'cherry:automation_repl',
              payload: { toolName: part.toolName },
              fallback: { kind: 'generic', name: part.toolName, title: part.toolName, category: 'web' }
            }
          }
        }
      })
      const response = view ? getToolCallRawOutput(view) : undefined
      expect(getAutomationCell(response)).toBe(cell)
      expect(parseAutomationReplOutput(response)).toMatchObject({
        text: expect.stringContaining(isError ? 'Script failed' : 'Script completed'),
        isError
      })
    }

    const first = await startRuntime()
    const feed = new ThreadFeed(
      { type: 'snapshot', messages: [], inputs: [], activity: { state: 'unknown' } },
      (error) => {
        throw error
      }
    )
    const created = await first.runtime.create({
      ownership: { kind: 'ownerless' },
      agent: { model: { provider: 'faux', modelId: 'faux-1' } }
    })
    if (created.status !== 'confirmed') throw new Error(created.error.message)
    const live = created.value
    const observation = await live.observe((event) => {
      if (isLivePartInput(event)) feed.publishPart(event)
      else feed.publish(event)
    })
    if (observation.status !== 'confirmed') throw new Error(observation.error.message)

    await live.input.submit!({ inputId: runtimeId<'input'>('run'), text: 'Run the cell' })
    await first.runtime.settled()
    await observation.value.drain()
    check(feed.snapshot.messages)
    expect(first.errors).toEqual([])
    await observation.value.stop()
    feed.close('shutdown')
    await live.release()
    await first.runtime.shutdown()

    // MemoryStorage stays open across a second runtime when close is stubbed; reopen reads the committed archive.
    const second = await startRuntime()
    onTestFinished(async () => {
      await second.runtime.shutdown()
    })
    const reopened = await second.runtime.open(live.thread)
    if (reopened.status !== 'confirmed') throw new Error(reopened.error.message)
    const archived = await reopened.value.archive()
    if (archived.status !== 'confirmed') throw new Error(archived.error.message)
    check(archived.value.messages)
    expect(second.errors).toEqual([])
  }
)
