import { randomUUID } from 'node:crypto'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

import type {
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKPermissionDeniedMessage,
  SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk'
import { expect, it, vi } from 'vitest'

import { claudeThread, type ClaudeObservation } from '../src'
import { ClaudeFeed } from '../src/observation'
import { confirmed, inputId, observe, textOf } from './nativeFixture'
import { assistantMessage, wireFixture } from './wireFixture'

setFlagsFromString('--expose_gc')
const collectGarbage = runInNewContext('gc') as () => void
async function retainedHeap(): Promise<number> {
  await nextTurn()
  collectGarbage()
  await nextTurn()
  collectGarbage()
  return process.memoryUsage().heapUsed
}

function denied(sessionId: string, toolUseId: string, message = 'Permission denied'): SDKPermissionDeniedMessage {
  return {
    type: 'system',
    subtype: 'permission_denied',
    tool_use_id: toolUseId,
    tool_name: 'Bash',
    message,
    uuid: randomUUID(),
    session_id: sessionId
  }
}

it.each([20, 20000])('publishes a task run and response without visiting %i unrelated native records', async (size) => {
  const feed = new ClaudeFeed((error) => {
    throw error
  })
  const sessionId = randomUUID()
  feed.publish(
    [],
    Array.from({ length: size }, (_, n) => ({ source: 'live' as const, message: denied(sessionId, String(n)) }))
  )
  const observed = feed.observe(() => {})
  await observed.drain()
  const task = (run_id: string): SDKMessage => ({
    type: 'system',
    subtype: 'task_started',
    task_id: 'child',
    run_id,
    description: 'Child',
    uuid: randomUUID(),
    session_id: sessionId
  })
  const progress = (task_id: string): SDKMessage => ({
    type: 'tool_progress',
    tool_use_id: 'tool',
    tool_name: 'Read',
    parent_tool_use_id: null,
    elapsed_time_seconds: 1,
    task_id,
    uuid: randomUUID(),
    session_id: sessionId
  })
  const old = progress('child')
  const other = progress('sibling')
  const resumed = task('002')
  const entries = vi.spyOn(feed['native'], Symbol.iterator)
  const values = vi.spyOn(feed['native'], 'values')
  try {
    feed.publish(
      [],
      [task('001'), old, other].map((message) => ({ source: 'live', message }))
    )
    feed.publish(
      [],
      [{ source: 'live', message: resumed }],
      undefined,
      [],
      [{ type: 'response-start', responseId: 'reply' }]
    )
    await observed.drain()
    expect([entries.mock.calls.length, values.mock.calls.length]).toEqual([0, 0])
  } finally {
    entries.mockRestore()
    values.mockRestore()
    await observed.stop()
  }
  const batches: ClaudeObservation[] = []
  const late = feed.observe((batch) => {
    batches.push(batch)
  })
  await late.drain()
  const ids = batches[0].native.map(({ message }) => message.uuid)
  expect(ids).toHaveLength(size + 2)
  expect(ids).toContain(resumed.uuid)
  expect(ids).toContain(other.uuid)
  expect(ids).not.toContain(old.uuid)
  await late.stop()
})

it('attaches current background occupancy without replaying an earlier completion or charge', async () => {
  const test = await wireFixture()
  try {
    test.send(test.assistant('Earlier reply'))
    test.send({
      type: 'result',
      subtype: 'success',
      uuid: randomUUID(),
      session_id: test.sessionId,
      result: 'Earlier reply',
      is_error: false,
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {},
      permission_denials: []
    } as unknown as SDKMessage)
    test.send({
      type: 'system',
      subtype: 'background_tasks_changed',
      uuid: randomUUID(),
      session_id: test.sessionId,
      tasks: [{ task_id: 'child', task_type: 'local_agent', description: 'Still working' }]
    })
    await expect
      .poll(() =>
        test.view.batches
          .flatMap((batch) => batch.controls ?? [])
          .some((fact) => fact.type === 'background-tasks' && fact.tasks.some((task) => task.task_id === 'child'))
      )
      .toBe(true)
    expect(test.view.batches.flatMap((batch) => batch.controls ?? []).some((fact) => fact.type === 'result')).toBe(true)
    const batches: ClaudeObservation[] = []
    const observation = confirmed(
      await test.root.claude.observe((batch) => {
        batches.push(batch)
      })
    )
    await observation.drain()
    expect(batches[0].controls).toEqual(
      expect.arrayContaining([
        {
          type: 'background-tasks',
          tasks: [{ task_id: 'child', task_type: 'local_agent', description: 'Still working' }]
        },
        {
          type: 'background-results',
          result: { status: 'unknown', error: expect.objectContaining({ code: 'missing-result-origin' }) }
        },
        { type: 'background-work-state', active: true }
      ])
    )
    expect(batches[0].controls).not.toContainEqual(expect.objectContaining({ type: 'result' }))
    expect(batches[0].invocations ?? []).toEqual([])
    expect(batches[0].live).toEqual([])
    await observation.stop()
  } finally {
    await test.close()
  }
})

it('delivers queued final content before close without waiting for a detached or slow consumer', async () => {
  const test = await wireFixture()
  let resume!: () => void
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  try {
    const events: ClaudeObservation[] = []
    const observation = confirmed(
      await test.root.claude.observe(async (batch) => {
        events.push(batch)
        if (events.length === 1) await gate
      })
    )
    await expect.poll(() => events.length).toBe(1)
    test.send(test.assistant('Last content'))
    await expect.poll(() => textOf(test.view.snapshot)).toContain('Last content')
    confirmed(await test.runtime.shutdown())
    let drained = false
    const barrier = observation.drain().then(() => {
      drained = true
    })
    expect(events).toHaveLength(1)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(drained).toBe(false)
    resume()
    await barrier
    expect(events.at(-1)?.events.at(-1)?.type).toBe('closed')
    expect(
      events
        .slice(0, -1)
        .flatMap((batch) => batch.events)
        .some(
          (event) =>
            event.type === 'message.reconcile' &&
            event.message.parts.some((part) => 'text' in part && part.text === 'Last content')
        )
    ).toBe(true)
  } finally {
    resume()
    await test.close()
  }
})

it('does not turn an interrupted tool-input block into a completed call at message_stop', async () => {
  const test = await wireFixture()
  try {
    const assistant = test.assistant('')
    const partial = (event: SDKPartialAssistantMessage['event']) =>
      test.send({
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: test.sessionId,
        parent_tool_use_id: null,
        event
      })
    partial({ type: 'message_start', message: { ...assistant.message, content: [] } })
    partial({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'call', name: 'Bash', input: {} }
    })
    partial({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":' } })
    partial({ type: 'message_stop' })
    await expect
      .poll(() => test.view.snapshot.messages[0])
      .toMatchObject({
        metadata: { completeness: 'partial' },
        parts: [{ type: 'dynamic-tool', toolCallId: 'call', state: 'input-streaming' }]
      })
    expect(test.view.snapshot.inputs.every((input) => input.outcome === undefined)).toBe(true)
  } finally {
    await test.close()
  }
})

it('upserts repeated UUIDs, retains same-API distinct blocks, and never resurrects retracted sources', async () => {
  const test = await wireFixture()
  try {
    const first = test.assistant('First')
    const second = test.assistant('Second')
    test.send(first)
    test.send(second)
    test.send(first)
    await expect.poll(() => textOf(test.view.snapshot)).toEqual(['First', 'Second'])
    const replacement = test.assistant('Replacement', { supersedes: [first.uuid] })
    test.send(replacement)
    test.send(first)
    await expect.poll(() => textOf(test.view.snapshot)).toEqual(['Second', 'Replacement'])
    const resultId = randomUUID()
    test.send({
      type: 'user',
      uuid: resultId,
      session_id: test.sessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'old_call', content: 'Retracted result' }]
      }
    })
    test.send({
      type: 'system',
      subtype: 'model_refusal_fallback',
      uuid: randomUUID(),
      session_id: test.sessionId,
      scope: 'session',
      trigger: 'refusal',
      direction: 'retry',
      original_model: 'original',
      fallback_model: 'fallback',
      request_id: null,
      content: '',
      retracted_message_uuids: [second.uuid, resultId]
    })
    await expect.poll(() => test.view.snapshot.messages).toHaveLength(1)
    const reopened = await observe(confirmed(await test.runtime.open(test.root.thread)))
    await expect.poll(() => textOf(reopened.snapshot)).toEqual(['Replacement'])
    expect(reopened.batches[0].retracted).toEqual(expect.arrayContaining([first.uuid, second.uuid, resultId]))
    expect(reopened.native.filter((event) => event.type === 'assistant').map((event) => event.uuid)).toEqual([
      replacement.uuid
    ])
  } finally {
    await test.close()
  }
})

