import { expect, it, vi } from 'vitest'

import { runtimeId, type SubmitResult } from '@cherrystudio/agent-runtime'

import { CodexSession, listCodexBuiltinCommands, type CodexSessionEvent } from '../src/session'
import { createPeer } from './peer'

async function openSession(
  approve: Parameters<typeof CodexSession.open>[1]['approve'] = async () => ({ approved: false }),
  interactions: Pick<Parameters<typeof CodexSession.open>[1], 'question' | 'form'> = {},
  nativePermissions?: {
    approvalPolicy: 'on-request'
    approvalsReviewer: 'user' | 'auto_review' | 'guardian_subagent'
    sandbox: { type: 'workspaceWrite' }
  },
  outputSchema?: object
) {
  const peer = createPeer()
  const events: CodexSessionEvent[] = []
  const opened = CodexSession.open(
    { cwd: '/workspace', headless: false, signal: new AbortController().signal, ...(outputSchema && { outputSchema }) },
    {
      connect: (_args, handlers) => peer.connect(handlers),
      approve,
      ...interactions,
      emit: (event) => events.push(event)
    }
  )
  await peer.handshake()
  const models = await peer.read()
  peer.send({ id: models.id, result: { data: [{ id: 'model', displayName: 'Model' }] } })
  const thread = await peer.read()
  peer.send({ id: thread.id, result: { thread: { id: 'thread' }, model: 'model', ...nativePermissions } })
  const session = await opened

  async function start(turnId: string, beforeStartReply?: () => void) {
    const started = session.send([{ type: 'text', text: 'hello' }])
    const request = await peer.read()
    expect(request).toMatchObject({ method: 'turn/start', params: { threadId: 'thread' } })
    beforeStartReply?.()
    peer.send({ id: request.id, result: { turn: { id: turnId } } })
    await started
  }
  function complete(turnId: string) {
    peer.send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: turnId, status: 'completed' } } })
  }
  return { peer, session, events, start, complete }
}

it('switches between automatic and user review without changing the workspace sandbox', async () => {
  const { peer, session, complete } = await openSession(
    undefined,
    {},
    {
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: { type: 'workspaceWrite' }
    }
  )
  try {
    for (const [mode, reviewer] of [
      ['autoReview', 'guardian_subagent'],
      ['manualReview', 'user']
    ] as const) {
      session.setMode('codex-mode', mode)
      const sent = session.send([{ type: 'text', text: 'hello' }])
      const turn = await peer.read()
      expect(turn).toMatchObject({
        method: 'turn/start',
        params: {
          approvalPolicy: 'on-request',
          approvalsReviewer: reviewer,
          sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false }
        }
      })
      peer.send({ id: turn.id, result: { turn: { id: mode } } })
      await sent
      complete(mode)
    }
  } finally {
    peer.close()
  }
})

it('keeps reviewer selection out of sessions on older Codex servers that do not report a reviewer', async () => {
  const { peer, session } = await openSession()
  try {
    expect(session.info.mode.options.map(({ value }) => value)).toEqual(['readOnly', 'workspace', 'fullAccess'])
    session.setMode('codex-mode', 'workspace')
    const sent = session.send([{ type: 'text', text: 'hello' }])
    const turn = await peer.read()
    expect(turn.params).not.toHaveProperty('approvalsReviewer')
    expect(turn.params).toMatchObject({ sandboxPolicy: { type: 'workspaceWrite' } })
    peer.send({ id: turn.id, result: { turn: { id: 'workspace-turn' } } })
    await sent
  } finally {
    peer.close()
  }
})

it.each(['auto_review', 'guardian_subagent'] as const)(
  'reflects native %s without overriding its settings',
  async (approvalsReviewer) => {
    const { peer, session, complete } = await openSession(
      undefined,
      {},
      {
        approvalPolicy: 'on-request',
        approvalsReviewer,
        sandbox: { type: 'workspaceWrite' }
      }
    )
    try {
      expect(session.info.mode.currentValue).toBe('autoReview')
      const sent = session.send([{ type: 'text', text: 'hello' }])
      const turn = await peer.read()
      expect(turn.method).toBe('turn/start')
      expect(turn.params).not.toHaveProperty('approvalsReviewer')
      expect(turn.params).not.toHaveProperty('sandboxPolicy')
      peer.send({ id: turn.id, result: { turn: { id: 'native-review' } } })
      await sent
      complete('native-review')

      session.setMode('codex-mode', 'workspace')
      const savedWorkspace = session.send([{ type: 'text', text: 'hello' }])
      const savedTurn = await peer.read()
      expect(savedTurn).toMatchObject({
        method: 'turn/start',
        params: {
          approvalsReviewer,
          approvalPolicy: 'on-request',
          sandboxPolicy: { type: 'workspaceWrite' }
        }
      })
      peer.send({ id: savedTurn.id, result: { turn: { id: 'saved-workspace' } } })
      await savedWorkspace
    } finally {
      peer.close()
    }
  }
)

it('cancels a late approval and keeps old-turn content and completion out of the new turn', async () => {
  const approval = Promise.withResolvers<{ approved: boolean }>()
  const pending = Promise.withResolvers<AbortSignal>()
  const { peer, events, start, complete } = await openSession((_request, signal) => {
    pending.resolve(signal)
    return approval.promise
  })
  try {
    await start('one')
    peer.send({
      id: 'approval-1',
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'thread', turnId: 'one', itemId: 'edit' }
    })
    const signal = await pending.promise
    complete('one')
    await start('two', () => complete('one'))
    expect(signal.aborted).toBe(true)
    approval.resolve({ approved: true })
    expect(await peer.read()).toEqual({ id: 'approval-1', result: { decision: 'cancel' } })

    complete('one')
    for (const [threadId, turnId, delta] of [
      ['other', 'two', 'wrong thread'],
      ['thread', 'one', 'old'],
      ['thread', 'two', 'current']
    ]) {
      peer.send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'message', delta } })
    }
    complete('two')
    expect(events.map((event) => (event.type === 'text-append' ? event.text : event.type))).toEqual([
      'finished',
      'current',
      'finished'
    ])
  } finally {
    peer.close()
  }
})

