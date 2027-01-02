import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'

import {
  type HookInput,
  type Options,
  query,
  type SDKMessage,
  type SDKUserMessage,
  type SessionMessage,
  type SessionStoreEntry
} from '@anthropic-ai/claude-agent-sdk'
import { startTestHttpServer } from '@test-helpers/http/server'
import { expect, it, vi } from 'vitest'

vi.mock('@main/i18n', async () => {
  const { default: english } = await import('@main/i18n/locales/en-us.json')
  return {
    t: (key: string, params?: Record<string, string | number>) => {
      const template = (english as Record<string, string>)[key] ?? key
      if (!params) return template
      return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name) => (name in params ? String(params[name]) : match))
    }
  }
})

import { runtimeId } from '@cherrystudio/agent-runtime'
import { type ClaudeControl, type ClaudeObservation } from '@cherrystudio/agent-runtime-claude-code'
import { ThreadMessageProjection } from '@main/ai/agentSession/ThreadMessageProjection'
import { wrapSteerReminder } from '@main/ai/steerReminder'
import { serializeError } from '@main/ai/utils/serializeError'
import {
  PROXY_403_ERROR_MESSAGE,
  PROXY_413_ERROR_MESSAGE,
  stripClaudeCodeRejectionPrefix
} from '@shared/ai/providerError'
import { AsyncEventQueue } from '@shared/utils/async/AsyncEventQueue'

import { ClaudeControlState } from '../../../../../../packages/agent-runtime-claude-code/src/control'
import { ClaudeFeed } from '../../../../../../packages/agent-runtime-claude-code/src/observation'
import { forkClaudeSession } from '../claudeFork'
import { ClaudeMessageMetadata } from '../ClaudeMessageMetadata'
import { ClaudeCodeResultError } from '../ClaudeRuntimeState'
import { readRefusalOriginalModel } from '../refusalPresentation'

vi.mock('../forkWorker?nodeWorker', () => ({
  default: (options: ConstructorParameters<typeof Worker>[1]) =>
    new Worker(new URL('../forkWorker.ts', import.meta.url), options)
}))

// Native startup, resume, history reads, and shutdown share the complete-test budget.
vi.setConfig({ testTimeout: 60_000 })

const run = promisify(execFile)
const timeoutMs = 30_000

type ReplyBlock = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: object }