it('keeps a missing parent unresolved and rejects older run state after continuation', async () => {
  const test = await wireFixture()
  try {
    const start = (id: string, run: string, extra: object = {}): SDKMessage => ({
      type: 'system',
      subtype: 'task_started',
      uuid: randomUUID(),
      session_id: test.sessionId,
      task_id: id,
      run_id: run,
      task_type: 'local_agent',
      description: 'Child',
      ...extra
    })
    test.send(start('unresolved', '001'))
    test.send(start('child', '001', { spawn_depth: 1 }))
    await expect.poll(() => test.view.snapshot.subagents?.length).toBe(1)
    const child = confirmed(await test.runtime.open(claudeThread(test.root.thread.backendId, test.sessionId, 'child')))
    const view = await observe(child)
    test.send({
      type: 'system',
      subtype: 'task_notification',
      uuid: randomUUID(),
      session_id: test.sessionId,
      task_id: 'child',
      run_id: '001',
      status: 'completed',
      output_file: '',
      summary: 'First completed'
    })
    await expect.poll(() => view.snapshot.activity.state).toBe('idle')
    test.send(start('child', '002', { parent_task_id: 'unresolved' }))
    test.send({
      type: 'system',
      subtype: 'task_notification',
      uuid: randomUUID(),
      session_id: test.sessionId,
      task_id: 'child',
      run_id: '001',
      status: 'stopped',
      output_file: '',
      summary: 'Late stop'
    })
    await expect.poll(() => view.snapshot.activity.state).toBe('active')
    const latest = await observe(confirmed(await test.runtime.open(child.thread)))
    await expect.poll(() => latest.snapshot.activity.state).toBe('active')
    expect(latest.native.some((event) => event.type === 'system' && event.subtype === 'task_notification')).toBe(false)
    const unresolved = await observe(
      confirmed(await test.runtime.open(claudeThread(test.root.thread.backendId, test.sessionId, 'unresolved')))
    )
    await expect.poll(() => unresolved.batches.length).toBeGreaterThan(0)
    expect(unresolved.snapshot.subagents).toEqual([])
    expect(test.view.snapshot.subagents?.[0].parent).toEqual(test.root.thread)
  } finally {
    await test.close()
  }
})