it('undoes only the native tail, including an interrupted turn that predates this connection', async () => {
  const { peer, session, events } = await openSession()
  try {
    const undo = session.send([{ type: 'text', text: '/undo' }])
    const list = await peer.read()
    expect(list).toMatchObject({
      method: 'thread/turns/list',
      params: { threadId: 'thread', limit: 1, itemsView: 'summary', sortDirection: 'desc' }
    })
    peer.send({ id: list.id, result: { data: [{ id: 'B', status: 'interrupted' }] } })
    const revert = await peer.read()
    expect(revert).toMatchObject({ method: 'thread/revert', params: { threadId: 'thread', beforeTurnId: 'B' } })
    peer.send({ id: revert.id, result: { thread: { id: 'thread' } } })
    await undo
    expect(events).toContainEqual({ type: 'text', text: 'Reverted the last turn.' })
  } finally {
    peer.close()
  }
})

// Catches a run result schema missing from prompt turns or forced onto a slash command's turn.
it('sends the output schema with prompt turns and leaves slash command turns free', async () => {
  const outputSchema = { type: 'object', properties: {}, required: [], additionalProperties: false }
  const { peer, session, complete } = await openSession(undefined, {}, undefined, outputSchema)
  try {
    const sent = session.send([{ type: 'text', text: 'run the task' }])
    const prompt = await peer.read()
    expect(prompt).toMatchObject({ method: 'turn/start', params: { outputSchema } })
    peer.send({ id: prompt.id, result: { turn: { id: 'prompt-turn' } } })
    await sent
    complete('prompt-turn')

    const command = session.executeCommand({ name: 'design', args: 'review this', inputId: runtimeId('command') })
    const discovery = await peer.read()
    peer.send({
      id: discovery.id,
      result: { data: [{ skills: [{ name: 'design', path: '/workspace/design/SKILL.md', description: 'Design' }] }] }
    })
    const commandTurn = await peer.read()
    expect(commandTurn.method).toBe('turn/start')
    expect(commandTurn.params).not.toHaveProperty('outputSchema')
    peer.send({ id: commandTurn.id, result: { turn: { id: 'command-turn' } } })
    complete('command-turn')
    await command
  } finally {
    peer.close()
  }
})

it('executes the exported clear alias and publishes the new thread identity', async () => {
  const { peer, session, events } = await openSession()
  try {
    expect(listCodexBuiltinCommands().find(({ name }) => name === 'clear')?.aliases).toContain('new')
    const sent = session.send([{ type: 'text', text: '/new' }])
    const request = await peer.read()
    expect(request.method).toBe('thread/start')
    peer.send({ id: request.id, result: { thread: { id: 'fresh' } } })
    await sent
    expect(session.id).toBe('fresh')
    expect(events).toContainEqual({ type: 'thread-changed', threadId: 'fresh' })
  } finally {
    peer.close()
  }
})

it('invokes a skill before opening the menu and refreshes the observed catalog while idle', async () => {
  const { peer, session, events, complete } = await openSession()
  const skill = { name: 'design', path: '/workspace/design/SKILL.md' }
  const description = 'Review a design against the project guidelines'
  try {
    const sent = session.send([{ type: 'text', text: '/design review this' }])
    const discovery = await peer.read()
    expect(discovery).toMatchObject({ method: 'skills/list', params: { cwds: ['/workspace'] } })
    peer.send({ id: discovery.id, result: { data: [{ skills: [{ ...skill, description, shortDescription: ' ' }] }] } })
    const turn = await peer.read()
    expect(turn).toMatchObject({
      method: 'turn/start',
      params: {
        input: [
          { type: 'skill', ...skill },
          { type: 'text', text: 'review this' }
        ]
      }
    })
    peer.send({ id: turn.id, result: { turn: { id: 'one' } } })
    await sent
    complete('one')
    expect(await session.listCommands()).toContainEqual(
      expect.objectContaining({ name: 'design', description, builtin: false, skill: true })
    )

    peer.send({ method: 'skills/changed' })
    const refresh = await peer.read()
    expect(refresh.method).toBe('skills/list')
    peer.send({
      id: refresh.id,
      result: {
        data: [
          {
            skills: [
              { ...skill, enabled: false },
              { name: 'new', path: '/new/SKILL.md' },
              { name: 'goal', path: '/goal/SKILL.md' }
            ]
          }
        ]
      }
    })
    await vi.waitFor(() => {
      const change = events.find((event) => event.type === 'supported-commands')
      expect(change?.commands.filter((command) => !command.builtin).map((command) => command.name)).toEqual(['goal'])
      expect(change?.commands).not.toContainEqual(expect.objectContaining({ name: 'goal', builtin: true }))
    })
  } finally {
    peer.close()
  }
})

