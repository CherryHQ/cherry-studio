import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'

import { ClaudeControlState, type ClaudeControl } from '../src/control'

// A newly added SDK variant must receive an explicit owner before upgrading the dependency.
const systemMessages = {
  init: 'control: native session identity',
  compact_boundary: 'control: completed compaction and its native anchor',
  status: 'control: compaction outcome',
  api_retry: 'control: retry status',
  control_request_progress: 'native-only: request progress does not settle input',
  model_refusal_fallback: 'content: native projection owns retractions',
  model_refusal_no_fallback: 'native-only: result owns terminal failure',
  local_command_output: 'content: owner correlates local command completion',
  hook_started: 'native-only: hook diagnostics do not settle input',
  hook_progress: 'native-only: hook diagnostics do not settle input',
  hook_response: 'native-only: hook diagnostics do not settle input',
  plugin_install: 'control: failed installation diagnostic',
  task_notification: 'control: task outcome',
  task_started: 'control: task identity and activity',
  task_updated: 'control: task patch',
  task_progress: 'control: task progress',
  background_tasks_changed: 'control: background occupancy',
  thinking_tokens: 'control: reasoning estimate',
  session_state_changed: 'control: background release barrier',
  worker_shutting_down: 'native-only: process exit owns shutdown',
  commands_changed: 'control: supported commands',
  notification: 'native-only: advisory notification',
  files_persisted: 'native-only: persistence diagnostic',
  memory_recall: 'native-only: recall diagnostic',
  elicitation_complete: 'native-only: interaction callback owns elicitation',
  permission_denied: 'content: native projection owns denied tool state',
  mirror_error: 'native-only: mirror diagnostic',
  session_writes_lost: 'control: persistence diagnostic does not change the result',
  informational: 'control: warning diagnostic'
} satisfies Record<Extract<SDKMessage, { type: 'system' }>['subtype'], string>

const otherMessages = {
  assistant: 'content: projection and invocation owner',
  user: 'content: input membership and tool results',
  result: 'control: input outcome and completion',
  stream_event: 'content: projection and invocation owner',
  tool_progress: 'control: native retry status',
  auth_status: 'native-only: authentication diagnostic',
  tool_use_summary: 'native-only: summary does not replace tool results',
  rate_limit_event: 'native-only: retry and result own request outcome',
  prompt_suggestion: 'native-only: optional suggestion is not submitted input',
  conversation_reset: 'identity: owner replaces the native root'
} satisfies Record<Exclude<SDKMessage, { type: 'system' }>['type'], string>

it.each(
  [
    ...Object.entries(systemMessages).map(([subtype, route]) => ({ frame: { type: 'system', subtype }, route })),
    ...Object.entries(otherMessages).map(([type, route]) => ({ frame: { type }, route }))
  ].filter(({ route }) => route.startsWith('native-only:'))
)('does not settle a turn from $frame: $route', ({ frame }) => {
  const f = fixture()
  f.state.beginTurn()
  f.accept(frame)
  expect(f.state.isTurnActive).toBe(true)
  expect(f.events).toEqual([])
})

function fixture() {
  const events: ClaudeControl[] = []
  const state = new ClaudeControlState((event) => events.push(event))
  const accept = (value: object) =>
    state.accept({ session_id: 'native', uuid: crypto.randomUUID(), ...value } as SDKMessage)
  const result = (extra: object = {}) => ({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'ok',
    usage: { input_tokens: 3, output_tokens: 5, cache_creation_input_tokens: 7, cache_read_input_tokens: 11 },
    ...extra
  })
  const system = (subtype: string, fields: object = {}) => accept({ type: 'system', subtype, ...fields })
  const membership = (...tasks: object[]) => system('background_tasks_changed', { tasks })
  const start = (runId: string, callId: string, taskId = 'child') =>
    system('task_started', { ...agentTask(runId, taskId), tool_use_id: callId })
  const notify = (runId: string, taskId = 'child', toolUseId?: string) =>
    system('task_notification', { task_id: taskId, run_id: runId, status: 'completed', tool_use_id: toolUseId })
  const tool = (name: string, id: string) =>
    accept({ type: 'assistant', message: { content: [{ type: 'tool_use', name, id, input: {} }] } })
  const receipt = (id: string, value: object, structured = true, extraBlocks: object[] = []) =>
    accept({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: id, content: structured ? 'Launched' : JSON.stringify(value) },
          ...extraBlocks
        ]
      },
      ...(structured && { tool_use_result: value })
    })
  const wakeFailure = (origin: object = {}) =>
    result({
      origin: { kind: 'task-notification', ...origin },
      is_error: true,
      api_error_status: 400,
      terminal_reason: 'api_error',
      result: 'Wake rejected'
    })
  return { events, state, accept, result, system, membership, start, notify, tool, receipt, wakeFailure }
}