it('retains permission denials for every invocation in a late observer baseline', async () => {
  const test = await wireFixture()
  try {
    const deniedMessage =
      'Permission for this action was denied by the Claude Code auto mode classifier. Reason: destructive command'
    const denials = [denied(test.sessionId, 'call-a', deniedMessage), denied(test.sessionId, 'call-b', deniedMessage)]
    for (const denial of denials) test.send(denial)
    await test.view.event((message) => message.uuid === denials[1].uuid)
    const assistant = test.assistant('')
    assistant.message.content = [
      { type: 'tool_use', id: 'call-a', name: 'Bash', input: { command: 'pwd' } },
      { type: 'tool_use', id: 'call-b', name: 'Bash', input: { command: 'whoami' } }
    ]
    test.send(assistant)
    await expect
      .poll(() => test.view.snapshot.messages.flatMap((message) => message.parts))
      .toMatchObject([
        {
          type: 'dynamic-tool',
          toolCallId: 'call-a',
          state: 'output-denied',
          approval: { approved: false, reason: deniedMessage }
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'call-b',
          state: 'output-denied',
          approval: { approved: false, reason: deniedMessage }
        }
      ])
    const late = await observe(test.root)
    await expect.poll(() => late.batches.length).toBeGreaterThan(0)
    expect(
      late.native.filter((message) => message.type === 'system' && message.subtype === 'permission_denied')
    ).toEqual(denials)
    expect(late.snapshot.messages.flatMap((message) => message.parts)).toEqual(
      test.view.snapshot.messages.flatMap((message) => message.parts)
    )
  } finally {
    await test.close()
  }
})