it('refreshes Skill descriptions from the native catalog while keeping the same thread', async () => {
  const { peer, session } = await openSession()
  const skill = { name: 'design', path: '/workspace/design/SKILL.md' }
  try {
    const initial = session.listCommands()
    const first = await peer.read()
    expect(first).toMatchObject({ method: 'skills/list', params: { cwds: ['/workspace'] } })
    peer.send({ id: first.id, result: { data: [{ skills: [{ ...skill, description: 'Previous guidelines' }] }] } })
    expect(await initial).toContainEqual(
      expect.objectContaining({ name: 'design', description: 'Previous guidelines' })
    )

    const lookups = [session.listCommands(true), session.listCommands(true)]
    const refresh = await peer.read()
    expect(refresh).toMatchObject({ method: 'skills/list', params: { cwds: ['/workspace'], forceReload: true } })
    peer.send({ id: refresh.id, result: { data: [{ skills: [{ ...skill, description: 'Current guidelines' }] }] } })
    for (const commands of await Promise.all(lookups)) {
      expect(commands).toContainEqual(expect.objectContaining({ name: 'design', description: 'Current guidelines' }))
    }
    expect(session.id).toBe('thread')
  } finally {
    peer.close()
  }
})

it.each([
  {
    historicalReviewer: 'user',
    config: { approvals_reviewer: 'auto_review' },
    reviewer: 'auto_review',
    mode: 'manualReview'
  },
  { historicalReviewer: 'auto_review', config: {}, reviewer: 'user', mode: 'autoReview' }
])(
  'uses the current Codex config for workspace approvals after resuming with $historicalReviewer',
  async ({ historicalReviewer, config, reviewer, mode }) => {
    const peer = createPeer()
    try {
      const opened = CodexSession.open(
        {
          cwd: '/workspace',
          restore: { kind: 'required', threadId: 'original' },
          headless: false,
          signal: new AbortController().signal
        },
        {
          connect: (_args, handlers) => peer.connect(handlers),
          approve: async () => ({ approved: false }),
          emit: () => undefined
        }
      )
      await peer.handshake('codex/0.145.0')
      const models = await peer.read()
      peer.send({ id: models.id, result: { data: [] } })
      const configRead = await peer.read()
      expect(configRead).toMatchObject({ method: 'config/read', params: { cwd: '/workspace' } })
      peer.send({ id: configRead.id, result: { config } })
      const resume = await peer.read()
      expect(resume).toMatchObject({ method: 'thread/resume', params: { threadId: 'original' } })
      peer.send({
        id: resume.id,
        result: {
          thread: { id: 'original' },
          approvalPolicy: 'on-request',
          approvalsReviewer: historicalReviewer,
          sandbox: { type: 'workspaceWrite' }
        }
      })
      const session = await opened
      // The host uses this mode to decide whether to reapply saved workspace permissions.
      expect(session.info.mode.currentValue).toBe(mode)
      session.setMode('codex-mode', 'workspace')
      const sent = session.send([{ type: 'text', text: 'hello' }])
      const turn = await peer.read()
      expect(turn).toMatchObject({
        method: 'turn/start',
        params: {
          threadId: 'original',
          approvalPolicy: 'on-request',
          approvalsReviewer: reviewer,
          sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false }
        }
      })
      peer.send({ id: turn.id, result: { turn: { id: 'next-turn' } } })
      await sent
    } finally {
      peer.close()
    }
  }
)

it('owns a resumed turn when the response and its notifications share one stdout write', async () => {
  const peer = createPeer()
  const events: CodexSessionEvent[] = []
  try {
    const opened = CodexSession.open(
      {
        cwd: '/workspace',
        restore: { kind: 'required', threadId: 'original' },
        headless: false,
        signal: new AbortController().signal
      },
      {
        connect: (_args, handlers) => peer.connect(handlers),
        approve: async () => ({ approved: false }),
        emit: (event) => events.push(event)
      }
    )
    await peer.handshake('codex/0.145.0')
    const models = await peer.read()
    peer.send({ id: models.id, result: { data: [] } })
    const configRead = await peer.read()
    expect(configRead.method).toBe('config/read')
    peer.send({ id: configRead.id, result: { config: {} } })
    const resume = await peer.read()
    expect(resume).toMatchObject({ method: 'thread/resume', params: { threadId: 'original', excludeTurns: true } })
    peer.stdout.write(
      [
        { id: resume.id, result: { thread: { id: 'original' } } },
        { method: 'turn/started', params: { threadId: 'original', turn: { id: 'auto' } } },
        {
          method: 'item/completed',
          params: {
            threadId: 'original',
            turnId: 'auto',
            item: { id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'Restored' }
          }
        },
        { method: 'turn/completed', params: { threadId: 'original', turn: { id: 'auto', status: 'completed' } } }
      ]
        .map((frame) => JSON.stringify(frame) + '\n')
        .join('')
    )
    await opened
    expect(events).toEqual([
      { type: 'native-start', threadId: 'original' },
      { type: 'text-finish', itemId: 'final', kind: 'agentMessage', phase: 'final_answer', text: 'Restored' },
      { type: 'finished', reason: 'stop', error: undefined },
      { type: 'native-finish' }
    ])
  } finally {
    peer.close()
  }
})

it('withdraws only the reverse request named by Codex', async () => {
  const pending = new Map<string, { signal: AbortSignal; resolve: (value: { approved: boolean }) => void }>()
  const { peer, start } = await openSession(
    (req, signal) => new Promise((resolve) => pending.set(req.itemId, { signal, resolve }))
  )
  try {
    await start('one')
    for (const id of ['a', 'b'])
      peer.send({
        id,
        method: 'item/fileChange/requestApproval',
        params: { threadId: 'thread', turnId: 'one', itemId: id }
      })
    await vi.waitFor(() => expect(pending.size).toBe(2))
    peer.send({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 'a' } })
    expect(pending.get('a')?.signal.aborted).toBe(true)
    expect(pending.get('b')?.signal.aborted).toBe(false)
    for (const id of ['a', 'b']) {
      pending.get(id)?.resolve({ approved: true })
      expect(await peer.read()).toEqual({ id, result: { decision: id === 'a' ? 'cancel' : 'accept' } })
    }
  } finally {
    peer.close()
  }
})

