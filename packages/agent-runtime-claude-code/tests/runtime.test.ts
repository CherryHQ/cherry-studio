import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { startup } from '@anthropic-ai/claude-agent-sdk'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { expect, it } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'

import { claudeThread } from '../src'
import { readArchive } from '../src/archive'
import { confirmed, fixture, inputId, observe, spawnChild, textOf } from './nativeFixture'
import { wireFixture } from './wireFixture'

it.each([{}, { mode: 'default' as const }])(
  'does not confirm a live permission change with response %j',
  async (modeResponse) => {
    const test = await wireFixture({ modeResponse })
    try {
      const change = await test.root.claude.setPermissionMode('bypassPermissions')
      expect(change.status).toBe('unknown')
    } finally {
      await test.close()
    }
  }
)

it('claims one prewarmed native process for commands, input and confirmed shutdown', async () => {
  const test = await fixture({ settingSources: ['project'] })
  const skill = path.join(test.options.cwd, '.claude', 'skills', 'fixture-review')
  const customCommand = path.join(test.options.cwd, '.claude', 'commands')
  await mkdir(skill, { recursive: true })
  await mkdir(customCommand, { recursive: true })
  await writeFile(
    path.join(skill, 'SKILL.md'),
    '---\nname: fixture-review\ndescription: Review the fixture\n---\nReview the example changes.\n'
  )
  await writeFile(path.join(customCommand, 'fixture-command.md'), 'Run the custom fixture command.\n')
  const sessionId = randomUUID()
  const warm = await startup({
    options: {
      ...test.options,
      sessionId,
      includePartialMessages: true,
      forwardSubagentText: true,
      env: { ...test.options.env, CLAUDE_CONFIG_DIR: test.configDir }
    }
  })
  try {
    const child = test.children[0]
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    const runtime = test.runtime()
    const root = confirmed(await runtime.create({ ...test.options, sessionId }))
    const view = await observe(root)
    confirmed(root.claude.start({ query: warm, exited }))
    const commands = confirmed(await root.claude.supportedCommands())
    expect(commands.find((command) => command.name === 'compact')).toMatchObject({ builtin: true })
    expect(commands.find((command) => command.name === 'compact')?.skill).toBeUndefined()
    expect(commands.find((command) => command.name === 'compact')?.submitAsMessage).toBeUndefined()
    expect(commands.find((command) => command.name === 'fixture-review')).toMatchObject({ skill: true })
    expect(commands.find((command) => command.name === 'fixture-command')).toMatchObject({ skill: true })
    for (const builtinControl of ['clear', 'compact', 'context', 'usage']) {
      const entry = commands.find((command) => command.name === builtinControl)
      if (entry) {
        expect(entry).toMatchObject({ builtin: true })
        expect(entry.submitAsMessage).toBeUndefined()
      }
    }
    for (const builtinPrompt of ['init', 'pr-comments', 'review', 'security-review', 'team-onboarding']) {
      const entry = commands.find((command) => command.name === builtinPrompt)
      if (entry) expect(entry).toMatchObject({ builtin: true, submitAsMessage: true })
    }
    const lateSkill = path.join(test.options.cwd, '.claude', 'skills', 'fixture-late')
    await mkdir(lateSkill)
    await writeFile(
      path.join(lateSkill, 'SKILL.md'),
      '---\nname: fixture-late\ndescription: A skill installed after opening the session\n---\nUse the fixture.\n'
    )
    const refreshed = confirmed(await root.claude.supportedCommands(true))
    expect(refreshed.find((command) => command.name === 'fixture-late')).toMatchObject({ skill: true })
    expect(root.thread.id).toBe(sessionId)
    const id = inputId()
    await root.input!.steer!.submit({ inputId: id, text: 'Use the warm process' })
    const request = await test.request()
    request.reply.block({ type: 'text', text: 'Warm answer' })
    request.reply.finish()
    await expect.poll(() => view.snapshot.inputs.find((input) => input.inputId === id)?.outcome).toBe('completed')
    expect(textOf(view.snapshot)).toContain('Warm answer')
    expect(test.children).toHaveLength(1)
    confirmed(await runtime.shutdown())
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  } finally {
    warm.close()
    await test.close()
  }
}, 30000)

it('reports the settings the running CLI loaded, including a policy tier only its config directory holds', async () => {
  const test = await fixture()
  try {
    const managed = { sandbox: { allowUnsandboxedCommands: false } }
    await writeFile(path.join(test.configDir, 'remote-settings.json'), JSON.stringify(managed))
    // The CLI reads its remote policy cache only for the first-party API; this test sends no model request.
    const env = { ...test.options.env }
    delete env.ANTHROPIC_BASE_URL
    const root = confirmed(await test.runtime().create({ ...test.options, env }))
    confirmed(root.claude.start())

    const loaded = confirmed(await root.claude.settings())

    expect(loaded.sources).toContainEqual({ source: 'policySettings', settings: managed })
  } finally {
    await test.close()
  }
}, 30000)