function modelReply(res: ServerResponse, id: string, model: string) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' })
  const closed = new Promise<void>((resolve) => res.once('close', resolve))
  const send = (type: string, value: object) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`)
  send('message_start', {
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 0 }
    }
  })
  let index = 0
  return {
    id,
    closed,
    startText(text: string) {
      send('content_block_start', { index, content_block: { type: 'text', text: '' } })
      send('content_block_delta', { index, delta: { type: 'text_delta', text } })
    },
    block(block: ReplyBlock) {
      if (block.type === 'text') {
        send('content_block_start', { index, content_block: { type: 'text', text: '' } })
        send('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } })
      } else {
        send('content_block_start', { index, content_block: { ...block, input: {} } })
        send('content_block_delta', {
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        })
      }
      send('content_block_stop', { index: index++ })
    },
    finish(stopReason: 'end_turn' | 'tool_use' | 'refusal' = 'end_turn') {
      send('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } })
      send('message_stop', {})
      res.end()
    }
  }
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Native probe timed out')), timeoutMs)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

type RequestBody = { model: string; messages: SDKUserMessage['message'][]; system?: unknown }

async function nativeProbe(
  options: Pick<Options, 'agents' | 'systemPrompt' | 'model' | 'tools' | 'allowedTools'> = {},
  interceptResponse?: (res: ServerResponse) => boolean
) {
  const directory = await mkdtemp(path.join(tmpdir(), 'cherry-claude-contract-'))
  const cwd = path.join(directory, 'work')
  const config = path.join(directory, 'config')
  await mkdir(cwd)
  await mkdir(config)
  let input = new AsyncEventQueue<SDKUserMessage>()
  const requests = new AsyncEventQueue<{
    reply: ReturnType<typeof modelReply>
    body: RequestBody
  }>()
  const incoming = requests[Symbol.asyncIterator]()
  const responses = new Set<ServerResponse>()
  const failures: unknown[] = []
  const requestBodies: RequestBody[] = []
  let count = 0
  const server = await startTestHttpServer((req, res) => {
    if (req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/messages') {
      res.writeHead(404).end('{}')
      return
    }
    responses.add(res)
    res.once('close', () => responses.delete(res))
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body: RequestBody = JSON.parse(Buffer.concat(chunks).toString())
      requestBodies.push(body)
      if (interceptResponse?.(res)) return
      requests.push({ reply: modelReply(res, `msg_contract_${++count}`, body.model), body })
    })().catch((error) => {
      failures.push(error)
      res.destroy()
    })
  })
  const hooks: HookInput[] = []
  const events: SDKMessage[] = []
  const createQuery = (resume?: string) =>
    query({
      prompt: input,
      options: {
        cwd,
        env: {
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          CLAUDE_CONFIG_DIR: config,
          ANTHROPIC_BASE_URL: server.url,
          ANTHROPIC_API_KEY: 'local-contract-test',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
        },
        settingSources: [],
        permissionMode: 'default',
        model: 'claude-sonnet-4-6',
        systemPrompt: 'Local runtime contract test.',
        tools: ['Agent', 'SendMessage'],
        allowedTools: ['Agent', 'SendMessage'],
        agents: {
          probe: {
            description: 'Contract probe child',
            prompt: 'Return the requested probe content.',
            tools: [],
            model: 'inherit'
          }
        },
        ...options,
        resume,
        includePartialMessages: true,
        forwardSubagentText: true,
        maxTurns: 5,
        hooks: {
          SubagentStart: [
            {
              hooks: [
                async (event) => {
                  hooks.push(event)
                  return {}
                }
              ]
            }
          ],
          SubagentStop: [
            {
              hooks: [
                async (event) => {
                  hooks.push(event)
                  return {}
                }
              ]
            }
          ]
        }
      }
    })
  let sdk = createQuery()
  const consume = () =>
    (async () => {
      for await (const event of sdk) events.push(event)
    })().catch((error) => failures.push(error))
  let pump = consume()
  return {
    directory,
    config,
    cwd,
    get sdk() {
      return sdk
    },
    events,
    hooks,
    requestBodies,
    async restart(sessionId: string) {
      input.close()
      sdk.close()
      await bounded(pump)
      input = new AsyncEventQueue<SDKUserMessage>()
      sdk = createQuery(sessionId)
      pump = consume()
    },
    send(content: SDKUserMessage['message']['content'], priority?: SDKUserMessage['priority']) {
      const uuid = randomUUID()
      input.push({
        type: 'user',
        uuid,
        priority,
        message: { role: 'user', content },
        session_id: '',
        parent_tool_use_id: null
      })
      return uuid
    },
    async request() {
      const result = await bounded(incoming.next())
      if (result.done) throw new Error('Native probe closed')
      return result.value
    },
    async event(predicate: (event: SDKMessage) => boolean) {
      await expect
        .poll(
          () => {
            if (failures.length) throw failures[0]
            return events.find(predicate)
          },
          { timeout: timeoutMs }
        )
        .toBeDefined()
      return events.find(predicate)!
    },
    async history(sessionId: string) {
      const result = await run(
        process.execPath,
        [fileURLToPath(new URL('./fixtures/nativeHistory.mjs', import.meta.url)), sessionId, cwd],
        {
          env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: config },
          timeout: timeoutMs
        }
      )
      return JSON.parse(result.stdout) as {
        root: SessionMessage[]
        children: Record<string, SessionMessage[]>
        entries: { uuid?: string }[]
      }
    },
    async close() {
      input.close()
      sdk.close()
      for (const response of responses) response.destroy()
      requests.close()
      try {
        await bounded(pump)
      } finally {
        await server.close()
        await rm(directory, { recursive: true, force: true })
      }
    }
  }
}

function spawn(id: string, background = false): ReplyBlock {
  return {
    type: 'tool_use',
    id,
    name: 'Agent',
    input: { description: id, prompt: `Child ${id}`, subagent_type: 'probe', run_in_background: background }
  }
}

it('keeps child blocks independently observable and joins live identities to native history', async () => {
  const probe = await nativeProbe()
  try {
    const inputId = probe.send('Run the foreground child')
    const root = await probe.request()
    root.reply.block({ type: 'text', text: 'Parent starts child' })
    root.reply.block(spawn('toolu_child'))
    root.reply.finish('tool_use')
    const child = await probe.request()
    child.reply.block({ type: 'text', text: 'Child first block' })
    await probe.event((event) => event.type === 'assistant' && event.parent_tool_use_id === 'toolu_child')
    expect(probe.events.some((event) => event.type === 'result')).toBe(false)
    child.reply.block({ type: 'text', text: 'Child second block' })
    child.reply.finish()
    const parent = await probe.request()
    parent.reply.block({ type: 'text', text: 'Parent completed' })
    parent.reply.finish()
    const result = await probe.event((event) => event.type === 'result')
    if (result.type !== 'result') throw new Error('Missing root result')
    expect(result).toMatchObject({ is_error: false, user_message_uuid: inputId, result: 'Parent completed' })
    const childBlocks = probe.events
      .filter((event) => event.type === 'assistant')
      .filter((event) => event.parent_tool_use_id === 'toolu_child')
    expect(childBlocks.map((event) => event.message.content)).toEqual([
      [{ type: 'text', text: 'Child first block' }],
      [{ type: 'text', text: 'Child second block' }]
    ])
    expect(new Set(childBlocks.map((event) => event.uuid)).size).toBe(2)
    expect(new Set(childBlocks.map((event) => event.message.id)).size).toBe(1)
    const started = probe.hooks.find((hook) => hook.hook_event_name === 'SubagentStart')!
    const nativeId = started.agent_id
    expect(probe.events).toContainEqual(
      expect.objectContaining({
        subtype: 'task_started',
        task_id: nativeId,
        tool_use_id: 'toolu_child',
        is_backgrounded: false
      })
    )
    const toolResult = probe.events.find((event) => event.type === 'user' && event.tool_use_result)
    expect(toolResult).toMatchObject({ tool_use_result: { agentId: nativeId, status: 'completed' } })
    const history = await probe.history(result.session_id)
    expect(history.root).toContainEqual(expect.objectContaining({ uuid: inputId }))
    expect(
      history.children[nativeId].filter((message) => message.type === 'assistant').map((message) => message.uuid)
    ).toEqual(childBlocks.map((event) => event.uuid))
    expect(history.root.some((message) => childBlocks.some((block) => block.uuid === message.uuid))).toBe(false)
  } finally {
    await probe.close()
  }
})

// The pinned CLI emits this frame outside the published SDKMessage union; it is only a probe barrier.
function isQueued(event: unknown, inputId: string): boolean {
  return (
    typeof event === 'object' &&
    event !== null &&
    'type' in event &&
    event.type === 'command_lifecycle' &&
    'command_uuid' in event &&
    event.command_uuid === inputId &&
    'state' in event &&
    event.state === 'queued'
  )
}

function isToolResultRequest(body: { messages: unknown[] }) {
  const message = body.messages.at(-1) as { content: Array<{ type: string }> }
  return Array.isArray(message.content) && message.content.some((block) => block.type === 'tool_result')
}

it('continues observing a background child after the parent result', async () => {
  const probe = await nativeProbe()
  try {
    probe.send('Run a background child')
    const root = await probe.request()
    root.reply.block(spawn('toolu_background', true))
    root.reply.finish('tool_use')
    const pending = [await probe.request(), await probe.request()]
    const parent = pending.find(({ body }) => isToolResultRequest(body))!
    const child = pending.find(({ body }) => !isToolResultRequest(body))!
    parent.reply.block({ type: 'text', text: 'Parent finished first' })
    parent.reply.finish()
    await probe.event((event) => event.type === 'result')
    child.reply.block({ type: 'text', text: 'Child output after parent result' })
    await probe.event((event) => event.type === 'assistant' && event.parent_tool_use_id === 'toolu_background')
    child.reply.finish()
    await probe.event(
      (event) =>
        event.type === 'system' &&
        event.subtype === 'task_notification' &&
        event.tool_use_id === 'toolu_background' &&
        event.status === 'completed'
    )
    const resultIndex = probe.events.findIndex((event) => event.type === 'result')
    const childIndex = probe.events.findIndex(
      (event) => event.type === 'assistant' && event.parent_tool_use_id === 'toolu_background'
    )
    expect(childIndex).toBeGreaterThan(resultIndex)
    expect(probe.events[childIndex]).toMatchObject({
      message: { content: [{ type: 'text', text: 'Child output after parent result' }] }
    })
  } finally {
    await probe.close()
  }
})

it('stops only the selected task while its sibling and parent finish', async () => {
  const probe = await nativeProbe()
  try {
    probe.send('Run two children')
    const root = await probe.request()
    root.reply.block(spawn('toolu_stop', true))
    root.reply.block(spawn('toolu_survive', true))
    root.reply.finish('tool_use')
    const pending = [await probe.request(), await probe.request(), await probe.request()]
    const parent = pending.find(({ body }) => isToolResultRequest(body))!
    const children = pending.filter(({ body }) => !isToolResultRequest(body))
    const stopped = children.find(({ body }) => JSON.stringify(body.messages.at(-1)).includes('Child toolu_stop'))!
    const sibling = children.find(({ body }) => JSON.stringify(body.messages.at(-1)).includes('Child toolu_survive'))!
    const task = await probe.event(
      (event) => event.type === 'system' && event.subtype === 'task_started' && event.tool_use_id === 'toolu_stop'
    )
    if (task.type !== 'system' || task.subtype !== 'task_started') throw new Error('Missing task identity')
    await probe.sdk.stopTask(task.task_id)
    await probe.event(
      (event) =>
        event.type === 'system' &&
        event.subtype === 'task_notification' &&
        event.task_id === task.task_id &&
        event.status === 'stopped'
    )
    await bounded(stopped.reply.closed)
    sibling.reply.block({ type: 'text', text: 'Sibling survived' })
    sibling.reply.finish()
    await probe.event(
      (event) =>
        event.type === 'system' &&
        event.subtype === 'task_notification' &&
        event.tool_use_id === 'toolu_survive' &&
        event.status === 'completed'
    )
    parent.reply.block({ type: 'text', text: 'Parent survived' })
    parent.reply.finish()
    expect(await probe.event((event) => event.type === 'result')).toMatchObject({
      is_error: false,
      result: 'Parent survived'
    })
    expect(probe.events).toContainEqual(
      expect.objectContaining({
        type: 'assistant',
        parent_tool_use_id: 'toolu_survive',
        message: expect.objectContaining({ content: [{ type: 'text', text: 'Sibling survived' }] })
      })
    )
  } finally {
    await probe.close()
  }
})

it('reports a queued input that survives root interrupt and attributes the subsequent reply', async () => {
  const probe = await nativeProbe()
  try {
    const firstId = probe.send('Start a long answer')
    const first = await probe.request()
    first.reply.block({ type: 'text', text: 'Before interrupt' })
    await probe.event((event) => event.type === 'assistant' && event.user_message_uuid === firstId)
    const nextId = probe.send('Continue after interrupt', 'later')
    await probe.event((event) => isQueued(event, nextId))
    const receipt = await probe.sdk.interrupt()
    expect(receipt?.still_queued).toContain(nextId)
    await bounded(first.reply.closed)
    const next = await probe.request()
    expect(JSON.stringify(next.body.messages)).toContain('Continue after interrupt')
    next.reply.block({ type: 'text', text: 'Follow-up survived' })
    next.reply.finish()
    expect(await probe.event((event) => event.type === 'result' && event.user_message_uuid === nextId)).toMatchObject({
      is_error: false,
      result: 'Follow-up survived'
    })
  } finally {
    await probe.close()
  }
})

it('places next-priority input at the parent tool boundary with both input identities', async () => {
  const probe = await nativeProbe()
  try {
    const firstId = probe.send('Run a foreground child before answering')
    const root = await probe.request()
    root.reply.block(spawn('toolu_steer'))
    root.reply.finish('tool_use')
    const child = await probe.request()
    const nextId = probe.send('Use the revised parent requirement', 'next')
    await probe.event((event) => isQueued(event, nextId))
    child.reply.block({ type: 'text', text: 'Child done' })
    child.reply.finish()
    const parent = await probe.request()
    expect(JSON.stringify(parent.body.messages)).toContain('Use the revised parent requirement')
    parent.reply.block({ type: 'text', text: 'Parent used revised requirement' })
    parent.reply.finish()
    const result = await probe.event((event) => event.type === 'result')
    if (result.type !== 'result') throw new Error('Missing root result')
    expect(result).toMatchObject({ is_error: false, user_message_uuids: expect.arrayContaining([firstId, nextId]) })
  } finally {
    await probe.close()
  }
})

it('carries wrapped steer content across a built-in read tool boundary', async () => {
  const probe = await nativeProbe({ tools: ['Read'], allowedTools: ['Read'] })
  try {
    const file = path.join(probe.cwd, 'steer.txt')
    await writeFile(file, 'Test fixture')
    const firstId = probe.send('Read the test fixture')
    const first = await probe.request()
    first.reply.block({ type: 'text', text: 'Before reading' })
    await probe.event((event) => event.type === 'assistant' && event.user_message_uuid === firstId)
    const revised = 'Handle the revised requirement'
    const steerId = probe.send(wrapSteerReminder(revised), 'next')
    await probe.event((event) => isQueued(event, steerId))
    first.reply.block({ type: 'tool_use', id: 'toolu_read_steer', name: 'Read', input: { file_path: file } })
    first.reply.finish('tool_use')
    const afterRead = await probe.request()
    expect(JSON.stringify(afterRead.body.messages)).toContain(revised)
    afterRead.reply.block({ type: 'text', text: 'Handled the revised requirement' })
    afterRead.reply.finish()
    await probe.event((event) => event.type === 'result')
  } finally {
    await probe.close()
  }
})

it('runs next-priority input as a follow-up when the active answer ends without a tool boundary', async () => {
  const probe = await nativeProbe()
  try {
    const firstId = probe.send('Answer without tools')
    const first = await probe.request()
    first.reply.block({ type: 'text', text: 'First answer' })
    await probe.event((event) => event.type === 'assistant' && event.user_message_uuid === firstId)
    const nextId = probe.send('New requirement at the end boundary', 'next')
    await probe.event((event) => isQueued(event, nextId))
    first.reply.finish()
    const next = await probe.request()
    expect(JSON.stringify(next.body.messages)).toContain('New requirement at the end boundary')
    next.reply.block({ type: 'text', text: 'Follow-up answer' })
    next.reply.finish()
    expect(await probe.event((event) => event.type === 'result' && event.user_message_uuid === nextId)).toMatchObject({
      is_error: false,
      result: 'Follow-up answer'
    })
  } finally {
    await probe.close()
  }
})

it('routes a grandchild to its immediate parent in live events and native history', async () => {
  const probe = await nativeProbe({
    agents: {
      probe: { description: 'Nested probe', prompt: 'Run the requested child.', tools: ['Agent'], model: 'inherit' }
    }
  })
  try {
    probe.send('Run a nested child')
    const root = await probe.request()
    root.reply.block(spawn('toolu_parent'))
    root.reply.finish('tool_use')
    const child = await probe.request()
    child.reply.block(spawn('toolu_grandchild'))
    child.reply.finish('tool_use')
    const grandchild = await probe.request()
    grandchild.reply.block({ type: 'text', text: 'Grandchild answer' })
    grandchild.reply.finish()
    const childResult = await probe.request()
    childResult.reply.block({ type: 'text', text: 'Child answer' })
    childResult.reply.finish()
    const rootResult = await probe.request()
    rootResult.reply.block({ type: 'text', text: 'Root answer' })
    rootResult.reply.finish()
    const result = await probe.event((event) => event.type === 'result')
    if (result.type !== 'result') throw new Error('Missing root result')
    const tasks = probe.events.filter((event) => event.type === 'system' && event.subtype === 'task_started')
    const parent = tasks.find((task) => task.tool_use_id === 'toolu_parent')!
    const nested = tasks.find((task) => task.tool_use_id === 'toolu_grandchild')!
    expect(nested).toMatchObject({ task_type: 'local_agent', parent_task_id: parent.task_id, spawn_depth: 2 })
    expect(probe.events).toContainEqual(
      expect.objectContaining({
        type: 'assistant',
        agent_id: nested.task_id,
        parent_tool_use_id: 'toolu_grandchild',
        message: expect.objectContaining({ content: [{ type: 'text', text: 'Grandchild answer' }] })
      })
    )
    const history = await probe.history(result.session_id)
    expect(history.children[nested.task_id]).toContainEqual(
      expect.objectContaining({
        type: 'assistant',
        parent_agent_id: parent.task_id,
        message: expect.objectContaining({ content: [{ type: 'text', text: 'Grandchild answer' }] })
      })
    )
    expect(
      history.children[parent.task_id].some((message) => JSON.stringify(message.message).includes('Grandchild answer'))
    ).toBe(true)
  } finally {
    await probe.close()
  }
})

it('closes an interrupted partial text block and retains its native identity', async () => {
  const probe = await nativeProbe()
  try {
    const inputId = probe.send('Generate a partial answer')
    const request = await probe.request()
    request.reply.startText('Unfinished text')
    await probe.event((event) => event.type === 'stream_event' && event.event.type === 'content_block_delta')
    await probe.sdk.interrupt()
    await bounded(request.reply.closed)
    const result = await probe.event((event) => event.type === 'result' && event.user_message_uuid === inputId)
    if (result.type !== 'result') throw new Error('Missing root result')
    const partial = probe.events.find((event) => event.type === 'assistant' && event.aborted)
    expect(partial).toMatchObject({ message: { content: [{ type: 'text', text: 'Unfinished text' }] } })
    const types = probe.events.filter((event) => event.type === 'stream_event').map((event) => event.event.type)
    expect(types).toContain('content_block_stop')
    expect(types.at(-1)).toBe('message_stop')
    expect(types.indexOf('content_block_stop')).toBeLessThan(types.indexOf('message_stop'))
    const history = await probe.history(result.session_id)
    expect(history.root).toContainEqual(expect.objectContaining({ uuid: partial!.uuid }))
  } finally {
    await probe.close()
  }
})

it.each([false, true])('preserves child identity but starts a new run on SendMessage (restart=%s)', async (restart) => {
  const probe = await nativeProbe()
  try {
    const firstId = probe.send('Start a child')
    const root = await probe.request()
    root.reply.block(spawn('toolu_original'))
    root.reply.finish('tool_use')
    const child = await probe.request()
    child.reply.block({ type: 'text', text: 'Original child answer' })
    child.reply.finish()
    const parent = await probe.request()
    parent.reply.block({ type: 'text', text: 'Original parent answer' })
    parent.reply.finish()
    const result = await probe.event((event) => event.type === 'result' && event.user_message_uuid === firstId)
    if (result.type !== 'result') throw new Error('Missing root result')
    const original = probe.events.find((event) => event.type === 'system' && event.subtype === 'task_started')!
    if (original.type !== 'system' || original.subtype !== 'task_started') throw new Error('Missing child task')
    if (restart) await probe.restart(result.session_id)
    probe.send('Ask the same child another question')
    const followup = await probe.request()
    followup.reply.block({
      type: 'tool_use',
      id: 'toolu_continue',
      name: 'SendMessage',
      input: { to: original.task_id, message: 'Continue with the original context', summary: 'Child follow-up' }
    })
    followup.reply.finish('tool_use')
    const pending = [await probe.request(), await probe.request()]
    const resumedRequests = pending.filter(({ body }) =>
      body.messages.some(
        (message) =>
          message.role === 'assistant' &&
          Array.isArray(message.content) &&
          message.content.some((block) => block.type === 'text' && block.text === 'Original child answer')
      )
    )
    expect(resumedRequests).toHaveLength(1)
    const resumed = resumedRequests[0]
    const resumedParent = pending.find((request) => request !== resumed)!
    expect(JSON.stringify(resumed.body.messages)).toContain('Continue with the original context')
    resumedParent.reply.block({ type: 'text', text: 'Parent need not wait for continuation' })
    resumedParent.reply.finish()
    resumed.reply.block({ type: 'text', text: 'Continued child answer' })
    resumed.reply.finish()
    const newRun = await probe.event(
      (event) =>
        event.type === 'system' &&
        event.subtype === 'task_started' &&
        event.task_id === original.task_id &&
        event.run_id !== original.run_id
    )
    if (newRun.type !== 'system' || newRun.subtype !== 'task_started') throw new Error('Missing resumed task')
    expect(original.run_id).toBeTruthy()
    expect(newRun.run_id! > original.run_id!).toBe(true)
    expect(newRun.is_backgrounded).toBe(true)
    await probe.event(
      (event) =>
        event.type === 'system' &&
        event.subtype === 'task_notification' &&
        event.task_id === original.task_id &&
        event.run_id === newRun.run_id &&
        event.status === 'completed'
    )
    const answer = probe.events.find(
      (event) =>
        event.type === 'assistant' &&
        event.message.content.some((block) => block.type === 'text' && block.text === 'Continued child answer')
    )
    expect(answer).toMatchObject({ agent_id: original.task_id })
    const history = await probe.history(result.session_id)
    expect(Object.keys(history.children)).toEqual([original.task_id])
    expect(JSON.stringify(history.children[original.task_id])).toContain('Original child answer')
    expect(JSON.stringify(history.children[original.task_id])).toContain('Continue with the original context')
    expect(history.children[original.task_id]).toContainEqual(expect.objectContaining({ uuid: answer!.uuid }))
  } finally {
    await probe.close()
  }
})

it('compacts through native commands without deleting the retained conversation', async () => {
  const probe = await nativeProbe()
  try {
    const firstId = probe.send('Retain the original decision. ' + 'Additional context. '.repeat(500))
    const first = await probe.request()
    first.reply.block({ type: 'text', text: 'Original decision retained' })
    first.reply.finish()
    const result = await probe.event((event) => event.type === 'result' && event.user_message_uuid === firstId)
    if (result.type !== 'result') throw new Error('Missing root result')
    const before = await probe.history(result.session_id)
    probe.send('/compact Preserve the original decision')
    const compact = await probe.request()
    compact.reply.block({ type: 'text', text: '<summary>Summary: original decision retained.</summary>' })
    compact.reply.finish()
    await probe.event((event) => event.type === 'system' && event.subtype === 'compact_boundary')
    const after = await probe.history(result.session_id)
    expect(JSON.stringify(after.root)).toContain('Summary: original decision retained.')
    for (const message of before.root) {
      expect(after.entries).toContainEqual(expect.objectContaining({ uuid: message.uuid }))
    }
    await probe.restart(result.session_id)
    const nextId = probe.send('Continue after compact')
    const next = await probe.request()
    expect(JSON.stringify(next.body.messages)).toContain('Summary: original decision retained.')
    next.reply.block({ type: 'text', text: 'Post-compaction answer' })
    next.reply.finish()
    expect(await probe.event((event) => event.type === 'result' && event.user_message_uuid === nextId)).toMatchObject({
      is_error: false,
      result: 'Post-compaction answer'
    })
  } finally {
    await probe.close()
  }
})

const proxyRejectionImage = {
  type: 'image',
  source: {
    type: 'base64',
    media_type: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
  }
} as const

function rejectProxyRequest(res: ServerResponse): true {
  res.writeHead(400, { 'Content-Type': 'application/json', Connection: 'close' })
  res.end(
    JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: PROXY_413_ERROR_MESSAGE }
    })
  )
  return true
}

function expectMediaPreserved(probe: Awaited<ReturnType<typeof nativeProbe>>, successfulRequests = 0) {
  expect(probe.requestBodies.length).toBeGreaterThan(successfulRequests)
  for (const { messages } of probe.requestBodies) {
    const blocks = messages.flatMap(({ content }) => (typeof content === 'string' ? [] : content))
    expect(blocks).toContainEqual(proxyRejectionImage)
  }
  expect(JSON.stringify(probe.events)).not.toMatch(
    /media_unstrippable|max 32MB|Accumulated images|<\/?html\b|<!doctype\s+html/i
  )
}

it('keeps the image and cleans the synthetic status after a proxy rejection', async () => {
  const probe = await nativeProbe({}, rejectProxyRequest)
  try {
    const id = probe.send([{ type: 'text', text: 'Describe this image.' }, proxyRejectionImage])
    const result = await probe.event((event) => event.type === 'result' && event.user_message_uuid === id)
    if (result.type !== 'result' || result.subtype !== 'success') throw new Error('Missing API error result')
    const rawText = `API Error: 400 ${PROXY_413_ERROR_MESSAGE}`
    expect(result).toMatchObject({
      is_error: true,
      terminal_reason: 'api_error',
      api_error_status: 400,
      result: rawText
    })
    const assistant = probe.events.findLast((event) => event.type === 'assistant')
    const block = assistant?.message.content.find((item) => item.type === 'text')
    if (!block || block.type !== 'text') throw new Error('Missing assistant error text')
    expect(block.text).toBe(rawText)
    expectMediaPreserved(probe)

    expect(stripClaudeCodeRejectionPrefix(block.text)).toBe(PROXY_413_ERROR_MESSAGE)
    expect(stripClaudeCodeRejectionPrefix(result.result)).toBe(PROXY_413_ERROR_MESSAGE)
    const error = new ClaudeCodeResultError({
      message: result.result,
      errors: [result.result],
      subtype: result.subtype,
      terminalReason: result.terminal_reason,
      statusCode: result.api_error_status
    })
    expect(error.message).toBe(PROXY_413_ERROR_MESSAGE)
    expect(error.errors).toEqual([PROXY_413_ERROR_MESSAGE])
    expect(error.statusCode).toBeUndefined()
    expect(serializeError(error)).toMatchObject({ message: PROXY_413_ERROR_MESSAGE, statusCode: null })
  } finally {
    await probe.close()
  }
})

// The gateway relies on this wording: only `authentication_error` makes the CLI blame the credentials.
it.each([
  ['permission_error', `API Error: 403 ${PROXY_403_ERROR_MESSAGE}`],
  ['authentication_error', `Failed to authenticate. API Error: 403 ${PROXY_403_ERROR_MESSAGE}`]
])('words an HTTP 403 by its %s type and does not resend it', async (type, expected) => {
  const probe = await nativeProbe({}, (res) => {
    res.writeHead(403, { 'Content-Type': 'application/json', Connection: 'close' })
    res.end(JSON.stringify({ type: 'error', error: { type, message: PROXY_403_ERROR_MESSAGE } }))
    return true
  })
  try {
    const id = probe.send([{ type: 'text', text: 'Describe this image.' }, proxyRejectionImage])
    const result = await probe.event((event) => event.type === 'result' && event.user_message_uuid === id)
    expect(result).toMatchObject({ is_error: true, api_error_status: 403, result: expected })
    expect(probe.requestBodies).toHaveLength(1)
  } finally {
    await probe.close()
  }
})

it('keeps the image on manual compaction retries after a proxy rejection', async () => {
  let compacting = false
  const probe = await nativeProbe({}, (res) => compacting && rejectProxyRequest(res))
  try {
    const firstId = probe.send([
      { type: 'text', text: 'Retain the original decision. ' + 'Additional context. '.repeat(500) },
      proxyRejectionImage
    ])
    const first = await probe.request()
    first.reply.block({ type: 'text', text: 'Original decision retained' })
    first.reply.finish()
    expect(await probe.event((event) => event.type === 'result' && event.user_message_uuid === firstId)).toMatchObject({
      is_error: false,
      result: 'Original decision retained'
    })

    const successfulRequests = probe.requestBodies.length
    compacting = true
    const id = probe.send('/compact Preserve the original decision')
    const result = await probe.event((event) => event.type === 'result' && event.user_message_uuid === id)
    const status = await probe.event(
      (event) => event.type === 'system' && event.subtype === 'status' && event.compact_result === 'failed'
    )
    expect(status).toMatchObject({
      compact_result: 'failed',
      compact_error: expect.stringContaining(PROXY_413_ERROR_MESSAGE)
    })
    expect(result).toMatchObject({
      is_error: false,
      result: expect.stringContaining(PROXY_413_ERROR_MESSAGE)
    })
    expect(result).not.toHaveProperty('api_error_status')
    expectMediaPreserved(probe, successfulRequests)
  } finally {
    await probe.close()
  }
})

it.each(['retry', 'compaction', 'opaque metadata', 'preserved context'] as const)(
  'keeps native continuation through a fork and historical refork with %s',
  async (kind) => {
    const probe = await nativeProbe()
    try {
      const firstId = probe.send('Keep the decision: use the blue folder. ' + 'Context. '.repeat(500))
      const first = await probe.request()
      first.reply.block({ type: 'text', text: 'The blue folder is selected.' })
      first.reply.finish()
      const result = await probe.event((event) => event.type === 'result' && event.user_message_uuid === firstId)
      if (result.type !== 'result') throw new Error('Missing original session')
      if (kind !== 'retry') {
        probe.send('/compact Keep the folder decision')
        const compact = await probe.request()
        compact.reply.block({ type: 'text', text: '<summary>The blue folder is selected.</summary>' })
        compact.reply.finish()
        await probe.event((event) => event.type === 'system' && event.subtype === 'compact_boundary')
      }
      const selectedId = probe.send('Confirm the folder decision')
      const selected = await probe.request()
      selected.reply.block({ type: 'text', text: 'CONFIRMED_BLUE_FOLDER' })
      selected.reply.finish()
      await probe.event((event) => event.type === 'result' && event.user_message_uuid === selectedId)
      const boundary = probe.events.findLast((event) => event.type === 'assistant')
      if (boundary?.type !== 'assistant') throw new Error('Missing assistant checkpoint')

      const projects = path.join(probe.config, 'projects')
      const candidates = (
        await Promise.all(
          (
            await readdir(projects)
          ).map(async (project) => {
            const candidate = path.join(projects, project, result.session_id + '.jsonl')
            return (await readFile(candidate, 'utf8').catch(() => undefined)) === undefined ? [] : [candidate]
          })
        )
      ).flat()
      expect(candidates).toHaveLength(1)
      const sourceFile = candidates[0]
      const entries: SessionStoreEntry[] = (await readFile(sourceFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      const end = entries.findIndex((entry) => entry.uuid === boundary.uuid)
      expect(end).toBeGreaterThan(0)
      if (kind === 'retry') {
        const retryUuid = randomUUID()
        entries[end].parentUuid = retryUuid
        entries.splice(end, 0, {
          type: 'user',
          uuid: retryUuid,
          parentUuid: randomUUID(),
          sessionId: result.session_id,
          isMeta: true,
          message: { role: 'user', content: 'The previous response failed to produce a valid tool call.' }
        })
      } else {
        const compact = entries.find((entry) => entry.type === 'system' && entry.subtype === 'compact_boundary')
        if (!compact) throw new Error('Missing compact boundary')
        compact.logicalParentUuid = randomUUID()
        const compactMetadata = compact.compactMetadata
        if (!compactMetadata || typeof compactMetadata !== 'object') throw new Error('Missing compact metadata')
        if (kind === 'opaque metadata') {
          const progressUuid = randomUUID()
          entries.splice(end, 0, { type: 'progress', uuid: progressUuid, parentUuid: selectedId })
          compact.compactMetadata = {
            ...compactMetadata,
            annotation: { [firstId]: [firstId, { value: progressUuid }] }
          }
        }
        if (kind === 'preserved context') {
          const firstAnswer = probe.events.find((event) => event.type === 'assistant')
          const summary = entries.find((entry) => entry.isCompactSummary)
          if (firstAnswer?.type !== 'assistant' || !summary) throw new Error('Missing preserved context')
          compact.compactMetadata = {
            ...compactMetadata,
            preservedSegment: { headUuid: firstId, tailUuid: firstAnswer.uuid, anchorUuid: summary.uuid }
          }
        }
      }
      const source = entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n'
      await writeFile(sourceFile, source)
      const checkpoint = {
        runtime: 'claude-code',
        runtimeSessionId: result.session_id,
        messageUuid: boundary.uuid,
        configDir: probe.config
      }
      const fork = await forkClaudeSession({
        sourceSessionId: 'source',
        targetSessionId: 'child',
        checkpoint,
        checkpoints: [checkpoint],
        artifactDirectory: path.join(probe.directory, 'fork'),
        targetCwd: probe.cwd,
        signal: new AbortController().signal
      })
      for (const artifact of fork.publish) {
        await mkdir(path.dirname(artifact.target), { recursive: true })
        await copyFile(artifact.source, artifact.target)
      }
      expect(await readFile(sourceFile, 'utf8')).toBe(source)

      await probe.restart(result.session_id)
      const originalInput = probe.send('Continue using the selected folder')
      const original = await probe.request()
      expect(JSON.stringify(original.body.messages)).toContain('CONFIRMED_BLUE_FOLDER')
      if (kind === 'preserved context') {
        expect(JSON.stringify(original.body.messages)).toContain('Keep the decision: use the blue folder.')
      }
      original.reply.block({ type: 'text', text: 'SOURCE_ONLY_LATER_REPLY' })
      original.reply.finish()
      await probe.event((event) => event.type === 'result' && event.user_message_uuid === originalInput)

      await probe.restart(fork.resumeToken)
      const childInput = probe.send('Continue using the selected folder')
      const child = await probe.request()
      expect(child.body.messages).toEqual(original.body.messages)
      child.reply.block({ type: 'text', text: 'Child continued with the blue folder.' })
      child.reply.finish()
      expect(
        await probe.event((event) => event.type === 'result' && event.user_message_uuid === childInput)
      ).toMatchObject({ is_error: false })

      const refork = await forkClaudeSession({
        sourceSessionId: 'child',
        targetSessionId: 'grandchild',
        checkpoint: fork.checkpoints[0],
        checkpoints: fork.checkpoints,
        artifactDirectory: path.join(probe.directory, 'refork'),
        targetCwd: probe.cwd,
        signal: new AbortController().signal
      })
      for (const artifact of refork.publish) {
        await mkdir(path.dirname(artifact.target), { recursive: true })
        await copyFile(artifact.source, artifact.target)
      }
      await probe.restart(refork.resumeToken)
      const grandchildInput = probe.send('Continue using the selected folder')
      const grandchild = await probe.request()
      expect(grandchild.body.messages).toEqual(original.body.messages)
      grandchild.reply.block({ type: 'text', text: 'Grandchild continued from the historical checkpoint.' })
      grandchild.reply.finish()
      expect(
        await probe.event((event) => event.type === 'result' && event.user_message_uuid === grandchildInput)
      ).toMatchObject({ is_error: false })
    } finally {
      await probe.close()
    }
  },
  120_000
)

it('reports a new native session identity for clear while retaining the old archive', async () => {
  const probe = await nativeProbe()
  try {
    const firstId = probe.send('Original conversation')
    const first = await probe.request()
    first.reply.block({ type: 'text', text: 'Old conversation answer' })
    first.reply.finish()
    const old = await probe.event((event) => event.type === 'result' && event.user_message_uuid === firstId)
    if (old.type !== 'result') throw new Error('Missing old session result')
    const clearId = probe.send('/clear')
    const reset = await probe.event((event) => event.type === 'conversation_reset')
    if (reset.type !== 'conversation_reset') throw new Error('Missing reset')
    expect(reset).toMatchObject({ trigger: 'clear', user_message_uuid: clearId })
    const cleared = await probe.event((event) => event.type === 'result' && event.user_message_uuid === clearId)
    if (cleared.type !== 'result') throw new Error('Missing clear result')
    expect(cleared.is_error).toBe(false)
    expect(cleared.session_id).not.toBe(old.session_id)
    expect(probe.events).toContainEqual(
      expect.objectContaining({ type: 'system', subtype: 'init', session_id: cleared.session_id })
    )
    const nextId = probe.send('New conversation')
    const next = await probe.request()
    expect(JSON.stringify(next.body.messages)).not.toContain('Old conversation answer')
    next.reply.block({ type: 'text', text: 'New conversation answer' })
    next.reply.finish()
    expect(await probe.event((event) => event.type === 'result' && event.user_message_uuid === nextId)).toMatchObject({
      session_id: cleared.session_id,
      result: 'New conversation answer'
    })
    const history = await probe.history(old.session_id)
    expect(JSON.stringify(history.root)).toContain('Old conversation answer')
    const newHistory = await probe.history(cleared.session_id)
    expect(JSON.stringify(newHistory.root)).toContain('New conversation answer')
    expect(JSON.stringify(newHistory.root)).not.toContain('Old conversation answer')
    await probe.restart(cleared.session_id)
    const resumedId = probe.send('Continue the new conversation')
    const resumed = await probe.request()
    expect(JSON.stringify(resumed.body.messages)).toContain('New conversation answer')
    expect(JSON.stringify(resumed.body.messages)).not.toContain('Old conversation answer')
    resumed.reply.block({ type: 'text', text: 'Resumed new conversation' })
    resumed.reply.finish()
    expect(
      await probe.event((event) => event.type === 'result' && event.user_message_uuid === resumedId)
    ).toMatchObject({
      session_id: cleared.session_id,
      is_error: false
    })
  } finally {
    await probe.close()
  }
})

it('keeps a fork child archive separate while preserving its inherited context', async () => {
  const probe = await nativeProbe()
  try {
    probe.send('Original root context for the fork')
    const root = await probe.request()
    root.reply.block({ type: 'text', text: 'Root context before fork' })
    root.reply.block({
      type: 'tool_use',
      id: 'toolu_fork',
      name: 'Agent',
      input: {
        description: 'Fork probe',
        prompt: 'Answer with inherited context',
        subagent_type: 'fork',
        run_in_background: false
      }
    })
    root.reply.finish('tool_use')
    const child = await probe.request()
    expect(JSON.stringify(child.body.messages)).toContain('Original root context for the fork')
    child.reply.block({ type: 'text', text: 'Fork child answer' })
    child.reply.finish()
    const parent = await probe.request()
    parent.reply.block({ type: 'text', text: 'Parent after fork' })
    parent.reply.finish()
    const result = await probe.event((event) => event.type === 'result')
    if (result.type !== 'result') throw new Error('Missing root result')
    const answer = probe.events.find(
      (event) =>
        event.type === 'assistant' &&
        event.agent_id &&
        event.message.content.some((block) => block.type === 'text' && block.text === 'Fork child answer')
    )!
    if (answer.type !== 'assistant') throw new Error('Missing fork reply')
    const history = await probe.history(result.session_id)
    expect(history.children[answer.agent_id!]).toContainEqual(expect.objectContaining({ uuid: answer.uuid }))
    expect(history.root.some((message) => message.uuid === answer.uuid)).toBe(false)
  } finally {
    await probe.close()
  }
})

it('applies changed system handoff context on native resume without inventing a user turn', async () => {
  const options: Pick<Options, 'systemPrompt' | 'model'> = {
    systemPrompt: { type: 'custom', prompt: 'Original instructions.', snapshot: false }
  }
  const probe = await nativeProbe(options)
  try {
    const firstId = probe.send('Original task context: export.ts')
    const first = await probe.request()
    first.reply.block({ type: 'text', text: 'Parser completed; tests remain.' })
    first.reply.finish()
    const result = await probe.event((event) => event.type === 'result' && event.user_message_uuid === firstId)
    if (result.type !== 'result') throw new Error('Missing native result')
    options.systemPrompt = {
      type: 'custom',
      prompt: 'Original instructions.\n\nEdited handoff: test export.ts before release.',
      snapshot: false
    }
    options.model = 'claude-opus-4-6'
    await probe.restart(result.session_id)
    const nextId = probe.send('Continue the task')
    const next = await probe.request()
    expect(next.body.model).toBe('claude-opus-4-6')
    expect(JSON.stringify(next.body.system)).toContain('Edited handoff: test export.ts before release.')
    expect(JSON.stringify(next.body.messages)).toContain('Original task context: export.ts')
    expect(JSON.stringify(next.body.messages)).toContain('Parser completed; tests remain.')
    expect(JSON.stringify(next.body.messages)).not.toContain('Edited handoff:')
    next.reply.block({ type: 'text', text: 'Continuing the reviewed task.' })
    next.reply.finish()
    expect(await probe.event((event) => event.type === 'result' && event.user_message_uuid === nextId)).toMatchObject({
      is_error: false,
      session_id: result.session_id
    })
  } finally {
    await probe.close()
  }
})

it('normalizes real Claude Code stop_reason refusal frames across both display paths for non-Anthropic providers', async () => {
  const modelId = 'cherryin:google/gemini-3.6-flash[1m]'
  let requestCount = 0
  const probe = await nativeProbe({ model: modelId, tools: [], allowedTools: [] }, (res) => {
    requestCount += 1
    const reply = modelReply(res, `msg_refusal_${requestCount}`, modelId)
    reply.finish('refusal')
    return true
  })
  try {
    const inputUuid = probe.send('Trigger a synthetic refusal from the local endpoint')
    const result = await probe.event((event) => event.type === 'result' && event.user_message_uuid === inputUuid)
    if (result.type !== 'result') throw new Error('Missing refusal result')

    // Capture the exact native frames produced by the bundled CLI for downstream diagnostics.
    const refusalNotice = probe.events.find(
      (event) => event.type === 'system' && event.subtype === 'model_refusal_no_fallback'
    )
    const assistantFrames = probe.events.filter((event) => event.type === 'assistant')
    const syntheticAssistant = assistantFrames.findLast((event) => event.message.model === '<synthetic>')
    expect(syntheticAssistant).toBeDefined()
    if (!syntheticAssistant) throw new Error('Missing synthetic refusal assistant message')

    const rawText = syntheticAssistant.message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
    expect(rawText.length).toBeGreaterThan(0)

    const attribution = {
      primary: {
        isFirstPartyAnthropic: false,
        providerId: 'cherryin',
        providerName: 'CherryIN',
        modelId: 'google/gemini-3.6-flash'
      }
    }

    // Path A: ClaudeFeed + ClaudeMessageMetadata (live assistant bubble)
    const feed = new ClaudeFeed((error) => {
      throw error
    })
    const batches: ClaudeObservation[] = []
    const observed = feed.observe((batch) => {
      batches.push(batch)
    })
    feed.publish(
      [
        {
          type: 'message.reconcile',
          message: {
            id: syntheticAssistant.uuid,
            role: 'assistant',
            metadata: { completeness: 'complete' },
            parts: [{ type: 'text', text: rawText, state: 'done' }]
          }
        }
      ],
      [
        ...(refusalNotice ? [{ source: 'live' as const, message: refusalNotice }] : []),
        { source: 'live' as const, message: syntheticAssistant }
      ]
    )
    await observed.drain()
    await observed.stop()
    const publishedNative = batches.flatMap((batch) => batch.native)
    const taggedAssistant = publishedNative.find((entry) => entry.message.uuid === syntheticAssistant.uuid)
    expect(taggedAssistant?.isApiErrorMessage).toBe(true)

    const metadata = new ClaudeMessageMetadata({}, undefined, attribution)
    const projection = new ThreadMessageProjection(
      { backendId: runtimeId('claude'), id: runtimeId('root') },
      metadata.decorate
    )
    for (const batch of batches) {
      await projection.accept(batch.events, metadata.accept(batch) ? true : [])
    }
    const projectedText = projection
      .snapshot()
      .messages.flatMap((msg) => msg.parts)
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('')
    await projection.close()
    expect(projectedText).not.toContain('anthropic.com/legal/aup')
    expect(projectedText).not.toContain('[1m]')
    expect(projectedText).toContain('CherryIN / google/gemini-3.6-flash')

    // Path B: ClaudeControlState + ClaudeCodeResultError + serializeError (ErrorBlock payload)
    const controls: ClaudeControl[] = []
    const controlState = new ClaudeControlState((event) => controls.push(event))
    controlState.beginTurn([inputUuid])
    controlState.accept(result)
    const controlResult = controls.find((event) => event.type === 'result')
    expect(controlResult?.failure).toBeDefined()
    const error = new ClaudeCodeResultError(controlResult!.failure!, {
      refusalAttribution: attribution,
      refusalOriginalModel: refusalNotice ? readRefusalOriginalModel(refusalNotice) : undefined
    })
    const serialized = serializeError(error)
    expect(serialized.message).not.toContain('anthropic.com/legal/aup')
    expect(serialized.message).not.toContain('[1m]')
    expect(serialized.message).toContain('CherryIN / google/gemini-3.6-flash')
    expect(serialized.finishReason).toBe('refusal')
    expect(serialized.providerErrorCategory).toBe('content')

    // Control: first-party Anthropic attribution keeps native text intact.
    const firstPartyRaw =
      "API Error: claude-sonnet-4-5's safeguards flagged this message (https://www.anthropic.com/legal/aup). Claude Code can't respond to this message with claude-sonnet-4-5."
    const firstPartyError = new ClaudeCodeResultError(
      { ...controlResult!.failure!, message: firstPartyRaw, errors: [firstPartyRaw] },
      {
        refusalAttribution: {
          primary: {
            isFirstPartyAnthropic: true,
            providerId: 'anthropic',
            providerName: 'Anthropic',
            modelId: 'claude-sonnet-4-5'
          }
        },
        refusalOriginalModel: 'claude-sonnet-4-5'
      }
    )
    expect(firstPartyError.message).toBe(firstPartyRaw)
    expect(firstPartyError.providerErrorCategory).toBe('content')
  } finally {
    await probe.close()
  }
})