it('returns the selected label and notes under the native question ID, and the typed MCP form content', async () => {
  const { peer, start } = await openSession(undefined, {
    question: async () => [{ selected: ['Small'], notes: 'Limit the change to this file' }],
    form: async () => ({ action: 'accept', content: { count: 3 } })
  })
  try {
    await start('one')
    peer.send({
      id: 17,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thread',
        turnId: 'one',
        itemId: 'ask',
        questions: [
          {
            id: 'scope',
            question: 'What scope?',
            header: 'Scope',
            isSecret: false,
            isOther: true,
            options: [{ label: 'Small', description: 'Focused change' }]
          }
        ]
      }
    })
    expect(await peer.read()).toEqual({
      id: 17,
      result: { answers: { scope: { answers: ['Small', 'user_note: Limit the change to this file'] } } }
    })
    peer.send({
      id: 'form',
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: 'thread',
        turnId: null,
        mode: 'form',
        message: 'Count',
        requestedSchema: {
          type: 'object',
          properties: { count: { type: 'integer' } }
        }
      }
    })
    expect(await peer.read()).toEqual({ id: 'form', result: { action: 'accept', content: { count: 3 }, _meta: null } })
  } finally {
    peer.close()
  }
})

it('observes the native goal and controls it during a Plan turn without losing steer receipts', async () => {
  const peer = createPeer()
  const events: CodexSessionEvent[] = []
  try {
    const opened = CodexSession.open(
      { cwd: '/workspace', headless: false, signal: new AbortController().signal },
      {
        connect: (_args, handlers) => peer.connect(handlers),
        approve: async () => ({ approved: false }),
        emit: (event) => events.push(event)
      }
    )
    await peer.handshake('codex/0.172.0')
    peer.send({
      id: (await peer.read()).id,
      result: {
        data: [{ id: 'model', displayName: 'Model', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }]
      }
    })
    peer.send({
      id: (await peer.read()).id,
      result: { thread: { id: 'thread' }, model: 'model', reasoningEffort: 'high' }
    })
    for (let i = 0; i < 2; i++) {
      const request = await peer.read()
      peer.send({
        id: request.id,
        result:
          request.method === 'collaborationMode/list'
            ? { data: [{ mode: 'default' }, { mode: 'plan' }] }
            : { data: [{ name: 'goals', enabled: true }] }
      })
    }
    const goal = await peer.read()
    expect(goal.method).toBe('thread/goal/get')
    const savedGoal = { threadId: 'thread', objective: 'Ship the release', status: 'paused', tokensUsed: 512 }
    peer.send({ id: goal.id, result: { goal: savedGoal } })
    const session = await opened
    const commands = CodexSession.listBuiltinCommands(session)
    expect(commands.find(({ name }) => name === 'clear')).toMatchObject({ aliases: ['new'], requiresIdle: true })
    expect(commands.find(({ name }) => name === 'goal')?.requiresIdle).toBeUndefined()
    expect(commands.find(({ name }) => name === 'goal')).toMatchObject({
      goalStatus: true,
      subcommands: ['pause', 'resume', 'clear']
    })
    expect(events).toContainEqual({ type: 'goal-status', goal: savedGoal })
    expect(commands.find(({ name }) => name === 'plan')?.subcommands).toEqual(['off'])
    expect(commands.find(({ name }) => name === 'init')).toMatchObject({ name: 'init', submitAsMessage: true })
    for (const control of ['clear', 'compact', 'review']) {
      expect(commands.find(({ name }) => name === control)?.submitAsMessage).toBeUndefined()
    }
    const setting = session.send([{ type: 'text', text: '/goal ship' }])
    const setGoal = await peer.read()
    expect(setGoal).toMatchObject({
      method: 'thread/goal/set',
      params: { threadId: 'thread', origin: 'user', objective: 'ship' }
    })
    peer.send({ id: setGoal.id, result: { goal: { threadId: 'thread', objective: 'ship', status: 'active' } } })
    await setting
    expect(session.info).not.toHaveProperty('configOptions')
    session.setMode('codex-mode', 'readOnly')
    const planned = session.send([{ type: 'text', text: 'review' }], 'first')
    const turn = await peer.read()
    expect(turn).toMatchObject({
      method: 'turn/start',
      params: {
        clientUserMessageId: 'first',
        collaborationMode: { mode: 'plan', settings: { model: 'model', reasoning_effort: 'high' } },
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        input: [{ type: 'text', text: 'review' }]
      }
    })
    peer.send({ id: turn.id, result: { turn: { id: 'native' } } })
    await planned
    const goalEventCount = events.filter(({ type }) => type === 'goal-status').length
    peer.send({
      method: 'thread/goal/updated',
      params: { threadId: 'other-thread', goal: { ...savedGoal, threadId: 'other-thread' } }
    })
    peer.send({
      method: 'thread/goal/updated',
      params: { threadId: 'thread', goal: { ...savedGoal, threadId: 'other-thread' } }
    })
    expect(events.filter(({ type }) => type === 'goal-status')).toHaveLength(goalEventCount)
    peer.send({
      method: 'thread/goal/updated',
      params: { threadId: 'thread', goal: { ...savedGoal, objective: 'ship', status: 'active', tokensUsed: 600 } }
    })
    expect(events.at(-1)).toMatchObject({ type: 'goal-status', goal: { objective: 'ship', tokensUsed: 600 } })
    for (const [command, status] of [
      ['pause', 'paused'],
      ['resume', 'active']
    ] as const) {
      const updated = session.executeCommand({ name: 'goal', args: command, inputId: runtimeId(command) })
      const request = await peer.read()
      expect(request).toMatchObject({
        method: 'thread/goal/set',
        params: { threadId: 'thread', origin: 'user', status }
      })
      peer.send({ id: request.id, result: { goal: { threadId: 'thread', objective: 'ship', status } } })
      await expect(updated).resolves.toBe(`ship (${status})`)
    }
    const blocked = session.executeCommand({ name: 'goal', args: 'resume', inputId: runtimeId('resume-limited') })
    const rejected = expect(blocked).rejects.toThrow('Codex did not resume the goal')
    const resume = await peer.read()
    const limited = { ...savedGoal, status: 'budgetLimited' }
    peer.send({ id: resume.id, result: { goal: limited } })
    await rejected
    expect(events.at(-1)).toEqual({ type: 'goal-status', goal: limited })
    const clearing = session.executeCommand({ name: 'goal', args: 'clear', inputId: runtimeId('clear') })
    const clear = await peer.read()
    expect(clear).toMatchObject({ method: 'thread/goal/clear', params: { threadId: 'thread', origin: 'user' } })
    peer.send({ id: clear.id, result: { cleared: true } })
    await expect(clearing).resolves.toBe('Goal cleared.')
    expect(events.at(-1)).toEqual({ type: 'goal-status', goal: null })
    const receipts: Promise<SubmitResult>[] = []
    for (const id of ['used', 'dropped']) {
      receipts.push(session.steer(runtimeId(id), async () => [{ type: 'text', text: id }]))
      const request = await peer.read()
      expect(request).toMatchObject({
        method: 'turn/steer',
        params: { expectedTurnId: 'native', clientUserMessageId: id }
      })
      peer.send({ id: request.id, result: { turnId: 'native' } })
    }
    expect(events.some((event) => event.type === 'steer-boundary')).toBe(false)
    const preparation = Promise.withResolvers<readonly []>()
    const preparing = session.steer(runtimeId('preparing'), () => preparation.promise)
    const stopping = session.interrupt()
    const interrupt = await peer.read()
    expect(interrupt).toMatchObject({ method: 'turn/interrupt', params: { turnId: 'native' } })
    await expect(preparing).resolves.toMatchObject({
      status: 'rejected',
      inputId: 'preparing',
      error: { code: 'cancelled-before-dispatch' }
    })
    preparation.resolve([])
    peer.send({ id: interrupt.id, result: {} })
    await stopping
    peer.send({
      method: 'item/started',
      params: { threadId: 'thread', turnId: 'native', item: { type: 'userMessage', id: 'echo', clientId: 'used' } }
    })
    peer.send({
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'native', status: 'interrupted' } }
    })
    expect(events).toContainEqual({ type: 'steer-boundary', inputIds: ['used'] })
    await expect(Promise.all(receipts)).resolves.toMatchObject([
      { status: 'acknowledged', inputId: 'used', facts: ['accepted', 'placed'] },
      { status: 'unknown', inputId: 'dropped', error: { code: 'missing-echo' } }
    ])
    session.setMode('codex-mode', 'workspace')
    const working = session.send([{ type: 'text', text: 'implement' }])
    const nextTurn = await peer.read()
    expect(nextTurn).toMatchObject({
      method: 'turn/start',
      params: {
        collaborationMode: { mode: 'default' },
        sandboxPolicy: { type: 'workspaceWrite' }
      }
    })
    peer.send({ id: nextTurn.id, result: { turn: { id: 'work' } } })
    await working
    peer.send({
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'work', status: 'completed' } }
    })
    await session.send([{ type: 'text', text: '/plan' }])
    expect(session.info.mode.currentValue).toBe('readOnly')
    await session.send([{ type: 'text', text: '/plan off' }])
    expect(session.info.mode.currentValue).toBe('workspace')
  } finally {
    peer.close()
  }
})