it('reconciles an archive read overlapping live output without losing the committed tail or its aliases', async () => {
  const test = await fixture()
  try {
    const root = confirmed(await test.runtime().create(test.options))
    const view = await observe(root)
    const id = inputId()
    await root.input!.steer!.submit({ inputId: id, text: 'Archive while streaming' })
    const request = await test.request()
    request.reply.block({ type: 'text', text: 'Before archive' })
    await expect.poll(() => textOf(view.snapshot)).toContain('Before archive')
    await expect
      .poll(() => readArchive(test.configDir, test.options.cwd, root.thread.id), { timeout: 15000 })
      .not.toBeNull()
    const reading = root.claude.archive()
    request.reply.block({ type: 'text', text: 'Concurrent tail' })
    request.reply.finish()
    confirmed(await reading)
    await expect.poll(() => view.snapshot.inputs.find((input) => input.inputId === id)?.outcome).toBe('completed')
    expect(textOf(view.snapshot).filter((text) => text === 'Before archive' || text === 'Concurrent tail')).toEqual([
      'Before archive',
      'Concurrent tail'
    ])
    expect(view.snapshot.messages.some((item) => item.id.startsWith('live:'))).toBe(false)
    const final = confirmed(await root.claude.archive())
    expect(final.content.some((message) => message.id.startsWith('live:'))).toBe(false)
    expect(final.content.filter((item) => item.role === 'assistant')).toHaveLength(2)
    await expect.poll(() => view.snapshot.messages.map((item) => item.id)).toEqual(final.content.map((item) => item.id))
    expect(view.snapshot.messages[0]).toMatchObject({ role: 'user' })
  } finally {
    await test.close()
  }
}, 30000)

it.each([true, false])(
  'places steer at a native tool boundary with partials=%s and associates both immutable inputs',
  async (includePartialMessages) => {
    const test = await fixture({ includePartialMessages })
    try {
      const root = confirmed(await test.runtime().create(test.options))
      const view = await observe(root)
      const first = inputId()
      await root.input!.steer!.submit({ inputId: first, text: 'Run a child' })
      const request = await test.request()
      request.reply.block(spawnChild('toolu_steer'))
      request.reply.finish('tool_use')
      const child = await test.request()
      const second = inputId()
      await root.input!.steer!.submit({ inputId: second, text: 'Use the revised requirement' })
      await view.event(
        (event) => event.type === 'command_lifecycle' && event.command_uuid === second && event.state === 'queued'
      )
      child.reply.block({ type: 'text', text: 'Child answer' })
      child.reply.finish()
      const reply = await test.request()
      await view.event(
        (event) => event.type === 'command_lifecycle' && event.command_uuid === second && event.state === 'started'
      )
      expect(JSON.stringify(reply.body.messages)).toContain('Use the revised requirement')
      reply.reply.block({ type: 'text', text: 'Shared answer' })
      await expect.poll(() => textOf(view.snapshot)).toContain('Shared answer')
      const boundary = view.batches.findIndex((batch) =>
        batch.controls?.some((control) => control.type === 'input-boundary' && control.inputIds.includes(second))
      )
      const answer = view.batches.findIndex((batch) =>
        batch.events.some(
          (event) =>
            event.type === 'message.reconcile' &&
            event.message.parts.some((part) => part.type === 'text' && part.text === 'Shared answer')
        )
      )
      expect(boundary).toBeGreaterThanOrEqual(0)
      expect(boundary).toBeLessThan(answer)
      reply.reply.finish()
      await expect.poll(() => view.snapshot.inputs.find((input) => input.inputId === second)?.outcome).toBe('completed')
      const inputs = view.snapshot.inputs.filter((input) => input.inputId === first || input.inputId === second)
      expect(inputs.map((input) => input.outcome)).toEqual(['completed', 'completed'])
      expect(textOf(view.snapshot)).toContain('Shared answer')
      const resultIndex = view.batches.findIndex((batch) =>
        batch.native.some((native) => native.message.type === 'result')
      )
      expect(
        view.batches
          .slice(0, resultIndex)
          .flatMap((batch) => batch.events)
          .filter((event) => event.type === 'input.changed' && event.input.outcome === 'completed')
      ).toHaveLength(2)
      expect(await root.input!.steer!.submit({ inputId: second, text: 'Changed payload' })).toMatchObject({
        status: 'rejected',
        error: { code: 'duplicate-input' }
      })
    } finally {
      await test.close()
    }
  },
  30000
)

it('keeps end-boundary steer as the next turn instead of rejecting it', async () => {
  const test = await fixture()
  try {
    const root = confirmed(await test.runtime().create(test.options))
    const view = await observe(root)
    const firstId = inputId()
    await root.input!.steer!.submit({ inputId: firstId, text: 'First' })
    const first = await test.request()
    first.reply.block({ type: 'text', text: 'First answer' })
    await view.event((event) => event.type === 'assistant' && event.user_message_uuid === firstId)
    const nextId = inputId()
    await root.input!.steer!.submit({ inputId: nextId, text: 'Next requirement' })
    first.reply.finish()
    const next = await test.request()
    expect(JSON.stringify(next.body.messages)).toContain('Next requirement')
    next.reply.block({ type: 'text', text: 'Next answer' })
    next.reply.finish()
    await expect.poll(() => view.snapshot.inputs.find((input) => input.inputId === nextId)?.outcome).toBe('completed')
    expect(textOf(view.snapshot)).toEqual(expect.arrayContaining(['First answer', 'Next answer']))
    expect(view.snapshot.inputs.find((input) => input.inputId === firstId)?.outcome).toBe('completed')
  } finally {
    await test.close()
  }
}, 30000)

