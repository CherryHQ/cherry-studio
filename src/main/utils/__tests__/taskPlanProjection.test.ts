import { describe, expect, it, vi } from 'vitest'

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

  it('keeps an explicit title even when it matches the task ID', () => {
    const projector = createTaskPlanProjector()
    projector.applyMessage('m0', [
      toolPart('create', 'TaskCreate', undefined, 'output-available', { subject: 'build' }, { task: { id: 'build' } })
    ])
    const updated = projector.applyMessage('m1', [
      toolPart('update', 'TaskUpdate', undefined, 'output-available', { taskId: 'build', description: 'Check logs' })
    ])
    expect(updated.entries).toMatchObject([{ id: 'build', content: 'build', activeForm: 'Check logs' }])
  })

  it('uses description for an ID-only task and still accepts an explicit rename', () => {
    const projector = createTaskPlanProjector()
    projector.applyMessage('m0', [updateSeven])
    const described = projector.applyMessage('m1', [
      toolPart('describe', 'TaskUpdate', undefined, 'output-available', { taskId: '7', description: 'Check logs' })
    ])
    expect(described.entries).toMatchObject([{ id: '7', content: 'Check logs' }])

    const renamed = projector.applyMessage('m2', [
      toolPart('rename', 'TaskUpdate', undefined, 'output-available', {
        taskId: '7',
        subject: 'Review failures',
        description: 'Inspect the first error'
      })
    ])
    expect(renamed.entries).toMatchObject([
      { id: '7', content: 'Review failures', activeForm: 'Inspect the first error' }
    ])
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

  describe('task ID echoes', () => {
    const content = 'Review pagination regressions'
    const create = (task: object) =>
      toolPart(
        'create',
        'TaskCreate',
        undefined,
        'output-available',
        { subject: content },
        { task: { id: '24', ...task } }
      )
    const update = (fields: object) =>
      toolPart(
        'update',
        'TaskUpdate',
        undefined,
        'output-available',
        { taskId: '24', status: 'completed', ...fields },
        { success: true }
      )
    const list = (fields: object) =>
      toolPart(
        'list',
        'TaskList',
        undefined,
        'output-available',
        {},
        { tasks: [{ id: '24', status: 'completed', ...fields }] }
      )

    describe.each([
      { subject: '#24' },
      { subject: '24' },
      { subject: '#24', description: 'Receipt details' },
      { subject: '24', description: 'Receipt details' },
      { task: { subject: '#24', description: 'Nested details' } }
    ])('with %j', (echo) => {
      it('keeps the creation input through completion', () => {
        const projector = createTaskPlanProjector()
        const created = projector.applyMessage('create', [create(echo)])
        const completed = projector.applyMessage('complete', [update({})])
        expect([created.entries, completed.entries]).toEqual([
          [{ id: '24', content, status: 'pending' }],
          [{ id: '24', content, status: 'completed' }]
        ])
      })

      it.each([
        ['TaskList', list],
        ['TaskUpdate', update]
      ] as const)('applies %s status without renaming', (_, change) => {
        const projector = createTaskPlanProjector()
        projector.applyMessage('create', [create({})])
        expect(projector.applyMessage('complete', [change(echo)]).entries).toMatchObject([
          { id: '24', content, status: 'completed' }
        ])
      })
    })

    it.each([{ subject: '#24' }, { subject: '24' }, { task: { subject: '#24' } }])(
      'ignores unknown TaskList rows with only the echo %j',
      (echo) => {
        const result = createTaskPlanProjector().applyMessage('unknown', [list(echo)])
        expect(result.entries ?? []).toEqual([])
      }
    )

    it.each([{}, { subject: '#24' }, { subject: '24' }])(
      'keeps an unknown TaskUpdate status until a description supplies the title with %j',
      (fields) => {
        const projector = createTaskPlanProjector()
        expect(projector.applyMessage('unknown', [update(fields)]).entries).toEqual([
          { id: '24', content: '24', status: 'completed' }
        ])
        const described = projector.applyMessage('describe', [
          toolPart('describe', 'TaskUpdate', undefined, 'output-available', { taskId: '24', description: content })
        ])
        expect(described.entries).toMatchObject([{ id: '24', content, status: 'completed' }])
      }
    )

    it.each(['#420', '00024'])('allows a numeric rename to %s', (subject) => {
      const projector = createTaskPlanProjector()
      projector.applyMessage('create', [create({})])
      expect(projector.applyMessage('rename', [update({ subject })]).entries).toEqual([
        { id: '24', content: subject, status: 'completed' }
      ])
    })
  })

  it.each([
    ['00024', undefined],
    ['#420', undefined],
    ['00024', '#24'],
    ['#420', '#24'],
    ['#24', '24'],
    ['24', '#24']
  ])('preserves explicit numeric subject %s through historical completion with receipt %s', (subject, echo) => {
    const created = {
      id: 'create',
      role: 'assistant',
      parts: [
        toolPart(
          'create',
          'TaskCreate',
          undefined,
          'output-available',
          { subject, description: 'Check source-order outcome' },
          { task: { id: '24', ...(echo && { subject: echo, description: 'Receipt details' }) } }
        )
      ]
    }
    const completed = {
      id: 'complete',
      role: 'assistant',
      parts: [
        toolPart(
          'complete',
          'TaskUpdate',
          undefined,
          'output-available',
          { taskId: '24', status: 'completed', description: 'Completion details' },
          { success: true }
        )
      ]
    }

    synthesizeLegacyHistoryTaskPlans([created, completed])

    expect(completed.parts.at(-1)).toEqual({
      type: 'data-agent-plan',
      id: SYNTHETIC_TASK_PLAN_DATA_ID,
      data: { entries: [{ id: '24', content: subject, status: 'completed', activeForm: 'Completion details' }] }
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

  it('preserves numeric subjects in task snapshots and ignores ordinal-only task references', () => {
    const projector = createTaskPlanProjector()
    const tasks = [
      { id: '41', subject: '00123' },
      { id: '42', task: '#42' },
      { id: '43', task: '43' },
      { id: '44', task: { subject: '2026' } },
      { id: '24', subject: '#420', status: 'completed' }
    ]
    const listed = projector.applyMessage('m1', [
      toolPart('list', 'TaskList', undefined, 'output-available', {}, { tasks })
    ])
    expect(listed.entries).toEqual([
      { id: '41', content: '00123', status: 'pending' },
      { id: '44', content: '2026', status: 'pending' },
      { id: '24', content: '#420', status: 'completed' }
    ])
  })

  it('replays incremental and native plans with the same subsequent results as applying messages', () => {
    const applied = createTaskPlanProjector()
    const replayed = createTaskPlanProjector()
    const history: CherryMessagePart[] = [
      toolPart('create', 'TaskCreate', undefined, 'output-available', { subject: 'Initial' }, { task: { id: '7' } }),
      toolPart('rename', 'TaskUpdate', undefined, 'output-available', { taskId: '7', subject: 'Renamed' }),
      toolPart('list', 'TaskList', undefined, 'output-available', {}, { tasks: [{ id: '7', subject: 'Listed' }] }),
      { type: 'data-agent-plan', id: 'native', data: { entries: [{ content: 'Native', status: 'pending' }] } }
    ]
    for (const [index, part] of history.entries()) {
      const id = String(index)
      applied.applyMessage(id, [part])
      replayed.replayMessage(id, [part])
      const next: CherryMessagePart =
        part.type === 'data-agent-plan'
          ? { type: 'data-agent-plan', id: 'native', data: { removed: true } }
          : toolPart('progress-' + id, 'TaskUpdate', undefined, 'output-available', {
              taskId: '7',
              status: 'in_progress'
            })
      expect(replayed.applyMessage('next-' + id, [next])).toEqual(applied.applyMessage('next-' + id, [next]))
    }
  })

  it('synthesizes an ordered plan across a long prefix and a persisted page update without mutating history', () => {
    const tasks = Array.from({ length: 20 }, (_, index) => ({
      id: String(index + 1),
      content: `Step ${index + 1}`,
      status: 'pending' as const
    }))
    const buildPrior = () =>
      tasks.map(({ id, content }) => ({
        id: 'prior-' + id,
        role: 'assistant',
        parts: [toolPart('add-' + id, 'TaskUpdate', undefined, 'output-available', { taskId: id, subject: content })]
      }))
    const persisted = {
      id: 'persisted',
      role: 'assistant',
      parts: [
        toolPart('rename', 'TaskUpdate', undefined, 'output-available', { taskId: '2', subject: 'Renamed' }),
        { type: 'data-agent-plan', id: SYNTHETIC_TASK_PLAN_DATA_ID, data: { entries: [] } }
      ] satisfies CherryMessagePart[]
    }
    const prior = buildPrior()
    const legacy = {
      id: 'legacy',
      role: 'assistant',
      parts: [toolPart('finish', 'TaskUpdate', undefined, 'output-available', { taskId: '20', status: 'completed' })]
    }

    synthesizeLegacyHistoryTaskPlans([persisted, legacy], () => prior)

    expect(prior).toEqual(buildPrior())
    expect(persisted.parts).toHaveLength(2)
    expect(legacy.parts.at(-1)).toEqual({
      type: 'data-agent-plan',
      id: SYNTHETIC_TASK_PLAN_DATA_ID,
      data: {
        entries: tasks.map((task) => ({
          ...task,
          ...(task.id === '2' && { content: 'Renamed' }),
          ...(task.id === '20' && { status: 'completed' })
        }))
      }
    })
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

  it('ignores unapplied TaskCreate and non-delete TaskUpdate states without corrupting prior or concurrent plans', () => {
    const ledgerProjector = createTaskPlanProjector()
    expect(
      ledgerProjector.applyMessage('m1', [
        toolPart('c1', 'TaskCreate', undefined, 'output-available', { subject: 'Ship fix' }, { task: { id: '1' } })
      ])
    ).toEqual({
      writer: 'tool',
      entries: [{ id: '1', content: 'Ship fix', status: 'pending' }]
    })

    // Unapplied updates/creates must neither claim ownership nor mutate/wipe existing tasks.
    expect(
      ledgerProjector.applyMessage('m2', [
        toolPart('u-stream', 'TaskUpdate', undefined, 'input-streaming', {}),
        toolPart('u-approval', 'TaskUpdate', undefined, 'approval-requested', { taskId: '1', status: 'completed' }),
        toolPart('u-approval-resp', 'TaskUpdate', undefined, 'approval-responded', {
          taskId: '1',
          status: 'completed'
        }),
        toolPart('u-denied', 'TaskUpdate', undefined, 'output-denied', { taskId: '1', status: 'completed' }),
        toolPart('u-err', 'TaskUpdate', undefined, 'output-error', { taskId: '1', status: 'completed' })
      ])
    ).toEqual({ writer: 'none' })

    expect(
      ledgerProjector.applyMessage('m3', [
        toolPart('c-stream', 'TaskCreate', undefined, 'input-streaming', {}),
        toolPart('c-approval', 'TaskCreate', undefined, 'approval-requested', { subject: 'Pending approval' }),
        toolPart('c-approval-resp', 'TaskCreate', undefined, 'approval-responded', { subject: 'Approved pending run' }),
        toolPart('c-err', 'TaskCreate', undefined, 'output-error', { subject: 'Failed task' }),
        toolPart('c-denied', 'TaskCreate', undefined, 'output-denied', { subject: 'Denied task' })
      ])
    ).toEqual({ writer: 'none' })

    // Verify task '1' stayed pending and no phantom fallbackId/failed tasks entered the ledger.
    expect(
      ledgerProjector.applyMessage('m1', [
        toolPart('u-real', 'TaskUpdate', undefined, 'output-available', {
          taskId: '1',
          activeText: 'Still pending'
        })
      ])
    ).toEqual({
      writer: 'tool',
      entries: [{ id: '1', content: 'Ship fix', status: 'pending', activeForm: 'Still pending' }]
    })

    const concurrentProjector = createTaskPlanProjector()
    const todoMain = dshToolPart('todo-1', 'todo_write', 'output-available', {
      todos: [{ content: 'Keep todo', status: 'in_progress' }]
    })
    expect(
      concurrentProjector.applyMessage('t1', [
        todoMain,
        toolPart('c-approval', 'TaskCreate', undefined, 'approval-requested', { subject: 'Unapproved create' }),
        toolPart('u-err-2', 'TaskUpdate', undefined, 'output-error', { taskId: '99', status: 'completed' })
      ])
    ).toEqual({
      writer: 'tool',
      entries: [{ id: 'todo:0:Keep todo', content: 'Keep todo', status: 'in_progress' }]
    })
    expect(
      concurrentProjector.applyMessage('t2', [
        toolPart('c-denied-2', 'TaskCreate', undefined, 'output-denied', { subject: 'Denied' }),
        toolPart('u-stream-2', 'TaskUpdate', undefined, 'input-streaming', {})
      ])
    ).toEqual({ writer: 'none' })

    const nativePlan: CherryMessagePart = {
      type: 'data-agent-plan',
      id: 'acp-plan-1',
      data: { entries: [{ content: 'ACP step', status: 'in_progress' }] }
    }
    expect(
      concurrentProjector.applyMessage('t3', [
        nativePlan,
        toolPart('c-err-3', 'TaskCreate', undefined, 'output-error', { subject: 'Failed' }),
        toolPart('u-denied-3', 'TaskUpdate', undefined, 'output-denied', { taskId: '1', status: 'completed' })
      ])
    ).toEqual({ writer: 'native' })
  })

  it('does not let unapplied or unconfirmed TaskUpdate deletions clobber TodoWrite or native ACP plans', () => {
    const todoProjector = createTaskPlanProjector()
    const activeTodo = dshToolPart('todo-active', 'todo_write', 'output-available', {
      todos: [{ content: 'Active step', status: 'in_progress' }]
    })

    expect(
      todoProjector.applyMessage('m1', [
        activeTodo,
        toolPart('del-live', 'TaskUpdate', undefined, 'input-available', { taskId: '1', status: 'deleted' }),
        toolPart('del-err', 'TaskUpdate', undefined, 'output-error', { taskId: '1', status: 'deleted' }),
        toolPart(
          'del-false',
          'TaskUpdate',
          undefined,
          'output-available',
          { taskId: '1', status: 'deleted' },
          { success: false }
        )
      ])
    ).toEqual({
      writer: 'tool',
      entries: [{ id: 'todo:0:Active step', content: 'Active step', status: 'in_progress' }]
    })

    expect(
      todoProjector.applyMessage('m2', [
        toolPart('del-live-2', 'TaskUpdate', undefined, 'input-available', { taskId: '1', status: 'deleted' }),
        toolPart('del-err-2', 'TaskUpdate', undefined, 'output-error', { taskId: '1', status: 'deleted' }),
        toolPart(
          'del-false-2',
          'TaskUpdate',
          undefined,
          'output-available',
          { taskId: '1', status: 'deleted' },
          { success: false }
        )
      ])
    ).toEqual({ writer: 'none' })

    const nativeProjector = createTaskPlanProjector()
    const nativePlan: CherryMessagePart = {
      type: 'data-agent-plan',
      id: 'acp-plan-1',
      data: { entries: [{ content: 'ACP step', status: 'in_progress' }] }
    }
    expect(
      nativeProjector.applyMessage('n1', [
        nativePlan,
        toolPart(
          'del-native-false',
          'TaskUpdate',
          undefined,
          'output-available',
          { taskId: '1', status: 'deleted' },
          { success: false }
        )
      ])
    ).toEqual({ writer: 'native' })

    expect(
      nativeProjector.applyMessage('n2', [
        toolPart('del-native-live', 'TaskUpdate', undefined, 'input-available', { taskId: '1', status: 'deleted' })
      ])
    ).toEqual({ writer: 'none' })
  })

  it('ignores empty input-available TaskUpdate and TaskCreate calls without creating phantom fallback tasks', () => {
    const projector = createTaskPlanProjector()
    expect(
      projector.applyMessage('m1', [
        toolPart('u-empty', 'TaskUpdate', undefined, 'input-available', {}),
        toolPart('c-empty', 'TaskCreate', undefined, 'input-available', {})
      ])
    ).toEqual({ writer: 'none' })

    expect(
      projector.applyMessage('m2', [
        toolPart('c-real', 'TaskCreate', undefined, 'output-available', { subject: 'Real task' }, { task: { id: '1' } })
      ])
    ).toEqual({
      writer: 'tool',
      entries: [{ id: '1', content: 'Real task', status: 'pending' }]
    })

    // A subsequent empty TaskUpdate or TaskCreate must neither mutate nor wipe the existing plan.
    expect(
      projector.applyMessage('m3', [
        toolPart('u-empty-2', 'TaskUpdate', undefined, 'input-available', {}),
        toolPart('c-empty-2', 'TaskCreate', undefined, 'input-available', {})
      ])
    ).toEqual({ writer: 'none' })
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
  const list = toolPart(
    'list',
    'TaskList',
    undefined,
    'output-available',
    {},
    { tasks: [{ id: '1', subject: 'Step 1' }] }
  )
  const idOnly = { taskId: '91' }
  const receipt = { success: true, taskId: '91', updatedFields: [] }
  const deferred = { $deferredToolResult: { topicId: 'agent-session:s1', messageId: 'last', toolCallId: 'deferred' } }
  const rejected = [
    toolPart('no-output', 'TaskUpdate', undefined, 'output-available', idOnly),
    toolPart('empty-output', 'TaskUpdate', undefined, 'output-available', idOnly, {}),
    toolPart('deferred', 'TaskUpdate', undefined, 'output-available', idOnly, deferred),
    toolPart('owner', 'TaskUpdate', undefined, 'output-available', { ...idOnly, owner: 'alice' }),
    toolPart('blank', 'TaskUpdate', undefined, 'output-available', { ...idOnly, subject: ' ', activeForm: ' ' }),
    toolPart('ordinal', 'TaskUpdate', undefined, 'output-available', { ...idOnly, task: '91' }),
    toolPart('id-only', 'TaskUpdate', undefined, 'input-available', idOnly),
    toolPart('empty-success', 'TaskUpdate', undefined, 'output-available', idOnly, { success: true }),
    toolPart('empty-fields', 'TaskUpdate', undefined, 'output-available', idOnly, receipt),
    toolPart('receipt-id', 'TaskUpdate', undefined, 'output-available', {}, receipt),
    toolPart('invalid-status', 'TaskUpdate', undefined, 'output-available', { ...idOnly, status: 'bogus' }, 'ok'),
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
    ...['output-denied', 'approval-requested', 'approval-responded', 'input-streaming', 'cancelled'].flatMap(
      (state) => [
        toolPart(state, 'TaskCreate', undefined, state, { subject: 'Wrong' }),
        toolPart(`update-${state}`, 'TaskUpdate', undefined, state, update)
      ]
    )
  ]
  it.each(rejected.map((part) => ({ id: 'toolCallId' in part ? part.toolCallId : '', part })))(
    'ignores $id with and without an existing plan',
    ({ part }) => {
      for (const prior of [[], [todo], [create], [list], [native]]) {
        const projector = createTaskPlanProjector()
        const expected = projector.applyMessage('first', prior)
        expect(createTaskPlanProjector().applyMessage('first', [...prior, part])).toEqual(expected)
        expect(projector.applyMessage('second', [part])).toEqual({ writer: 'none' })
      }
    }
  )

  it.each(['1', '91'])('keeps the newer TodoWrite snapshot when update %s has no changes', (taskId) => {
    const entry = { content: 'Review deployment checklist', status: 'in_progress' }
    const write = toolPart('write', 'TodoWrite', undefined, 'output-available', { todos: [entry] }, 'ok')
    const noop = toolPart('update', 'TaskUpdate', undefined, 'output-available', { taskId })
    for (const sameMessage of [true, false]) {
      const history = [
        { id: 'first', role: 'assistant', parts: [create] },
        { id: 'snapshot', role: 'assistant', parts: sameMessage ? [write, noop] : [write] },
        { id: 'last', role: 'assistant', parts: sameMessage ? [] : [noop] }
      ]
      synthesizeLegacyHistoryTaskPlans(history)
      expect(history[1].parts.at(-1)).toMatchObject({ type: 'data-agent-plan', data: { entries: [entry] } })
      expect(history[2].parts.some((part) => part.type === 'data-agent-plan')).toBe(false)
    }
  })

  it.each([
    [{ task: 'Revised' }, { content: 'Revised' }],
    [{ subject: 'Renamed' }, { content: 'Renamed' }],
    [{ description: 'Reviewing' }, { activeForm: 'Reviewing' }],
    [{ activeForm: 'Testing' }, { activeForm: 'Testing' }],
    [{ activeText: 'Building' }, { activeForm: 'Building' }]
  ])('applies %j even with an invalid status and empty updatedFields', (fields, expected) => {
    const projector = createTaskPlanProjector()
    projector.applyMessage('first', [create])
    const input = { taskId: '1', status: 'bogus', ...fields }
    const part = toolPart('update', 'TaskUpdate', undefined, 'output-available', input, {
      success: true,
      updatedFields: []
    })
    expect(projector.applyMessage('second', [part]).entries).toEqual([
      { id: '1', content: 'Step 1', status: 'pending', ...expected }
    ])
  })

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