it('recovers a slow observer with a paired native baseline while other observers keep receiving', async () => {
  const test = await wireFixture()
  let resume!: () => void
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  try {
    const partial = (event: SDKPartialAssistantMessage['event']) =>
      test.send({
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: test.sessionId,
        parent_tool_use_id: null,
        event
      })
    partial({ type: 'message_start', message: { ...test.assistant('').message, content: [] } })
    partial({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: [] } })
    partial({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Uncommitted' } })
    await expect.poll(() => textOf(test.view.snapshot)).toEqual(['Uncommitted'])
    const provisional = test.view.snapshot.messages[0].id
    const batches: ClaudeObservation[] = []
    confirmed(
      await test.root.claude.observe(async (batch) => {
        batches.push(batch)
        if (batches.length === 1) await gate
      })
    )
    await expect.poll(() => batches.length).toBe(1)
    const denials = [denied(test.sessionId, 'call-a'), denied(test.sessionId, 'call-b')]
    for (const denial of denials) test.send(denial)
    for (let index = 0; index < 150; index++) test.send(test.assistant(`Block ${index}`))
    for (let index = 1; index <= 110; index++)
      test.send({
        type: 'system',
        subtype: 'thinking_tokens',
        estimated_tokens: index,
        estimated_tokens_delta: 1,
        session_id: test.sessionId,
        uuid: randomUUID()
      })
    await test.view.event(
      (message) =>
        message.type === 'system' && message.subtype === 'thinking_tokens' && message.estimated_tokens === 110
    )
    await expect.poll(() => test.view.snapshot.messages.length).toBe(150)
    expect(batches).toHaveLength(1)
    resume()
    await expect
      .poll(() =>
        batches.some((batch) => batch.events.some((event) => event.type === 'gap' && event.reason === 'overflow'))
      )
      .toBe(true)
    const baseline = batches.find(
      (batch, index) => index > 0 && batch.events.some((event) => event.type === 'snapshot')
    )!
    const snapshot = baseline.events.find((event) => event.type === 'snapshot')!
    expect(baseline.native.filter((entry) => entry.message.type === 'assistant')).toHaveLength(snapshot.messages.length)
    expect(new Set(snapshot.messages.map((item) => item.id)).size).toBe(snapshot.messages.length)
    expect(batches[0].live).toEqual([])
    expect(baseline.live).toEqual(
      snapshot.messages.map((message) => message.id).filter((id) => id !== baseline.replaces?.[provisional])
    )
    expect(baseline.replaces?.[provisional]).toBe(snapshot.messages[0].id)
    expect(baseline.live).not.toContain(provisional)
    expect(
      baseline.native.flatMap(({ message }) =>
        message.type === 'system' && 'subtype' in message && message.subtype === 'permission_denied' ? [message] : []
      )
    ).toEqual(denials)
  } finally {
    resume()
    await test.close()
  }
})

it('isolates a throwing observer and leaves uncorrelated commands and ambiguous child content unattributed', async () => {
  const test = await wireFixture()
  try {
    confirmed(
      await test.root.observe(() => {
        throw new Error('Consumer failed')
      })
    )
    test.send({
      type: 'system',
      subtype: 'local_command_output',
      uuid: randomUUID(),
      session_id: test.sessionId,
      content: 'Local output'
    })
    test.send(test.assistant('Before'))
    test.send({
      type: 'system',
      subtype: 'task_started',
      uuid: randomUUID(),
      session_id: test.sessionId,
      task_id: 'known-child',
      run_id: '001',
      task_type: 'local_agent',
      description: 'Known child',
      spawn_depth: 1
    })
    await expect.poll(() => test.view.snapshot.subagents?.length).toBe(1)
    const relations = test.view.snapshot.subagents
    test.send(test.assistant('Unknown child', { parent_tool_use_id: 'unknown_parent' }))
    test.send(test.assistant('Another unknown child', { parent_tool_use_id: 'unknown_parent' }))
    test.send(test.assistant('Root still receives'))
    await expect.poll(() => textOf(test.view.snapshot)).toEqual(['Before', 'Root still receives'])
    expect(test.view.snapshot.inputs.every((input) => input.outcome === undefined)).toBe(true)
    expect(test.view.snapshot.subagents).toEqual(relations)
    expect(
      test.view.batches.some((batch) =>
        batch.events.some((event) => event.type === 'gap' && event.reason === 'mapping-reset')
      )
    ).toBe(false)
    expect(
      test.view.batches
        .slice(1)
        .flatMap((batch) => batch.events)
        .some((event) => event.type === 'snapshot')
    ).toBe(false)
    await expect
      .poll(() => test.failures.some((error) => error instanceof Error && error.message === 'Consumer failed'))
      .toBe(true)
  } finally {
    await test.close()
  }
})

// Structured output is native content too; the desktop must not need a second result-to-text path.
it('projects structured result content before the terminal activity event', async () => {
  const test = await wireFixture()
  try {
    test.send({
      type: 'result',
      subtype: 'success',
      uuid: randomUUID(),
      session_id: test.sessionId,
      structured_output: { answer: ['one', 'two'] },
      result: 'duplicate prose',
      is_error: false,
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {},
      permission_denials: []
    } as unknown as SDKMessage)
    await expect.poll(() => textOf(test.view.snapshot)).toEqual([JSON.stringify({ answer: ['one', 'two'] })])
    expect(test.view.snapshot.activity.state).toBe('idle')
  } finally {
    await test.close()
  }
})

// Rich blocks must survive the public protocol; a tool result must not create a separate reply.
it('preserves rich native blocks and retracts a result without removing the tool call', async () => {
  const test = await wireFixture()
  try {
    const assistant = test.assistant('')
    const blocks = [
      { type: 'thinking', thinking: 'Reason', signature: 'native-signature' },
      {
        type: 'text',
        text: 'Before',
        citations: [
          {
            type: 'char_location',
            cited_text: 'quote',
            document_index: 0,
            document_title: 'doc',
            start_char_index: 0,
            end_char_index: 5,
            file_id: null
          }
        ]
      },
      { type: 'tool_use', id: 'rich-call', name: 'Read', input: { path: '/tmp/doc' } },
      { type: 'text', text: 'After', citations: null },
      { type: 'redacted_thinking', data: 'opaque-reasoning' }
    ] satisfies SDKAssistantMessage['message']['content']
    test.send({ ...assistant, message: { ...assistant.message, content: blocks } })
    const attachments = {
      type: 'user',
      uuid: randomUUID(),
      session_id: test.sessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } },
          { type: 'document', source: { type: 'url', url: 'https://example.org/doc.pdf' } }
        ]
      }
    } satisfies SDKUserMessage
    test.send(attachments)
    const result = randomUUID()
    test.send({
      type: 'user',
      uuid: result,
      session_id: test.sessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'rich-call', content: [{ type: 'text', text: 'Result' }] }]
      }
    })
    await expect
      .poll(() => test.view.snapshot.messages[0]?.parts[2])
      .toMatchObject({ state: 'output-available', toolCallId: 'rich-call', output: [{ type: 'text', text: 'Result' }] })
    expect(test.view.snapshot.messages).toHaveLength(2)
    const message = test.view.snapshot.messages[0]
    expect(message.id).toBe(assistant.uuid)
    expect(message.parts.map((part) => part.type)).toEqual(['reasoning', 'text', 'dynamic-tool', 'text', 'reasoning'])
    expect(message.parts[0]).toMatchObject({ providerMetadata: { anthropic: { signature: 'native-signature' } } })
    expect(message.parts[1]).toMatchObject({ providerMetadata: { anthropic: { citations: blocks[1].citations } } })
    expect(message.parts[4]).toMatchObject({
      text: '',
      providerMetadata: { anthropic: { redactedData: 'opaque-reasoning' } }
    })
    expect(test.view.snapshot.messages[1]).toMatchObject({ id: attachments.uuid, role: 'user' })
    expect(test.view.snapshot.messages[1].parts).toEqual([
      { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AQID' },
      { type: 'file', mediaType: 'application/pdf', url: 'https://example.org/doc.pdf' }
    ])
    test.send({ ...test.assistant('Retry'), supersedes: [result] })
    await expect
      .poll(() => test.view.snapshot.messages[0]?.parts[2])
      .toMatchObject({ state: 'input-available', toolCallId: 'rich-call' })
    expect(test.view.snapshot.messages[0].parts.filter((part) => part.type !== 'dynamic-tool')).toEqual(
      message.parts.filter((part) => part.type !== 'dynamic-tool')
    )
    expect(test.failures).toEqual([])
  } finally {
    await test.close()
  }
})