it('confirms standalone compaction from its own item and turn without opening a chat turn', async () => {
  const { peer, session, events } = await openSession()
  try {
    const compaction = session.compact()
    const request = await peer.read()
    expect(request).toMatchObject({ method: 'thread/compact/start', params: { threadId: 'thread' } })
    peer.send({ id: request.id, result: {} })
    peer.send({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'compact-turn' } } })
    for (const method of ['item/started', 'item/completed']) {
      peer.send({
        method,
        params: { threadId: 'thread', turnId: 'compact-turn', item: { id: 'compact-item', type: 'contextCompaction' } }
      })
    }
    peer.send({
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'compact-turn', status: 'completed' } }
    })
    await expect(compaction).resolves.toEqual({ status: 'confirmed', value: undefined })
    expect(events.filter(({ type }) => type === 'native-start' || type === 'finished')).toEqual([])
  } finally {
    peer.close()
  }
})

it('links subAgentActivity-only subagents using started item id, extracts path title, and hydrates child turns', async () => {
  const { peer, events, start, complete } = await openSession()
  try {
    await start('turn-sub')

    peer.send({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn-sub',
        item: {
          type: 'subAgentActivity',
          id: 'call_spawn_arch',
          kind: 'started',
          agentThreadId: 'child-arch-1',
          agentPath: '/root/architecture',
          model: 'gpt-6.2-sol'
        }
      }
    })
    // Self-thread activity must not create a synthetic subagent entry.
    peer.send({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn-sub',
        item: {
          type: 'subAgentActivity',
          id: 'call_self',
          kind: 'interacted',
          agentThreadId: 'thread',
          agentPath: '/root'
        }
      }
    })

    const readReq = await peer.read()
    expect(readReq).toMatchObject({ method: 'thread/read', params: { threadId: 'child-arch-1', includeTurns: true } })
    peer.send({
      id: readReq.id,
      result: {
        thread: {
          id: 'child-arch-1',
          turns: [
            {
              id: 'child-turn-1',
              status: 'completed',
              items: [
                {
                  type: 'commandExecution',
                  id: 'child-exec-1',
                  command: ['/bin/zsh', '-lc', 'ls src'],
                  status: 'completed'
                }
              ]
            }
          ]
        }
      }
    })

    await vi.waitFor(() => {
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'subagent-item',
          threadId: 'child-arch-1',
          complete: true
        })
      )
    })

    peer.send({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn-sub',
        item: {
          type: 'subAgentActivity',
          id: 'subagent-completed-1',
          kind: 'completed',
          agentThreadId: 'child-arch-1',
          agentPath: '/root/architecture'
        }
      }
    })
    const finalRead = await peer.read()
    expect(finalRead).toMatchObject({ method: 'thread/read', params: { threadId: 'child-arch-1', includeTurns: true } })
    peer.send({ id: finalRead.id, result: { thread: { id: 'child-arch-1', turns: [] } } })

    const subagentUpdates = events.filter(
      (event): event is Extract<CodexSessionEvent, { type: 'subagent-update' }> => event.type === 'subagent-update'
    )
    expect(subagentUpdates.some((event) => event.threadId === 'thread')).toBe(false)
    const ownerToolIndex = events.findIndex(
      (event) => event.type === 'tool' && event.itemId === 'call_spawn_arch' && event.name === 'subAgentActivity'
    )
    const firstSubagentUpdateIndex = events.findIndex(
      (event) => event.type === 'subagent-update' && event.threadId === 'child-arch-1'
    )
    expect(ownerToolIndex).toBeGreaterThanOrEqual(0)
    expect(ownerToolIndex).toBeLessThan(firstSubagentUpdateIndex)
    expect(events.filter((event) => event.type === 'tool' && event.itemId === 'call_spawn_arch')).toHaveLength(1)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'tool-result',
        itemId: 'call_spawn_arch',
        failed: false
      })
    )
    expect(subagentUpdates[0]).toEqual({
      type: 'subagent-update',
      threadId: 'child-arch-1',
      parentToolCallId: 'call_spawn_arch',
      title: 'architecture',
      model: 'gpt-6.2-sol',
      status: 'running'
    })
    expect(subagentUpdates.at(-1)).toMatchObject({
      threadId: 'child-arch-1',
      parentToolCallId: 'call_spawn_arch',
      title: 'architecture',
      status: 'completed'
    })

    // Collab call after an activity-owned thread must keep the activity owner stable.
    peer.send({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn-sub',
        item: {
          type: 'collabAgentToolCall',
          id: 'collab_later_1',
          tool: 'wait',
          status: 'completed',
          receiverThreadIds: ['child-arch-1']
        }
      }
    })
    await vi.waitFor(() => {
      expect(events.some((event) => event.type === 'tool' && event.itemId === 'collab_later_1')).toBe(true)
    })
    expect(
      events
        .filter(
          (event): event is Extract<CodexSessionEvent, { type: 'subagent-update' }> =>
            event.type === 'subagent-update' && event.threadId === 'child-arch-1'
        )
        .every((event) => event.parentToolCallId === 'call_spawn_arch')
    ).toBe(true)

    complete('turn-sub')
  } finally {
    peer.close()
  }
})

