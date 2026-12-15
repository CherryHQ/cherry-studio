import { describe, expect, it } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { projectMessagePartForRenderer } from '../messageOutputProjection'
import {
  createTaskPlanProjector,
  hasTaskPlanToolPart,
  SYNTHETIC_TASK_PLAN_DATA_ID,
  synthesizeLegacyHistoryTaskPlans
} from '../taskPlanProjection'

const toolPart = (
  toolCallId: string,
  toolName: string,
  parentToolCallId?: string,
  state = 'output-available',
  input?: unknown,
  output?: unknown
): CherryMessagePart =>
  ({
    type: 'dynamic-tool',
    toolCallId,
    toolName,
    state,
    input,
    output,
    callProviderMetadata: {
      'claude-code': {
        parentToolCallId: parentToolCallId ?? null
      }
    }
  }) as unknown as CherryMessagePart

const dshToolPart = (
  toolCallId: string,
  toolName: string,
  state: string,
  input?: { todos?: Array<{ id?: string; content: string; status: string; activeForm?: string; priority?: string }> }
): CherryMessagePart =>
  ({
    type: 'dynamic-tool',
    toolCallId,
    toolName,
    state,
    input,
    callProviderMetadata: {
      cherry: {
        transport: 'dsh-agent',
        tool: { type: 'builtin', name: toolName },
        canonicalTool: {
          kind: 'todo_write',
          rawName: toolName,
          todos: input?.todos ?? []
        }
      }
    }
  }) as unknown as CherryMessagePart