it('stops only the addressed sibling and keeps the other child observable', async () => {
  const test = await fixture()
  try {
    const runtime = test.runtime()
    const root = confirmed(await runtime.create(test.options))
    const view = await observe(root)
    await root.input!.steer!.submit({ inputId: inputId(), text: 'Run siblings' })
    const request = await test.request()
    request.reply.block(spawnChild('toolu_left', true))
    request.reply.block(spawnChild('toolu_right', true))
    request.reply.finish('tool_use')
    const requests = [await test.request(), await test.request(), await test.request()]
    const parent = requests.find((value) => JSON.stringify(value.body.messages).includes('tool_result'))!
    const leftRequest = requests.find(
      (value) => value !== parent && JSON.stringify(value.body.messages).includes('Child toolu_left')
    )!
    const rightRequest = requests.find((value) => value !== parent && value !== leftRequest)!
    parent.reply.block({ type: 'text', text: 'Parent remains usable' })
    parent.reply.finish()
    const task = await view.event(
      (event) => event.type === 'system' && event.subtype === 'task_started' && event.tool_use_id === 'toolu_left'
    )
    if (task.type !== 'system' || task.subtype !== 'task_started') throw new Error('Missing child task')
    expect(await root.claude.stopTask('unknown')).toMatchObject({ status: 'rejected', error: { code: 'unknown-task' } })
    expect(await root.claude.stopTask(task.task_id)).toMatchObject({
      status: 'confirmed',
      value: undefined
    })
    await leftRequest.reply.closed
    rightRequest.reply.block({ type: 'text', text: 'Sibling survived' })
    rightRequest.reply.finish()
    const rightTask = await view.event(
      (event) => event.type === 'system' && event.subtype === 'task_started' && event.tool_use_id === 'toolu_right'
    )
    if (rightTask.type !== 'system' || rightTask.subtype !== 'task_started') throw new Error('Missing right task')
    const right = confirmed(
      await runtime.open(claudeThread(root.thread.backendId, root.claude.sessionId, rightTask.task_id))
    )
    const rightView = await observe(right)
    await expect.poll(() => textOf(rightView.snapshot)).toContain('Sibling survived')
    await view.event(
      (event) =>
        event.type === 'system' &&
        event.subtype === 'task_notification' &&
        event.task_id === task.task_id &&
        event.status === 'stopped'
    )
    expect(rightView.snapshot.activity.state).not.toBe('unknown')
  } finally {
    await test.close()
  }
}, 30000)

it('keeps nested relationships on the immediate parent across archive reopen', async () => {
  const test = await fixture({
    agents: {
      probe: { description: 'Nested child', prompt: 'Run the requested child', tools: ['Agent'], model: 'inherit' }
    }
  })
  try {
    const runtime = test.runtime()
    const root = confirmed(await runtime.create(test.options))
    const view = await observe(root)
    await root.input!.steer!.submit({ inputId: inputId(), text: 'Nested children' })
    const request = await test.request()
    request.reply.block(spawnChild('toolu_child'))
    request.reply.finish('tool_use')
    const childRequest = await test.request()
    childRequest.reply.block(spawnChild('toolu_grandchild'))
    childRequest.reply.finish('tool_use')
    const grandchildRequest = await test.request()
    grandchildRequest.reply.block({ type: 'text', text: 'Grandchild answer' })
    grandchildRequest.reply.finish()
    const childReply = await test.request()
    childReply.reply.block({ type: 'text', text: 'Child answer' })
    childReply.reply.finish()
    const rootReply = await test.request()
    rootReply.reply.block({ type: 'text', text: 'Root answer' })
    rootReply.reply.finish()
    await view.event((event) => event.type === 'result')
    expect(view.snapshot.subagents).toHaveLength(1)
    expect(view.snapshot.subagents![0].origin?.toolCallId).toBe('toolu_child')
    const childThread = view.snapshot.subagents![0].child!
    const child = confirmed(await root.claude.openChild('toolu_child')).handle
    expect(child.thread).toEqual(childThread)
    const childView = await observe(child)
    await expect.poll(() => childView.snapshot.subagents?.length).toBe(1)
    const grandchildThread = childView.snapshot.subagents![0].child!
    expect(childView.snapshot.subagents![0].parent).toEqual(childThread)
    expect(childView.snapshot.subagents![0].origin?.toolCallId).toBe('toolu_grandchild')
    const grandchildView = await observe(confirmed(await child.claude.openChild('toolu_grandchild')).handle)
    await expect.poll(() => textOf(grandchildView.snapshot)).toContain('Grandchild answer')
    expect(textOf(grandchildView.snapshot)).not.toContain('Root answer')
    confirmed(await runtime.shutdown())
    const reopened = test.runtime()
    const reopenedChild = confirmed(await reopened.open(childThread))
    const restored = await observe(reopenedChild)
    await expect.poll(() => restored.snapshot.subagents?.[0]?.child).toEqual(grandchildThread)
    expect(restored.snapshot.subagents![0].origin?.toolCallId).toBe('toolu_grandchild')
    expect(confirmed(await reopenedChild.claude.openChild('toolu_grandchild')).handle.thread).toEqual(grandchildThread)
  } finally {
    await test.close()
  }
}, 30000)