it('retains native-only content and advisory events in the late baseline without inventing display parts', async () => {
  const test = await wireFixture()
  try {
    const assistant = assistantMessage(test.sessionId, [
      { type: 'compaction', content: 'Native context summary', encrypted_content: 'opaque-compaction' },
      { type: 'container_upload', file_id: 'native-file' },
      { type: 'text', text: 'Visible answer', citations: null }
    ])
    const user = {
      type: 'user',
      uuid: randomUUID(),
      session_id: test.sessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          {
            type: 'search_result',
            source: 'native-source',
            title: 'Source',
            content: [{ type: 'text', text: 'Match' }]
          },
          { type: 'document', source: { type: 'content', content: [{ type: 'text', text: 'Embedded document' }] } }
        ]
      }
    } satisfies SDKUserMessage
    const progress = {
      type: 'tool_progress',
      tool_use_id: 'native-tool',
      tool_name: 'Bash',
      parent_tool_use_id: null,
      elapsed_time_seconds: 1,
      uuid: randomUUID(),
      session_id: test.sessionId
    } satisfies SDKMessage
    for (const message of [assistant, user, progress]) test.send(message)
    await expect
      .poll(() => test.view.batches.flatMap((batch) => batch.native))
      .toContainEqual({
        source: 'live',
        message: progress
      })
    const late: ClaudeObservation[] = []
    const subscription = confirmed(
      await test.root.claude.observe((batch) => {
        late.push(batch)
      })
    )
    await expect.poll(() => late.length).toBe(1)
    expect(late[0].native).toEqual(
      expect.arrayContaining([assistant, user, progress].map((message) => ({ source: 'live', message })))
    )
    expect(test.view.snapshot.messages).toHaveLength(1)
    expect(test.view.snapshot.messages[0].parts).toEqual([{ type: 'text', text: 'Visible answer', state: 'done' }])
    await subscription.stop()
    expect(test.failures).toEqual([])
  } finally {
    await test.close()
  }
})

it('retains validated rejection identity for a late subscriber and overflow recovery', async () => {
  const feed = new ClaudeFeed((error) => {
    throw error
  })
  const source = assistantMessage(randomUUID(), [{ type: 'text', text: 'Refused request', citations: null }], {
    error: 'rate_limit'
  })
  feed.publish([], [{ source: 'live', message: source }])
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const batches: ClaudeObservation[] = []
  const observation = feed.observe(async (batch) => {
    batches.push(batch)
    if (batches.length === 1) await blocked
  })
  await Promise.resolve()
  for (let index = 0; index < 110; index++)
    feed.publish(
      [],
      [
        {
          source: 'live',
          message: assistantMessage(source.session_id, [{ type: 'text', text: `ordinary ${index}`, citations: null }])
        }
      ]
    )
  release()
  await observation.drain()
  expect(batches[0].native.find((entry) => entry.message.uuid === source.uuid)?.isApiErrorMessage).toBe(true)
  const gap = batches.findIndex((batch) => batch.events.some((event) => event.type === 'gap'))
  expect(gap).toBeGreaterThan(0)
  const recovery = batches.slice(gap + 1).find((batch) => batch.events.some((event) => event.type === 'snapshot'))
  expect(recovery?.native.find((entry) => entry.message.uuid === source.uuid)?.isApiErrorMessage).toBe(true)
  const late: ClaudeObservation[] = []
  const lateObservation = feed.observe((batch) => {
    late.push(batch)
  })
  await lateObservation.drain()
  expect(late[0].native.find((entry) => entry.message.uuid === source.uuid)?.isApiErrorMessage).toBe(true)
  await lateObservation.stop()
  await observation.stop()
})

