import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import * as native from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, describe, expect, it } from 'vitest'

import { agentTaskRunTable as runs } from '@data/db/schemas/agentTaskRun'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { jobScheduleService as schedules } from '@data/services/JobScheduleService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'

import { createPaScheduleStatusTool, PA_SCHEDULE_STATUS_TOOL } from './paScheduleStatusTool'

const context = BACKGROUND_CONTEXT
const statusCall = (id: string, args: Record<string, string> = {}) =>
  fauxToolCall(PA_SCHEDULE_STATUS_TOOL, args, { id })

function response(...calls: ReturnType<typeof statusCall>[]) {
  return fauxAssistantMessage(calls, { stopReason: 'toolUse' })
}

describe('schedule_run_status through the native root tool', () => {
  const dbh = setupTestDatabase()
  let harness: native.Harness | undefined
  afterEach(async () => {
    await harness?.close(context)
    harness = undefined
    MockApplicationUtils.resetServices()
  })

  async function start(steps: ReturnType<typeof fauxAssistantMessage>[], multiple = false) {
    const owner = seedCoordinatorTurn(dbh.db)
    const source = owner.next('origin')
    const plan: PaPlan = {
      revision: 1,
      owner: 'global',
      ownerSessionId: owner.sessionId,
      reportSessionId: owner.sessionId,
      targetAuthoritySessionId: owner.sessionId,
      originSessionId: owner.sessionId,
      originSourceRef: source.sourceRef,
      operationKey: 'save',
      intentDigest: 'digest',
      execution: 'remind',
      awareness: 'lookup',
      delivery: 'always',
      instruction: 'Private instruction',
      timezone: 'UTC',
      sources: [],
      observeOnCreate: false
    }
    const task = schedules.create({
      type: 'agent.task',
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: {},
      metadata: { paPlan: plan },
      catchUpPolicy: { kind: 'skip-missed' }
    })
    dbh.db
      .insert(runs)
      .values({
        id: 'completed-run',
        taskId: task.id,
        agentId: owner.agentId,
        targetSessionId: owner.sessionId,
        planRevision: plan.revision,
        trigger: 'schedule',
        status: 'completed',
        scheduledAt: 10,
        handoffAt: 10,
        finishedAt: 20
      })
      .run()
    const turn = owner.next('first')
    const workspaceId = agentWorkspaceService.findOrCreateByPath('/tmp/pa-status-other-project').id
    pa.enableProject({ workspaceId })
    for (const id of ['second', 'unplaced']) {
      insertAgentSessionMessages(dbh.db, {
        id,
        sessionId: owner.sessionId,
        parentId: turn.sourceRef,
        role: 'user',
        status: 'success',
        replyId: turn.turnRef,
        inputContextId: turn.contextId,
        data: { parts: [{ type: 'text', text: id }] }
      })
    }
    publications.recordInputTx(dbh.db, owner.sessionId, 'second', undefined, workspaceId)

    const storage = new MemoryStorage()
    const registry = native.createRegistry()
    registry.install(
      createPaScheduleStatusTool(native, {
        agentId: owner.agentId,
        sessionId: owner.sessionId,
        contextId: turn.contextId,
        getNativeRootThreadId: () => rootThread,
        readSubmission: storage.submission.bind(storage)
      })
    )
    const fake = fauxProvider({ tokensPerSecond: 100_000 })
    const models = createModels()
    models.setProvider(fake.provider)
    harness = await native.Harness.open(
      storage,
      { registry, models, env: () => new NodeExecutionEnv({ cwd: '/tmp' }) },
      context
    )
    const conversation = await harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: { model: { provider: 'faux', modelId: 'faux-1' } }
      },
      context
    )
    const rootThread = String(conversation.id)
    const run = async (target = conversation) => {
      fake.setResponses([...steps, fauxAssistantMessage('Done.')])
      const submission = await target.submit({ type: 'input', content: 'First request', requestId: 'first' }, context)
      const steer = multiple
        ? await target.submit(
            { type: 'input', content: 'Project request', requestId: 'second', whenBusy: 'steer' },
            context
          )
        : undefined
      harness!.resume()
      await submission.wait(context)
      await steer?.wait(context)
      const entries = await target.entries({ order: 'ascending' }, 100, undefined, context)
      return new Map(
        entries.items
          .flatMap(({ model }) => model ?? [])
          .flatMap((message) =>
            message.role === 'toolResult' && message.toolName === PA_SCHEDULE_STATUS_TOOL
              ? ([
                  [
                    message.toolCallId,
                    {
                      isError: message.isError,
                      text: message.content.map((part) => (part.type === 'text' ? part.text : '')).join('')
                    }
                  ]
                ] as const)
              : []
          )
      )
    }
    return { run, task, conversation }
  }

  it('allows an omitted input for one live input and preserves empty lookup results', async () => {
    const { run, task } = await start([
      response(
        statusCall('omitted'),
        statusCall('no-data', { run_id: 'unknown' }),
        statusCall('stale', { input_id: 'origin' })
      )
    ])
    const results = await run()
    expect(results.get('omitted')).toMatchObject({ isError: false })
    expect(JSON.parse(results.get('omitted')!.text)).toMatchObject([{ plan_id: task.id, run_id: 'completed-run' }])
    expect(results.get('no-data')).toEqual({ isError: false, text: '[]' })
    expect(results.get('stale')).toMatchObject({ isError: true, text: expect.stringMatching(/input_id.*list_work/) })
  })

  it('does not expose the owner run in a fork that inherits the input identity', async () => {
    const { run, conversation, task } = await start([response(statusCall('selected', { input_id: 'first' }))])
    const original = await run()
    expect(JSON.parse(original.get('selected')!.text)).toMatchObject([{ plan_id: task.id, run_id: 'completed-run' }])
    const entries = await conversation.entries({ order: 'ascending' }, 100, undefined, context)
    const fork = await conversation.fork(
      entries.items.at(-1)!.id,
      { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
      context
    )
    expect((await run(fork)).get('selected')).toEqual({ isError: false, text: '[]' })
  })

  it('requires an explicit current input when steered and keeps lookup within the selected input scope', async () => {
    const { run, task } = await start(
      [
        response(statusCall('first-boundary')),
        response(
          statusCall('missing-input'),
          statusCall('known-unplaced', { input_id: 'unplaced' }),
          statusCall('global-input', { input_id: 'first' }),
          statusCall('project-input', { input_id: 'second' })
        )
      ],
      true
    )
    const results = await run()
    expect(results.get('missing-input')).toMatchObject({
      isError: true,
      text: expect.stringMatching(/input_id.*list_work/)
    })
    expect(results.get('known-unplaced')).toMatchObject({
      isError: true,
      text: expect.stringMatching(/input_id.*list_work/)
    })
    expect(results.get('global-input')).toMatchObject({ isError: false })
    expect(JSON.parse(results.get('global-input')!.text)).toMatchObject([{ plan_id: task.id, run_id: 'completed-run' }])
    expect(results.get('project-input')).toEqual({ isError: false, text: '[]' })
  })
})