it.each([false, true])(
  'continues the same child with a new native run (cold=%s)',
  async (cold) => {
    const test = await fixture()
    try {
      let runtime = test.runtime()
      let root = confirmed(await runtime.create(test.options))
      let view = await observe(root)
      await root.input!.steer!.submit({ inputId: inputId(), text: 'Start child' })
      const request = await test.request()
      request.reply.block(spawnChild('toolu_original'))
      request.reply.finish('tool_use')
      const childRequest = await test.request()
      childRequest.reply.block({ type: 'text', text: 'Original child answer' })
      childRequest.reply.finish()
      const parent = await test.request()
      parent.reply.block({ type: 'text', text: 'Original parent answer' })
      parent.reply.finish()
      await view.event((event) => event.type === 'result')
      const task = await view.event((event) => event.type === 'system' && event.subtype === 'task_started')
      if (task.type !== 'system' || task.subtype !== 'task_started') throw new Error('Missing original task')
      const childThread = view.snapshot.subagents![0].child!
      if (cold) {
        confirmed(await runtime.shutdown())
        runtime = test.runtime()
        root = confirmed(await runtime.open(root.thread))
        view = await observe(root)
      }
      const child = confirmed(await runtime.open(childThread))
      const childView = await observe(child)
      await root.input!.steer!.submit({ inputId: inputId(), text: 'Continue the child' })
      const followup = await test.request()
      followup.reply.block({
        type: 'tool_use',
        id: 'toolu_continue',
        name: 'SendMessage',
        input: { to: task.task_id, message: 'Continue with the old context', summary: 'Continue child' }
      })
      followup.reply.finish('tool_use')
      const requests = [await test.request(), await test.request()]
      const resumedRequests = requests.filter(({ body }) =>
        body.messages.some(
          (message) =>
            message.role === 'assistant' &&
            Array.isArray(message.content) &&
            message.content.some((block) => block.type === 'text' && block.text === 'Original child answer')
        )
      )
      expect(resumedRequests).toHaveLength(1)
      const resumed = resumedRequests[0]
      const parentReply = requests.find((value) => value !== resumed)!
      expect(JSON.stringify(resumed.body.messages)).toContain('Continue with the old context')
      parentReply.reply.block({ type: 'text', text: 'Parent continues independently' })
      parentReply.reply.finish()
      resumed.reply.block({ type: 'text', text: 'Continued child answer' })
      resumed.reply.finish()
      await expect.poll(() => textOf(childView.snapshot)).toContain('Continued child answer')
      const next = await view.event(
        (event) =>
          event.type === 'system' &&
          event.subtype === 'task_started' &&
          event.task_id === task.task_id &&
          event.run_id !== task.run_id
      )
      if (next.type !== 'system' || next.subtype !== 'task_started') throw new Error('Missing new run')
      expect(next.run_id! > task.run_id!).toBe(true)
      expect(child.thread).toEqual(childThread)
      expect(textOf(childView.snapshot)).toContain('Original child answer')
      expect(
        confirmed(await child.claude.archive()).content.filter((message) => message.role === 'assistant')
      ).toHaveLength(2)
    } finally {
      await test.close()
    }
  },
  30000
)