it('routes parented child text equal to thinking through the real SDK wire', async () => {
  const test = await wireFixture()
  try {
    test.send({
      type: 'system',
      subtype: 'task_started',
      uuid: randomUUID(),
      session_id: test.sessionId,
      task_id: 'child',
      run_id: '001',
      task_type: 'local_agent',
      description: 'Child',
      spawn_depth: 1
    })
    await expect.poll(() => test.view.snapshot.subagents?.length).toBe(1)
    const child = confirmed(await test.runtime.open(claudeThread(test.root.thread.backendId, test.sessionId, 'child')))
    const view = await observe(child)
    const snapshots = [
      assistantMessage(test.sessionId, [{ type: 'thinking', thinking: '42', signature: 'signed' }], {
        parent_tool_use_id: 'spawn-child'
      }),
      assistantMessage(test.sessionId, [{ type: 'text', text: '42', citations: null }], {
        parent_tool_use_id: 'spawn-child'
      })
    ]
    for (const snapshot of snapshots) test.send({ ...snapshot, agent_id: 'child' })
    await expect
      .poll(() =>
        view.snapshot.messages
          .flatMap((m) => m.parts)
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
      )
      .toEqual(['42'])
    expect(
      view.snapshot.messages
        .flatMap((m) => m.parts)
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
    ).toEqual(['42'])
    expect(test.view.snapshot.messages.flatMap((m) => m.parts).filter((p) => p.type === 'text')).toHaveLength(0)
  } finally {
    await test.close()
  }
})

it('retains root state with compacted context in the boundary publication', async () => {
  const test = await wireFixture({ model: 'test', contextWindow: { model: 'test', tokens: 100000 } })
  try {
    const nativeInput = test.view.snapshot.inputs[0].nativeInput!.id
    test.send({
      type: 'result',
      subtype: 'success',
      uuid: randomUUID(),
      session_id: test.sessionId,
      user_message_uuid: nativeInput,
      result: '',
      is_error: false,
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {},
      permission_denials: []
    } as unknown as SDKMessage)
    await expect.poll(() => test.view.snapshot.inputs[0].outcome).toBe('completed')
    const history = test.assistant('History')
    test.send(history)
    test.send({
      type: 'system',
      subtype: 'task_started',
      uuid: randomUUID(),
      session_id: test.sessionId,
      task_id: 'child',
      run_id: '001',
      task_type: 'local_agent',
      description: 'Child',
      spawn_depth: 1
    })
    test.send({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: test.sessionId,
      parent_tool_use_id: null,
      event: { type: 'message_start', message: { ...test.assistant('').message, content: [] } }
    })
    await expect.poll(() => test.view.snapshot.contextUsage?.status).toBe('confirmed')
    const before = test.view.snapshot
    expect(before.inputs.length).toBeGreaterThan(0)
    expect(before.subagents).toHaveLength(1)
    const boundary = {
      type: 'system',
      subtype: 'compact_boundary',
      uuid: randomUUID(),
      session_id: test.sessionId,
      compact_metadata: { trigger: 'manual', pre_tokens: 1 }
    } as SDKMessage
    test.send(boundary)
    await test.view.event((message) => 'uuid' in message && message.uuid === boundary.uuid)
    const batch = test.view.batches.find((entry) =>
      entry.native.some(({ message }) => 'uuid' in message && message.uuid === boundary.uuid)
    )!
    expect(batch.events.map((event) => event.type).slice(-3)).toEqual(['context.changed', 'gap', 'snapshot'])
    expect(batch.events.at(-1)).toMatchObject({
      type: 'snapshot',
      messages: before.messages,
      inputs: before.inputs,
      subagents: before.subagents,
      activity: before.activity,
      contextUsage: { status: 'unknown', error: { code: 'compacted' } }
    })
    expect(test.view.snapshot.contextUsage).toMatchObject({ status: 'unknown', error: { code: 'compacted' } })
  } finally {
    await test.close()
  }
})

it('delivers each charge and control with its own content when two turns overflow before close', async () => {
  const feed = new ClaudeFeed((error) => {
    throw error
  })
  let resume!: () => void
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  let current = ''
  const received: string[] = []
  const observation = feed.observe(async (batch) => {
    for (const event of batch.events) {
      const message =
        event.type === 'snapshot' ? event.messages[0] : event.type === 'message.reconcile' ? event.message : undefined
      if (message?.parts[0]?.type === 'text') current = message.parts[0].text
      if (event.type === 'closed') received.push(`closed ${current}`)
    }
    for (const invocation of batch.invocations ?? []) received.push(`charge ${invocation.responseId} ${current}`)
    for (const control of batch.controls ?? [])
      if (control.type === 'response-start') received.push(`start ${control.responseId} ${current}`)
    await gate
  })
  await Promise.resolve()
  for (const turn of ['first', 'second', 'last']) {
    for (let n = 0; n < 130; n++)
      feed.publish([
        {
          type: 'message.reconcile',
          message: { id: 'body', role: 'assistant', parts: [{ type: 'text', text: `${turn} ${n}` }] }
        }
      ])
    if (turn !== 'last')
      feed.publish([], [], undefined, [{ responseId: turn }], [{ type: 'response-start', responseId: turn }])
  }
  feed.close('shutdown')
  resume()
  await observation.drain()
  expect(received).toEqual([
    'charge first first 129',
    'start first first 129',
    'charge second second 129',
    'start second second 129',
    'closed last 129'
  ])
})