it('routes output deltas and completion for detached commandExecution items after turn/completed', async () => {
  const { peer, events, start, complete } = await openSession()
  try {
    await start('turn-1')
    peer.send({
      method: 'item/started',
      params: {
        threadId: 'thread',
        turnId: 'turn-1',
        item: {
          id: 'cmd-bg-1',
          type: 'commandExecution',
          command: ['/bin/zsh', '-lc', 'sleep 2'],
          status: 'inProgress'
        }
      }
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'tool' && e.itemId === 'cmd-bg-1')).toBe(true))
    complete('turn-1')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'finished')).toBe(true))

    events.length = 0
    peer.send({
      method: 'item/commandExecution/outputDelta',
      params: { threadId: 'thread', turnId: 'turn-1', itemId: 'cmd-bg-1', delta: 'BG_OUT\n' }
    })
    peer.send({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn-1',
        item: {
          id: 'cmd-bg-1',
          type: 'commandExecution',
          command: ['/bin/zsh', '-lc', 'sleep 2'],
          status: 'completed',
          exitCode: 0,
          aggregatedOutput: 'BG_OUT\n'
        }
      }
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'tool-result' && e.itemId === 'cmd-bg-1')).toBe(true))
    expect(events).toEqual([
      { type: 'tool-output-delta', itemId: 'cmd-bg-1', delta: 'BG_OUT\n' },
      expect.objectContaining({ type: 'tool-result', itemId: 'cmd-bg-1', failed: false })
    ])
  } finally {
    peer.close()
  }
})

it('re-hydrates a completed subagent when completion arrives while an earlier thread/read is still in flight', async () => {
  const { peer, events, start, complete } = await openSession()
  try {
    await start('turn-race')

    peer.send({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn-race',
        item: {
          type: 'subAgentActivity',
          id: 'call_race_1',
          kind: 'started',
          agentThreadId: 'child-race-1',
          agentPath: '/root/worker'
        }
      }
    })
    const firstRead = await peer.read()
    expect(firstRead).toMatchObject({
      method: 'thread/read',
      params: { threadId: 'child-race-1', includeTurns: true }
    })

    // Completion arrives while the initial thread/read is still in flight and stops polling.
    peer.send({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn-race',
        item: {
          type: 'subAgentActivity',
          id: 'subagent-done-1',
          kind: 'completed',
          agentThreadId: 'child-race-1',
          agentPath: '/root/worker'
        }
      }
    })
    await vi.waitFor(() => {
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'subagent-update',
          threadId: 'child-race-1',
          status: 'completed'
        })
      )
    })

    peer.send({
      id: firstRead.id,
      result: { thread: { id: 'child-race-1', turns: [] } }
    })

    const finalRead = await peer.read()
    expect(finalRead).toMatchObject({
      method: 'thread/read',
      params: { threadId: 'child-race-1', includeTurns: true }
    })
    peer.send({
      id: finalRead.id,
      result: {
        thread: {
          id: 'child-race-1',
          turns: [
            {
              id: 'child-turn-1',
              status: 'completed',
              items: [
                {
                  type: 'commandExecution',
                  id: 'child-cmd-1',
                  command: ['/bin/zsh', '-lc', 'pwd'],
                  status: 'completed'
                },
                {
                  type: 'agentMessage',
                  id: 'child-msg-1',
                  text: 'Final summary'
                }
              ]
            }
          ]
        }
      }
    })

    await vi.waitFor(() => {
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'subagent-item',
          threadId: 'child-race-1',
          complete: true,
          item: expect.objectContaining({ id: 'child-cmd-1', type: 'commandExecution' })
        })
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'subagent-item',
          threadId: 'child-race-1',
          complete: true,
          item: expect.objectContaining({ id: 'child-msg-1', type: 'agentMessage', text: 'Final summary' })
        })
      )
    })

    complete('turn-race')
  } finally {
    peer.close()
  }
})

