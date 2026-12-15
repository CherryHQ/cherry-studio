import { describe, expect, it, vi } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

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

  const unresolvedCreate = toolPart(
    'c',
    'TaskCreate',
    undefined,
    'output-available',
    { subject: 'Unknown ID' },
    {
      $deferredToolResult: { topicId: 'agent-session:s1', messageId: 'm1', toolCallId: 'c' }
    }
  )
  const updateSeven = toolPart('u7', 'TaskUpdate', undefined, 'output-available', {
    taskId: '7',
    status: 'in_progress'
  })

  it('publishes an empty replacement for an unresolved new plan and recovers from a later list', () => {
    const projector = createTaskPlanProjector()
    projector.applyMessage('m0', [updateSeven])
    expect(projector.applyMessage('m1', [unresolvedCreate])).toEqual({ writer: 'tool', entries: [] })
    expect(
      projector.applyMessage('m2', [
        toolPart(
          'list',
          'TaskList',
          undefined,
          'output-available',
          {},
          {
            tasks: [{ id: '12', subject: 'Recovered Title', status: 'in_progress' }]
          }
        )
      ]).entries
    ).toEqual([{ id: '12', content: 'Recovered Title', status: 'in_progress' }])
  })

  it('does not publish an unresolved creation alone or count a phantom task after completion', () => {
    const projector = createTaskPlanProjector()
    expect(projector.applyMessage('m1', [unresolvedCreate])).toEqual({ writer: 'none' })
    expect(
      projector.applyMessage('m2', [
        toolPart(
          'u12',
          'TaskUpdate',
          undefined,
          'output-available',
          { taskId: '12', status: 'completed' },
          'Updated task #12 status'
        )
      ])
    ).toEqual({ writer: 'tool', entries: [{ id: '12', content: '12', status: 'completed' }] })
  })

  it('keeps the established list scope after an unresolved sibling creation', () => {
    const projector = createTaskPlanProjector()
    expect(
      projector.applyMessage('m1', [
        toolPart(
          'c11',
          'TaskCreate',
          undefined,
          'output-available',
          { subject: 'Known' },
          'Task #11 created successfully: Known'
        ),
        unresolvedCreate,
        toolPart(
          'list',
          'TaskList',
          undefined,
          'output-available',
          {},
          {
            tasks: ['1', '11', '12'].map((id) => ({ id, subject: 'Task ' + id, status: 'in_progress' }))
          }
        )
      ]).entries
    ).toEqual([{ id: '11', content: 'Task 11', status: 'in_progress' }])
  })

  it('resets an update-only ledger once when the next message updates it then creates two tasks', () => {
    const projector = createTaskPlanProjector()
    expect(projector.applyMessage('m1', [updateSeven]).entries).toEqual([
      { id: '7', content: '7', status: 'in_progress' }
    ])
    expect(
      projector.applyMessage('m2', [
        updateSeven,
        toolPart(
          'c12',
          'TaskCreate',
          undefined,
          'output-available',
          { subject: 'Step A' },
          'Task #12 created successfully: Step A'
        ),
        toolPart(
          'c13',
          'TaskCreate',
          undefined,
          'output-available',
          { subject: 'Step B' },
          'Task #13 created successfully: Step B'
        )
      ]).entries
    ).toEqual([
      { id: '12', content: 'Step A', status: 'pending' },
      { id: '13', content: 'Step B', status: 'pending' }
    ])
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

  const persistedPlan: CherryMessagePart = {
    type: 'data-agent-plan',
    id: SYNTHETIC_TASK_PLAN_DATA_ID,
    data: { entries: [{ id: '12', content: 'Original Title', status: 'pending' }] }
  }

  it('hydrates a deferred creation with a persisted plan for a later legacy update on the same page', () => {
    const originalParts = [unresolvedCreate, persistedPlan]
    const m1 = { id: 'm1', role: 'assistant', parts: originalParts }
    const m2 = {
      id: 'm2',
      role: 'assistant',
      parts: [toolPart('u', 'TaskUpdate', undefined, 'output-available', { taskId: '12', status: 'completed' })]
    }
    const hydratedCreate = toolPart(
      'c',
      'TaskCreate',
      undefined,
      'output-available',
      { subject: 'Unknown ID' },
      { task: { id: '12', subject: 'Original Title' } }
    )
    const readProjectionParts = vi.fn((messageId: string, parts: CherryMessagePart[]) =>
      messageId === 'm1' ? [hydratedCreate, persistedPlan] : parts
    )

    synthesizeLegacyHistoryTaskPlans([m1, m2], undefined, readProjectionParts)

    expect(m2.parts.at(-1)).toEqual({
      type: 'data-agent-plan',
      id: SYNTHETIC_TASK_PLAN_DATA_ID,
      data: { entries: [{ id: '12', content: 'Original Title', status: 'completed' }] }
    })
    expect(readProjectionParts).toHaveBeenCalledWith('m1', originalParts, undefined)
    expect(m1.parts).toBe(originalParts)
    expect(m1.parts).toEqual([unresolvedCreate, persistedPlan])
  })

  it('skips projection reads when the page already has a persisted plan for every task message', () => {
    const m1 = { id: 'm1', role: 'assistant', parts: [unresolvedCreate, persistedPlan] }
    const readProjectionParts = vi.fn((_messageId: string, parts: CherryMessagePart[]) => parts)

    synthesizeLegacyHistoryTaskPlans([m1], undefined, readProjectionParts)

    expect(readProjectionParts).not.toHaveBeenCalled()
    expect(m1.parts).toEqual([unresolvedCreate, persistedPlan])
  })

  it('synthesizes legacy history task plans chronologically even on desc-sorted pages and skips already-persisted replies', () => {
    const m1 = {
      id: 'm1',
      role: 'assistant',
      createdAt: 100,
      parts: [
        toolPart('c1', 'TaskCreate', undefined, 'output-available', { subject: 'First step' }, { task: { id: '1' } })
      ] as CherryMessagePart[],
      partIds: ['p1'],
      partPositions: [1] as (number | null)[]
    }
    const m2 = {
      id: 'm2',
      role: 'assistant',
      createdAt: 200,
      parts: [
        toolPart('u1', 'TaskUpdate', undefined, 'output-available', { taskId: '1', status: 'completed' })
      ] as CherryMessagePart[],
      partIds: ['p2'],
      partPositions: [2] as (number | null)[]
    }
    const m3Persisted = {
      id: 'm3',
      role: 'assistant',
      createdAt: 300,
      parts: [
        dshToolPart('t3', 'todo_write', 'output-available', {
          todos: [{ content: 'Already persisted', status: 'completed' }]
        }),
        {
          type: 'data-agent-plan',
          id: SYNTHETIC_TASK_PLAN_DATA_ID,
          data: { entries: [{ id: 'todo:0:Already persisted', content: 'Already persisted', status: 'completed' }] }
        }
      ] as CherryMessagePart[]
    }

    const descOrder = [m3Persisted, m2, m1]
    synthesizeLegacyHistoryTaskPlans(descOrder)

    expect(descOrder.map((m) => m.id)).toEqual(['m3', 'm2', 'm1'])
    expect(m1.parts.at(-1)).toEqual({
      type: 'data-agent-plan',
      id: SYNTHETIC_TASK_PLAN_DATA_ID,
      data: { entries: [{ id: '1', content: 'First step', status: 'pending' }] }
    })
    expect(m1.partIds).toEqual(['p1', `${SYNTHETIC_TASK_PLAN_DATA_ID}:m1`])
    expect(m1.partPositions).toEqual([1, null])
    expect(m2.parts.at(-1)).toEqual({
      type: 'data-agent-plan',
      id: SYNTHETIC_TASK_PLAN_DATA_ID,
      data: { entries: [{ id: '1', content: 'First step', status: 'completed' }] }
    })
    expect(m3Persisted.parts).toHaveLength(2)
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