it('closes only the observer that cannot deliver its pending controls', async () => {
  const errors: unknown[] = []
  const feed = new ClaudeFeed((error) => errors.push(error))
  let resume!: () => void
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  const terminal: string[] = []
  const slow = feed.observe(async (batch) => {
    for (const event of batch.events) if (event.type === 'gap' || event.type === 'closed') terminal.push(event.reason)
    await gate
  })
  let count = 0
  const fast = feed.observe((batch) => {
    count += batch.controls?.length ?? 0
  })
  for (let n = 0; n <= 1000; n++) {
    feed.publish([], [], undefined, [], [{ type: 'response-start', responseId: String(n) }])
    await fast.drain()
  }
  resume()
  await slow.drain()
  expect(terminal).toEqual(['overflow', 'source-lost'])
  expect(errors).toHaveLength(1)
  expect(count).toBe(1001)
  await fast.stop()
})

it('shares retained native history across critical frames held for a stalled observer', async () => {
  const feed = new ClaudeFeed((error) => {
    throw error
  })
  const sessionId = randomUUID()
  feed.publish(
    [],
    Array.from({ length: 2000 }, (_, index) => ({
      source: 'live' as const,
      message: assistantMessage(sessionId, [{ type: 'text', text: `saved ${index}`, citations: null }])
    }))
  )
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const batches: ClaudeObservation[] = []
  const observation = feed.observe(async (batch) => {
    batches.push(batch)
    if (batches.length === 1) await held
  })
  const before = await retainedHeap()
  for (let index = 0; index < 90; index++) feed.publish([], [], undefined, [], [{ type: 'session', sessionId }])
  const retained = (await retainedHeap()) - before
  release()
  await observation.drain()
  expect(retained).toBeLessThan(16 * 1024 * 1024)
  expect(batches[0].native).toHaveLength(2000)
  expect(batches.slice(1).map((batch) => batch.controls)).toEqual(
    Array.from({ length: 90 }, () => [{ type: 'session', sessionId }])
  )
  await observation.stop()
})

it('keeps foreground turn and activity active when mismatched or unattributed zero-output results arrive on the wire', async () => {
  const test = await wireFixture()
  try {
    const firstInput = test.view.snapshot.inputs[0].nativeInput!.id
    test.send({
      type: 'result',
      subtype: 'success',
      uuid: randomUUID(),
      session_id: test.sessionId,
      user_message_uuid: firstInput,
      num_turns: 1,
      result: 'First done',
      is_error: false,
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {},
      permission_denials: []
    } as unknown as SDKMessage)
    await expect.poll(() => test.view.snapshot.inputs[0].outcome).toBe('completed')

    const secondId = inputId()
    await test.root.input!.followUp!.submit({ inputId: secondId, text: 'Second turn' })
    const secondInput = test.view.snapshot.inputs.find((entry) => entry.inputId === secondId)!.nativeInput!.id
    expect(test.root.claude.state().active).toBe(true)

    const staleResultUuid = randomUUID()
    test.send({
      type: 'result',
      subtype: 'success',
      uuid: staleResultUuid,
      session_id: test.sessionId,
      user_message_uuid: firstInput,
      num_turns: 0,
      duration_ms: 15,
      result: '',
      is_error: false,
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: {},
      permission_denials: []
    } as unknown as SDKMessage)
    await test.view.event((message) => 'uuid' in message && message.uuid === staleResultUuid)
    const staleBatch = test.view.batches.find((batch) =>
      batch.native.some(({ message }) => 'uuid' in message && message.uuid === staleResultUuid)
    )!
    expect(test.root.claude.state().active).toBe(true)
    expect(staleBatch.controls).toEqual([expect.objectContaining({ type: 'diagnostic' })])
    expect(staleBatch.events).not.toContainEqual({ type: 'activity.changed', activity: { state: 'idle' } })

    const emptyResultUuid = randomUUID()
    test.send({
      type: 'result',
      subtype: 'success',
      uuid: emptyResultUuid,
      session_id: test.sessionId,
      num_turns: 0,
      duration_ms: 19,
      result: '',
      is_error: false,
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: {},
      permission_denials: []
    } as unknown as SDKMessage)
    await test.view.event((message) => 'uuid' in message && message.uuid === emptyResultUuid)
    const emptyBatch = test.view.batches.find((batch) =>
      batch.native.some(({ message }) => 'uuid' in message && message.uuid === emptyResultUuid)
    )!
    expect(test.root.claude.state().active).toBe(true)
    expect(emptyBatch.controls).toEqual([expect.objectContaining({ type: 'diagnostic' })])
    expect(emptyBatch.events).not.toContainEqual({ type: 'activity.changed', activity: { state: 'idle' } })

    const reply = test.assistant('Actual reply')
    test.send(reply)
    test.send({
      type: 'result',
      subtype: 'success',
      uuid: randomUUID(),
      session_id: test.sessionId,
      user_message_uuid: secondInput,
      num_turns: 1,
      result: 'Actual reply',
      is_error: false,
      stop_reason: 'end_turn',
      usage: { input_tokens: 2, output_tokens: 3 },
      modelUsage: {},
      permission_denials: []
    } as unknown as SDKMessage)
    await expect
      .poll(() => test.view.snapshot.inputs.find((entry) => entry.inputId === secondId)?.outcome)
      .toBe('completed')
    expect(test.root.claude.state().active).toBe(false)
    expect(test.view.snapshot.activity.state).toBe('idle')
    expect(textOf(test.view.snapshot)).toContain('Actual reply')
  } finally {
    await test.close()
  }
})