describe('main taskPlanProjection', () => {
  it('scans tool parts without tripping on subagent-parented tools or non-task tools', () => {
    expect(hasTaskPlanToolPart([{ type: 'text', text: 'Hello', state: 'done' }])).toEqual({
      hasAny: false,
      hasIncrementalLedger: false
    })
    expect(
      hasTaskPlanToolPart([toolPart('child-todo', 'TodoWrite', 'parent-call', 'output-available', { todos: [] })])
    ).toEqual({
      hasAny: false,
      hasIncrementalLedger: false
    })
    expect(hasTaskPlanToolPart([dshToolPart('todo-1', 'todo_write', 'output-available', { todos: [] })])).toEqual({
      hasAny: true,
      hasIncrementalLedger: false
    })
    expect(
      hasTaskPlanToolPart([toolPart('c-1', 'TaskCreate', undefined, 'output-available', { subject: 'A' })])
    ).toEqual({
      hasAny: true,
      hasIncrementalLedger: true
    })
  })

  it('prefers canonicalTool.todos across harness input schemas and enforces live input-available empty guard', () => {
    const projector = createTaskPlanProjector()
    const antigravityLive: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'ag-1',
      toolName: 'task_boundary',
      state: 'input-available',
      input: { steps: [{ title: 'Inspect runtime', status: 'in_progress' }] },
      callProviderMetadata: {
        cherry: {
          transport: 'acp',
          canonicalTool: {
            kind: 'todo_write',
            rawName: 'task_boundary',
            todos: [
              { content: 'Inspect runtime', status: 'in_progress', activeForm: 'Inspecting runtime' },
              { content: 'Verify UI', status: 'pending' }
            ]
          }
        }
      }
    } as unknown as CherryMessagePart
    const hermesEmptyLive = {
      ...dshToolPart('h-empty', 'todo', 'input-available', { todos: [] }),
      toolName: 'todo',
      input: { items: [] }
    } as unknown as CherryMessagePart
    const failedTodo = dshToolPart('fail-1', 'todo_write', 'output-error', {
      todos: [{ content: 'Broken todo', status: 'in_progress' }]
    })

    const live = projector.applyMessage('m1', [antigravityLive, hermesEmptyLive, failedTodo])
    expect(live).toEqual({
      writer: 'tool',
      entries: [
        {
          id: 'todo:0:Inspect runtime',
          content: 'Inspect runtime',
          status: 'in_progress',
          activeForm: 'Inspecting runtime'
        },
        {
          id: 'todo:1:Verify UI',
          content: 'Verify UI',
          status: 'pending'
        }
      ]
    })

    const settledEmpty = dshToolPart('clear-1', 'todo_write', 'output-available', { todos: [] })
    expect(projector.applyMessage('m2', [settledEmpty])).toEqual({
      writer: 'tool',
      entries: []
    })
  })

  it('handles TaskCreate, TaskUpdate, TaskList scoping, deletions, and multi-message plan transitions', () => {
    const projector1 = createTaskPlanProjector()
    const scoped = projector1.applyMessage('m2', [
      toolPart(
        'create-current',
        'TaskCreate',
        undefined,
        'output-available',
        { subject: 'Start current task', activeForm: 'Starting current task' },
        'Task #11 created successfully: Start current task'
      ),
      toolPart(
        'list-all',
        'TaskList',
        undefined,
        'output-available',
        {},
        {
          tasks: [
            { id: '1', subject: 'Unloaded old task', status: 'completed' },
            { id: '11', subject: 'Start current task', status: 'in_progress' }
          ]
        }
      )
    ])
    expect(scoped.entries).toEqual([{ id: '11', content: 'Start current task', status: 'in_progress' }])

    const projector2 = createTaskPlanProjector()
    expect(
      projector2.applyMessage('m1', [
        toolPart('c1', 'TaskCreate', undefined, 'input-available', { subject: 'Old task' }),
        toolPart('u1', 'TaskUpdate', undefined, 'output-available', { taskId: '1', status: 'completed' })
      ]).entries
    ).toEqual([{ id: '1', content: 'Old task', status: 'completed' }])
    expect(
      projector2.applyMessage('m2', [
        toolPart(
          'c2',
          'TaskCreate',
          undefined,
          'output-available',
          { subject: 'New task' },
          'Task #11 created successfully: New task'
        ),
        toolPart('del-fail', 'TaskUpdate', undefined, 'output-error', { taskId: '11', status: 'deleted' })
      ]).entries
    ).toEqual([{ id: '11', content: 'New task', status: 'pending' }])
    expect(
      projector2.applyMessage('m2', [
        toolPart(
          'c2',
          'TaskCreate',
          undefined,
          'output-available',
          { subject: 'New task' },
          'Task #11 created successfully: New task'
        ),
        toolPart(
          'del-ok',
          'TaskUpdate',
          undefined,
          'output-available',
          { taskId: '11', status: 'deleted' },
          'Updated task #11 deleted'
        )
      ]).entries
    ).toEqual([])

    const projector3 = createTaskPlanProjector()
    expect(
      projector3.applyMessage('m1', [
        toolPart('todos', 'TodoWrite', undefined, 'output-available', {
          todos: [{ content: 'Existing todo', status: 'in_progress' }]
        }),
        toolPart('list-pending', 'TaskList', undefined, 'input-available', {}, { tasks: [] }),
        toolPart('list-empty-obj', 'TaskList', undefined, 'output-available', {}, {})
      ]).entries
    ).toEqual([{ id: 'todo:0:Existing todo', content: 'Existing todo', status: 'in_progress' }])
  })

  it('keeps subagent plans isolated and respects most-recent-writer against native data-agent-plan', () => {
    const projector = createTaskPlanProjector()
    const mainTodo = toolPart('todo-main', 'TodoWrite', undefined, 'output-available', {
      todos: [{ content: 'Main work', status: 'in_progress' }]
    })
    const childTodo = toolPart('todo-child', 'TodoWrite', 'spawn-1', 'output-available', {
      todos: [{ content: 'Child work', status: 'in_progress' }]
    })
    const childTask = toolPart('task-child', 'TaskCreate', 'spawn-1', 'output-available', { subject: 'Child ledger' })
    expect(projector.applyMessage('m1', [mainTodo, childTodo, childTask]).entries).toEqual([
      { id: 'todo:0:Main work', content: 'Main work', status: 'in_progress' }
    ])

    const nativePlan: CherryMessagePart = {
      type: 'data-agent-plan',
      id: 'acp-plan-1',
      data: { entries: [{ content: 'Native ACP step', priority: 'high', status: 'in_progress' }] }
    }
    expect(projector.applyMessage('m2', [nativePlan])).toEqual({ writer: 'native' })
    expect(
      projector.applyMessage('m3', [{ type: 'data-agent-plan', id: 'acp-plan-1', data: { removed: true } }, mainTodo])
    ).toEqual({
      writer: 'tool',
      entries: [{ id: 'todo:0:Main work', content: 'Main work', status: 'in_progress' }]
    })
  })

  it('synthesizes legacy task plans in caller order even when timestamps and IDs disagree', () => {
    const mCreate = {
      id: 'm-z-create',
      role: 'assistant',
      createdAt: 200,
      parts: [
        toolPart(
          'c1',
          'TaskCreate',
          undefined,
          'output-available',
          { subject: 'Restore full task title' },
          { task: { id: '24' } }
        )
      ],
      partIds: ['p1'],
      partPositions: [1]
    }
    const mComplete = {
      id: 'm-a-complete',
      role: 'assistant',
      createdAt: 100,
      parts: [
        toolPart(
          'u1',
          'TaskUpdate',
          undefined,
          'output-available',
          { taskId: '24', status: 'completed' },
          { success: true }
        )
      ],
      partIds: ['p2'],
      partPositions: [2]
    }

    const items = [mCreate, mComplete]
    synthesizeLegacyHistoryTaskPlans(items)

    expect(items.map((item) => item.id)).toEqual(['m-z-create', 'm-a-complete'])
    expect(mCreate.parts.at(-1)).toEqual({
      type: 'data-agent-plan',
      id: SYNTHETIC_TASK_PLAN_DATA_ID,
      data: { entries: [{ id: '24', content: 'Restore full task title', status: 'pending' }] }
    })
    expect(mCreate.partIds).toEqual(['p1', 'task-plan:m-z-create'])
    expect(mCreate.partPositions).toEqual([1, null])
    expect(mComplete.parts.at(-1)).toEqual({
      type: 'data-agent-plan',
      id: SYNTHETIC_TASK_PLAN_DATA_ID,
      data: { entries: [{ id: '24', content: 'Restore full task title', status: 'completed' }] }
    })
    expect(mComplete.partIds).toEqual(['p2', 'task-plan:m-a-complete'])
    expect(mComplete.partPositions).toEqual([2, null])
  })

  it('replays task creation alongside a persisted plan without duplicating the plan', () => {
    const persisted = {
      id: 'm1',
      role: 'assistant',
      parts: [
        toolPart(
          'c2',
          'TaskCreate',
          undefined,
          'output-available',
          { subject: 'Persisted step' },
          { task: { id: '25' } }
        ),
        {
          type: 'data-agent-plan',
          id: SYNTHETIC_TASK_PLAN_DATA_ID,
          data: { entries: [{ id: '25', content: 'Persisted step', status: 'pending' }] }
        }
      ] satisfies CherryMessagePart[]
    }
    const update = {
      id: 'm2',
      role: 'assistant',
      parts: [
        toolPart(
          'u2',
          'TaskUpdate',
          undefined,
          'output-available',
          { taskId: '25', status: 'completed' },
          { success: true }
        )
      ]
    }

    synthesizeLegacyHistoryTaskPlans([persisted, update])

    expect(persisted.parts.filter((part) => part.type === 'data-agent-plan')).toHaveLength(1)
    expect(update.parts.at(-1)).toEqual({
      type: 'data-agent-plan',
      id: SYNTHETIC_TASK_PLAN_DATA_ID,
      data: { entries: [{ id: '25', content: 'Persisted step', status: 'completed' }] }
    })
  })

  it('does not let empty canonical todos with non-empty raw input clobber a native ACP plan, while genuine empty clears work', () => {
    const projector = createTaskPlanProjector()

    const turnWithNativePlanAndMalformedTodo = projector.applyMessage('a1', [
      {
        type: 'data-agent-plan',
        id: 'acp-plan-1',
        data: { entries: [{ content: 'Step 1', status: 'in_progress' }] }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'todo-bad',
        toolName: 'Tool',
        state: 'output-available',
        input: { todos: [{ title: 'Step 1', status: 'done' }] },
        output: 'updated',
        callProviderMetadata: {
          cherry: {
            canonicalTool: { kind: 'todo_write', rawName: 'SetTodoList', todos: [] }
          }
        }
      } as unknown as CherryMessagePart
    ])

    expect(turnWithNativePlanAndMalformedTodo).toEqual({ writer: 'native' })

    const followupMalformedTodo = projector.applyMessage('a1b', [
      {
        type: 'dynamic-tool',
        toolCallId: 'todo-bad-2',
        toolName: 'Tool',
        state: 'output-available',
        input: { todos: [{ title: 'Step 1', status: 'done' }] },
        output: 'updated',
        callProviderMetadata: {
          cherry: {
            canonicalTool: { kind: 'todo_write', rawName: 'SetTodoList', todos: [] }
          }
        }
      } as unknown as CherryMessagePart
    ])

    expect(followupMalformedTodo).toEqual({ writer: 'none' })

    const explicitClear = projector.applyMessage('a2', [
      dshToolPart('todo-clear', 'todo_write', 'output-available', { todos: [] })
    ])
    expect(explicitClear).toEqual({ writer: 'tool', entries: [] })
  })
})