function agentTask(runId?: string, taskId = 'child') {
  return { task_id: taskId, run_id: runId, task_type: 'local_agent', description: 'work' }
}

const unknownResults = {
  type: 'background-results',
  result: { status: 'unknown', error: expect.objectContaining({ code: 'missing-result-origin' }) }
}
const releasedResults = { type: 'background-results', result: { status: 'confirmed', value: [] } }

describe('Claude background result attribution', () => {
  it.each([false, true])(
    'defers membership warnings while launch frames can still resolve them (parallel: %s)',
    (parallel) => {
      const f = fixture()
      f.state.beginTurn()
      f.tool('Agent', 'call1')
      if (parallel) f.tool('Agent', 'call2')
      f.membership(agentTask('r1'))
      expect(f.state.snapshot.backgroundResults.status).toBe('unknown')
      if (parallel) f.membership(agentTask('r1'), agentTask('r2', 'other'))
      f.start('r1', 'call1')
      if (parallel) {
        expect(f.state.snapshot.backgroundResults.status).toBe('unknown')
        f.start('r2', 'call2', 'other')
      }
      f.accept(f.result())
      expect(f.events).not.toContainEqual(unknownResults)
      expect(f.events).toContainEqual({
        type: 'background-results',
        result: { status: 'confirmed', value: parallel ? ['call1', 'call2'] : ['call1'] }
      })
    }
  )

  it.each(['result', 'notification', 'flush', 'departure'])('publishes unresolved attribution at %s', (boundary) => {
    const f = fixture()
    f.state.beginTurn()
    f.membership(agentTask('r1'))
    expect(f.events).not.toContainEqual(unknownResults)
    if (boundary === 'result') {
      f.accept(f.result())
      expect(f.events.slice(-3)).toEqual([
        unknownResults,
        { type: 'session', sessionId: 'native' },
        expect.objectContaining({ type: 'result', terminal: true })
      ])
    } else if (boundary === 'notification') f.notify('r1')
    else if (boundary === 'flush') f.state.flushPendingResults()
    else f.membership()
    expect(f.events).toContainEqual(unknownResults)
  })

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true]
  ])('rejects task-level receipts for a newer run (assigned: %s, structured: %s)', (assigned, structured) => {
    const f = fixture()
    f.tool('Agent', 'spawn')
    f.membership(agentTask('run-2'))
    if (assigned) f.start('run-2', 'continue')
    f.receipt('spawn', { status: 'async_launched', agentId: 'child' }, structured)
    expect(f.state.snapshot.backgroundResults).toEqual(
      assigned ? { status: 'confirmed', value: ['continue'] } : unknownResults.result
    )
  })

  it.each(['task_notification', 'task_progress'])(
    'backfills only the matching run from %s without a start frame',
    (subtype) => {
      const f = fixture()
      f.membership(agentTask('run-2'))
      f.system(subtype, { task_id: 'child', run_id: 'run-1', tool_use_id: 'spawn', status: 'completed' })
      expect(f.state.snapshot.backgroundResults).toEqual(unknownResults.result)
      f.system(subtype, { task_id: 'child', run_id: 'run-2', tool_use_id: 'continue', status: 'completed' })
      expect(f.events).toContainEqual({
        type: 'background-results',
        result: { status: 'confirmed', value: ['continue'] }
      })
    }
  )

  it('recovers a workflow run from its structured receipt', () => {
    const f = fixture()
    f.tool('Workflow', 'wf-call')
    f.membership({ ...agentTask('wf-run', 'wf'), task_type: 'local_workflow' })
    f.receipt('wf-call', { status: 'async_launched', taskType: 'local_workflow', taskId: 'wf', runId: 'wf-run' })
    expect(f.state.snapshot.backgroundResults).toEqual({ status: 'confirmed', value: ['wf-call'] })
  })

  it('only fills a missing legacy origin from one successful structured tool result', () => {
    const f = fixture()
    f.tool('Agent', 'spawn')
    f.tool('Agent', 'other')
    f.membership(agentTask())
    const receipt = { status: 'async_launched', agentId: 'child' }
    f.receipt('spawn', receipt, true, [{ type: 'tool_result', tool_use_id: 'other', is_error: true }])
    f.receipt('spawn', { status: 'async_launched', taskId: 'child' })
    expect(f.state.snapshot.backgroundResults).toEqual(unknownResults.result)
    f.receipt('spawn', receipt)
    f.receipt('other', receipt)
    expect(f.state.snapshot.backgroundResults).toEqual({ status: 'confirmed', value: ['spawn'] })
  })

  it.each([{ runId: 'r1' }, {}])('surfaces an early wake failure without inheriting parent metadata (%j)', (origin) => {
    const f = fixture()
    f.state.beginTurn()
    f.tool('Agent', 'spawn')
    f.system('thinking_tokens', { estimated_tokens: 4 })
    f.membership(agentTask('r1'))
    f.start('r1', 'spawn')
    f.accept(f.result())
    f.notify('r1')
    f.membership()
    f.accept({ type: 'assistant', message: { model: '<synthetic>', content: [] } })
    const beforeFailure = f.events.length
    f.accept(f.wakeFailure(origin))
    expect(f.events.slice(beforeFailure)).toEqual([
      { type: 'autonomous-turn-state', state: 'started', sourceToolCallIds: ['spawn'] },
      { type: 'session', sessionId: 'native' },
      expect.objectContaining({
        type: 'result',
        terminal: true,
        failure: expect.objectContaining({ statusCode: 400 }),
        messageUuid: undefined,
        reasoningTokens: undefined
      }),
      { type: 'autonomous-turn-state', state: 'finished' }
    ])
    const afterFailure = f.events.length
    f.accept(f.wakeFailure({ runId: 'r1' }))
    expect(f.events).toHaveLength(afterFailure)
    f.system('session_state_changed', { state: 'idle' })
    expect(f.state.snapshot.backgroundResults).toEqual(releasedResults.result)
    const afterIdle = f.events.length
    f.accept(f.wakeFailure({ runId: 'r1' }))
    expect(f.events).toHaveLength(afterIdle)
  })

  it('leaves ambiguous wake failures nonterminal and keeps both identified wakes available', () => {
    const f = fixture()
    f.state.beginTurn()
    f.tool('Agent', 'call1')
    f.system('thinking_tokens', { estimated_tokens: 4 })
    f.membership(agentTask('r1'), agentTask('r2', 'other'))
    f.start('r1', 'call1')
    f.start('r2', 'call2', 'other')
    const beforeReplay = f.events.length
    f.accept(f.wakeFailure({ runId: 'r1' }))
    expect(f.state.isTurnActive).toBe(true)
    expect(f.events).toHaveLength(beforeReplay)
    f.accept(f.result())
    f.notify('r1')
    f.notify('r2', 'other')
    const beforeFailure = f.events.length
    f.accept(f.wakeFailure({ subkind: 'scheduled-trigger' }))
    f.accept(f.wakeFailure({ runId: 'unknown' }))
    expect(f.events).toHaveLength(beforeFailure)
    f.accept(f.wakeFailure())
    expect(f.events.slice(beforeFailure)).toEqual([
      { type: 'session', sessionId: 'native' },
      expect.objectContaining({
        type: 'result',
        terminal: false,
        failure: expect.objectContaining({ statusCode: 400 }),
        messageUuid: undefined,
        reasoningTokens: undefined
      })
    ])
    f.accept(f.wakeFailure({ runId: 'r1' }))
    f.accept(f.wakeFailure({ runId: 'r2' }))
    expect(
      f.events
        .slice(beforeFailure)
        .filter((event) => event.type === 'autonomous-turn-state' && event.state === 'started')
    ).toEqual([
      { type: 'autonomous-turn-state', state: 'started', sourceToolCallIds: ['call1'] },
      { type: 'autonomous-turn-state', state: 'started', sourceToolCallIds: ['call2'] }
    ])
  })

  it.each(['parent', 'nested', 'later user'])(
    'releases background work at idle without a false blocker (%s)',
    (owner) => {
      const f = fixture()
      f.state.beginTurn()
      const outer = agentTask('r1')
      if (owner === 'nested') {
        f.membership(outer, { ...agentTask('r2', 'inner'), parent_task_id: outer.task_id })
        f.start('r2', 'inner-call', 'inner')
      } else f.membership(outer)
      f.start('r1', 'spawn')
      if (owner === 'parent') f.notify('r1')
      f.accept(f.result())
      if (owner === 'nested') {
        f.notify('r2', 'inner')
        f.membership(outer)
        f.notify('r1')
        f.accept({ type: 'user', origin: { kind: 'task-notification', runId: 'r1' }, message: { content: [] } })
        f.accept(f.result({ origin: { kind: 'task-notification', runId: 'r1' } }))
      } else if (owner === 'later user') {
        f.notify('r1')
        f.state.beginTurn()
        f.accept(f.result())
      }
      f.membership()
      f.system('session_state_changed', { state: 'idle' })
      expect(f.state.snapshot.backgroundResults).toEqual(releasedResults.result)
      expect(f.events.filter((event) => event.type === 'result' && event.failure)).toEqual([])
    }
  )

  it('fails the held reply before idle releases an unanswered background result', () => {
    const f = fixture()
    f.state.beginTurn()
    f.membership(agentTask('r1'))
    f.start('r1', 'spawn')
    f.accept(f.result())
    f.notify('r1')
    f.membership()
    const beforeIdle = f.events.length
    f.system('session_state_changed', { state: 'idle' })
    expect(f.events.slice(beforeIdle)).toEqual([
      { type: 'autonomous-turn-state', state: 'started', sourceToolCallIds: ['spawn'] },
      { type: 'session', sessionId: 'native' },
      expect.objectContaining({
        type: 'result',
        terminal: true,
        failure: expect.objectContaining({
          message: 'Claude Code ended idle without continuing after background task completion'
        })
      }),
      { type: 'autonomous-turn-state', state: 'finished' },
      releasedResults,
      { type: 'background-work-state', active: false }
    ])
    expect(f.events[beforeIdle + 2]).not.toHaveProperty('usage')
    expect(f.state.snapshot.backgroundWorkActive).toBe(false)
  })
})