it('preserves prior foreground input ownership across a mid-turn steer boundary', async () => {
  const test = await wireFixture()
  try {
    const firstInput = test.view.snapshot.inputs[0].nativeInput!.id
    test.send({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: test.sessionId,
      parent_tool_use_id: null,
      user_message_uuid: firstInput,
      event: { type: 'message_start', message: { ...test.assistant('').message, content: [] } }
    } as unknown as SDKMessage)
    await expect.poll(() => test.root.claude.state().active).toBe(true)

    const steerId = inputId()
    await test.root.input!.steer!.submit({ inputId: steerId, text: 'Folded steer' })
    const steerInput = test.view.snapshot.inputs.find((entry) => entry.inputId === steerId)!.nativeInput!.id
    test.send({
      type: 'system',
      subtype: 'status',
      status: 'requesting',
      uuid: randomUUID(),
      session_id: test.sessionId,
      user_message_uuids: [steerInput]
    } as unknown as SDKMessage)
    await expect
      .poll(() =>
        test.view.batches
          .flatMap((batch) => batch.controls ?? [])
          .some((control) => control.type === 'input-boundary' && control.inputIds.includes(steerId))
      )
      .toBe(true)

    // Unrelated UUID must still be rejected.
    const unrelatedUuid = randomUUID()
    test.send({
      type: 'result',
      subtype: 'success',
      uuid: unrelatedUuid,
      session_id: test.sessionId,
      user_message_uuid: randomUUID(),
      num_turns: 0,
      result: '',
      is_error: false,
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: {},
      permission_denials: []
    } as unknown as SDKMessage)
    await test.view.event((message) => 'uuid' in message && message.uuid === unrelatedUuid)
    expect(test.root.claude.state().active).toBe(true)

    // Original turn UUID still settles the merged turn when the reply keeps its opening UUID.
    test.send({
      type: 'result',
      subtype: 'success',
      uuid: randomUUID(),
      session_id: test.sessionId,
      user_message_uuid: firstInput,
      num_turns: 1,
      result: 'Merged reply',
      is_error: false,
      stop_reason: 'end_turn',
      usage: { input_tokens: 2, output_tokens: 2 },
      modelUsage: {},
      permission_denials: []
    } as unknown as SDKMessage)
    await expect
      .poll(() => test.view.snapshot.inputs.find((entry) => entry.nativeInput?.id === firstInput)?.outcome)
      .toBe('completed')
    expect(test.root.claude.state().active).toBe(false)
  } finally {
    await test.close()
  }
})

it('marks live synthetic refusal frames as API error messages without inferring from ordinary text', async () => {
  const feed = new ClaudeFeed((error) => {
    throw error
  })
  const batches: ClaudeObservation[] = []
  const observed = feed.observe((batch) => {
    batches.push(batch)
  })
  const sessionId = randomUUID()
  const refusalUuid = randomUUID()
  const normalUuid = randomUUID()
  const refusalText =
    "API Error: cherryin:google/gemini-3.6-flash[1m] can't help with this. Start a new session to continue.\n\nLearn more: https://www.anthropic.com/legal/aup"
  const refusalBase = assistantMessage(sessionId, [{ type: 'text', text: refusalText, citations: null }], {
    uuid: refusalUuid
  })
  const normalBase = assistantMessage(sessionId, [{ type: 'text', text: refusalText, citations: null }], {
    uuid: normalUuid
  })
  const refusalMessage: SDKAssistantMessage = {
    ...refusalBase,
    message: {
      ...refusalBase.message,
      model: '<synthetic>',
      stop_reason: 'refusal'
    }
  }
  const normalMessage: SDKAssistantMessage = {
    ...normalBase,
    message: {
      ...normalBase.message,
      model: 'claude-sonnet-4-6',
      stop_reason: 'end_turn'
    }
  }
  feed.publish(
    [],
    [
      { source: 'live', message: refusalMessage },
      { source: 'live', message: normalMessage }
    ]
  )
  await observed.drain()
  await observed.stop()
  const native = batches.flatMap((batch) => batch.native)
  expect(native.find((entry) => entry.message.uuid === refusalUuid)?.isApiErrorMessage).toBe(true)
  expect(native.find((entry) => entry.message.uuid === normalUuid)?.isApiErrorMessage).toBeUndefined()
})