it('re-hydrates a child thread on turn/completed after a failed in-flight thread/read', async () => {
  const { peer, events, start, complete } = await openSession()
  try {
    await start('turn-err')

    peer.send({
      method: 'item/started',
      params: {
        threadId: 'thread',
        turnId: 'turn-err',
        item: {
          type: 'collabAgentToolCall',
          id: 'call_spawn_err',
          tool: 'spawnAgent',
          status: 'inProgress',
          receiverThreadIds: ['child-err-1']
        }
      }
    })
    const firstRead = await peer.read()
    expect(firstRead).toMatchObject({
      method: 'thread/read',
      params: { threadId: 'child-err-1', includeTurns: true }
    })

    peer.send({
      method: 'turn/completed',
      params: {
        threadId: 'child-err-1',
        turn: { id: 'child-turn-1', status: 'completed' }
      }
    })
    // Completing the parent turn stops the polling interval so only the queued hydration can recover.
    complete('turn-err')
    await vi.waitFor(() => expect(events.some((e) => e.type === 'finished')).toBe(true))

    peer.send({
      id: firstRead.id,
      error: { code: -32000, message: 'rollout not ready' }
    })

    const retryRead = await peer.read()
    expect(retryRead).toMatchObject({
      method: 'thread/read',
      params: { threadId: 'child-err-1', includeTurns: true }
    })
    peer.send({
      id: retryRead.id,
      result: {
        thread: {
          id: 'child-err-1',
          turns: [
            {
              id: 'child-turn-1',
              status: 'completed',
              items: [
                {
                  type: 'agentMessage',
                  id: 'child-err-msg',
                  text: 'Recovered after rollout error'
                }
              ]
            }
          ]
        }
      }
    })

    await vi.waitFor(() => {
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'subagent-item',
          threadId: 'child-err-1',
          complete: true,
          item: expect.objectContaining({
            id: 'child-err-msg',
            type: 'agentMessage',
            text: 'Recovered after rollout error'
          })
        })
      )
    })
  } finally {
    peer.close()
  }
})

it('routes shared turns and approvals by thread and keeps the other session alive after interruption', async () => {
  const peer = createPeer()
  const connect = vi.fn((_args: string[], handlers: Parameters<typeof peer.connect>[0]) => peer.connect(handlers))
  const pool = CodexSession.createPool({ cwd: '/workspace', headless: false, placement: 'shared', connect })
  const signal = new AbortController().signal
  async function open(id: string, first = false) {
    const events: CodexSessionEvent[] = []
    const approve = vi.fn(async () => ({ approved: true }))
    const host = { approve, emit: (event: CodexSessionEvent) => events.push(event) }
    const opening = pool.open({ signal }, host)
    if (first) await peer.handshake()
    const models = await peer.read()
    expect(models.method).toBe('model/list')
    peer.send({ id: models.id, result: { data: [] } })
    const thread = await peer.read()
    peer.send({
      id: thread.id,
      result: { thread: { id }, model: 'model', approvalPolicy: 'on-request', sandbox: { type: 'workspaceWrite' } }
    })
    const session = await opening
    const sending = session.send([{ type: 'text', text: 'hello' }])
    const turn = await peer.read()
    expect(turn).toMatchObject({ method: 'turn/start', params: { threadId: id } })
    peer.send({ id: turn.id, result: { turn: { id: 'same' } } })
    await sending
    return { events, approve, session, host }
  }
  try {
    const a = await open('a', true)
    const b = await open('b')
    expect(connect).toHaveBeenCalledTimes(1)
    await expect(pool.open({ signal, restore: { threadId: 'a', kind: 'required' } }, b.host)).rejects.toThrow(
      'already bound'
    )
    function delta(threadId: string) {
      peer.send({
        method: 'item/agentMessage/delta',
        params: { threadId, turnId: 'same', itemId: 'message', delta: threadId }
      })
    }
    delta('a')
    delta('b')
    delta('unknown')
    for (const threadId of ['b', 'unknown']) {
      peer.send({
        id: threadId,
        method: 'item/fileChange/requestApproval',
        params: { threadId, turnId: 'same', itemId: 'edit' }
      })
      expect(await peer.read()).toMatchObject(
        threadId === 'b' ? { result: { decision: 'accept' } } : { error: { code: -32602 } }
      )
    }
    expect(a.approve).not.toHaveBeenCalled()
    expect(b.approve).toHaveBeenCalledTimes(1)
    const stopping = a.session.interrupt()
    const interrupt = await peer.read()
    expect(interrupt).toMatchObject({ method: 'turn/interrupt', params: { threadId: 'a', turnId: 'same' } })
    peer.send({ id: interrupt.id, result: {} })
    await stopping
    const closing = a.session.close()
    peer.send({ method: 'turn/completed', params: { threadId: 'a', turn: { id: 'same', status: 'interrupted' } } })
    await closing
    delta('b')
    const text = (events: CodexSessionEvent[]) => events.flatMap((e) => (e.type === 'text-append' ? [e.text] : []))
    expect(text(a.events)).toEqual(['a'])
    expect(text(b.events)).toEqual(['b', 'b'])
    peer.stdout.destroy()
    await vi.waitFor(() => expect(b.events).toContainEqual(expect.objectContaining({ type: 'disconnected' })))
    expect(a.events.some((e) => e.type === 'disconnected')).toBe(false)
    await b.session.close()
  } finally {
    peer.close()
  }
})