describe('Claude native lifecycle', () => {
  // A replayed notification result must not finish the newly submitted user input.
  it('settles a task-notification result only when it belongs to an autonomous wake', () => {
    const f = fixture()
    f.state.beginTurn()
    f.accept(f.result({ origin: { kind: 'task-notification' } }))
    expect(f.state.isTurnActive).toBe(true)
    f.accept(f.result())
    f.accept({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'wake' }] } })
    expect(f.events).toContainEqual({
      type: 'autonomous-turn-state',
      state: 'started'
    })
    f.accept(f.result({ origin: { kind: 'task-notification' } }))
    expect(f.events.at(-1)).toEqual({ type: 'autonomous-turn-state', state: 'finished' })
    expect(f.state.isTurnActive).toBe(false)
  })

  // Empty membership can precede a wake; only authoritative idle releases the connection.
  it('keeps background work alive through foreground completion and releases at native idle', () => {
    const f = fixture()
    f.state.beginTurn()
    f.accept({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'child', run_id: 'run-1', task_type: 'local_agent', description: 'work' }]
    })
    expect(f.state.snapshot.backgroundResults.status).toBe('unknown')
    f.accept({
      type: 'system',
      subtype: 'task_started',
      task_id: 'child',
      run_id: 'run-1',
      tool_use_id: 'spawn',
      task_type: 'local_agent'
    })
    f.accept(f.result())
    f.accept({ type: 'system', subtype: 'background_tasks_changed', tasks: [] })
    expect(f.events.filter((event) => event.type === 'background-work-state')).toEqual([
      { type: 'background-work-state', active: true }
    ])
    expect(f.state.snapshot.backgroundResults).toEqual({ status: 'confirmed', value: ['spawn'] })
    f.accept({ type: 'system', subtype: 'task_notification', task_id: 'child', run_id: 'run-1', status: 'completed' })
    f.accept({ type: 'assistant', parent_tool_use_id: null, message: { content: [] } })
    expect(f.events).toContainEqual({ type: 'autonomous-turn-state', state: 'started', sourceToolCallIds: ['spawn'] })
    f.accept(f.result({ origin: { kind: 'task-notification', runId: 'run-1' } }))
    expect(f.state.snapshot.backgroundResults).toEqual({ status: 'confirmed', value: ['spawn'] })
    f.accept({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    expect(f.state.snapshot.backgroundResults).toEqual({ status: 'confirmed', value: [] })
    expect(f.events.at(-1)).toEqual({ type: 'background-work-state', active: false })
  })

  it('does not make an unrelated resident command or ambient agent hold a product result', () => {
    const f = fixture()
    f.state.beginTurn()
    f.accept({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: 'server-call', name: 'Bash', input: { run_in_background: true } }] }
    })
    f.accept({
      type: 'system',
      subtype: 'task_started',
      task_id: 'server',
      task_type: 'local_bash',
      tool_use_id: 'server-call'
    })
    f.accept({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [
        { task_id: 'server', task_type: 'local_bash', description: 'dev server' },
        { task_id: 'watcher', task_type: 'local_agent', ambient: true, description: 'watch' }
      ]
    })
    f.accept(f.result())
    expect(f.state.snapshot.backgroundWorkActive).toBe(true)
    expect(f.state.snapshot.backgroundResults).toEqual({ status: 'confirmed', value: [] })
  })

  it.each(['user', 'assistant'])(
    'attributes a background shell when its wake starts with %s without holding the running command',
    (first) => {
      const f = fixture()
      f.state.beginTurn()
      f.accept({
        type: 'assistant',
        parent_tool_use_id: null,
        message: { content: [{ type: 'tool_use', id: 'shell-call', name: 'Bash', input: { run_in_background: true } }] }
      })
      f.accept({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 'shell', run_id: 'shell-run', task_type: 'local_bash', description: 'work' }]
      })
      f.accept({
        type: 'system',
        subtype: 'task_started',
        task_id: 'shell',
        run_id: 'shell-run',
        task_type: 'local_bash',
        tool_use_id: 'shell-call'
      })
      f.accept(f.result())
      expect(f.state.snapshot.backgroundResults).toEqual({ status: 'confirmed', value: [] })
      f.accept({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'shell',
        run_id: 'shell-run',
        tool_use_id: 'shell-call',
        status: 'completed'
      })
      f.accept({ type: 'system', subtype: 'background_tasks_changed', tasks: [] })
      f.accept({ type: first, origin: { kind: 'task-notification', runId: 'shell-run' }, message: { content: [] } })
      expect(f.events).toContainEqual({
        type: 'autonomous-turn-state',
        state: 'started',
        sourceToolCallIds: ['shell-call']
      })
      f.accept(f.result({ origin: { kind: 'task-notification', runId: 'shell-run' } }))
      f.accept({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
      expect(f.state.snapshot.backgroundResults).toEqual({ status: 'confirmed', value: [] })
    }
  )

  it('keeps a continued run pending when a late notification belongs to the original run', () => {
    const f = fixture()
    f.accept({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'child', run_id: 'run-2', task_type: 'local_agent', description: 'continued work' }]
    })
    f.accept({
      type: 'system',
      subtype: 'task_started',
      task_id: 'child',
      run_id: 'run-2',
      tool_use_id: 'continue',
      task_type: 'local_agent'
    })
    f.accept({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'child',
      run_id: 'run-1',
      tool_use_id: 'spawn',
      status: 'stopped'
    })
    f.accept({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    expect(f.state.snapshot.backgroundResults).toEqual({ status: 'confirmed', value: ['continue'] })
  })

  it('keeps task navigation when a launch receipt arrives after membership', () => {
    const f = fixture()
    f.state.beginTurn()
    f.accept({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: 'spawn', name: 'Agent', input: {} }] }
    })
    f.accept({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'child', task_type: 'subagent', description: 'work' }]
    })
    f.accept({
      type: 'user',
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'spawn',
            content: JSON.stringify({ status: 'async_launched', agentId: 'child' })
          }
        ]
      }
    })
    expect(f.events.at(-1)).toEqual({
      type: 'background-tasks',
      tasks: [{ task_id: 'child', task_type: 'subagent', description: 'work', toolCallId: 'spawn' }]
    })
  })

  it('does not treat child content as a root wake and keeps task status independent of a parent turn', () => {
    const f = fixture()
    f.accept({ type: 'assistant', parent_tool_use_id: 'spawn', message: { content: [] } })
    expect(f.state.isTurnActive).toBe(false)
    f.accept({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'child',
      tool_use_id: 'spawn',
      status: 'stopped',
      summary: 'partial'
    })
    expect(f.events).toContainEqual({
      type: 'background-task-event',
      data: {
        message: expect.objectContaining({ task_id: 'child', tool_use_id: 'spawn', status: 'stopped' }),
        status: 'stopped'
      }
    })
  })

  it.each([
    ['pending', 'pending'],
    ['running', 'in_progress'],
    ['paused', 'in_progress'],
    ['completed', 'completed'],
    ['failed', 'error'],
    ['killed', 'error'],
    [undefined, undefined]
  ])('interprets task patch status %s without settling the parent turn', (status, expected) => {
    const f = fixture()
    f.state.beginTurn()
    f.accept({ type: 'system', subtype: 'task_updated', task_id: 'child', patch: { status } })
    expect(f.events.at(-1)).toMatchObject({ type: 'background-task-event', data: { status: expected } })
    expect(f.state.isTurnActive).toBe(true)
  })

  it('settles successful and failed compaction without requiring a boundary message', () => {
    const f = fixture()
    f.accept({ type: 'system', subtype: 'status', status: 'compacting' })
    f.accept({ type: 'system', subtype: 'status', status: null, compact_result: 'success' })
    f.accept({ type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'capacity' })
    expect(f.events).toEqual([
      { type: 'compaction-start' },
      { type: 'compaction-complete' },
      { type: 'compaction-error', error: 'capacity' }
    ])
  })

  it('reports the effective mode and late storage failures without losing the reply or exposing settings', () => {
    const f = fixture()
    f.state.beginTurn()
    f.accept({
      type: 'system',
      subtype: 'init',
      permissionMode: 'default',
      mcp_servers: [],
      plugin_errors: [{ type: 'missing', path: 'private' }]
    })
    f.accept({
      type: 'system',
      subtype: 'informational',
      tag: 'settings_not_in_effect',
      level: 'warning',
      content: 'private'
    })
    expect(f.state.isTurnActive).toBe(true)
    f.accept(f.result())
    f.accept({ type: 'system', subtype: 'session_writes_lost', lost: ['transcript'], error_code: 'ENOSPC' })
    expect(f.events[0]).toMatchObject({ type: 'session', permissionMode: 'default' })
    expect(f.events.filter((e) => e.type === 'result')).toMatchObject([{ terminal: true, failure: undefined }])
    expect(f.events.filter((e) => e.type === 'diagnostic')).toMatchObject([
      { detail: [{ type: 'missing', managed: false }] },
      { detail: { tag: 'settings_not_in_effect' } },
      { detail: { code: 'ENOSPC', lost: ['transcript'] } }
    ])
    expect(JSON.stringify(f.events)).not.toContain('private')
  })

  it('does not rebind a failed startup or forward private config paths', () => {
    const f = fixture()
    f.accept(
      f.result({
        subtype: 'error_during_execution',
        startup_failure_reason: 'config_file_invalid',
        errors: ['bad /private/settings.json'],
        invalid_config_file: { path: '/private/settings.json', backup_searched: true, backup_path: '/private/backup' }
      })
    )
    expect(f.events).toMatchObject([
      {
        type: 'result',
        failure: { startupReason: 'config_file_invalid', message: expect.stringContaining('available') }
      }
    ])
    expect(JSON.stringify(f.events)).not.toContain('/private')
  })

  it('distinguishes an unchecked action from reply text and from a provider error', () => {
    const f = fixture()
    const denial = { auto_mode_unchecked: 'no_verdict', tool_input: { command: 'private' } }
    f.accept(f.result({ is_error: true, result: 'normal reply', permission_denials: [denial] }))
    expect(f.events.at(-1)).toMatchObject({
      failure: { unchecked: 'no_verdict', message: expect.stringContaining('no_verdict') }
    })
    expect(JSON.stringify(f.events)).not.toMatch(/normal reply|private/)
    f.accept(f.result({ is_error: true, api_error_status: 429, result: 'rate limited', permission_denials: [denial] }))
    expect(f.events.at(-1)).toMatchObject({ failure: { message: 'rate limited', statusCode: 429 } })
    f.accept(
      f.result({
        subtype: 'error_during_execution',
        startup_failure_reason: 'resume_target_not_found',
        errors: ['not found']
      })
    )
    expect(f.events.at(-1)).toMatchObject({ failure: { startupReason: 'resume_target_not_found' } })
  })

  // Losing typed status here would turn upstream HTTP errors into generic process exits.
  it.each([400, 401, 429, 503])('preserves HTTP %i and usage when a native result fails', (status) => {
    const f = fixture()
    f.state.beginTurn()
    f.accept(f.result({ is_error: true, api_error_status: status, terminal_reason: 'api_error', result: 'failed' }))
    expect(f.events.at(-1)).toMatchObject({
      type: 'result',
      terminal: true,
      failure: { statusCode: status, terminalReason: 'api_error', message: 'failed' },
      usage: { input_tokens: 3, output_tokens: 5, cache_creation_input_tokens: 7, cache_read_input_tokens: 11 }
    })
    expect(f.state.isTurnActive).toBe(false)
  })

  it('resets the thinking estimate across turns and never emits native body chunks', () => {
    const f = fixture()
    f.state.beginTurn()
    f.accept({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 4 })
    f.accept(f.result())
    expect(f.events.at(-1)).toMatchObject({
      type: 'result',
      reasoningTokens: 4
    })
    f.state.beginTurn()
    f.accept(f.result())
    expect(f.events.at(-1)).not.toMatchObject({
      type: 'result',
      reasoningTokens: 4
    })
    expect(f.events.at(-1)).toMatchObject({ type: 'result', reasoningTokens: undefined })
  })

  it('preserves known skills and submitAsMessage annotations across commands_changed pushes', () => {
    const events: ClaudeControl[] = []
    const skills = new Set<string>(['my-skill'])
    const state = new ClaudeControlState(
      (event) => events.push(event),
      () => skills
    )
    state.accept({
      session_id: 'native',
      uuid: crypto.randomUUID(),
      type: 'system',
      subtype: 'commands_changed',
      commands: [
        { name: 'clear', description: 'Clear', argumentHint: '', builtin: true },
        { name: 'review', description: 'Review PR', argumentHint: '', builtin: true },
        { name: 'my-skill', description: 'Skill', argumentHint: '', builtin: false },
        { name: 'custom-prompt', description: 'Prompt', argumentHint: '', builtin: false }
      ]
    })
    expect(events).toEqual([
      {
        type: 'supported-commands',
        commands: [
          { name: 'clear', description: 'Clear', argumentHint: '', builtin: true, requiresIdle: true },
          { name: 'review', description: 'Review PR', argumentHint: '', builtin: true, submitAsMessage: true },
          { name: 'my-skill', description: 'Skill', argumentHint: '', builtin: false, skill: true },
          { name: 'custom-prompt', description: 'Prompt', argumentHint: '', builtin: false, submitAsMessage: true }
        ]
      }
    ])
  })

  it('preserves requiresIdle only on builtin idle-required commands pushed via commands_changed', () => {
    const f = fixture()
    f.system('commands_changed', {
      commands: [
        { name: 'clear', description: 'Shadowed skill', argumentHint: '', builtin: false },
        { name: 'clear', description: 'Start a new conversation with empty context', argumentHint: '', builtin: true },
        { name: 'compact', description: 'Compact conversation', argumentHint: '', builtin: true },
        { name: 'deploy', description: 'Deploy project', argumentHint: '' }
      ]
    })
    expect(f.events).toEqual([
      {
        type: 'supported-commands',
        commands: [
          {
            name: 'clear',
            description: 'Start a new conversation with empty context',
            argumentHint: '',
            builtin: true,
            requiresIdle: true
          },
          { name: 'compact', description: 'Compact conversation', argumentHint: '', builtin: true },
          { name: 'deploy', description: 'Deploy project', argumentHint: '' }
        ]
      }
    ])
    expect(
      (f.events[0] as Extract<ClaudeControl, { type: 'supported-commands' }>).commands.find(
        (command) => command.name === 'compact'
      )?.requiresIdle
    ).toBeUndefined()

    f.events.length = 0
    f.system('commands_changed', {
      commands: [
        { name: 'clear', description: 'Project skill clear', argumentHint: '', builtin: false },
        { name: 'review', description: 'Review changes', argumentHint: '' }
      ]
    })
    expect(f.events).toEqual([
      {
        type: 'supported-commands',
        commands: [
          { name: 'clear', description: 'Project skill clear', argumentHint: '', builtin: false },
          { name: 'review', description: 'Review changes', argumentHint: '' }
        ]
      }
    ])
    expect(
      (f.events[0] as Extract<ClaudeControl, { type: 'supported-commands' }>).commands.find(
        (command) => command.name === 'clear'
      )?.requiresIdle
    ).toBeUndefined()

    f.events.length = 0
    f.system('commands_changed', {
      commands: [{ name: 'clear', description: 'User command clear', argumentHint: '' }]
    })
    expect(f.events).toEqual([
      {
        type: 'supported-commands',
        commands: [{ name: 'clear', description: 'User command clear', argumentHint: '' }]
      }
    ])
    expect(
      (f.events[0] as Extract<ClaudeControl, { type: 'supported-commands' }>).commands[0]?.requiresIdle
    ).toBeUndefined()
  })

  it('keeps an autonomous turn open across coalesced empty task-notification results until the shared reply finishes', () => {
    const f = fixture()
    f.state.beginTurn(['prompt-1'])
    f.tool('Agent', 'call-1')
    f.tool('Agent', 'call-2')
    f.membership(agentTask('r1', 'child-1'), agentTask('r2', 'child-2'))
    f.start('r1', 'call-1', 'child-1')
    f.start('r2', 'call-2', 'child-2')
    f.accept(f.result({ user_message_uuid: 'prompt-1', num_turns: 1 }))
    f.notify('r1', 'child-1', 'call-1')
    f.notify('r2', 'child-2', 'call-2')
    f.membership()

    f.accept({ type: 'user', origin: { kind: 'task-notification', runId: 'r1' }, message: { content: [] } })
    const afterStart = f.events.length
    expect(
      f.accept(
        f.result({ origin: { kind: 'task-notification', runId: 'r1' }, num_turns: 0, result: '', duration_ms: 12 })
      )
    ).toBe(false)
    expect(f.state.isTurnActive).toBe(true)
    expect(f.events.slice(afterStart)).toEqual([
      expect.objectContaining({
        type: 'diagnostic',
        detail: expect.objectContaining({ runId: 'r1', numTurns: 0, durationMs: 12 })
      })
    ])

    f.accept({ type: 'user', origin: { kind: 'task-notification', runId: 'r2' }, message: { content: [] } })
    f.accept({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'Both finished' }] }
    })
    expect(
      f.accept(
        f.result({
          origin: { kind: 'task-notification', runId: 'r2' },
          num_turns: 1,
          result: 'Both finished'
        })
      )
    ).toBe(true)
    expect(f.state.isTurnActive).toBe(false)
    expect(f.events.filter((event) => event.type === 'autonomous-turn-state')).toEqual([
      { type: 'autonomous-turn-state', state: 'started', sourceToolCallIds: ['call-1'] },
      { type: 'autonomous-turn-state', state: 'finished' }
    ])

    f.system('session_state_changed', { state: 'idle' })
    expect(f.state.snapshot.backgroundResults).toEqual(releasedResults.result)
    expect(f.events.filter((event) => event.type === 'result' && event.failure)).toEqual([])
  })

  it('ignores a result belonging to a different foreground input and keeps the active turn open', () => {
    const f = fixture()
    f.state.startForegroundInput('input-2')
    expect(f.accept(f.result({ user_message_uuid: 'input-1', num_turns: 0, result: '', duration_ms: 18 }))).toBe(false)
    expect(f.state.isTurnActive).toBe(true)
    expect(f.events).toEqual([
      expect.objectContaining({
        type: 'diagnostic',
        detail: expect.objectContaining({
          userMessageUuids: ['input-1'],
          activeInputUuids: ['input-2']
        })
      })
    ])
    expect(f.accept(f.result({ user_message_uuids: ['input-2'], num_turns: 1, result: 'done' }))).toBe(true)
    expect(f.state.isTurnActive).toBe(false)
    expect(f.events.at(-1)).toMatchObject({ type: 'result', terminal: true })
  })

  it('ignores an unattributed zero-output result during an active foreground turn while allowing local commands, streamed replies, and startup failures', () => {
    const f = fixture()
    f.state.startForegroundInput('input-1')
    expect(f.accept(f.result({ num_turns: 0, result: '', duration_ms: 21 }))).toBe(false)
    expect(f.state.isTurnActive).toBe(true)
    expect(f.events).toEqual([
      expect.objectContaining({
        type: 'diagnostic',
        detail: expect.objectContaining({ numTurns: 0, durationMs: 21 })
      })
    ])

    // Once top-level assistant output has been observed, even a legacy result without UUID settles the turn.
    f.accept({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Answer' }] } })
    expect(f.accept(f.result({ num_turns: 0, result: '' }))).toBe(true)
    expect(f.state.isTurnActive).toBe(false)

    // Local commands without UUID still settle cleanly.
    f.state.startForegroundInput('cmd-1')
    expect(f.accept(f.result({ num_turns: 0, result: '', local_command: 'clear' }))).toBe(true)
    expect(f.state.isTurnActive).toBe(false)

    // Session-level startup failures always settle regardless of input UUID mismatch.
    f.state.startForegroundInput('input-2')
    expect(
      f.accept(
        f.result({
          subtype: 'error_during_execution',
          startup_failure_reason: 'resume_target_not_found',
          errors: ['not found'],
          user_message_uuid: 'other'
        })
      )
    ).toBe(true)
    expect(f.state.isTurnActive).toBe(false)
  })
})

describe('Claude refusal stop reason forwarding', () => {
  it('preserves stop_reason refusal on ClaudeResultFailure', () => {
    const f = fixture()
    f.state.beginTurn()
    f.accept(
      f.result({
        is_error: true,
        stop_reason: 'refusal',
        result: "API Error: cherryin:google/gemini-3.6-flash[1m] can't help with this. Start a new session to continue."
      })
    )
    const event = f.events.find((entry) => entry.type === 'result')
    expect(event).toMatchObject({
      type: 'result',
      stopReason: 'refusal',
      failure: {
        stopReason: 'refusal'
      }
    })
  })
})