it('compacts without admitting a product input and retains the native summary', async () => {
  const test = await fixture()
  try {
    const root = confirmed(
      await test.runtime().create({
        ...test.options,
        env: { ...test.options.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' }
      })
    )
    const view = await observe(root)
    const original = inputId()
    await root.input!.steer!.submit({ inputId: original, text: 'Original context. '.repeat(500) })
    const request = await test.request()
    request.reply.block({ type: 'text', text: 'Original decision' })
    request.reply.finish()
    await view.event((event) => event.type === 'result')
    const compacting = root.compact!('Retain decision')
    const compact = await test.request()
    compact.reply.block({ type: 'text', text: '<summary>Retained decision.</summary>' })
    compact.reply.finish()
    expect(confirmed(await compacting)?.summary).toContain('Retained decision.')
    expect(view.snapshot.inputs.flatMap((input) => input.inputId ?? [])).toEqual([original])
    const archive = confirmed(await root.claude.archive())
    expect(JSON.stringify(archive.content)).toContain('Retained decision.')
    expect(textOf(view.snapshot)).toContain('Original decision')
    expect(textOf(view.snapshot)).not.toContain('Retained decision.')
    expect(archive.retracted).toEqual([])
    const continued = await root.input!.followUp!.submit({ inputId: inputId(), text: 'Continue after compaction' })
    expect(continued.status).toBe('acknowledged')
    const next = await test.request()
    expect(JSON.stringify(next.body.messages)).toContain('Retained decision.')
    next.reply.block({ type: 'text', text: 'Continued after compaction' })
    next.reply.finish()
    await expect.poll(() => textOf(view.snapshot)).toContain('Continued after compaction')
  } finally {
    await test.close()
  }
}, 30000)

it('does not retry input after process loss or claim its successful completion', async () => {
  const test = await fixture()
  try {
    const runtime = test.runtime()
    const root = confirmed(await runtime.create(test.options))
    const view = await observe(root)
    const id = inputId()
    await root.input!.steer!.submit({ inputId: id, text: 'Uncertain turn' })
    const request = await test.request()
    request.reply.startText('Partial before loss')
    await expect.poll(() => textOf(view.snapshot)).toContain('Partial before loss')
    test.children[0].kill('SIGTERM')
    await expect
      .poll(() =>
        view.batches.some((batch) =>
          batch.events.some((event) => event.type === 'closed' && event.reason === 'source-lost')
        )
      )
      .toBe(true)
    const input = view.snapshot.inputs.find((value) => value.inputId === id)
    expect(input?.outcome).toBeUndefined()
    expect(input?.error?.code).toBe('delivery-unknown')
    expect(await root.input!.steer!.submit({ inputId: id, text: 'Uncertain turn' })).toMatchObject({
      status: 'rejected',
      error: { code: 'closed' }
    })
    expect(test.children).toHaveLength(1)
  } finally {
    await test.close()
  }
}, 30000)

it('shares a lazy Query, binds streamed blocks once, and retains archives after release and shutdown', async () => {
  const test = await fixture()
  try {
    const runtime = test.runtime()
    const first = confirmed(await runtime.create(test.options))
    const second = confirmed(await runtime.open(first.thread))
    const view = await observe(first)
    const other = await observe(second)
    expect(test.children).toHaveLength(0)
    const id = inputId()
    expect(await first.input!.steer!.submit({ inputId: id, text: 'Say two blocks' })).toMatchObject({
      status: 'acknowledged',
      facts: ['dispatch-started']
    })
    const model = await test.request()
    model.reply.block({ type: 'text', text: 'First block' })
    model.reply.block({ type: 'text', text: 'Second block' })
    model.reply.finish()
    await view.event((message) => message.type === 'result')
    await expect.poll(() => view.snapshot.inputs.find((input) => input.inputId === id)?.outcome).toBe('completed')
    expect(textOf(view.snapshot).filter((text) => text === 'First block' || text === 'Second block')).toEqual([
      'First block',
      'Second block'
    ])
    expect(view.snapshot.messages.some((item) => item.id.startsWith('live:'))).toBe(false)
    expect(view.snapshot).toEqual(other.snapshot)
    expect(test.children).toHaveLength(1)
    await first.release()
    const nextId = inputId()
    await second.input!.followUp!.submit({ inputId: nextId, text: 'Continue' })
    const next = await test.request()
    next.reply.block({ type: 'text', text: 'Continued' })
    next.reply.finish()
    await other.event((message) => message.type === 'result' && message.user_message_uuid === nextId)
    expect(textOf(view.snapshot)).not.toContain('Continued')
    expect(await runtime.shutdown()).toMatchObject({ status: 'confirmed' })
    expect(test.children[0].exitCode !== null || test.children[0].signalCode !== null).toBe(true)
    const archive = confirmed(await second.claude.archive())
    expect(archive.content.some((item) => item.parts.some((part) => 'text' in part && part.text === 'Continued'))).toBe(
      true
    )
    expect(await first.claude.archive()).toMatchObject({ status: 'rejected', error: { code: 'released' } })
  } finally {
    await test.close()
  }
}, 30000)

it('attributes background spawn and continuation until the parent has answered each notification', async () => {
  const test = await fixture()
  try {
    const runtime = test.runtime()
    const root = confirmed(await runtime.create(test.options))
    const view = await observe(root)
    const controls = () => view.batches.flatMap((batch) => batch.controls ?? [])
    const pending = () => controls().findLast((event) => event.type === 'background-results')?.result
    let taskId: string | undefined
    for (const callId of ['toolu_spawn_result', 'toolu_continue_result']) {
      await root.input!.steer!.submit({
        inputId: inputId(),
        text: taskId ? 'Continue the child' : 'Start child'
      })
      const request = await test.request()
      request.reply.block(
        taskId
          ? {
              type: 'tool_use',
              id: callId,
              name: 'SendMessage',
              input: { to: taskId, message: 'Continue with the old context', summary: 'Continue child' }
            }
          : spawnChild(callId, true)
      )
      request.reply.finish('tool_use')
      const requests = [await test.request(), await test.request()]
      const parent = requests.find((value) =>
        JSON.stringify(value.body.messages).includes(`"tool_use_id":"${callId}"`)
      )!
      const child = requests.find((value) => value !== parent)!
      await expect.poll(pending).toEqual({ status: 'confirmed', value: [callId] })
      parent.reply.block({ type: 'text', text: `Waiting for ${callId}` })
      parent.reply.finish()
      await expect.poll(() => controls().findLast((event) => event.type === 'result')?.terminal).toBe(true)
      child.reply.block({ type: 'text', text: `Result for ${callId}` })
      child.reply.finish()
      const notification = await test.request()
      expect(pending()).toEqual({ status: 'confirmed', value: [callId] })
      await expect
        .poll(() => controls().findLast((event) => event.type === 'autonomous-turn-state' && event.state === 'started'))
        .toMatchObject({
          sourceToolCallIds: [callId]
        })
      notification.reply.block({ type: 'text', text: `Summary for ${callId}` })
      notification.reply.finish()
      await expect.poll(pending).toEqual({ status: 'confirmed', value: [] })
      const task = await view.event((event) => event.type === 'system' && event.subtype === 'task_started')
      if (task.type !== 'system' || task.subtype !== 'task_started') throw new Error('Missing child task')
      taskId = task.task_id
    }
    expect(
      controls().filter((event) => event.type === 'background-results' && event.result.status !== 'confirmed')
    ).toEqual([])
  } finally {
    await test.close()
  }
}, 30000)

it('observes a background child after its parent result without adding child bodies to the root', async () => {
  const test = await fixture()
  try {
    const runtime = test.runtime()
    const root = confirmed(await runtime.create(test.options))
    const parent = await observe(root)
    await root.input!.steer!.submit({ inputId: inputId(), text: 'Start background child' })
    const request = await test.request()
    request.reply.block(spawnChild('toolu_background', true))
    request.reply.finish('tool_use')
    const a = await test.request()
    const b = await test.request()
    const isParent = (value: typeof a) => JSON.stringify(value.body.messages).includes('tool_result')
    const parentRequest = isParent(a) ? a : b
    const childRequest = isParent(a) ? b : a
    parentRequest.reply.block({ type: 'text', text: 'Parent finished' })
    parentRequest.reply.finish()
    await parent.event((message) => message.type === 'result')
    await expect.poll(() => parent.snapshot.subagents?.length).toBe(1)
    const childThread = parent.snapshot.subagents![0].child!
    const child = confirmed(await runtime.open(childThread))
    expect(child.input).toBeUndefined()
    const childView = await observe(child)
    await expect.poll(() => textOf(childView.snapshot)).toEqual(['Child toolu_background'])
    await root.release()
    childRequest.reply.block({ type: 'text', text: 'Child block one' })
    childRequest.reply.block({ type: 'text', text: 'Child block two' })
    childRequest.reply.finish()
    await expect
      .poll(() => textOf(childView.snapshot))
      .toEqual(['Child toolu_background', 'Child block one', 'Child block two'])
    expect(textOf(parent.snapshot)).not.toContain('Child block one')
    const archive = confirmed(await child.claude.archive())
    await expect
      .poll(() => childView.snapshot.messages.filter((message) => message.role === 'user').map((message) => message.id))
      .toEqual(archive.content.filter((message) => message.role === 'user').map((message) => message.id))
    const assistant = archive.content.filter((message) => message.role === 'assistant')
    expect(assistant).toHaveLength(2)
    expect(new Set(assistant.map((message) => message.id)).size).toBe(2)
    expect(archive.content.filter((item) => item.role === 'assistant').map((item) => item.id)).toEqual(
      childView.snapshot.messages.filter((item) => item.role === 'assistant').map((item) => item.id)
    )
  } finally {
    await test.close()
  }
}, 30000)

it('preserves interrupted partial output and later queued input, without claiming busy rejection', async () => {
  const test = await fixture()
  try {
    const runtime = test.runtime()
    const root = confirmed(await runtime.create(test.options))
    const view = await observe(root)
    expect(root.input?.submit).toBeUndefined()
    const firstId = inputId()
    await root.input!.steer!.submit({ inputId: firstId, text: 'Long answer' })
    const first = await test.request()
    first.reply.startText('Unfinished')
    await expect.poll(() => textOf(view.snapshot)).toContain('Unfinished')
    const laterId = inputId()
    await root.input!.followUp!.submit({ inputId: laterId, text: 'Answer later' })
    await view.event(
      (event) => (event as { type: string }).type === 'command_lifecycle' && JSON.stringify(event).includes(laterId)
    )
    expect(await root.interrupt!()).toMatchObject({ status: 'confirmed', value: undefined })
    const later = await test.request()
    later.reply.block({ type: 'text', text: 'Later answer' })
    later.reply.finish()
    await expect.poll(() => view.snapshot.inputs.find((input) => input.inputId === laterId)?.outcome).toBe('completed')
    expect(view.snapshot.inputs.find((input) => input.inputId === firstId)?.outcome).toBe('aborted')
    expect(view.snapshot.inputs.find((input) => input.inputId === laterId)?.facts).toEqual(
      expect.arrayContaining(['accepted', 'queued', 'placed'])
    )
    expect(
      view.snapshot.messages.find((item) => item.parts.some((part) => 'text' in part && part.text === 'Unfinished'))
    ).toMatchObject({ metadata: { completeness: 'partial' } })
    confirmed(await runtime.shutdown())
    const reopened = confirmed(await test.runtime().open(root.thread))
    const archive = confirmed(await reopened.claude.archive())
    expect(
      archive.content.find((item) => item.parts.some((part) => 'text' in part && part.text === 'Unfinished'))
    ).toMatchObject({ metadata: { completeness: 'partial' } })
  } finally {
    await test.close()
  }
}, 30000)

it('reopens native history without starting work and rejects missing storage or another backend', async () => {
  const test = await fixture()
  try {
    const runtime = test.runtime()
    const root = confirmed(await runtime.create(test.options))
    const view = await observe(root)
    await root.input!.steer!.submit({ inputId: inputId(), text: 'Save a message' })
    const request = await test.request()
    request.reply.block({ type: 'text', text: 'Saved answer' })
    request.reply.finish()
    await view.event((message) => message.type === 'result')
    confirmed(await runtime.shutdown())
    const reopen = test.runtime()
    const [one, two] = await Promise.all([reopen.open(root.thread), reopen.open(root.thread)])
    const restored = await observe(confirmed(one))
    confirmed(two)
    await expect.poll(() => textOf(restored.snapshot)).toContain('Saved answer')
    expect(test.children).toHaveLength(1)
    expect(await reopen.open({ ...root.thread, backendId: runtimeId<'backend'>('other') })).toMatchObject({
      status: 'rejected',
      error: { code: 'backend-mismatch' }
    })
    await rm(test.configDir, { recursive: true })
    expect(await test.runtime().open(root.thread)).toMatchObject({ status: 'rejected' })
    expect(test.children).toHaveLength(1)
  } finally {
    await test.close()
  }
}, 30000)

it.each(['rejected-loader', 'missing-configuration', 'missing-archive'] as const)(
  'retries concurrent opens after %s initialization recovers',
  async (failure) => {
    const test = await fixture()
    try {
      const creator = test.runtime()
      const root = confirmed(await creator.create(test.options))
      const view = await observe(root)
      await root.input!.steer!.submit({ inputId: inputId(), text: 'Save before reopening' })
      const request = await test.request()
      request.reply.block({ type: 'text', text: 'Retained answer' })
      request.reply.finish()
      await view.event((message) => message.type === 'result')
      confirmed(await creator.shutdown())

      let failed = true
      let loads = 0
      const reopened = test.runtime(async () => {
        loads++
        if (failed && failure === 'rejected-loader') throw new Error('Configuration temporarily unavailable')
        if (failed && failure === 'missing-configuration') return undefined
        return test.options
      })
      if (failure === 'missing-archive') await rename(test.configDir, `${test.configDir}.saved`)
      const attempts = await Promise.all([reopened.open(root.thread), reopened.open(root.thread)])
      expect(attempts.map((result) => result.status)).toEqual(['rejected', 'rejected'])
      failed = false
      if (failure === 'missing-archive') await rename(`${test.configDir}.saved`, test.configDir)

      const restored = await Promise.all([reopened.open(root.thread), reopened.open(root.thread)])
      for (const result of restored) {
        const current = await observe(confirmed(result))
        await expect.poll(() => textOf(current.snapshot)).toContain('Retained answer')
      }
      expect(loads).toBe(2)
      expect(test.children).toHaveLength(1)
    } finally {
      await test.close()
    }
  },
  30000
)

it('closes stale admission on clear and binds the new native session to the same Query', async () => {
  const test = await fixture()
  try {
    const runtime = test.runtime()
    const root = confirmed(await runtime.create(test.options))
    const view = await observe(root)
    const firstId = inputId()
    await root.input!.steer!.submit({ inputId: firstId, text: 'Before clear' })
    const request = await test.request()
    request.reply.block({ type: 'text', text: 'Old answer' })
    request.reply.finish()
    await view.event((event) => event.type === 'result')
    const clearId = inputId()
    await expect(root.claude.executeCommand?.({ inputId: clearId, name: 'clear', args: '' })).resolves.toMatchObject({
      status: 'acknowledged',
      inputId: clearId
    })
    const reset = await view.event((event) => event.type === 'conversation_reset')
    const result = await view.event((event) => event.type === 'result' && event.user_message_uuid === clearId)
    if (result.type !== 'result' || reset.type !== 'conversation_reset') throw new Error('Missing clear result')
    expect(result.session_id).not.toBe(reset.new_conversation_id)
    expect(await root.input!.steer!.submit({ inputId: inputId(), text: 'Stale' })).toMatchObject({
      status: 'rejected',
      error: { code: 'closed' }
    })
    const next = confirmed(await runtime.open(claudeThread(root.thread.backendId, result.session_id)))
    await next.input!.steer!.submit({ inputId: inputId(), text: 'After clear' })
    const fresh = await test.request()
    expect(JSON.stringify(fresh.body.messages)).not.toContain('Before clear')
    fresh.reply.block({ type: 'text', text: 'New answer' })
    fresh.reply.finish()
    expect(test.children).toHaveLength(1)
    await expect.poll(() => view.snapshot.inputs.find((input) => input.inputId === clearId)?.outcome).toBe('completed')
    expect(view.snapshot.inputs.find((input) => input.inputId === clearId)?.facts).toContain('locally-handled')
    expect(textOf(view.snapshot)).toContain('Old answer')
  } finally {
    await test.close()
  }
}, 30000)

it('does not spawn a CLI for context reads and normalizes the real native reading after a turn', async () => {
  const test = await fixture()
  try {
    const runtime = test.runtime()
    const root = confirmed(await runtime.create(test.options))
    expect(await root.contextUsage()).toMatchObject({ status: 'unknown', error: { code: 'not-connected' } })
    expect(test.children).toHaveLength(0)
    const view = await observe(root)
    const id = inputId()
    await root.input!.steer!.submit({ inputId: id, text: 'Context reading' })
    const request = await test.request()
    request.reply.block({ type: 'text', text: 'A native response' })
    request.reply.finish()
    await expect.poll(() => view.snapshot.inputs.find((input) => input.inputId === id)?.outcome).toBe('completed')
    const requests = test.requestCount
    const usage = confirmed(await root.contextUsage())
    expect(usage.contextWindow).toBeGreaterThan(0)
    expect(usage.used?.tokens).toBeGreaterThan(0)
    expect(usage.breakdown?.categories.some((row) => row.key === 'system-prompt')).toBe(true)
    const archive = confirmed(await root.claude.archive())
    await root.contextUsage()
    expect(test.requestCount).toBe(requests)
    expect(confirmed(await root.claude.archive())).toEqual(archive)
    expect(test.children).toHaveLength(1)
    await root.release()
    expect(await root.contextUsage()).toMatchObject({ status: 'rejected', error: { code: 'released' } })
  } finally {
    await test.close()
  }
}, 30000)

// This catches rejection identity being retained only by a warm owner's live SDK messages.
it('recovers real CLI API rejection identity from raw storage with a fresh owner', async () => {
  const test = await fixture()
  try {
    const options = { ...test.options, env: { ...test.options.env, CLAUDE_CODE_MAX_RETRIES: '0' } }
    const runtime = test.runtime()
    const root = confirmed(await runtime.create(options))
    const view = await observe(root)
    const reason = 'Quota exhausted; retry tomorrow.'
    const quoted = `API Error: Request rejected (429) · ${reason}`
    await root.input!.steer!.submit({ inputId: inputId(), text: 'Quote this diagnostic' })
    const request = await test.request()
    request.reply.block({ type: 'text', text: quoted })
    request.reply.finish()
    await view.event((message) => message.type === 'result')
    const quotation = view.snapshot.messages.find((message) =>
      message.parts.some((part) => part.type === 'text' && part.text === quoted)
    )!

    test.refuseRequests(429, { type: 'error', error: { type: 'rate_limit_error', message: reason } })
    const rejectedInput = inputId()
    await root.input!.steer!.submit({ inputId: rejectedInput, text: 'Rejected native request' })
    const rejection = await view.event((message) => message.type === 'assistant' && message.error === 'rate_limit')
    await expect
      .poll(() => view.snapshot.inputs.find((input) => input.inputId === rejectedInput)?.outcome)
      .toBe('failed')
    const nativeFact = () =>
      view.batches
        .flatMap((batch) => batch.native)
        .find((entry) => entry.message.uuid === rejection.uuid && entry.isApiErrorMessage)
    await expect.poll(nativeFact).toBeDefined()
    expect(
      view.batches.flatMap((batch) => batch.native).find((entry) => entry.message.uuid === quotation.id)
        ?.isApiErrorMessage
    ).toBeUndefined()
    confirmed(await runtime.shutdown())
    await root.release()

    const raw = await readArchive(test.configDir, options.cwd, root.claude.sessionId)
    const rawRejection = raw?.entries.flatMap((batch) => batch.entries).find((entry) => entry.uuid === rejection.uuid)
    expect(rawRejection).toMatchObject({ type: 'assistant', isApiErrorMessage: true })
    const reopened = confirmed(await test.runtime().open(root.thread))
    const cold = await observe(reopened)
    const coldFact = () =>
      cold.batches.flatMap((batch) => batch.native).find((entry) => entry.message.uuid === rejection.uuid)
    await expect.poll(coldFact).toMatchObject({ source: 'archive', isApiErrorMessage: true })
    expect(
      cold.batches.flatMap((batch) => batch.native).find((entry) => entry.message.uuid === quotation.id)
        ?.isApiErrorMessage
    ).toBeUndefined()
    expect(cold.snapshot.messages.find((message) => message.id === rejection.uuid)?.parts).toEqual(
      view.snapshot.messages.find((message) => message.id === rejection.uuid)?.parts
    )
    expect(test.children).toHaveLength(1)
  } finally {
    await test.close()
  }
}, 30000)

it('uses final turn usage for one non-streamed invocation and projects its complete content', async () => {
  const test = await fixture({ includePartialMessages: false })
  try {
    const root = confirmed(await test.runtime().create(test.options))
    const view = await observe(root)
    const id = inputId()
    await root.input!.steer!.submit({ inputId: id, text: 'Reply without partials' })
    const request = await test.request()
    request.reply.block({ type: 'text', text: 'Non-streamed answer' })
    request.reply.finish()
    await expect.poll(() => view.snapshot.inputs.find((input) => input.inputId === id)?.outcome).toBe('completed')
    expect(textOf(view.snapshot)).toContain('Non-streamed answer')
    const calls = view.batches.flatMap((batch) => batch.invocations ?? [])
    expect(calls).toHaveLength(1)
    expect(calls[0].usage).toMatchObject({ input_tokens: 10, output_tokens: 5 })
    expect(view.native.some((message) => message.type === 'stream_event')).toBe(false)
  } finally {
    await test.close()
  }
}, 30000)

it('defers a non-streamed steer boundary past trailing blocks of the interrupted response', async () => {
  const test = await wireFixture({ includePartialMessages: false })
  try {
    const original = test.assistant('Original')
    original.message.id = 'interrupted'
    test.send(original)
    await expect.poll(() => textOf(test.view.snapshot)).toContain('Original')
    const id = inputId()
    await test.root.input!.steer!.submit({ inputId: id, text: 'Steer' })
    test.send({
      type: 'command_lifecycle',
      command_uuid: id,
      state: 'started',
      uuid: crypto.randomUUID(),
      session_id: test.sessionId
    } as unknown as SDKMessage)
    await test.view.event(
      (message) => message.type === 'command_lifecycle' && message.command_uuid === id && message.state === 'started'
    )
    const tail = test.assistant('Trailing old response')
    tail.message.id = 'interrupted'
    test.send(tail)
    await expect.poll(() => textOf(test.view.snapshot)).toContain('Trailing old response')
    expect(
      test.view.batches.some((batch) =>
        batch.controls?.some((control) => control.type === 'input-boundary' && control.inputIds.includes(id))
      )
    ).toBe(false)
    const next = test.assistant('Continuation')
    next.message.id = 'new-response'
    test.send(next)
    await expect.poll(() => textOf(test.view.snapshot)).toContain('Continuation')
    const boundary = test.view.batches.findIndex((batch) =>
      batch.controls?.some((control) => control.type === 'input-boundary' && control.inputIds.includes(id))
    )
    const content = test.view.batches.findIndex((batch) =>
      batch.events.some(
        (event) =>
          event.type === 'message.reconcile' &&
          event.message.parts.some((part) => part.type === 'text' && part.text === 'Continuation')
      )
    )
    expect(boundary).toBeGreaterThanOrEqual(0)
    expect(boundary).toBeLessThan(content)
  } finally {
    await test.close()
  }
}, 30000)