describe('plan write eligibility', () => {
  const todos = { todos: [{ content: 'Step 1', status: 'pending' }] }
  const todo = toolPart('todo', 'TodoWrite', undefined, 'output-available', todos, 'ok')
  const create = toolPart(
    'create',
    'TaskCreate',
    undefined,
    'output-available',
    { subject: 'Step 1' },
    { task: { id: '1' } }
  )
  const native: CherryMessagePart = {
    type: 'data-agent-plan',
    id: 'native',
    data: { entries: [{ content: 'Step 1', status: 'pending' }] }
  }
  const update = { taskId: '1', status: 'completed' }
  const deletion = { taskId: '1', status: 'deleted' }
  const stringFailure = toolPart(
    'string',
    'TodoWrite',
    undefined,
    'output-available',
    {
      todos: [{ content: 'Wrong', status: 'pending' }]
    },
    { isError: true, content: 'Cannot save' }
  )
  const rejected = [
    stringFailure,
    toolPart('empty', 'TodoWrite', undefined, 'output-available', { todos: [] }, { isError: true }),
    {
      ...dshToolPart('builtin', 'todo_write', 'output-available', todos),
      output: { content: { isError: true } }
    } as CherryMessagePart,
    toolPart('failed-create', 'TaskCreate', undefined, 'output-error', { subject: 'Wrong' }),
    toolPart('failed-update', 'TaskUpdate', undefined, 'output-error', update),
    toolPart('failed-delete', 'TaskUpdate', undefined, 'output-error', deletion),
    toolPart('unconfirmed', 'TaskUpdate', undefined, 'output-available', deletion, {}),
    toolPart('pending-delete', 'TaskUpdate', undefined, 'input-available', deletion),
    toolPart('unsuccessful', 'TaskUpdate', undefined, 'output-available', update, {
      success: false,
      error: 'Task unavailable'
    }),
    toolPart('content-error', 'TaskUpdate', undefined, 'output-available', update, {
      success: false,
      content: 'Task unavailable'
    }),
    toolPart('wrapped', 'TaskUpdate', undefined, 'output-available', update, { content: { success: false } }),
    toolPart('list', 'TaskList', undefined, 'output-available', {}, { isError: true, tasks: [] }),
    {
      ...toolPart('canonical', 'TaskUpdate', undefined, 'output-available', update, {}),
      callProviderMetadata: { cherry: { canonicalTool: { kind: 'task_control', action: 'update', status: 'failed' } } }
    } as CherryMessagePart,
    ...['output-denied', 'approval-requested', 'approval-responded', 'input-streaming', 'cancelled'].map((state) =>
      toolPart(state, 'TaskCreate', undefined, state, { subject: 'Wrong' })
    )
  ]
  it.each(rejected.map((part) => ({ id: 'toolCallId' in part ? part.toolCallId : '', part })))(
    'ignores $id with and without an existing plan',
    ({ part }) => {
      for (const prior of [[], [todo], [create], [native]]) {
        const projector = createTaskPlanProjector()
        const expected = projector.applyMessage('first', prior)
        expect(createTaskPlanProjector().applyMessage('first', [...prior, part])).toEqual(expected)
        expect(projector.applyMessage('second', [part])).toEqual({ writer: 'none' })
      }
    }
  )
  it('applies a successful task failure status and confirmed deletion', () => {
    const projector = createTaskPlanProjector()
    projector.applyMessage('first', [create])
    expect(
      projector.applyMessage('second', [
        toolPart(
          'update',
          'TaskUpdate',
          undefined,
          'output-available',
          { taskId: '1', status: 'failed' },
          { success: true }
        )
      ]).entries
    ).toEqual([{ id: '1', content: 'Step 1', status: 'error' }])
    expect(
      projector.applyMessage('third', [
        toolPart('delete', 'TaskUpdate', undefined, 'output-available', deletion, { success: true })
      ])
    ).toEqual({ writer: 'tool', entries: [] })
  })
  it('keeps the prior task through inline and deferred failures in history', () => {
    const failed = projectMessagePartForRenderer(
      toolPart(
        'large',
        'TaskUpdate',
        undefined,
        'output-available',
        { ...update, subject: 'Wrong' },
        { success: false, error: 'x'.repeat(33 * 1024) }
      ),
      'agent-session:test',
      'c'
    )
    const history = [
      { role: 'assistant', id: 'a', parts: [create] },
      { role: 'assistant', id: 'b', parts: [stringFailure] },
      { role: 'assistant', id: 'c', parts: [failed] },
      {
        role: 'assistant',
        id: 'd',
        parts: [
          toolPart(
            'next',
            'TaskUpdate',
            undefined,
            'output-available',
            { taskId: '1', status: 'in_progress' },
            { success: true }
          )
        ]
      }
    ]
    synthesizeLegacyHistoryTaskPlans(history)
    expect(history[0].parts.at(-1)).toMatchObject({
      type: 'data-agent-plan',
      data: { entries: [{ content: 'Step 1' }] }
    })
    expect(history[1].parts).toHaveLength(1)
    expect(history[2].parts).toHaveLength(1)
    expect(history[3].parts.at(-1)).toMatchObject({
      type: 'data-agent-plan',
      data: { entries: [{ content: 'Step 1', status: 'in_progress' }] }
    })
  })
})