it('cancels one pending shared open without breaking its peer or routing a late response', async () => {
  const peer = createPeer()
  const pool = CodexSession.createPool({
    cwd: '/workspace',
    headless: false,
    placement: 'shared',
    connect: (_args, handlers) => peer.connect(handlers)
  })
  const first = new AbortController()
  const host = { approve: async () => ({ approved: false }), emit: vi.fn() }
  const opening = pool.open({ signal: first.signal }, host)
  await peer.handshake()
  const one = await peer.read()
  const second = pool.open({ signal: new AbortController().signal }, host)
  const two = await peer.read()
  first.abort()
  await expect(opening).rejects.toMatchObject({ name: 'AbortError' })
  peer.send({ id: one.id, result: { data: [] } })
  peer.send({ id: two.id, result: { data: [] } })
  const request = await peer.read()
  expect(request.method).toBe('thread/start')
  peer.send({ id: request.id, result: { thread: { id: 'survivor' }, model: 'model' } })
  const session = await second
  expect(session.id).toBe('survivor')
  await session.close()
  expect(peer.stdin.writableEnded).toBe(true)
})

it('emits reasoning-progress only for non-empty main-thread reasoning deltas and completed items', async () => {
  const { peer, events, start, complete } = await openSession()
  try {
    await start('turn-reasoning')

    peer.send({
      method: 'item/started',
      params: {
        threadId: 'thread',
        turnId: 'turn-reasoning',
        item: { id: 'r-1', type: 'reasoning', summary: [], content: [] }
      }
    })
    peer.send({
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: 'thread', turnId: 'turn-reasoning', itemId: 'r-1', delta: '' }
    })
    peer.send({
      method: 'item/reasoning/textDelta',
      params: { threadId: 'thread', turnId: 'turn-reasoning', itemId: 'r-1', delta: '' }
    })
    peer.send({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn-reasoning',
        item: { id: 'r-empty', type: 'reasoning', summary: [], content: [''] }
      }
    })
    await vi.waitFor(() => expect(peer.stdin.writable).toBe(true))
    await new Promise((resolve) => setImmediate(resolve))
    expect(events.filter((event) => event.type === 'reasoning-progress')).toEqual([])

    peer.send({
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: 'thread', turnId: 'turn-reasoning', itemId: 'r-1', delta: 'Checking files' }
    })
    peer.send({
      method: 'item/reasoning/textDelta',
      params: { threadId: 'thread', turnId: 'turn-reasoning', itemId: 'r-1', delta: 'Plan next step' }
    })
    peer.send({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn-reasoning',
        item: { id: 'r-1', type: 'reasoning', summary: ['Summary'], content: [] }
      }
    })
    peer.send({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn-reasoning',
        item: { id: 'r-2', type: 'reasoning', summary: [], content: ['Detailed thought'] }
      }
    })

    await vi.waitFor(() => {
      expect(events.filter((event) => event.type === 'reasoning-progress')).toHaveLength(4)
    })
    complete('turn-reasoning')
  } finally {
    peer.close()
  }
})

it('emits compacted completion without host text for in-turn automatic contextCompaction', async () => {
  const { peer, events, start, complete } = await openSession()
  try {
    await start('turn-compact')

    peer.send({
      method: 'item/started',
      params: {
        threadId: 'thread',
        turnId: 'turn-compact',
        item: { id: 'c-1', type: 'contextCompaction' }
      }
    })
    peer.send({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn-compact',
        item: { id: 'c-1', type: 'contextCompaction' }
      }
    })
    complete('turn-compact')

    await vi.waitFor(() => {
      expect(events.some((event) => event.type === 'finished')).toBe(true)
    })
    expect(events.filter((event) => event.type === 'compaction-start' || event.type === 'compaction-complete')).toEqual(
      [{ type: 'compaction-start' }, { type: 'compaction-complete', compacted: true }]
    )
    expect(events.some((event) => event.type === 'text' && event.text === 'Conversation context compacted.')).toBe(
      false
    )
  } finally {
    peer.close()
  }
})

it('propagates compacted: true when thread/compacted completes an active compaction', async () => {
  const { peer, events, start, complete } = await openSession()
  try {
    await start('turn-compact-legacy')

    peer.send({
      method: 'item/started',
      params: {
        threadId: 'thread',
        turnId: 'turn-compact-legacy',
        item: { id: 'c-2', type: 'contextCompaction' }
      }
    })
    peer.send({
      method: 'thread/compacted',
      params: { threadId: 'thread', turnId: 'turn-compact-legacy' }
    })
    complete('turn-compact-legacy')

    await vi.waitFor(() => {
      expect(events.some((event) => event.type === 'finished')).toBe(true)
    })
    expect(events.filter((event) => event.type === 'compaction-start' || event.type === 'compaction-complete')).toEqual(
      [{ type: 'compaction-start' }, { type: 'compaction-complete', compacted: true }]
    )
  } finally {
    peer.close()
  }
})
