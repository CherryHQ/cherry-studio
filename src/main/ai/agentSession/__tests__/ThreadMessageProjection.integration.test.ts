import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { configure, createRegistry, defineExtension, defineTool, MemoryStorage } from '@earendil-works/pi-durable'
import { num, obj } from '@earendil-works/pi-schema'
import { expect, it, onTestFinished } from 'vitest'

import { runtimeId, type OperationResult, type Subagent, type ThreadHandle } from '@cherrystudio/agent-runtime'
import { createPiDurableRuntime } from '@cherrystudio/agent-runtime-pi-durable'
import { gate } from '@main/ai/runtime/piDurable/__tests__/subagentSupport'
import type { CherryUIMessage } from '@shared/data/types/message'

import { ThreadMessageProjection } from '../ThreadMessageProjection'

function confirmed<T>(result: OperationResult<T>): T {
  if (result.status !== 'confirmed') throw new Error(result.error.message)
  return result.value
}

const draft = (text: string) => ({
  inputId: runtimeId<'input'>(text),
  text
})
type ObservedThread = Awaited<ReturnType<typeof project>>
const answers = ({ projection }: ObservedThread) =>
  projection
    .snapshot()
    .messages.filter((message) => message.role === 'assistant')
    .flatMap((message) => message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])))

function firstChild({ children }: ObservedThread) {
  const child = children.values().next().value?.child
  if (!child) throw new Error('Expected an addressable child')
  return child
}

async function project(handle: ThreadHandle, projection = new ThreadMessageProjection(handle.thread)) {
  const children = new Map<string, Subagent>()
  let sawStreaming = false
  const observation = confirmed(
    await handle.observe(async (event) => {
      if (event.type === 'snapshot') {
        children.clear()
        for (const child of event.subagents ?? []) children.set(child.id, child)
      } else if (event.type === 'subagent.upsert') children.set(event.subagent.id, event.subagent)
      await projection.accept(event)
      if (!sawStreaming)
        sawStreaming = projection
          .snapshot()
          .messages.some((message) =>
            message.parts.some((part) => part.type === 'text' && part.state === 'streaming' && part.text)
          )
    })
  )
  onTestFinished(async () => {
    await observation.stop()
    await projection.close()
  })
  return { projection, children, observation, streamed: () => sawStreaming }
}

// Durable repeatedly replaces current-view snapshots; previews must become one saved answer per thread.
it('projects a Durable parent, child and grandchild, then continues only the child after reattachment', async () => {
  const leaf = gate()
  const continuation = gate()
  onTestFinished(() => {
    leaf.open()
    continuation.open()
  })
  const faux = fauxProvider({ tokensPerSecond: 20, tokenSize: { min: 1, max: 1 } })
  const models = createModels()
  models.setProvider(faux.provider)
  const registry = createRegistry()
  const delegate = defineTool({
    name: 'delegate',
    description: 'Create a native child conversation',
    parameters: obj({ depth: num() }),
    async execute({ depth }, api, context) {
      const child = await api.commit(async (tx) => {
        const record = await tx.createConversation({ ownership: { kind: 'task', taskId: api.taskId } })
        await configure(tx, record.id, {
          model: { provider: 'faux', modelId: 'faux-1' },
          tools: depth > 1 ? [delegate] : []
        })
        return record
      }, context)
      const conversation = await api.conversation(child.id, context)
      await (await conversation!.submit({ type: 'input', content: 'child task' }, context)).wait(context)
      return { output: [{ type: 'text', text: 'child completed' }] }
    }
  })
  registry.install(defineExtension({ name: 'delegate', tools: [delegate] }))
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
    leaf.open()
    continuation.open()
    await runtime.shutdown()
  })
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('delegate', { depth: 2 }, { id: 'root-spawn' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('delegate', { depth: 1 }, { id: 'child-spawn' }), { stopReason: 'toolUse' }),
    () => leaf.wait(fauxAssistantMessage('grandchild answer')),
    fauxAssistantMessage('child answer'),
    fauxAssistantMessage('parent answer')
  ])
  const root = confirmed(
    await runtime.create({
      ownership: { kind: 'ownerless' },
      agent: { model: { provider: 'faux', modelId: 'faux-1' } }
    })
  )
  const parent = await project(root)
  await root.input.submit!(draft('delegate'))
  await expect.poll(() => parent.children.size).toBe(1)
  const child = confirmed(await runtime.open(firstChild(parent)))
  let childView = await project(child)
  await expect.poll(() => childView.children.size).toBe(1)
  const grandchild = confirmed(await runtime.open(firstChild(childView)))
  const grandchildView = await project(grandchild)
  await leaf.reached
  leaf.open()
  await expect
    .poll(async () => (await runtime.lookupInput(parent.projection.thread, runtimeId('delegate')))?.outcome, {
      timeout: 5000
    })
    .toBe('completed')
  expect(answers(parent)).toEqual(['parent answer'])
  expect(answers(childView)).toEqual(['child answer'])
  expect(answers(grandchildView)).toEqual(['grandchild answer'])
  expect(grandchildView.streamed()).toBe(true)
  for (const view of [parent, childView, grandchildView])
    expect([...view.children.values()].every((relation) => relation.parent.id === view.projection.thread.id)).toBe(true)

  await root.release()
  await parent.observation.stop()
  await parent.projection.close()
  const parentBefore = parent.projection.snapshot()
  const grandchildBefore = grandchildView.projection.snapshot()
  const firstChildMessages: readonly CherryUIMessage[] = childView.projection.snapshot().messages
  faux.setResponses([
    () => continuation.wait(fauxAssistantMessage('child interim')),
    (context) => {
      expect(JSON.stringify(context.messages)).toContain('extra detail')
      return fauxAssistantMessage('child continued')
    }
  ])
  await child.input.submit!(draft('continue child'))
  await continuation.reached
  expect(await child.input.submit!(draft('busy'))).toMatchObject({ status: 'rejected', error: { code: 'busy' } })
  expect(await child.input.steer.submit(draft('extra detail'))).toMatchObject({ status: 'acknowledged' })
  const access = confirmed(await runtime.open(child.thread))
  await childView.observation.stop()
  childView = await project(access, childView.projection)
  await child.release()
  continuation.open()
  await expect
    .poll(async () => (await runtime.lookupInput(childView.projection.thread, runtimeId('extra detail')))?.outcome, {
      timeout: 5000
    })
    .toBe('completed')
  expect(answers(childView)).toEqual(['child answer', 'child interim', 'child continued'])
  for (const old of firstChildMessages)
    expect(childView.projection.snapshot().messages.find((message) => message.id === old.id)).toBe(old)
  expect(parent.projection.snapshot()).toBe(parentBefore)
  expect(grandchildView.projection.snapshot()).toBe(grandchildBefore)
  expect(await runtime.lookupInput(child.thread, runtimeId('busy'))).toBeUndefined()
  expect(errors).toEqual([
    expect.objectContaining({ name: 'ConversationBusy', conversationId: Number(child.thread.id) })
  ])
})