describe('deferred TaskList replay', () => {
  const ref = { topicId: 'session', messageId: 'reply', partId: 'part', toolCallId: 'list' }
  const list = toolPart('list', 'TaskList', undefined, 'output-available', {}, { $deferredToolResult: ref })
  const todo = (state: string, content: string) =>
    toolPart('todo', 'TodoWrite', undefined, state, {
      todos: [{ content, status: 'pending' }]
    })
  const pending = todo('input-available', 'Wrong')
  it('restores the list from its stored reference', () => {
    const projector = createTaskPlanProjector({
      resolveDeferredOutput: (requested) => {
        expect(requested).toEqual(ref)
        return { tasks: [{ id: '1', subject: 'Build plan' }] }
      }
    })
    expect(projector.applyMessage('reply', [list])).toEqual({
      writer: 'tool',
      entries: [{ id: '1', content: 'Build plan', status: 'pending' }]
    })
  })

  it('ignores an unstamped failed list without clearing the plan', () => {
    const projector = createTaskPlanProjector({ resolveDeferredOutput: () => ({ isError: true, tasks: [] }) })
    const prior = todo('output-available', 'Keep')
    expect(projector.applyMessage('reply', [prior, list])).toEqual(
      createTaskPlanProjector().applyMessage('reply', [prior])
    )
  })

  it('flags missing lists with and without a resolver', () => {
    for (const projector of [
      createTaskPlanProjector(),
      createTaskPlanProjector({ resolveDeferredOutput: () => undefined })
    ]) {
      expect(projector.applyMessage('reply', [list])).toEqual({ writer: 'none', hasUnresolvedDeferred: true })
    }
  })

  it.each([
    ['pending', pending],
    ['preliminary', { ...todo('output-available', 'Wrong'), preliminary: true } as CherryMessagePart],
    ['failed', todo('output-error', 'Wrong')],
    [
      'incremental',
      toolPart('update', 'TaskUpdate', undefined, 'output-available', { taskId: '1', status: 'completed' })
    ]
  ] as const)('protects a missing list during %s writes', (_, part) => {
    expect(createTaskPlanProjector().applyMessage('reply', [list, part])).toMatchObject({ hasUnresolvedDeferred: true })
  })

  it('allows terminal replacement and ordinary optimistic writes', () => {
    const projector = createTaskPlanProjector()
    expect(projector.applyMessage('reply', [list, todo('output-available', 'New step')])).toStrictEqual({
      writer: 'tool',
      entries: [{ id: 'todo:0:New step', content: 'New step', status: 'pending' }]
    })
    expect(projector.applyMessage('next', [pending])).toStrictEqual({
      writer: 'tool',
      entries: [{ id: 'todo:0:Wrong', content: 'Wrong', status: 'pending' }]
    })
  })
})
