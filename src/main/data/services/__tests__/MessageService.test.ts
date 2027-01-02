// Load the sibling so it self-registers in the data-service registry (prod loads it via its DataApi handler).
import '@data/services/TopicService'
import { rootRow, setupTestDatabase, withRoot } from '@test-helpers/db'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { messageHandlers } from '@data/api/handlers/messages'
import { aiUsageRecordTable } from '@data/db/schemas/aiUsageRecord'
import { fileEntryTable } from '@data/db/schemas/file'
import { chatMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { aiUsageRecordService } from '@data/services/AiUsageRecordService'
import { messageService } from '@data/services/MessageService'
import { topicService } from '@data/services/TopicService'
import { generateOrderKeySequence } from '@data/services/utils/orderKey'
import { projectMessagePartsForRenderer } from '@main/utils/messageOutputProjection'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({
  notifyDataApiDataChangeMock: vi.fn()
}))

vi.mock('@data/dataApiDataChange', () => ({
  notifyDataApiDataChange: notifyDataApiDataChangeMock
}))

import { createAiUsageCaptureContext } from '@main/ai/utils/usageCapture'
import { DataApiError, ErrorCode } from '@shared/data/api/errors'
import { CreateMessageSchema } from '@shared/data/api/schemas/messages'
import {
  type CherryMessagePart,
  type MessageData,
  type MessageRole,
  MessageStatsSchema,
  toContentRole,
  TREE_OFF_PATH_DEPTH_LIMIT
} from '@shared/data/types/message'
import { createUniqueModelId } from '@shared/data/types/model'

function treeRow(topicId: string, id: string, parentId: string | null, order: number) {
  return {
    id,
    parentId,
    topicId,
    role: order % 2 === 0 ? ('user' as const) : ('assistant' as const),
    data: mainText(id),
    status: 'success' as const,
    siblingsGroupId: 0,
    createdAt: 100 + order,
    updatedAt: 100 + order
  }
}

function mainText(content: string): MessageData {
  return { parts: [{ type: 'text', text: content }] }
}

function partsText(content: string): MessageData {
  return { parts: [{ type: 'text', text: content }] as MessageData['parts'] }
}

function partsCode(content: string): MessageData {
  return { parts: [{ type: 'data-code', data: { content, language: 'ts' } }] as MessageData['parts'] }
}

function partsWithFile(fileEntryId: string, filename = `${fileEntryId}.txt`): MessageData {
  return {
    parts: [
      { type: 'text', text: 'see attachment' },
      {
        type: 'file',
        mediaType: 'text/plain',
        url: `file:///tmp/${filename}`,
        filename,
        providerMetadata: { cherry: { fileEntryId } }
      }
    ] as MessageData['parts']
  }
}

function partsWithDuplicateFile(fileEntryId: string): MessageData {
  return {
    parts: [
      { type: 'text', text: 'see duplicate attachment' },
      {
        type: 'file',
        mediaType: 'text/plain',
        url: `file:///tmp/${fileEntryId}-a.txt`,
        filename: `${fileEntryId}-a.txt`,
        providerMetadata: { cherry: { fileEntryId } }
      },
      {
        type: 'file',
        mediaType: 'text/plain',
        url: `file:///tmp/${fileEntryId}-b.txt`,
        filename: `${fileEntryId}-b.txt`,
        providerMetadata: { cherry: { fileEntryId } }
      }
    ] as MessageData['parts']
  }
}

function partsWithPersistedToolOutput(fileEntryId: string): MessageData {
  return {
    parts: [
      { type: 'text', text: 'ran a tool' },
      {
        type: 'tool-run_cmd',
        toolCallId: 'call-1',
        state: 'output-available',
        input: {},
        output: {
          $persistedToolOutput: {
            fileEntryId,
            vfsFilename: 'vfs_0123456789abcdef.txt',
            head: 'head excerpt',
            tail: 'tail excerpt',
            totalChars: 200_000,
            totalLines: 5_000,
            shape: 'text'
          }
        }
      }
    ] as MessageData['parts']
  }
}

function partsWithEntitiesToolOutput(fileEntryIds: string[]): MessageData {
  return {
    parts: [
      { type: 'text', text: 'fetched several pages' },
      {
        type: 'tool-web_fetch',
        toolCallId: 'call-1',
        state: 'output-available',
        input: {},
        output: {
          $persistedToolOutput: {
            shape: 'entities',
            skeleton: fileEntryIds.map((_, i) => ({ id: `cite-${i}`, content: 'snippet…' })),
            blobRefs: fileEntryIds.map((fileEntryId, i) => ({
              key: `/${i}/content`,
              fileEntryId,
              vfsFilename: `vfs_${i}.txt`,
              head: 'head excerpt',
              tail: 'tail excerpt',
              totalChars: 100_000,
              totalLines: 2_000
            }))
          }
        }
      }
    ] as MessageData['parts']
  }
}

describe('MessageService', () => {
  const dbh = setupTestDatabase()

  beforeEach(async () => {
    mockMainLoggerService.warn.mockClear()
    notifyDataApiDataChangeMock.mockClear()
    const [providerAKey, providerBKey, modelAKey, modelBKey] = generateOrderKeySequence(4)
    await dbh.db.insert(userProviderTable).values([
      { providerId: 'provider-a', name: 'Provider A', orderKey: providerAKey },
      { providerId: 'provider-b', name: 'Provider B', orderKey: providerBKey }
    ])

    await dbh.db.insert(userModelTable).values([
      {
        id: createUniqueModelId('provider-a', 'model-A'),
        providerId: 'provider-a',
        modelId: 'model-A',
        presetModelId: 'model-A',
        name: 'model-A',
        isEnabled: true,
        isHidden: false,
        orderKey: modelAKey
      },
      {
        id: createUniqueModelId('provider-b', 'model-B'),
        providerId: 'provider-b',
        modelId: 'model-B',
        presetModelId: 'model-B',
        name: 'model-B',
        isEnabled: true,
        isHidden: false,
        orderKey: modelBKey
      }
    ])
  })

  async function seedTopicWithRoot(topicId: string) {
    await dbh.db.insert(topicTable).values({ id: topicId, activeNodeId: null, orderKey: 'a0' })
    return messageService.createRootMessageTx(dbh.db, topicId)
  }

  async function seedAwaitingInputBranch(topicId: string) {
    const rootId = await seedTopicWithRoot(topicId)
    const prompt = messageService.create(topicId, {
      parentId: rootId,
      role: 'user',
      data: mainText('question'),
      status: 'success'
    })
    const anchor = messageService.create(topicId, {
      parentId: prompt.id,
      role: 'assistant',
      data: mainText('answer'),
      status: 'success'
    })
    const awaitingInput = messageService.create(topicId, {
      parentId: anchor.id,
      role: 'user',
      data: { parts: [] },
      status: 'success'
    })
    return { prompt, anchor, awaitingInput }
  }

  async function seedFileEntry(id: string) {
    await dbh.db
      .insert(fileEntryTable)
      .values({ id, origin: 'internal', name: `file-${id.slice(-4)}`, ext: 'txt', size: 1 })
  }

  describe('trashed Topic message addressability', () => {
    const topicId = 'topic-message-gate'
    const attachmentFileId = '019606a0-0000-7000-8000-00000000fd01'
    const toolOutputFileId = '019606a0-0000-7000-8000-00000000fd02'

    const approvalPart = {
      type: 'tool-fetch_url',
      toolCallId: 'gate-call',
      state: 'approval-requested',
      input: {},
      approval: { id: 'gate-approval' }
    } as unknown as NonNullable<MessageData['parts']>[number]

    async function seedTrashedTopic() {
      const rootId = await seedTopicWithRoot(topicId)
      await seedFileEntry(attachmentFileId)
      await seedFileEntry(toolOutputFileId)
      const user = messageService.create(topicId, {
        parentId: rootId,
        role: 'user',
        data: partsWithFile(attachmentFileId),
        status: 'success'
      })
      const assistant = messageService.create(topicId, {
        parentId: user.id,
        role: 'assistant',
        data: { parts: [approvalPart] },
        status: 'error'
      })
      const awaitingInput = messageService.create(topicId, {
        parentId: assistant.id,
        role: 'user',
        data: { parts: [] },
        status: 'success'
      })
      topicService.delete(topicId)
      return { rootId, user, assistant, awaitingInput }
    }

    async function storedSnapshot() {
      const [topic] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, topicId))
      const messages = await dbh.db.select().from(messageTable).where(eq(messageTable.topicId, topicId))
      const refs = await dbh.db.select().from(chatMessageFileRefTable)
      return {
        topic,
        messages: messages.sort((a, b) => a.id.localeCompare(b.id)),
        refs: refs.sort((a, b) => `${a.sourceId}:${a.fileEntryId}`.localeCompare(`${b.sourceId}:${b.fileEntryId}`))
      }
    }

    function captureError(run: () => unknown): unknown {
      try {
        run()
      } catch (error) {
        return error
      }
      return undefined
    }

    function expectNotFound(run: () => unknown): void {
      expect(captureError(run)).toMatchObject({ code: ErrorCode.NOT_FOUND })
    }

    it('hides messages owned by a trashed topic from normal reads', async () => {
      const { user, assistant, awaitingInput } = await seedTrashedTopic()

      for (const read of [
        () => messageService.getTree(topicId),
        () => messageService.getBranchMessages(topicId),
        () => messageService.getById(user.id),
        () => messageService.getPathThrough(topicId, user.id),
        () => messageService.getPathToNode(user.id)
      ]) {
        expectNotFound(read)
      }
      expect(messageService.getChildrenByParentId(assistant.id)).toEqual([])
      expect(messageService.isAwaitingInputLeaf(awaitingInput.id, topicId)).toBe(false)
    })

    type TrashedWriteCase = {
      name: string
      run: (fixture: Awaited<ReturnType<typeof seedTrashedTopic>>) => unknown
      missingResult?: false | null
    }

    const trashedWriteCases: TrashedWriteCase[] = [
      {
        name: 'create',
        run: () =>
          messageService.create(topicId, {
            role: 'system',
            data: mainText('late system message'),
            status: 'success',
            setAsActive: false
          })
      },
      {
        name: 'createUserMessageWithPlaceholders',
        run: () =>
          messageService.createUserMessageWithPlaceholders({
            topicId,
            userMessage: {
              mode: 'create',
              dto: { role: 'system', data: mainText('late reservation'), status: 'success' }
            },
            placeholders: [],
            preserveActiveNode: true
          })
      },
      { name: 'update', run: ({ user }) => messageService.update(user.id, { data: mainText('changed') }) },
      {
        name: 'updateSiblingsGroupId',
        run: ({ user }) => messageService.updateSiblingsGroupId(user.id, 999)
      },
      { name: 'createSibling', run: ({ user }) => messageService.createSibling(user.id, mainText('late sibling')) },
      { name: 'reserveBranch', run: ({ assistant }) => messageService.reserveBranch(assistant.id) },
      {
        name: 'setCompactionSummary',
        run: ({ user }) => messageService.setCompactionSummary(user.id, 'late summary')
      },
      {
        name: 'finalizeAssistantMessage',
        run: ({ assistant }) =>
          messageService.finalizeAssistantMessage(assistant.id, {
            data: mainText('late final content'),
            status: 'error'
          })
      },
      {
        name: 'resetAssistantForRetry',
        run: ({ assistant }) => messageService.resetAssistantForRetry(assistant.id)
      },
      { name: 'deleteReplyGroup', run: ({ assistant }) => messageService.deleteReplyGroup(assistant.id) },
      { name: 'delete', run: ({ user }) => messageService.delete(user.id) },
      { name: 'clearTopicMessages', run: () => messageService.clearTopicMessages(topicId) },
      {
        name: 'addToolOutputFileRef',
        run: ({ assistant }) => messageService.addToolOutputFileRef(assistant.id, toolOutputFileId),
        missingResult: false
      },
      {
        name: 'applyToolApprovalDecisions',
        run: ({ assistant }) =>
          messageService.applyToolApprovalDecisions(assistant.id, [{ approvalId: 'gate-approval', approved: true }]),
        missingResult: null
      }
    ]

    it.each(trashedWriteCases)('rejects $name writes owned by a trashed topic', async (testCase) => {
      const fixture = await seedTrashedTopic()
      const before = await storedSnapshot()
      notifyDataApiDataChangeMock.mockClear()

      if ('missingResult' in testCase) {
        expect(testCase.run(fixture)).toBe(testCase.missingResult)
      } else {
        expectNotFound(() => testCase.run(fixture))
      }

      expect(await storedSnapshot()).toEqual(before)
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
    })

    it('restores the unchanged message tree and still permits permanent purge', async () => {
      const { user } = await seedTrashedTopic()
      const trashed = await storedSnapshot()

      topicService.restore(topicId)

      expect(messageService.getById(user.id).data).toEqual(user.data)
      expect(messageService.getTree(topicId).nodes.map((node) => node.id)).toContain(user.id)
      expect((await storedSnapshot()).messages).toEqual(trashed.messages)

      topicService.delete(topicId)
      topicService.delete(topicId, { permanent: true })

      expect(await dbh.db.select().from(messageTable).where(eq(messageTable.topicId, topicId))).toEqual([])
      expect(await dbh.db.select().from(chatMessageFileRefTable)).toEqual([])
    })

    it('keeps boot reconciliation as an explicit raw maintenance path', async () => {
      const { assistant } = await seedTrashedTopic()
      await dbh.db.update(messageTable).set({ status: 'pending' }).where(eq(messageTable.id, assistant.id))

      expect(messageService.findPendingAssistantMessageIds()).toContain(assistant.id)
      messageService.markMessagesError([assistant.id])

      const [stored] = await dbh.db.select().from(messageTable).where(eq(messageTable.id, assistant.id))
      expect(stored.status).toBe('error')
    })
  })

  it('finds imported messages by their original dates and preserves topic activity', () => {
    const createdAt = '2025-02-03T09:00:00.125Z'
    const updatedAt = '2025-02-04T11:30:00.750Z'
    const topic = topicService.create({ createdAt, lastActivityAt: updatedAt })
    const message = messageService.create(topic.id, { role: 'user', data: mainText('Hello'), createdAt, updatedAt })

    expect(message).toMatchObject({ createdAt, updatedAt })
    expect(topicService.getById(topic.id)).toMatchObject({ createdAt, lastActivityAt: updatedAt })
    const { items } = messageService.listLiveCreatedInRangeMetadataPage({
      topicId: topic.id,
      fromMs: Date.parse(createdAt),
      toMs: Date.parse(updatedAt),
      limit: 10
    })
    expect(items.map((item) => item.id)).toEqual([message.id])
  })

  it('tracks conversation activity independently from metadata and later assistant rewrites', async () => {
    await dbh.db.insert(topicTable).values({
      id: 'topic-activity',
      name: 'Activity',
      orderKey: 'a0',
      lastActivityAt: 100,
      createdAt: 100,
      updatedAt: 100
    })
    messageService.createRootMessageTx(dbh.db, 'topic-activity')

    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    try {
      const assistant = messageService.create('topic-activity', {
        parentId: null,
        role: 'assistant',
        status: 'pending',
        data: { parts: [] }
      })
      expect(topicService.getById('topic-activity').lastActivityAt).toBe('1970-01-01T00:00:01.000Z')

      now.mockReturnValue(2_000)
      messageService.finalizeAssistantMessage(assistant.id, {
        data: mainText('done'),
        status: 'success'
      })
      expect(topicService.getById('topic-activity').lastActivityAt).toBe('1970-01-01T00:00:02.000Z')

      now.mockReturnValue(3_000)
      notifyDataApiDataChangeMock.mockClear()
      messageService.finalizeAssistantMessage(assistant.id, {
        data: mainText('projection rewrite'),
        status: 'success'
      })
      expect(notifyDataApiDataChangeMock.mock.calls.flatMap(([effects]) => effects)).toContainEqual({
        endpoint: '/topics/:topicId/messages',
        kind: 'projection',
        routeParams: { topicId: 'topic-activity' },
        entityIds: [assistant.id]
      })
      topicService.update('topic-activity', { name: 'Renamed' })

      const renamed = topicService.getById('topic-activity')
      expect(renamed.lastActivityAt).toBe('1970-01-01T00:00:02.000Z')
      expect(renamed.updatedAt).toBe('1970-01-01T00:00:03.000Z')

      now.mockReturnValue(4_000)
      messageService.update(assistant.id, { status: 'pending' })
      expect(topicService.getById('topic-activity').lastActivityAt).toBe('1970-01-01T00:00:02.000Z')

      now.mockReturnValue(5_000)
      messageService.finalizeAssistantMessage(assistant.id, {
        data: mainText('continued'),
        status: 'success'
      })
      expect(topicService.getById('topic-activity').lastActivityAt).toBe('1970-01-01T00:00:05.000Z')

      now.mockReturnValue(6_000)
      messageService.delete(assistant.id)
      expect(topicService.getById('topic-activity').lastActivityAt).toBe('1970-01-01T00:00:05.000Z')
    } finally {
      now.mockRestore()
    }
  })

  it('records the model a Cherry Cloud Auto turn answered on, keeping the Auto name from the turn start', async () => {
    const rootId = await seedTopicWithRoot('topic-auto')
    const autoSnapshot = {
      id: 'assistant-1',
      name: 'Helper',
      model: { id: 'auto', name: 'Default', provider: 'cherryai-subscription' }
    }
    const answered = messageService.create('topic-auto', {
      parentId: rootId,
      role: 'assistant',
      status: 'pending',
      data: { parts: [] },
      messageSnapshot: autoSnapshot
    })
    const failed = messageService.create('topic-auto', {
      parentId: rootId,
      role: 'assistant',
      status: 'pending',
      data: { parts: [] },
      messageSnapshot: autoSnapshot
    })

    messageService.finalizeAssistantMessage(answered.id, {
      data: mainText('done'),
      status: 'success',
      answeredModel: { id: 'glm-4.6', name: 'GLM 4.6', provider: 'cherryai-subscription' }
    })
    // Every attempt failed, so no model answered.
    messageService.finalizeAssistantMessage(failed.id, { data: mainText('failed'), status: 'error' })

    expect(messageService.getById(answered.id).messageSnapshot).toEqual({
      ...autoSnapshot,
      answeredModel: { id: 'glm-4.6', name: 'GLM 4.6', provider: 'cherryai-subscription' }
    })
    expect(messageService.getById(failed.id).messageSnapshot).toEqual(autoSnapshot)
  })

  /**
   * Build a small message tree with a multi-model siblings group.
   *
   *   root (user)
   *     └── a1 (assistant, model-A, siblingsGroupId=1)
   *     └── a2 (assistant, model-B, siblingsGroupId=1)
   *           └── follow (user)
   */
  async function seedMultiModelTree() {
    await dbh.db.insert(topicTable).values({ id: 'topic-1', activeNodeId: 'm-follow', orderKey: 'a0' })

    const messages: (typeof messageTable.$inferInsert)[] = [
      {
        id: 'm-root',
        parentId: null,
        topicId: 'topic-1',
        role: 'user',
        data: mainText('hi'),
        status: 'success',
        siblingsGroupId: 0,
        createdAt: 100,
        updatedAt: 100
      },
      {
        id: 'm-a1',
        parentId: 'm-root',
        topicId: 'topic-1',
        role: 'assistant',
        data: mainText('reply A'),
        status: 'success',
        siblingsGroupId: 1,
        modelId: createUniqueModelId('provider-a', 'model-A'),
        createdAt: 200,
        updatedAt: 200
      },
      {
        id: 'm-a2',
        parentId: 'm-root',
        topicId: 'topic-1',
        role: 'assistant',
        data: mainText('reply B'),
        status: 'success',
        siblingsGroupId: 1,
        modelId: createUniqueModelId('provider-b', 'model-B'),
        createdAt: 210,
        updatedAt: 210
      },
      {
        id: 'm-follow',
        parentId: 'm-a2',
        topicId: 'topic-1',
        role: 'user',
        data: mainText('follow up'),
        status: 'success',
        siblingsGroupId: 0,
        createdAt: 300,
        updatedAt: 300
      }
    ]
    await dbh.db.insert(messageTable).values(withRoot('topic-1', messages))
  }

  describe('resetAssistantForRetry', () => {
    it.each([
      { outputTokens: 20, cumulative: 120, status: 'success' },
      { outputTokens: 0, cumulative: 100, status: 'success' },
      { outputTokens: undefined, cumulative: 100, status: 'success' },
      { outputTokens: 20, cumulative: 120, status: 'paused' }
    ] as const)(
      'tracks cumulative output across retries with $outputTokens new output tokens and $status',
      async ({ outputTokens, cumulative, status }) => {
        await seedMultiModelTree()
        const id = 'm-a1'
        const context = createAiUsageCaptureContext({
          providerId: 'provider-a',
          modelId: 'model-A',
          messageRef: { kind: 'chat', id }
        })
        aiUsageRecordService.recordInvocation({
          requestId: 'first',
          context,
          modality: 'language',
          usage: { outputTokens: 100 },
          completedAt: 9000
        })
        messageService.finalizeAssistantMessage(id, { status: 'error', data: mainText('failed') })
        if (status === 'paused') {
          dbh.db.update(messageTable).set({ stats: null }).where(eq(messageTable.id, id)).run()
        }
        expect(messageService.resetAssistantForRetry(id).stats?.priorAttemptOutputTokens).toBe(100)

        aiUsageRecordService.recordInvocation({
          requestId: 'retry',
          context,
          modality: 'language',
          usage: { inputTokens: 1, outputTokens },
          completedAt: 12000
        })
        const runtimeTiming = { startedAt: 10000, completedAt: 12000, spans: [] }
        messageService.finalizeAssistantMessage(id, {
          status,
          data: mainText('done'),
          runtimeStats: { runtimeTiming }
        })
        expect(MessageStatsSchema.parse(messageService.getById(id).stats)).toMatchObject({
          outputTokens: cumulative,
          priorAttemptOutputTokens: 100,
          requestCount: 2,
          runtimeTiming
        })
        if (status === 'paused') {
          expect(messageService.resetAssistantForRetry(id).stats?.priorAttemptOutputTokens).toBe(120)
        }
      }
    )

    it('preserves sibling order, descendants, and active branch while resetting only attempt state', async () => {
      await seedMultiModelTree()
      await dbh.db.insert(messageTable).values([
        {
          id: 'm-a1-child-user',
          parentId: 'm-a1',
          topicId: 'topic-1',
          role: 'user',
          data: mainText('follow up on A'),
          status: 'success',
          stats: { totalTokens: 80, contextTokens: 75 },
          compactionSummary: 'summary through downstream user',
          createdAt: 400,
          updatedAt: 400
        },
        {
          id: 'm-a1-child-assistant',
          parentId: 'm-a1-child-user',
          topicId: 'topic-1',
          role: 'assistant',
          data: mainText('downstream answer'),
          status: 'success',
          stats: { totalTokens: 90, contextTokens: 85 },
          compactionSummary: 'summary through downstream assistant',
          createdAt: 500,
          updatedAt: 500
        }
      ])
      dbh.db
        .update(messageTable)
        .set({
          data: { parts: [{ type: 'data-error', data: { message: 'failed' } }], modelSelection: 'explicit' },
          status: 'error',
          stats: {
            totalTokens: 42,
            requestCount: 1,
            contextTokens: 40,
            runtimeTiming: { startedAt: 10, completedAt: 20, spans: [] },
            timeFirstTokenMs: 5,
            timeCompletionMs: 10
          },
          compactionSummary: 'summary through failed assistant'
        })
        .where(eq(messageTable.id, 'm-a1'))
        .run()

      const before = messageService.getById('m-a1')
      const reset = messageService.resetAssistantForRetry('m-a1')
      const topic = dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-1')).get()
      const invalidatedRows = dbh.db
        .select({
          id: messageTable.id,
          stats: messageTable.stats,
          compactionSummary: messageTable.compactionSummary,
          updatedAt: messageTable.updatedAt
        })
        .from(messageTable)
        .where(inArray(messageTable.id, ['m-a1', 'm-a1-child-user', 'm-a1-child-assistant']))
        .all()

      expect(reset).toMatchObject({
        id: 'm-a1',
        parentId: before.parentId,
        siblingsGroupId: before.siblingsGroupId,
        modelId: before.modelId,
        status: 'pending',
        data: { parts: [], modelSelection: 'explicit' }
      })
      expect(reset.stats).toMatchObject({ totalTokens: 42, requestCount: 1 })
      expect(reset.stats).not.toHaveProperty('runtimeTiming')
      expect(reset.stats).not.toHaveProperty('contextTokens')
      expect(reset.stats).not.toHaveProperty('timeFirstTokenMs')
      expect(reset.stats).not.toHaveProperty('timeCompletionMs')
      expect(messageService.getById('m-a1-child-user').parentId).toBe('m-a1')
      expect(messageService.getById('m-a1-child-assistant').parentId).toBe('m-a1-child-user')
      expect(topic?.activeNodeId).toBe('m-follow')
      expect(invalidatedRows).toHaveLength(3)
      expect(invalidatedRows.every((row) => row.compactionSummary === null)).toBe(true)
      expect(invalidatedRows.every((row) => row.stats?.contextTokens === undefined)).toBe(true)
      expect(invalidatedRows.find((row) => row.id === 'm-a1-child-user')?.stats?.totalTokens).toBe(80)
      expect(invalidatedRows.find((row) => row.id === 'm-a1-child-assistant')?.stats?.totalTokens).toBe(90)
      expect(invalidatedRows.find((row) => row.id === 'm-a1')?.updatedAt).toBe(Date.parse(before.updatedAt))
      expect(invalidatedRows.find((row) => row.id === 'm-a1-child-user')?.updatedAt).toBe(400)
      expect(invalidatedRows.find((row) => row.id === 'm-a1-child-assistant')?.updatedAt).toBe(500)
    })

    it('updates turnOptions when provided and preserves existing turnOptions when omitted', async () => {
      await seedMultiModelTree()
      const initialTurnOptions = { reasoningEffort: 'low' as const, serviceTier: 'flex' as const, fastMode: true }
      const nextTurnOptions = { reasoningEffort: 'high' as const, serviceTier: 'standard' as const, fastMode: false }
      dbh.db
        .update(messageTable)
        .set({
          data: {
            parts: [{ type: 'data-error', data: { message: 'failed' } }],
            modelSelection: 'explicit',
            turnOptions: initialTurnOptions
          },
          status: 'error'
        })
        .where(eq(messageTable.id, 'm-a1'))
        .run()

      const preserved = messageService.resetAssistantForRetry('m-a1')
      expect(preserved.data).toMatchObject({ modelSelection: 'explicit', turnOptions: initialTurnOptions })
      expect(messageService.getById('m-a1').data).toMatchObject({
        modelSelection: 'explicit',
        turnOptions: initialTurnOptions
      })

      dbh.db.update(messageTable).set({ status: 'error' }).where(eq(messageTable.id, 'm-a1')).run()

      const overridden = messageService.resetAssistantForRetry('m-a1', { turnOptions: nextTurnOptions })
      expect(overridden.data).toMatchObject({ modelSelection: 'explicit', turnOptions: nextTurnOptions })
      expect(messageService.getById('m-a1').data).toMatchObject({
        modelSelection: 'explicit',
        turnOptions: nextTurnOptions
      })
    })
  })

  describe('findPendingAssistantMessageIds', () => {
    it('returns only non-deleted assistant rows still in pending', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-p', activeNodeId: 'm-pending', orderKey: 'b0' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-p', [
          {
            id: 'm-u',
            parentId: null,
            topicId: 'topic-p',
            role: 'user',
            data: mainText('q'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'm-pending',
            parentId: 'm-u',
            topicId: 'topic-p',
            role: 'assistant',
            data: mainText(''),
            status: 'pending',
            siblingsGroupId: 1,
            modelId: createUniqueModelId('provider-a', 'model-A'),
            createdAt: 200,
            updatedAt: 200
          },
          {
            id: 'm-done',
            parentId: 'm-u',
            topicId: 'topic-p',
            role: 'assistant',
            data: mainText('done'),
            status: 'success',
            siblingsGroupId: 1,
            modelId: createUniqueModelId('provider-b', 'model-B'),
            createdAt: 210,
            updatedAt: 210
          },
          {
            id: 'm-pending-user',
            parentId: 'm-u',
            topicId: 'topic-p',
            role: 'user',
            data: mainText(''),
            status: 'pending',
            siblingsGroupId: 0,
            createdAt: 220,
            updatedAt: 220
          },
          {
            id: 'm-pending-deleted',
            parentId: 'm-u',
            topicId: 'topic-p',
            role: 'assistant',
            data: mainText(''),
            status: 'pending',
            siblingsGroupId: 2,
            modelId: createUniqueModelId('provider-a', 'model-A'),
            createdAt: 230,
            updatedAt: 230,
            deletedAt: 999
          }
        ])
      )

      const pendingIds = messageService.findPendingAssistantMessageIds()
      expect(pendingIds).toEqual(['m-pending'])
    })
  })

  describe('listLiveCreatedInRangeMetadataPage', () => {
    it('returns body-free canonical metadata within the closed range in stable newest-first order', async () => {
      await dbh.db.insert(topicTable).values([
        { id: 'topic-range-a', activeNodeId: null, orderKey: 'ba0' },
        { id: 'topic-range-b', activeNodeId: null, orderKey: 'ba1' },
        { id: 'topic-range-deleted', activeNodeId: null, orderKey: 'ba2', deletedAt: 1 }
      ])
      await dbh.db.insert(messageTable).values([
        { ...rootRow('topic-range-a'), createdAt: 200, updatedAt: 200 },
        rootRow('topic-range-b'),
        rootRow('topic-range-deleted'),
        {
          id: 'range-start',
          parentId: 'vroot-topic-range-a',
          topicId: 'topic-range-a',
          role: 'user',
          data: mainText('start'),
          status: 'success',
          createdAt: 100,
          updatedAt: 100
        },
        {
          id: 'range-tie-a',
          parentId: 'vroot-topic-range-a',
          topicId: 'topic-range-a',
          role: 'assistant',
          data: mainText('tie a'),
          status: 'success',
          createdAt: 200,
          updatedAt: 200
        },
        {
          id: 'range-tie-z',
          parentId: 'vroot-topic-range-b',
          topicId: 'topic-range-b',
          role: 'assistant',
          data: mainText('tie z'),
          status: 'success',
          createdAt: 200,
          updatedAt: 200
        },
        {
          id: 'range-end',
          parentId: 'vroot-topic-range-b',
          topicId: 'topic-range-b',
          role: 'user',
          data: mainText('结束🙂\n"quoted"\\slash'),
          status: 'success',
          compactionSummary: '摘要🙂\n"quoted"',
          createdAt: 300,
          updatedAt: 300
        },
        {
          id: 'range-before',
          parentId: 'vroot-topic-range-a',
          topicId: 'topic-range-a',
          role: 'user',
          data: mainText('before'),
          status: 'success',
          createdAt: 99,
          updatedAt: 99
        },
        {
          id: 'range-after',
          parentId: 'vroot-topic-range-a',
          topicId: 'topic-range-a',
          role: 'user',
          data: mainText('after'),
          status: 'success',
          createdAt: 301,
          updatedAt: 301
        },
        {
          id: 'range-message-deleted',
          parentId: 'vroot-topic-range-a',
          topicId: 'topic-range-a',
          role: 'assistant',
          data: mainText('deleted message'),
          status: 'success',
          createdAt: 200,
          updatedAt: 200,
          deletedAt: 1
        },
        {
          id: 'range-topic-deleted',
          parentId: 'vroot-topic-range-deleted',
          topicId: 'topic-range-deleted',
          role: 'assistant',
          data: mainText('deleted topic'),
          status: 'success',
          createdAt: 200,
          updatedAt: 200
        }
      ])

      const firstPage = messageService.listLiveCreatedInRangeMetadataPage({ fromMs: 100, toMs: 300, limit: 2 })
      const secondPage = messageService.listLiveCreatedInRangeMetadataPage({
        fromMs: 100,
        toMs: 300,
        limit: 2,
        cursor: firstPage.nextCursor
      })

      expect(firstPage.items.map((message) => message.id)).toEqual(['range-end', 'range-tie-a'])
      expect(secondPage.items.map((message) => message.id)).toEqual(['range-tie-z', 'range-start'])
      expect(secondPage.nextCursor).toBeUndefined()
      expect([...firstPage.items, ...secondPage.items].map((message) => message.createdAt)).toEqual([
        '1970-01-01T00:00:00.300Z',
        '1970-01-01T00:00:00.200Z',
        '1970-01-01T00:00:00.200Z',
        '1970-01-01T00:00:00.100Z'
      ])
      const scopedPage = messageService.listLiveCreatedInRangeMetadataPage({
        fromMs: 100,
        toMs: 300,
        topicId: 'topic-range-a',
        limit: 10
      })
      expect(scopedPage.items.map((message) => message.id)).toEqual(['range-tie-a', 'range-start'])
      for (const metadata of [...firstPage.items, ...secondPage.items]) {
        const entity = messageService.getById(metadata.id)
        expect(metadata).not.toHaveProperty('data')
        expect(metadata.topicId).toBe(entity.topicId)
        expect(metadata.entityJsonBytes).toBe(Buffer.byteLength(JSON.stringify(entity), 'utf8'))
      }
    })

    it('plans the global keyset range walk without a temporary order-by sort', () => {
      const plan = dbh.sqlite
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT message.id
           FROM message
           INNER JOIN topic ON message.topic_id = topic.id
           WHERE message.created_at >= ?
             AND message.created_at <= ?
             AND message.deleted_at IS NULL
             AND topic.deleted_at IS NULL
             AND message.role != 'root'
             AND (message.created_at < ? OR (message.created_at = ? AND message.id > ?))
           ORDER BY message.created_at DESC, message.id ASC
           LIMIT ?`
        )
        .all(100, 300, 200, 200, 'cursor-id', 101) as Array<{ detail: string }>

      expect(plan.some(({ detail }) => detail.includes('USING INDEX message_created_at_id_idx'))).toBe(true)
      expect(plan.some(({ detail }) => detail.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(false)
    })
  })

  describe('markMessagesError', () => {
    async function seedStatuses() {
      await dbh.db.insert(topicTable).values({
        id: 'topic-e',
        activeNodeId: 'm-a',
        orderKey: 'c0',
        lastActivityAt: 120,
        createdAt: 100,
        updatedAt: 120
      })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-e', [
          {
            id: 'm-a',
            parentId: null,
            topicId: 'topic-e',
            role: 'assistant',
            data: mainText(''),
            status: 'pending',
            siblingsGroupId: 1,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'm-b',
            parentId: null,
            topicId: 'topic-e',
            role: 'assistant',
            data: mainText(''),
            status: 'pending',
            siblingsGroupId: 2,
            createdAt: 110,
            updatedAt: 110
          },
          {
            id: 'm-keep',
            parentId: null,
            topicId: 'topic-e',
            role: 'assistant',
            data: mainText('done'),
            status: 'success',
            siblingsGroupId: 3,
            createdAt: 120,
            updatedAt: 120
          }
        ])
      )
    }

    const statusOf = async (id: string) => {
      const [row] = await dbh.db.select().from(messageTable).where(eq(messageTable.id, id))
      return row?.status
    }

    it('flips only the listed rows to error and leaves others untouched', async () => {
      await seedStatuses()

      messageService.markMessagesError(['m-a', 'm-b'])

      expect(await statusOf('m-a')).toBe('error')
      expect(await statusOf('m-b')).toBe('error')
      expect(await statusOf('m-keep')).toBe('success')
      expect(topicService.getById('topic-e').lastActivityAt).toBe('1970-01-01T00:00:00.120Z')

      expect(messageService.getById('m-a').data.parts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'data-error',
            data: expect.objectContaining({ i18nKey: 'turn.orphaned_by_restart', errorSource: 'local' })
          })
        ])
      )
      // Calling again must not append a duplicate sentinel.
      messageService.markMessagesError(['m-a'])
      expect(messageService.getById('m-a').data.parts?.filter((p) => p.type === 'data-error')).toHaveLength(1)
    })

    it('attaches turn.persist_failed sentinel in markAssistantMessageTerminalError and allows retry reset', async () => {
      await seedStatuses()

      messageService.markAssistantMessageTerminalError('m-a')

      const marked = messageService.getById('m-a')
      expect(marked.status).toBe('error')
      expect(marked.data.parts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'data-error',
            data: expect.objectContaining({ i18nKey: 'turn.persist_failed', errorSource: 'local' })
          })
        ])
      )
      // A downgraded/terminalized error row remains eligible for in-place retry.
      const reset = messageService.resetAssistantForRetry('m-a')
      expect(reset.status).toBe('pending')
      expect(reset.data.parts).toEqual([])
    })

    it('is a no-op for an empty id list', async () => {
      await seedStatuses()

      messageService.markMessagesError([])

      expect(await statusOf('m-a')).toBe('pending')
    })
  })

  describe('delete — context reply inheritance', () => {
    it.each([
      ['m-a1', 'm-a2'],
      ['m-a2', 'm-a3'],
      ['m-a3', 'm-a2']
    ])('hands context from %s to its visual neighbour %s', async (targetId, expectedId) => {
      await seedMultiModelTree()
      const source = dbh.db.select().from(messageTable).where(eq(messageTable.id, 'm-a1')).get()!
      const { ftsRowid: _ftsRowid, ...sibling } = source
      dbh.db
        .insert(messageTable)
        .values({ ...sibling, id: 'm-a3', createdAt: 220 })
        .run()
      topicService.setActiveNode('topic-1', targetId)
      // The follow-up lives under the neighbour that inherits, so the branch has to run
      // through it down to that leaf instead of stopping where the deleted reply stood.
      expect(messageService.delete(targetId, false).newActiveNodeId).toBe('m-follow')
      expect(messageService.getBranchMessages('topic-1').items.map((item) => item.message.id)).toEqual([
        'm-root',
        expectedId,
        'm-follow'
      ])
    })

    it('chooses the previous live neighbour deterministically and clears obsolete context summaries', async () => {
      await seedMultiModelTree()
      const source = dbh.db.select().from(messageTable).where(eq(messageTable.id, 'm-a1')).get()!
      const { ftsRowid: _ftsRowid, ...sibling } = source
      dbh.db
        .insert(messageTable)
        .values([
          { ...sibling, id: 'm-a0', createdAt: 200 },
          { ...sibling, id: 'm-deleted', createdAt: 150, deletedAt: 160 },
          { ...sibling, id: 'm-other-group', siblingsGroupId: 2, createdAt: 100 }
        ])
        .run()
      dbh.db
        .update(messageTable)
        .set({ compactionSummary: 'old context', stats: { contextTokens: 99, totalTokens: 120 } })
        .where(eq(messageTable.id, 'm-follow'))
        .run()
      messageService.delete('m-a2', false)
      expect(messageService.getById('m-follow')).toMatchObject({
        parentId: 'm-a1',
        compactionSummary: null,
        stats: { totalTokens: 120 }
      })
      expect(messageService.getById('m-follow').stats).not.toHaveProperty('contextTokens')
      expect(messageService.getPathToNode('m-follow').map((message) => message.id)).toEqual([
        'm-root',
        'm-a1',
        'm-follow'
      ])
    })

    it('publishes by-ID changes for all descendants whose context was cleared', async () => {
      await seedMultiModelTree()
      dbh.db
        .insert(messageTable)
        .values({
          id: 'm-deep',
          topicId: 'topic-1',
          parentId: 'm-follow',
          role: 'assistant',
          data: mainText('deep reply'),
          status: 'success',
          siblingsGroupId: 0,
          compactionSummary: 'obsolete',
          stats: { contextTokens: 42 }
        })
        .run()
      notifyDataApiDataChangeMock.mockClear()

      messageService.delete('m-a2', false)

      expect(messageService.getById('m-deep').compactionSummary).toBeNull()
      expect(messageService.getById('m-deep').stats).not.toHaveProperty('contextTokens')
      const effects = notifyDataApiDataChangeMock.mock.calls.flatMap(([batch]) => batch)
      expect(effects.find((effect) => effect.endpoint === '/messages/:id')?.entityIds).toEqual(
        expect.arrayContaining(['m-a2', 'm-follow', 'm-deep'])
      )
    })

    it('clears descendant context when deleting the final inherited reply', async () => {
      await seedMultiModelTree()
      messageService.delete('m-a2', false)
      dbh.db
        .update(messageTable)
        .set({ compactionSummary: 'context from remaining reply', stats: { contextTokens: 99, totalTokens: 120 } })
        .where(eq(messageTable.id, 'm-follow'))
        .run()

      messageService.delete('m-a1', false)

      expect(messageService.getById('m-follow')).toMatchObject({
        parentId: 'm-root',
        compactionSummary: null,
        stats: { totalTokens: 120 }
      })
      expect(messageService.getById('m-follow').stats).not.toHaveProperty('contextTokens')
      const branch = messageService.getBranchMessages('topic-1')
      expect(branch.activeNodeId).toBe('m-follow')
      expect(branch.items.map((item) => item.message.id)).toEqual(['m-root', 'm-follow'])
    })

    it.each([0, 2])('does not inherit from an ungrouped or unrelated reply (group=%s)', async (group) => {
      await seedMultiModelTree()
      dbh.db.update(messageTable).set({ siblingsGroupId: group }).where(eq(messageTable.id, 'm-a1')).run()
      topicService.setActiveNode('topic-1', 'm-a2')
      // No group to inherit from: the follow-up is spliced onto the shared parent, and the
      // branch descends from that parent to it rather than truncating at the user message.
      expect(messageService.delete('m-a2', false).newActiveNodeId).toBe('m-follow')
      expect(messageService.getById('m-follow').parentId).toBe('m-root')
    })

    it('preserves explicit clear semantics', async () => {
      await seedMultiModelTree()
      topicService.setActiveNode('topic-1', 'm-a2')
      expect(messageService.delete('m-a2', false, 'clear').newActiveNodeId).toBeNull()
      expect(messageService.getById('m-follow').parentId).toBe('m-root')
      expect(messageService.getById('m-a1').id).toBe('m-a1')
    })

    it('preserves the successor existing children and avoids group collisions', async () => {
      await seedMultiModelTree()
      dbh.db
        .insert(messageTable)
        .values({
          id: 'other-follow',
          topicId: 'topic-1',
          parentId: 'm-a1',
          role: 'user',
          data: mainText('other branch'),
          status: 'success',
          siblingsGroupId: 3
        })
        .run()
      dbh.db.update(messageTable).set({ siblingsGroupId: 3 }).where(eq(messageTable.id, 'm-follow')).run()
      messageService.delete('m-a2', false)
      expect(messageService.getById('other-follow').parentId).toBe('m-a1')
      expect(messageService.getById('m-follow').parentId).toBe('m-a1')
      expect(messageService.getById('m-follow').siblingsGroupId).not.toBe(3)
      expect(messageService.getBranchMessages('topic-1').activeNodeId).toBe('m-follow')
    })

    it.each([false, true])('retains the group and context with descendants=%s', async (withDescendants) => {
      await seedMultiModelTree()
      topicService.setActiveNode('topic-1', withDescendants ? 'm-follow' : 'm-a2')
      const result = messageService.delete('m-a2', false)
      expect(result.deletedIds).toEqual(['m-a2'])
      expect(messageService.getById('m-follow').parentId).toBe('m-a1')
      const branch = messageService.getBranchMessages('topic-1', { includeSiblings: true })
      // Whether the view sat on the reply or on its follow-up, the surviving conversation
      // is the same — nothing below the deleted reply may drop out of the branch.
      expect(branch.items.map((item) => item.message.id)).toEqual(['m-root', 'm-a1', 'm-follow'])
      expect(branch.activeNodeId).toBe('m-follow')
    })

    it('does not change the active branch when deleting another reply', async () => {
      await seedMultiModelTree()
      messageService.delete('m-a1', false)
      expect(messageService.getBranchMessages('topic-1').items.map((item) => item.message.id)).toEqual([
        'm-root',
        'm-a2',
        'm-follow'
      ])
    })

    it.each([false, true])(
      'keeps a surviving regenerated group on the branch when the active reply is deleted (cascade=%s)',
      async (cascade) => {
        // m-root already carries the group-1 replies; m-regen is a later regeneration, so
        // deleting it leaves no group member to inherit from — only the shared parent.
        await seedMultiModelTree()
        await dbh.db.insert(messageTable).values({
          id: 'm-regen',
          parentId: 'm-root',
          topicId: 'topic-1',
          role: 'assistant',
          data: mainText('regenerated reply'),
          status: 'success',
          siblingsGroupId: 2,
          createdAt: 400,
          updatedAt: 400
        })
        topicService.setActiveNode('topic-1', 'm-regen')

        messageService.delete('m-regen', cascade)

        const branch = messageService.getBranchMessages('topic-1', { includeSiblings: true })
        expect(branch.items.map((item) => item.message.id)).toEqual(['m-root', 'm-a2', 'm-follow'])
        expect(branch.items[1].siblingsGroup?.map((sibling) => sibling.id)).toEqual(['m-a1'])
      }
    )
  })

  describe('getBranchMessages — regression for raw SQL casing bug', () => {
    it('returns camelCase fields (parentId, siblingsGroupId) for path messages', async () => {
      await seedMultiModelTree()

      const result = messageService.getBranchMessages('topic-1', { includeSiblings: true })

      expect(result.activeNodeId).toBe('m-follow')
      expect(result.items.map((i) => i.message.id)).toEqual(['m-root', 'm-a2', 'm-follow'])

      const a2Item = result.items.find((i) => i.message.id === 'm-a2')!
      expect(a2Item.message.parentId).toBe('m-root')
      expect(a2Item.message.siblingsGroupId).toBe(1)
      expect(a2Item.message.modelId).toBe(createUniqueModelId('provider-b', 'model-B'))

      // Sibling (a1) should be surfaced via the siblings batch query
      expect(a2Item.siblingsGroup).toBeDefined()
      expect(a2Item.siblingsGroup!.map((s) => s.id)).toEqual(['m-a1'])
      expect(a2Item.siblingsGroup![0].siblingsGroupId).toBe(1)
      expect(a2Item.siblingsGroup![0].parentId).toBe('m-root')
    })

    it('returns rooted path with non-null parentId for every item', async () => {
      await seedMultiModelTree()

      const result = messageService.getBranchMessages('topic-1', { includeSiblings: false })

      // The virtual root is excluded from the path, so every returned item — including
      // the first-turn head — has a non-null parentId.
      for (const item of result.items) {
        expect(item.message.parentId).toEqual(expect.any(String))
      }
    })

    it('rejects an explicit node outside the requested topic', async () => {
      await dbh.db.insert(topicTable).values([
        { id: 'topic-1', activeNodeId: null, orderKey: 'a0' },
        { id: 'topic-2', activeNodeId: 'other-node', orderKey: 'a1' }
      ])
      await dbh.db.insert(messageTable).values(
        withRoot('topic-2', [
          {
            id: 'other-node',
            parentId: null,
            topicId: 'topic-2',
            role: 'user',
            data: mainText('other'),
            status: 'success',
            siblingsGroupId: 0
          }
        ])
      )

      let err: unknown
      try {
        messageService.getBranchMessages('topic-1', { nodeId: 'other-node' })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.NOT_FOUND
      })
    })

    it('pages older history through nextCursor and rejects a cursor off the active path', async () => {
      const message = (id: string, parentId: string | null, createdAt: number) => ({
        id,
        parentId,
        topicId: 'topic-paged',
        role: 'user' as const,
        data: mainText(id),
        status: 'success' as const,
        siblingsGroupId: 0,
        createdAt,
        updatedAt: createdAt
      })
      await dbh.db.insert(topicTable).values({ id: 'topic-paged', activeNodeId: 'c5', orderKey: 'paged' })
      await dbh.db
        .insert(messageTable)
        .values(
          withRoot('topic-paged', [
            message('c1', null, 100),
            message('c2', 'c1', 200),
            message('c3', 'c2', 300),
            message('c4', 'c3', 400),
            message('c5', 'c4', 500),
            message('side', 'c3', 600)
          ])
        )
      const page = (cursor?: string) => {
        const result = messageService.getBranchMessages('topic-paged', { limit: 2, cursor, includeSiblings: false })
        return { ids: result.items.map((item) => item.message.id), nextCursor: result.nextCursor }
      }

      expect(page()).toEqual({ ids: ['c4', 'c5'], nextCursor: 'c4' })
      expect(page('c4')).toEqual({ ids: ['c2', 'c3'], nextCursor: 'c2' })
      expect(page('c2')).toEqual({ ids: ['c1'], nextCursor: undefined })
      expect(() => page('side')).toThrowError(expect.objectContaining({ code: ErrorCode.NOT_FOUND }))
    })

    it('returns no nextCursor when the newest page already reaches the first turn', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-full', activeNodeId: 'f2', orderKey: 'full' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-full', [
          { id: 'f1', parentId: null, topicId: 'topic-full', role: 'user', data: mainText('f1'), status: 'success' },
          {
            id: 'f2',
            parentId: 'f1',
            topicId: 'topic-full',
            role: 'assistant',
            data: mainText('f2'),
            status: 'success'
          }
        ])
      )

      const result = messageService.getBranchMessages('topic-full', { limit: 2, includeSiblings: false })

      expect(result.items.map((item) => item.message.id)).toEqual(['f1', 'f2'])
      expect(result.nextCursor).toBeUndefined()
    })
  })

  describe('search', () => {
    it('finds code in a fenced example by component name', async () => {
      const message = messageService.create('topic-code', {
        parentId: await seedTopicWithRoot('topic-code'),
        role: 'user',
        data: partsText('```tsx\n<CheckoutForm />\n```'),
        status: 'success'
      })

      expect(messageService.search({ q: 'CheckoutForm' }).items).toMatchObject([
        { messageId: message.id, snippet: expect.stringContaining('<CheckoutForm />') }
      ])
    })

    it('finds code in a quoted fenced example by component name', async () => {
      const message = messageService.create('topic-quoted-code', {
        parentId: await seedTopicWithRoot('topic-quoted-code'),
        role: 'user',
        data: partsText('> ```jsx\n> <MCV_QuotedCheckout />\n> ```'),
        status: 'success'
      })

      expect(messageService.search({ q: 'MCV_QuotedCheckout' }).items).toMatchObject([
        { messageId: message.id, snippet: expect.stringContaining('<MCV_QuotedCheckout />') }
      ])
    })

    it('finds code in a fenced example with a longer closing fence', async () => {
      const message = messageService.create('topic-long-fence-code', {
        parentId: await seedTopicWithRoot('topic-long-fence-code'),
        role: 'user',
        data: partsText('```jsx\n<MCV_LongFenceCheckout />\n````'),
        status: 'success'
      })

      expect(messageService.search({ q: 'MCV_LongFenceCheckout' }).items).toMatchObject([
        { messageId: message.id, snippet: expect.stringContaining('<MCV_LongFenceCheckout />') }
      ])
    })

    it.each([
      {
        label: 'bare JSX tag via search_regexp path',
        topicId: 'topic-raw-bare-underscore',
        text: 'Render <MCV_RawCheckout /> here.',
        q: 'MCV_RawCheckout'
      },
      {
        label: 'bare JSX tag via FTS MATCH path',
        topicId: 'topic-raw-bare-tag',
        text: 'Render <RawCheckoutTag /> here.',
        q: 'RawCheckoutTag'
      }
    ])('retains raw-only matches for $label', async ({ topicId, text, q }) => {
      const message = messageService.create(topicId, {
        parentId: await seedTopicWithRoot(topicId),
        role: 'user',
        data: partsText(text),
        status: 'success'
      })

      expect(messageService.search({ q }).items).toMatchObject([{ messageId: message.id }])
    })

    it.each(['Москва', 'москва', 'мо'])('finds Cyrillic text in a topic message for %s', async (q) => {
      const topicId = 'topic-unicode'
      const text = 'Москва — столица России.'
      const message = messageService.create(topicId, {
        parentId: await seedTopicWithRoot(topicId),
        role: 'user',
        data: partsText(text),
        status: 'success'
      })

      expect(messageService.search({ q }).items).toMatchObject([{ messageId: message.id, snippet: text }])
    })

    it('searches v2 parts text and returns message snippets', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-search', activeNodeId: 'm-search-1', orderKey: 's0' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-search', [
          {
            id: 'm-search-1',
            parentId: null,
            topicId: 'topic-search',
            role: 'assistant',
            data: partsText('The v2 parts payload contains a unique needle.'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'm-search-2',
            parentId: 'm-search-1',
            topicId: 'topic-search',
            role: 'assistant',
            data: partsText('No matching term here.'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 200,
            updatedAt: 200
          }
        ])
      )

      const result = messageService.search({ q: 'needle' })

      expect(result.items).toHaveLength(1)
      expect(result.nextCursor).toBeUndefined()
      expect(result.items[0]).toMatchObject({
        messageId: 'm-search-1',
        topicId: 'topic-search',
        topicName: '',
        topicAssistantId: undefined,
        role: 'assistant',
        topicCreatedAt: expect.any(String),
        topicUpdatedAt: expect.any(String)
      })
      expect(result.items[0].snippet).toContain('unique needle')
      expect(result.items[0].createdAt).toBe('1970-01-01T00:00:00.100Z')

      const stored = await dbh.db
        .select({ searchableText: messageTable.searchableText })
        .from(messageTable)
        .where(eq(messageTable.id, 'm-search-1'))
      expect(stored[0].searchableText).toContain('unique needle')
    })

    it('uses substring matching for terms that FTS would treat as whole tokens', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-substring', activeNodeId: 'm-substring-2', orderKey: 's5' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-substring', [
          {
            id: 'm-substring-1',
            parentId: null,
            topicId: 'topic-substring',
            role: 'assistant',
            data: partsText('abcneedledef is embedded in a larger token.'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'm-substring-2',
            parentId: 'm-substring-1',
            topicId: 'topic-substring',
            role: 'assistant',
            data: partsText('needle appears as a separate token too.'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 200,
            updatedAt: 200
          }
        ])
      )

      const result = messageService.search({ q: 'needle' })

      expect(result.items.map((item) => item.messageId)).toEqual(['m-substring-2', 'm-substring-1'])
    })

    it('requires all search terms to match a message', async () => {
      await dbh.db
        .insert(topicTable)
        .values({ id: 'topic-search-and', activeNodeId: 'm-search-and-2', orderKey: 'sa0' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-search-and', [
          {
            id: 'm-search-and-1',
            parentId: null,
            topicId: 'topic-search-and',
            role: 'assistant',
            data: partsText('alpha needle appear together.'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'm-search-and-2',
            parentId: 'm-search-and-1',
            topicId: 'topic-search-and',
            role: 'assistant',
            data: partsText('needle appears without the other term.'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 200,
            updatedAt: 200
          }
        ])
      )

      const result = messageService.search({ q: 'alpha needle' })

      expect(result.items.map((item) => item.messageId)).toEqual(['m-search-and-1'])
    })

    it('treats LIKE wildcards as literal search text after FTS prefiltering', async () => {
      await dbh.db
        .insert(topicTable)
        .values({ id: 'topic-search-literal', activeNodeId: 'm-search-literal-2', orderKey: 'sl0' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-search-literal', [
          {
            id: 'm-search-literal-1',
            parentId: null,
            topicId: 'topic-search-literal',
            role: 'assistant',
            data: partsText('Save 50`%` off today.'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'm-search-literal-2',
            parentId: 'm-search-literal-1',
            topicId: 'topic-search-literal',
            role: 'assistant',
            data: partsText('Save 50X off today.'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 200,
            updatedAt: 200
          },
          {
            id: 'm-search-literal-3',
            parentId: 'm-search-literal-2',
            topicId: 'topic-search-literal',
            role: 'assistant',
            data: partsText('Save 50_ off today.'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 300,
            updatedAt: 300
          }
        ])
      )

      const percentResult = messageService.search({ q: '50%' })
      const underscoreResult = messageService.search({ q: '50_' })

      expect(percentResult.items.map((item) => item.messageId)).toEqual(['m-search-literal-1'])
      expect(underscoreResult.items.map((item) => item.messageId)).toEqual(['m-search-literal-3'])
    })

    it('uses the message FTS index as the search candidate source', async () => {
      await dbh.db
        .insert(topicTable)
        .values({ id: 'topic-fts-candidate', activeNodeId: 'm-fts-candidate', orderKey: 'sf0' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-fts-candidate', [
          {
            id: 'm-fts-candidate',
            parentId: null,
            topicId: 'topic-fts-candidate',
            role: 'assistant',
            data: partsText('needle exists in the base message text.'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          }
        ])
      )

      const ftsRow = dbh.sqlite
        .prepare('SELECT fts_rowid, searchable_text FROM message WHERE id = ?')
        .get('m-fts-candidate') as { fts_rowid: number; searchable_text: string }
      dbh.sqlite
        .prepare(
          `INSERT INTO message_fts(message_fts, rowid, searchable_text)
              VALUES ('delete', ?, ?)`
        )
        .run(ftsRow.fts_rowid, ftsRow.searchable_text)

      let result: Awaited<ReturnType<typeof messageService.search>>
      try {
        result = messageService.search({ q: 'needle' })
      } finally {
        dbh.sqlite.prepare(`INSERT INTO message_fts(message_fts) VALUES ('rebuild')`).run()
      }

      expect(result.items).toEqual([])
    })

    it('defaults message search to substring matching', async () => {
      await dbh.db
        .insert(topicTable)
        .values({ id: 'topic-substring-default', activeNodeId: 'm-substring-default', orderKey: 'sd0' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-substring-default', [
          {
            id: 'm-substring-default',
            parentId: null,
            topicId: 'topic-substring-default',
            role: 'assistant',
            data: partsText('abcneedledef is embedded in a larger token.'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          }
        ])
      )

      const result = messageService.search({ q: 'needle' })

      expect(result.items.map((item) => item.messageId)).toEqual(['m-substring-default'])
    })

    it('filters substring search by topic id', async () => {
      await dbh.db.insert(topicTable).values([
        { id: 'topic-substring-filter', activeNodeId: 'm-substring-filter-target', orderKey: 'sf0' },
        { id: 'topic-substring-other', activeNodeId: 'm-substring-filter-other', orderKey: 'sf1' }
      ])
      await dbh.db.insert(messageTable).values([
        ...withRoot('topic-substring-filter', [
          {
            id: 'm-substring-filter-target',
            parentId: null,
            topicId: 'topic-substring-filter',
            role: 'assistant',
            data: partsText('needle appears in the target topic.'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 200,
            updatedAt: 200
          }
        ]),
        ...withRoot('topic-substring-other', [
          {
            id: 'm-substring-filter-other',
            parentId: null,
            topicId: 'topic-substring-other',
            role: 'assistant',
            data: partsText('needle appears in another topic too.'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 300,
            updatedAt: 300
          }
        ])
      ])

      const result = messageService.search({
        q: 'needle',
        topicId: 'topic-substring-filter'
      })

      expect(result.items.map((item) => item.messageId)).toEqual(['m-substring-filter-target'])
    })

    it('filters substring search by createdAtFrom', async () => {
      await dbh.db
        .insert(topicTable)
        .values({ id: 'topic-created-substring', activeNodeId: 'm-created-new', orderKey: 'cf0' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-created-substring', [
          {
            id: 'm-created-old',
            parentId: null,
            topicId: 'topic-created-substring',
            role: 'assistant',
            data: partsText('needle in an older answer'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 500
          },
          {
            id: 'm-created-new',
            parentId: null,
            topicId: 'topic-created-substring',
            role: 'assistant',
            data: partsText('needle in a newer answer'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 300,
            updatedAt: 300
          }
        ])
      )

      const result = messageService.search({
        q: 'needle',
        createdAtFrom: '1970-01-01T00:00:00.250Z'
      })

      expect(result.items.map((item) => item.messageId)).toEqual(['m-created-new'])
    })

    it('orders matches by newest message before applying limit', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-order', activeNodeId: 'm-order-new', orderKey: 's2' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-order', [
          {
            id: 'm-order-old',
            parentId: null,
            topicId: 'topic-order',
            role: 'assistant',
            data: partsText('needle in an older answer'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'm-order-new',
            parentId: null,
            topicId: 'topic-order',
            role: 'assistant',
            data: partsText('needle in a newer answer'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 300,
            updatedAt: 300
          }
        ])
      )

      const result = messageService.search({ q: 'needle', limit: 1 })

      expect(result.items.map((item) => item.messageId)).toEqual(['m-order-new'])
    })

    it('searches visible code parts', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-code', activeNodeId: 'm-code-1', orderKey: 's4' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-code', [
          {
            id: 'm-code-1',
            parentId: null,
            topicId: 'topic-code',
            role: 'assistant',
            data: partsCode('const searchableCodeNeedle = true'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          }
        ])
      )

      const result = messageService.search({ q: 'searchableCodeNeedle' })

      expect(result.items.map((item) => item.messageId)).toEqual(['m-code-1'])
      expect(result.items[0].snippet).toContain('searchableCodeNeedle')
    })

    it('uses message id as the cursor tiebreaker when createdAt values match', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-page-tie', activeNodeId: 'm-page-tie-3', orderKey: 'st0' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-page-tie', [
          {
            id: 'm-page-tie-1',
            parentId: null,
            topicId: 'topic-page-tie',
            role: 'assistant',
            data: partsText('needle tie one'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'm-page-tie-2',
            parentId: 'm-page-tie-1',
            topicId: 'topic-page-tie',
            role: 'assistant',
            data: partsText('needle tie two'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'm-page-tie-3',
            parentId: 'm-page-tie-2',
            topicId: 'topic-page-tie',
            role: 'assistant',
            data: partsText('needle tie three'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          }
        ])
      )

      const firstPage = messageService.search({ q: 'needle', limit: 2 })
      const secondPage = messageService.search({
        q: 'needle',
        limit: 2,
        cursor: firstPage.nextCursor
      })

      expect(firstPage.items.map((item) => item.messageId)).toEqual(['m-page-tie-3', 'm-page-tie-2'])
      expect(firstPage.nextCursor).toBe('100:m-page-tie-2')
      expect(secondPage.items.map((item) => item.messageId)).toEqual(['m-page-tie-1'])
      expect(secondPage.nextCursor).toBeUndefined()
    })

    it('returns a cursor for the next search result page', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-page', activeNodeId: 'm-page-3', orderKey: 's6' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-page', [
          {
            id: 'm-page-1',
            parentId: null,
            topicId: 'topic-page',
            role: 'assistant',
            data: partsText('needle page one'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'm-page-2',
            parentId: 'm-page-1',
            topicId: 'topic-page',
            role: 'assistant',
            data: partsText('needle page two'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 200,
            updatedAt: 200
          },
          {
            id: 'm-page-3',
            parentId: 'm-page-2',
            topicId: 'topic-page',
            role: 'assistant',
            data: partsText('needle page three'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 300,
            updatedAt: 300
          }
        ])
      )

      const firstPage = messageService.search({ q: 'needle', limit: 2 })
      await dbh.db.update(messageTable).set({ deletedAt: 400 }).where(eq(messageTable.id, 'm-page-2'))
      const secondPage = messageService.search({
        q: 'needle',
        limit: 2,
        cursor: firstPage.nextCursor
      })

      expect(firstPage.items.map((item) => item.messageId)).toEqual(['m-page-3', 'm-page-2'])
      expect(firstPage.nextCursor).toBeDefined()
      expect(secondPage.items.map((item) => item.messageId)).toEqual(['m-page-1'])
      expect(secondPage.nextCursor).toBeUndefined()
    })

    it('rejects malformed search cursors', async () => {
      let err1: unknown
      try {
        messageService.search({ q: 'needle', cursor: 'not-a-cursor' })
      } catch (e) {
        err1 = e
      }
      expect(err1).toMatchObject({
        code: 'VALIDATION_ERROR'
      })

      let err2: unknown
      try {
        messageService.search({ q: 'needle', cursor: 'abc:m-search-1' })
      } catch (e) {
        err2 = e
      }
      expect(err2).toMatchObject({
        code: 'VALIDATION_ERROR'
      })
    })
  })

  describe('getTree — regression for raw SQL casing bug', () => {
    it('returns tree nodes with correct parentId and groups multi-model siblings', async () => {
      await seedMultiModelTree()

      const result = messageService.getTree('topic-1')

      expect(result.activeNodeId).toBe('m-follow')

      expect(result.siblingsGroups).toHaveLength(1)
      const group = result.siblingsGroups[0]
      expect(group.parentId).toBe('m-root')
      expect(group.siblingsGroupId).toBe(1)
      expect(group.nodes.map((n) => n.id).sort()).toEqual(['m-a1', 'm-a2'])

      const rootNode = result.nodes.find((n) => n.id === 'm-root')
      const followNode = result.nodes.find((n) => n.id === 'm-follow')
      expect(rootNode?.parentId).toBe('vroot-topic-1')
      expect(followNode?.parentId).toBe('m-a2')

      // Regression: preview is derived from data.parts text (was always '' when it read data.blocks).
      expect(rootNode?.preview).toBe('hi')
      expect(followNode?.preview).toBe('follow up')
    })

    it('uses v2 parts text for tree node preview', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-preview', activeNodeId: 'm-preview', orderKey: 'preview' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-preview', [
          {
            id: 'm-preview',
            parentId: null,
            topicId: 'topic-preview',
            role: 'assistant',
            data: partsText('The v2 parts payload should be visible in the tree preview.'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          }
        ])
      )

      const result = messageService.getTree('topic-preview')

      expect(result.nodes.find((node) => node.id === 'm-preview')?.preview).toContain('v2 parts payload')
    })

    it('projects clear-context markers into tree nodes', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-clear', activeNodeId: 'clear-1', orderKey: 'clear' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-clear', [
          {
            id: 'clear-1',
            parentId: null,
            topicId: 'topic-clear',
            role: 'user',
            data: { parts: [{ type: 'data-clear', data: {} }] },
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          }
        ])
      )

      const result = messageService.getTree('topic-clear')

      expect(result.nodes.find((node) => node.id === 'clear-1')?.isContextBoundary).toBe(true)
    })

    it('returns every same-topic root tree even when roots are not in a sibling group', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-multi-root', activeNodeId: 'a-second', orderKey: 'roots' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-multi-root', [
          {
            id: 'u-first',
            parentId: null,
            topicId: 'topic-multi-root',
            role: 'user',
            data: mainText('first root'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'a-first',
            parentId: 'u-first',
            topicId: 'topic-multi-root',
            role: 'assistant',
            data: mainText('first answer'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 200,
            updatedAt: 200
          },
          {
            id: 'u-second',
            parentId: null,
            topicId: 'topic-multi-root',
            role: 'user',
            data: mainText('second root'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 300,
            updatedAt: 300
          },
          {
            id: 'a-second',
            parentId: 'u-second',
            topicId: 'topic-multi-root',
            role: 'assistant',
            data: mainText('second answer'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 400,
            updatedAt: 400
          }
        ])
      )

      const result = messageService.getTree('topic-multi-root')

      expect(result.siblingsGroups).toHaveLength(0)
      expect(result.nodes.map((node) => [node.id, node.parentId])).toEqual([
        ['u-first', 'vroot-topic-multi-root'],
        ['a-first', 'u-first'],
        ['u-second', 'vroot-topic-multi-root'],
        ['a-second', 'u-second']
      ])
      expect(result.activeNodeId).toBe('a-second')
    })

    it('returns every node of a topic larger than the SQLite bound-variable limit', async () => {
      const count = 33_000
      const rows = withRoot(
        'topic-large',
        Array.from({ length: count }, (_, i) => ({
          id: `m-${i}`,
          parentId: null,
          topicId: 'topic-large',
          role: 'user' as const,
          data: mainText(`message ${i}`),
          status: 'success' as const,
          siblingsGroupId: 0,
          createdAt: 100 + i,
          updatedAt: 100 + i
        }))
      )
      await dbh.db.insert(topicTable).values({ id: 'topic-large', activeNodeId: `m-${count - 1}`, orderKey: 'large' })
      for (let i = 0; i < rows.length; i += 500) {
        await dbh.db.insert(messageTable).values(rows.slice(i, i + 500))
      }

      const result = messageService.getTree('topic-large')

      expect(result.nodes).toHaveLength(count)
      expect(result.activeNodeId).toBe(`m-${count - 1}`)
    })

    it('returns a linear conversation deeper than the JS call stack in path order', async () => {
      const count = 20_000
      const rows = withRoot(
        'topic-deep',
        Array.from({ length: count }, (_, i) => ({
          id: `d-${i}`,
          parentId: i === 0 ? null : `d-${i - 1}`,
          topicId: 'topic-deep',
          role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
          data: mainText(`message ${i}`),
          status: 'success' as const,
          siblingsGroupId: 0,
          createdAt: 100 + i,
          updatedAt: 100 + i
        }))
      )
      await dbh.db.insert(topicTable).values({ id: 'topic-deep', activeNodeId: `d-${count - 1}`, orderKey: 'deep' })
      for (let i = 0; i < rows.length; i += 500) {
        await dbh.db.insert(messageTable).values(rows.slice(i, i + 500))
      }

      const result = messageService.getTree('topic-deep')

      expect(result.nodes.map((node) => node.id)).toEqual(Array.from({ length: count }, (_, i) => `d-${i}`))
    })

    it('stops an off-path branch at TREE_OFF_PATH_DEPTH_LIMIT levels', async () => {
      const chainLength = TREE_OFF_PATH_DEPTH_LIMIT + 500
      const rows = withRoot('topic-off-path', [
        treeRow('topic-off-path', 'u0', null, 0),
        treeRow('topic-off-path', 'a0', 'u0', 1),
        ...Array.from({ length: chainLength }, (_, i) =>
          treeRow('topic-off-path', `x${i}`, i === 0 ? 'u0' : `x${i - 1}`, 2 + i)
        )
      ])
      await dbh.db.insert(topicTable).values({ id: 'topic-off-path', activeNodeId: 'a0', orderKey: 'off-path' })
      for (let i = 0; i < rows.length; i += 500) {
        await dbh.db.insert(messageTable).values(rows.slice(i, i + 500))
      }

      const ids = new Set(messageService.getTree('topic-off-path').nodes.map((node) => node.id))

      expect(ids.has('a0')).toBe(true)
      // u0 is level 0, so x(n) sits at level n + 1.
      expect(ids.has(`x${TREE_OFF_PATH_DEPTH_LIMIT - 2}`)).toBe(true)
      expect(ids.has(`x${TREE_OFF_PATH_DEPTH_LIMIT - 1}`)).toBe(false)
      expect(ids.size).toBe(2 + TREE_OFF_PATH_DEPTH_LIMIT - 1)
    })

    it('keeps an active path past the depth limit whole, with its direct children only', async () => {
      const pathLength = TREE_OFF_PATH_DEPTH_LIMIT + 500
      const sideParent = `p${TREE_OFF_PATH_DEPTH_LIMIT + 100}`
      const rows = withRoot('topic-deep-active', [
        ...Array.from({ length: pathLength }, (_, i) =>
          treeRow('topic-deep-active', `p${i}`, i === 0 ? null : `p${i - 1}`, i)
        ),
        treeRow('topic-deep-active', 'side', sideParent, pathLength),
        treeRow('topic-deep-active', 'side-child', 'side', pathLength + 1)
      ])
      await dbh.db
        .insert(topicTable)
        .values({ id: 'topic-deep-active', activeNodeId: `p${pathLength - 1}`, orderKey: 'deep-active' })
      for (let i = 0; i < rows.length; i += 500) {
        await dbh.db.insert(messageTable).values(rows.slice(i, i + 500))
      }

      const ids = new Set(messageService.getTree('topic-deep-active').nodes.map((node) => node.id))

      expect(ids.has(`p${pathLength - 1}`)).toBe(true)
      expect(ids.has('side')).toBe(true)
      expect(ids.has('side-child')).toBe(false)
      expect(ids.size).toBe(pathLength + 1)
    })
  })

  it('keeps a saved edit when an inline translation finishes or is removed', async () => {
    const fileId = '019606a0-0000-7000-8000-00000000fa08'
    await seedTopicWithRoot('topic-translation')
    await seedFileEntry(fileId)
    const data = partsWithPersistedToolOutput(fileId)
    const { id } = messageService.create('topic-translation', { role: 'assistant', status: 'success', data })
    const translation = { content: 'Translated', targetLanguage: 'en-us' }
    messageService.update(id, { translation: { ...translation, content: '' } })
    const parts = messageService.getById(id).data.parts!
    const edited = { type: 'text' as const, text: 'Edited' }
    messageService.update(id, { data: { parts: [edited, ...parts.slice(1)] } })

    const route = messageHandlers['/messages/:id']
    const reply = await route.PATCH({ params: { id }, query: undefined, body: { translation } })
    const translated = { type: 'data-translation', data: translation }
    expect(messageService.getById(id).data.parts).toEqual([edited, data.parts![1], translated])
    expect(reply).toMatchObject({
      data: { parts: [edited, { output: { $deferredToolResult: { messageId: id } } }, translated] }
    })

    await route.PATCH({ params: { id }, query: undefined, body: { translation: null } })
    expect(messageService.getById(id).data.parts).toEqual([edited, data.parts![1]])
    expect(dbh.db.select().from(chatMessageFileRefTable).all()).toMatchObject([{ sourceId: id, fileEntryId: fileId }])
  })

  describe('update — parent validation', () => {
    it('rejects a self-parent without persisting any part of the patch', async () => {
      const rootId = await seedTopicWithRoot('topic-parent')
      const message = messageService.create('topic-parent', {
        parentId: rootId,
        role: 'user',
        data: mainText('original'),
        status: 'success'
      })
      const before = messageService.getById(message.id)

      expect(() =>
        messageService.update(message.id, { parentId: message.id, data: mainText('must not persist') })
      ).toThrowError(expect.objectContaining({ code: ErrorCode.INVALID_OPERATION }))
      expect(messageService.getById(message.id)).toEqual(before)
    })

    it.each(['message', 'virtual root'])('rejects a foreign-topic %s without changing either tree', async (kind) => {
      const rootId = await seedTopicWithRoot('topic-parent')
      const foreignRootId = await seedTopicWithRoot('topic-foreign')
      const message = messageService.create('topic-parent', {
        parentId: rootId,
        role: 'user',
        data: mainText('original'),
        status: 'success'
      })
      const foreignMessage = messageService.create('topic-foreign', {
        parentId: foreignRootId,
        role: 'user',
        data: mainText('foreign'),
        status: 'success'
      })
      const originalTree = messageService.getTree('topic-parent')
      const foreignTree = messageService.getTree('topic-foreign')
      const before = messageService.getById(message.id)
      const parentId = kind === 'message' ? foreignMessage.id : foreignRootId

      expect(() => messageService.update(message.id, { parentId, data: mainText('must not persist') })).toThrowError(
        expect.objectContaining({ code: ErrorCode.INVALID_OPERATION })
      )
      expect(messageService.getById(message.id)).toEqual(before)
      expect(messageService.getTree('topic-parent')).toEqual(originalTree)
      expect(messageService.getTree('topic-foreign')).toEqual(foreignTree)
      messageService.clearTopicMessages('topic-foreign')
      expect(messageService.getById(message.id)).toEqual(before)
    })

    it('rejects a descendant parent without changing the branch', async () => {
      const { prompt, anchor, awaitingInput } = await seedAwaitingInputBranch('topic-parent')

      expect(() => messageService.update(prompt.id, { parentId: awaitingInput.id })).toThrowError(
        expect.objectContaining({ code: ErrorCode.INVALID_OPERATION })
      )
      expect(messageService.getPathToNode(awaitingInput.id).map((message) => message.id)).toEqual([
        prompt.id,
        anchor.id,
        awaitingInput.id
      ])
    })

    it.each(['message', 'virtual root'])('allows moving to a same-topic %s', async (kind) => {
      const { prompt, anchor, awaitingInput } = await seedAwaitingInputBranch('topic-parent')
      const rootId = messageService.getRootMessageIdTx(dbh.db, 'topic-parent')
      const parentId = kind === 'message' ? prompt.id : rootId

      const updated = messageService.update(awaitingInput.id, { parentId })

      expect(updated.parentId).toBe(parentId)
      expect(messageService.getById(awaitingInput.id).parentId).toBe(parentId)
      expect(messageService.getPathToNode(awaitingInput.id).map((message) => message.id)).toEqual(
        kind === 'message' ? [prompt.id, awaitingInput.id] : [awaitingInput.id]
      )
      expect(messageService.getById(anchor.id).parentId).toBe(prompt.id)
    })

    it('allows keeping the current parent while editing message data', async () => {
      const { prompt, anchor } = await seedAwaitingInputBranch('topic-parent')

      const updated = messageService.update(anchor.id, { parentId: prompt.id, data: mainText('edited') })

      expect(updated.parentId).toBe(prompt.id)
      expect(messageService.getById(anchor.id).data.parts).toEqual(mainText('edited').parts)
    })
  })

  describe('update — partial data patches', () => {
    it('preserves turnOptions when a patch sends only parts', async () => {
      const topicId = 'topic-turn-options'
      await seedTopicWithRoot(topicId)
      const message = messageService.create(topicId, {
        role: 'assistant',
        data: { ...mainText('answer'), turnOptions: { reasoningEffort: 'high', fastMode: true } },
        status: 'success'
      })

      const updated = messageService.update(message.id, { data: mainText('edited') })

      expect(updated.data.parts).toEqual(mainText('edited').parts)
      expect(updated.data.turnOptions).toEqual({ reasoningEffort: 'high', fastMode: true })
    })
  })

  describe('chat message file refs', () => {
    it('syncs refs when reserving a new user message with file parts', async () => {
      const topicId = 'topic-ref-reserve'
      const fileId = '019606a0-0000-7000-8000-00000000fa01'
      await seedTopicWithRoot(topicId)
      await seedFileEntry(fileId)

      const { userMessage } = messageService.createUserMessageWithPlaceholders({
        topicId,
        userMessage: { mode: 'create', dto: { role: 'user', data: partsWithFile(fileId), status: 'success' } },
        placeholders: [{ role: 'assistant', data: mainText(''), status: 'pending' }]
      })

      const refs = await dbh.db
        .select()
        .from(chatMessageFileRefTable)
        .where(eq(chatMessageFileRefTable.sourceId, userMessage.id))

      expect(refs).toHaveLength(1)
      expect(refs[0]).toMatchObject({ fileEntryId: fileId, sourceId: userMessage.id, role: 'attachment' })
    })

    it('replaces refs when message data changes', async () => {
      const topicId = 'topic-ref-update'
      const fileA = '019606a0-0000-7000-8000-00000000fa02'
      const fileB = '019606a0-0000-7000-8000-00000000fa03'
      await seedTopicWithRoot(topicId)
      await seedFileEntry(fileA)
      await seedFileEntry(fileB)

      const message = messageService.create(topicId, {
        role: 'user',
        data: partsWithFile(fileA),
        status: 'success'
      })
      messageService.update(message.id, { data: partsWithFile(fileB) })

      const refs = await dbh.db
        .select()
        .from(chatMessageFileRefTable)
        .where(eq(chatMessageFileRefTable.sourceId, message.id))

      expect(refs.map((ref) => ref.fileEntryId)).toEqual([fileB])
    })

    it('keeps file refs when a data patch omits parts', async () => {
      const topicId = 'topic-ref-partial-data'
      const fileId = '019606a0-0000-7000-8000-00000000fa0a'
      await seedTopicWithRoot(topicId)
      await seedFileEntry(fileId)

      const message = messageService.create(topicId, {
        role: 'user',
        data: partsWithFile(fileId),
        status: 'success'
      })
      messageService.update(message.id, { data: { turnOptions: { fastMode: true } } })

      const refs = await dbh.db
        .select()
        .from(chatMessageFileRefTable)
        .where(eq(chatMessageFileRefTable.sourceId, message.id))

      expect(refs.map((ref) => ref.fileEntryId)).toEqual([fileId])
      expect(messageService.getById(message.id).data.parts).toEqual(partsWithFile(fileId).parts)
    })

    it('syncs refs for edit-and-resend sibling messages', async () => {
      const topicId = 'topic-ref-sibling'
      const fileId = '019606a0-0000-7000-8000-00000000fa04'
      await seedTopicWithRoot(topicId)
      await seedFileEntry(fileId)

      const source = messageService.create(topicId, {
        role: 'user',
        data: mainText('original'),
        status: 'success'
      })
      const sibling = messageService.createSibling(source.id, partsWithFile(fileId))

      const refs = await dbh.db
        .select()
        .from(chatMessageFileRefTable)
        .where(eq(chatMessageFileRefTable.sourceId, sibling.id))

      expect(refs).toHaveLength(1)
      expect(refs[0]).toMatchObject({ fileEntryId: fileId, sourceId: sibling.id, role: 'attachment' })
    })

    it('drops file refs whose file_entry row is missing and keeps the message write successful', async () => {
      const topicId = 'topic-ref-missing-entry'
      const missingFileId = '019606a0-0000-7000-8000-00000000fa05'
      await seedTopicWithRoot(topicId)

      const message = messageService.create(topicId, {
        role: 'user',
        data: partsWithFile(missingFileId),
        status: 'success'
      })

      const refs = await dbh.db
        .select()
        .from(chatMessageFileRefTable)
        .where(eq(chatMessageFileRefTable.sourceId, message.id))
      expect(refs).toHaveLength(0)
      expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
        'Dropped chat message file refs without matching file_entry',
        expect.objectContaining({ messageId: message.id, dropped: 1, total: 1 })
      )
    })

    it('deduplicates repeated file parts for the same file_entry within one message', async () => {
      const topicId = 'topic-ref-dedupe'
      const fileId = '019606a0-0000-7000-8000-00000000fa06'
      await seedTopicWithRoot(topicId)
      await seedFileEntry(fileId)

      const message = messageService.create(topicId, {
        role: 'user',
        data: partsWithDuplicateFile(fileId),
        status: 'success'
      })

      const refs = await dbh.db
        .select()
        .from(chatMessageFileRefTable)
        .where(eq(chatMessageFileRefTable.sourceId, message.id))
      expect(refs).toHaveLength(1)
      expect(refs[0]).toMatchObject({ fileEntryId: fileId, sourceId: message.id, role: 'attachment' })
    })

    it('preserves existing refs when updating message metadata without data', async () => {
      const topicId = 'topic-ref-metadata-update'
      const fileId = '019606a0-0000-7000-8000-00000000fa07'
      await seedTopicWithRoot(topicId)
      await seedFileEntry(fileId)

      const message = messageService.create(topicId, {
        role: 'user',
        data: partsWithFile(fileId),
        status: 'success'
      })

      messageService.update(message.id, { status: 'error' })

      const refs = await dbh.db
        .select()
        .from(chatMessageFileRefTable)
        .where(eq(chatMessageFileRefTable.sourceId, message.id))
      expect(refs).toHaveLength(1)
      expect(refs[0]).toMatchObject({ fileEntryId: fileId, sourceId: message.id, role: 'attachment' })
    })

    it('preserves tool results when an edit echoes their previews, including repeated call IDs', async () => {
      const topicId = 'topic-edit-tool-previews'
      const files = ['019606a0-0000-7000-8000-00000000fa08', '019606a0-0000-7000-8000-00000000fa09']
      await seedTopicWithRoot(topicId)
      for (const file of files) await seedFileEntry(file)
      const tools = files.map((file) => partsWithPersistedToolOutput(file).parts![1])
      const { id } = messageService.create(topicId, { role: 'assistant', status: 'success', data: { parts: tools } })

      const previews = projectMessagePartsForRenderer(tools, topicId, id)
      expect(previews[0]).toMatchObject({ output: { $deferredToolResult: { messageId: id } } })
      const text = { type: 'text' as const, text: 'Edited answer' }
      const body = { data: { parts: [text, ...previews] } }
      const reply = await messageHandlers['/messages/:id'].PATCH({ params: { id }, query: undefined, body })

      expect(messageService.getById(id).data.parts).toEqual([text, ...tools])
      expect(reply).toMatchObject(body)
      const refs = dbh.db.select().from(chatMessageFileRefTable).where(eq(chatMessageFileRefTable.sourceId, id)).all()
      expect(refs.map((ref) => ref.fileEntryId).sort()).toEqual(files)
    })

    it('writes a tool_output ref for a persisted tool-output envelope', async () => {
      const topicId = 'topic-ref-tool-output'
      const fileId = '019606a0-0000-7000-8000-00000000fa08'
      await seedTopicWithRoot(topicId)
      await seedFileEntry(fileId)

      const message = messageService.create(topicId, {
        role: 'assistant',
        data: partsWithPersistedToolOutput(fileId),
        status: 'success'
      })

      const refs = await dbh.db
        .select()
        .from(chatMessageFileRefTable)
        .where(eq(chatMessageFileRefTable.sourceId, message.id))
      expect(refs).toHaveLength(1)
      expect(refs[0]).toMatchObject({ fileEntryId: fileId, sourceId: message.id, role: 'tool_output' })
    })

    it('writes one tool_output ref per blob of an entities envelope', async () => {
      const topicId = 'topic-ref-tool-output-entities'
      const fileIds = [
        '019606a0-0000-7000-8000-00000000fb01',
        '019606a0-0000-7000-8000-00000000fb02',
        '019606a0-0000-7000-8000-00000000fb03'
      ]
      await seedTopicWithRoot(topicId)
      for (const fileId of fileIds) await seedFileEntry(fileId)

      const message = messageService.create(topicId, {
        role: 'assistant',
        data: partsWithEntitiesToolOutput(fileIds),
        status: 'success'
      })

      const refs = await dbh.db
        .select()
        .from(chatMessageFileRefTable)
        .where(eq(chatMessageFileRefTable.sourceId, message.id))
      expect(refs).toHaveLength(3)
      expect(refs.map((ref) => ref.fileEntryId).sort()).toEqual(fileIds)
      expect(refs.every((ref) => ref.role === 'tool_output')).toBe(true)
    })

    it('drops the tool_output ref when the envelope leaves the message data', async () => {
      const topicId = 'topic-ref-tool-output-drop'
      const fileId = '019606a0-0000-7000-8000-00000000fa09'
      await seedTopicWithRoot(topicId)
      await seedFileEntry(fileId)

      const message = messageService.create(topicId, {
        role: 'assistant',
        data: partsWithPersistedToolOutput(fileId),
        status: 'success'
      })
      messageService.update(message.id, { data: mainText('rewritten') })

      const refs = await dbh.db
        .select()
        .from(chatMessageFileRefTable)
        .where(eq(chatMessageFileRefTable.sourceId, message.id))
      expect(refs).toHaveLength(0)
    })

    it('addToolOutputFileRef is idempotent and no-ops for missing messages', async () => {
      const topicId = 'topic-ref-provisional'
      const fileId = '019606a0-0000-7000-8000-00000000fa0b'
      await seedTopicWithRoot(topicId)
      await seedFileEntry(fileId)

      const message = messageService.create(topicId, {
        role: 'assistant',
        data: mainText('streaming…'),
        status: 'pending'
      })

      expect(messageService.addToolOutputFileRef(message.id, fileId)).toBe(true)
      expect(messageService.addToolOutputFileRef(message.id, fileId)).toBe(false)
      expect(messageService.addToolOutputFileRef('019606a0-dead-7000-8000-000000000000', fileId)).toBe(false)

      const refs = await dbh.db
        .select()
        .from(chatMessageFileRefTable)
        .where(eq(chatMessageFileRefTable.sourceId, message.id))
      expect(refs).toHaveLength(1)
      expect(refs[0]).toMatchObject({ fileEntryId: fileId, role: 'tool_output' })
    })
  })

  describe('createSibling', () => {
    it('creates first-turn user siblings under the virtual root for edit and resend', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-root-sibling', activeNodeId: 'u-root', orderKey: 's0' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-root-sibling', [
          {
            id: 'u-root',
            topicId: 'topic-root-sibling',
            parentId: null,
            role: 'user',
            data: mainText('root prompt'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          }
        ])
      )
      const virtualRootId = 'vroot-topic-root-sibling'

      const sibling = messageService.createSibling('u-root', mainText('edited root prompt'))

      // The source first-turn message hangs off the virtual root, so the new
      // sibling is an ordinary sibling under that same parent — no special root case.
      const contentRows = await dbh.db
        .select()
        .from(messageTable)
        .where(and(eq(messageTable.topicId, 'topic-root-sibling'), eq(messageTable.parentId, virtualRootId)))
      expect(contentRows).toHaveLength(2)
      expect(sibling.role).toBe('user')
      expect(sibling.parentId).toBe(virtualRootId)
      expect(sibling.status).toBe('success')
      expect(sibling.siblingsGroupId).toBeGreaterThan(0)
      expect(contentRows.every((message) => message.siblingsGroupId === sibling.siblingsGroupId)).toBe(true)

      const [topic] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-root-sibling')).limit(1)
      expect(topic.activeNodeId).toBe(sibling.id)

      const branch = messageService.getBranchMessages('topic-root-sibling', { includeSiblings: true })
      expect(branch.items).toHaveLength(1)
      expect(branch.items[0].message.id).toBe(sibling.id)
      expect(branch.items[0].siblingsGroup?.map((message) => message.id)).toEqual(['u-root'])

      // The first-turn group's parentId is the topic's virtual root (never re-nulled).
      const tree = messageService.getTree('topic-root-sibling')
      expect(tree.siblingsGroups).toHaveLength(1)
      expect(tree.siblingsGroups[0].parentId).toBe(virtualRootId)
      expect(tree.siblingsGroups[0].nodes.map((node) => node.id)).toEqual(['u-root', sibling.id])
    })

    it('returns first-turn sibling branches with each subtree for the branch flow canvas', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-root-flow', activeNodeId: 'a-original', orderKey: 's1' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-root-flow', [
          {
            id: 'u-original',
            topicId: 'topic-root-flow',
            parentId: null,
            role: 'user',
            data: mainText('original root prompt'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'a-original',
            topicId: 'topic-root-flow',
            parentId: 'u-original',
            role: 'assistant',
            data: mainText('original answer'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 200,
            updatedAt: 200
          }
        ])
      )

      const editedRoot = messageService.createSibling('u-original', mainText('edited root prompt'))
      // The new first-turn sibling shares the virtual root as its parent.
      expect(editedRoot.parentId).toBe('vroot-topic-root-flow')
      await dbh.db.insert(messageTable).values({
        id: 'a-edited',
        topicId: 'topic-root-flow',
        parentId: editedRoot.id,
        role: 'assistant',
        data: mainText('edited answer'),
        status: 'success',
        siblingsGroupId: 0,
        createdAt: 300,
        updatedAt: 300
      })
      await dbh.db.update(topicTable).set({ activeNodeId: 'a-edited' }).where(eq(topicTable.id, 'topic-root-flow'))

      const tree = messageService.getTree('topic-root-flow')

      expect(tree.activeNodeId).toBe('a-edited')
      expect(tree.siblingsGroups).toHaveLength(1)
      // First-turn group's parentId is the topic's virtual root.
      expect(tree.siblingsGroups[0].parentId).toBe('vroot-topic-root-flow')
      expect(tree.siblingsGroups[0].nodes.map((node) => [node.id, node.hasChildren])).toEqual([
        ['u-original', true],
        [editedRoot.id, true]
      ])
      expect(tree.nodes.map((node) => [node.id, node.parentId])).toEqual([
        ['a-original', 'u-original'],
        ['a-edited', editedRoot.id]
      ])
    })

    it('marks edited non-root user siblings as success so branch flow does not show the user node as loading', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-sibling-status', activeNodeId: 'u-follow', orderKey: 's0' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-sibling-status', [
          {
            id: 'u-root',
            topicId: 'topic-sibling-status',
            parentId: null,
            role: 'user',
            data: mainText('original prompt'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'a-root',
            topicId: 'topic-sibling-status',
            parentId: 'u-root',
            role: 'assistant',
            data: mainText('original answer'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 200,
            updatedAt: 200
          },
          {
            id: 'u-follow',
            topicId: 'topic-sibling-status',
            parentId: 'a-root',
            role: 'user',
            data: mainText('follow up'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 300,
            updatedAt: 300
          }
        ])
      )

      const sibling = messageService.createSibling('u-follow', mainText('edited follow up'))

      expect(sibling.role).toBe('user')
      expect(sibling.parentId).toBe('a-root')
      expect(sibling.status).toBe('success')

      const [topic] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-sibling-status')).limit(1)
      expect(topic.activeNodeId).toBe(sibling.id)
    })

    it('ignores a disabled provider on an inactive ungrouped reply', async () => {
      await seedMultiModelTree()
      dbh.db.update(messageTable).set({ siblingsGroupId: 0 }).run()
      dbh.db.update(userProviderTable).set({ isEnabled: true }).run()
      dbh.db
        .update(userProviderTable)
        .set({ isEnabled: false })
        .where(eq(userProviderTable.providerId, 'provider-a'))
        .run()

      const sibling = messageService.createSibling('m-root', mainText('edited'))
      expect(topicService.getById('topic-1').activeNodeId).toBe(sibling.id)
    })

    it.each(['yi', 'local-llm'])(
      'rejects a persisted but unavailable %s resend target before forking',
      async (providerId) => {
        await seedMultiModelTree()
        dbh.db.insert(userProviderTable).values({ providerId, name: providerId, orderKey: 'z1' }).run()
        dbh.db.update(userProviderTable).set({ isEnabled: true }).run()
        const id = createUniqueModelId(providerId, 'missing-bundle')
        dbh.db
          .insert(userModelTable)
          .values({
            id,
            providerId,
            modelId: 'missing-bundle',
            presetModelId: 'missing-bundle',
            name: 'Model',
            orderKey: 'z1',
            isEnabled: true
          })
          .run()
        dbh.db.update(messageTable).set({ modelId: id }).where(eq(messageTable.id, 'm-a2')).run()

        expect(() => messageService.createSibling('m-root', mainText('edited'))).toThrow(
          expect.objectContaining({ code: ErrorCode.NOT_FOUND })
        )
        expect(topicService.getById('topic-1').activeNodeId).toBe('m-follow')
        expect(messageService.getById('m-root').siblingsGroupId).toBe(0)
      }
    )

    it.each(['model', 'provider'])('keeps the active branch when a resend %s was deleted', async (removed) => {
      await seedMultiModelTree()
      dbh.db.update(userProviderTable).set({ isEnabled: true }).run()
      dbh.db
        .update(messageTable)
        .set({
          messageSnapshot: {
            id: 'assistant',
            name: 'Assistant',
            model: { id: 'model-B', name: 'B', provider: 'provider-b' }
          }
        })
        .where(eq(messageTable.id, 'm-a2'))
        .run()
      if (removed === 'provider') {
        dbh.db.delete(userProviderTable).where(eq(userProviderTable.providerId, 'provider-b')).run()
      } else {
        dbh.db
          .delete(userModelTable)
          .where(eq(userModelTable.id, createUniqueModelId('provider-b', 'model-B')))
          .run()
      }

      expect(() => messageService.createSibling('m-root', mainText('edited'))).toThrow(
        expect.objectContaining({ code: ErrorCode.NOT_FOUND })
      )
      expect(topicService.getById('topic-1').activeNodeId).toBe('m-follow')
      expect(messageService.getById('m-root').siblingsGroupId).toBe(0)
    })

    it('rejects before mutating sibling grouping or inserting a row when the inherited resend provider is disabled (#29970)', async () => {
      const [providerKey, modelKey] = generateOrderKeySequence(2)
      const disabledModelId = createUniqueModelId('aimock', 'gpt-4o-mini')
      await dbh.db
        .insert(userProviderTable)
        .values({ providerId: 'aimock', name: 'aimock', isEnabled: false, orderKey: providerKey })
      await dbh.db.insert(userModelTable).values({
        id: disabledModelId,
        providerId: 'aimock',
        modelId: 'gpt-4o-mini',
        presetModelId: 'gpt-4o-mini',
        name: 'gpt-4o-mini',
        orderKey: modelKey
      })
      await dbh.db.insert(topicTable).values({
        id: 'topic-disabled-sibling',
        name: 'Disabled Sibling',
        activeNodeId: 'a-disabled',
        orderKey: 'a0'
      })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-disabled-sibling', [
          {
            id: 'u-disabled',
            parentId: null,
            topicId: 'topic-disabled-sibling',
            role: 'user',
            data: mainText('original prompt'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'a-disabled',
            parentId: 'u-disabled',
            topicId: 'topic-disabled-sibling',
            role: 'assistant',
            data: mainText('original answer'),
            status: 'success',
            modelId: disabledModelId,
            siblingsGroupId: 0,
            createdAt: 200,
            updatedAt: 200
          }
        ])
      )

      const beforeRows = await dbh.db
        .select()
        .from(messageTable)
        .where(eq(messageTable.topicId, 'topic-disabled-sibling'))

      expect(() => messageService.createSibling('u-disabled', mainText('edited prompt'))).toThrow(
        expect.objectContaining({
          code: ErrorCode.INVALID_OPERATION,
          message: expect.stringContaining('PROVIDER_DISABLED')
        })
      )

      const afterRows = await dbh.db
        .select()
        .from(messageTable)
        .where(eq(messageTable.topicId, 'topic-disabled-sibling'))
      expect(afterRows.map((row) => row.id)).toEqual(beforeRows.map((row) => row.id))
      expect(afterRows.find((row) => row.id === 'u-disabled')?.siblingsGroupId).toBe(0)
      const [topic] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-disabled-sibling')).limit(1)
      expect(topic.activeNodeId).toBe('a-disabled')
    })

    it('falls back to messageSnapshot.model when assistant modelId FK was nulled by model deletion (#29970)', async () => {
      const [providerKey] = generateOrderKeySequence(1)
      await dbh.db
        .insert(userProviderTable)
        .values({ providerId: 'aimock-deleted', name: 'aimock-deleted', isEnabled: false, orderKey: providerKey })
      await dbh.db.insert(topicTable).values({
        id: 'topic-disabled-snapshot',
        name: 'Disabled Snapshot',
        activeNodeId: 'a-snapshot-disabled',
        orderKey: 'a1'
      })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-disabled-snapshot', [
          {
            id: 'u-snapshot-disabled',
            parentId: null,
            topicId: 'topic-disabled-snapshot',
            role: 'user',
            data: mainText('original prompt'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'a-snapshot-disabled',
            parentId: 'u-snapshot-disabled',
            topicId: 'topic-disabled-snapshot',
            role: 'assistant',
            data: mainText('original answer'),
            status: 'success',
            modelId: null,
            messageSnapshot: {
              id: 'assistant-snap',
              name: 'Assistant',
              model: { id: 'deleted-model', name: 'Deleted Model', provider: 'aimock-deleted' }
            },
            siblingsGroupId: 0,
            createdAt: 200,
            updatedAt: 200
          }
        ])
      )

      expect(() => messageService.createSibling('u-snapshot-disabled', mainText('edited prompt'))).toThrow(
        expect.objectContaining({
          code: ErrorCode.INVALID_OPERATION,
          message: expect.stringContaining('PROVIDER_DISABLED')
        })
      )
    })
  })

  describe('getPathToNode — regression for raw SQL casing bug', () => {
    it('returns ancestors root-to-node with non-undefined parentId chain', async () => {
      await seedMultiModelTree()

      const path = messageService.getPathToNode('m-follow')

      // The virtual root is excluded: the path head is the first-turn message, whose
      // parentId is the virtual-root id (never null).
      expect(path.map((m) => m.id)).toEqual(['m-root', 'm-a2', 'm-follow'])
      expect(path[0].parentId).toBe('vroot-topic-1')
      expect(path[1].parentId).toBe('m-root')
      expect(path[1].siblingsGroupId).toBe(1)
      expect(path[1].modelId).toBe(createUniqueModelId('provider-b', 'model-B'))
      expect(path[2].parentId).toBe('m-a2')
    })

    it('returns only the last messages of the path when asked for a tail', async () => {
      await seedMultiModelTree()

      expect(messageService.getPathToNode('m-follow', { last: 2 }).map((m) => m.id)).toEqual(['m-a2', 'm-follow'])
      expect(messageService.getPathToNode('m-follow', { last: 0 })).toEqual([])
    })

    it('loads a path longer than the SQLite bound-variable limit', async () => {
      const count = 33_000
      const rows = withRoot(
        'topic-long-path',
        Array.from({ length: count }, (_, i) => ({
          id: `p-${i}`,
          parentId: i === 0 ? null : `p-${i - 1}`,
          topicId: 'topic-long-path',
          role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
          data: mainText(`message ${i}`),
          status: 'success' as const,
          siblingsGroupId: 0,
          createdAt: 100 + i,
          updatedAt: 100 + i
        }))
      )
      await dbh.db
        .insert(topicTable)
        .values({ id: 'topic-long-path', activeNodeId: `p-${count - 1}`, orderKey: 'long-path' })
      for (let i = 0; i < rows.length; i += 500) {
        await dbh.db.insert(messageTable).values(rows.slice(i, i + 500))
      }
      const expectedIds = Array.from({ length: count }, (_, i) => `p-${i}`)

      expect(messageService.getPathToNode(`p-${count - 1}`).map((m) => m.id)).toEqual(expectedIds)
      expect(
        messageService.getBranchMessages('topic-long-path', { limit: 3 }).items.map((item) => item.message.id)
      ).toEqual(expectedIds.slice(-3))
    })
  })

  describe('copyPathRowsTx', () => {
    it('reparents the path head onto the destination topic virtual root', async () => {
      await dbh.db.insert(topicTable).values([
        { id: 'source-topic', orderKey: 'a0' },
        { id: 'target-topic', orderKey: 'a1' }
      ])
      // Source: virtual root → first-turn message → child. Target only has its virtual root.
      await dbh.db.insert(messageTable).values(
        withRoot('source-topic', [
          {
            id: 'source-root',
            parentId: null,
            topicId: 'source-topic',
            role: 'user',
            data: mainText('root'),
            status: 'success',
            siblingsGroupId: 0
          },
          {
            id: 'source-child',
            parentId: 'source-root',
            topicId: 'source-topic',
            role: 'assistant',
            data: mainText('child'),
            status: 'success',
            siblingsGroupId: 0,
            stats: {
              inputTokens: 10,
              outputTokens: 5,
              totalTokens: 15,
              requestCount: 1,
              estimatedRequestCount: 0,
              unpricedRequestCount: 1,
              costs: [],
              timeCompletionMs: 250
            }
          }
        ])
      )
      const targetRootId = messageService.createRootMessageTx(dbh.db, 'target-topic')

      // getPathRowsToNodeTx excludes the virtual root, so the chain starts at the first-turn head.
      const pathRows = messageService.getPathRowsToNodeTx(dbh.db, 'source-child', { topicId: 'source-topic' })
      expect(pathRows.map((r) => r.id)).toEqual(['source-root', 'source-child'])

      const { copiedActiveNodeId } = dbh.db.transaction((tx) =>
        messageService.copyPathRowsTx(tx, pathRows, { topicId: 'target-topic' })
      )

      // The destination keeps a single virtual root; the copied head hangs off it,
      // and the rest of the path chains onto the head.
      const targetContent = await dbh.db
        .select()
        .from(messageTable)
        .where(and(eq(messageTable.topicId, 'target-topic'), eq(messageTable.parentId, targetRootId)))
      expect(targetContent).toHaveLength(1)
      expect(targetContent[0].data.parts?.[0]).toEqual({ type: 'text', text: 'root' })

      const copiedLeaf = await dbh.db.select().from(messageTable).where(eq(messageTable.id, copiedActiveNodeId))
      expect(copiedLeaf[0].parentId).toBe(targetContent[0].id)
      expect(copiedLeaf[0].data.parts?.[0]).toEqual({ type: 'text', text: 'child' })
      expect(copiedLeaf[0].stats).toEqual({ timeCompletionMs: 250 })
    })

    it('attaches turn.interrupted sentinel when terminalizing a copied pending row', async () => {
      await dbh.db.insert(topicTable).values([
        { id: 'source-pending', orderKey: 'a2' },
        { id: 'target-pending', orderKey: 'a3' }
      ])
      await dbh.db.insert(messageTable).values(
        withRoot('source-pending', [
          {
            id: 'pending-assistant',
            parentId: null,
            topicId: 'source-pending',
            role: 'assistant',
            data: { parts: [] },
            status: 'pending',
            siblingsGroupId: 0
          }
        ])
      )
      messageService.createRootMessageTx(dbh.db, 'target-pending')
      const pathRows = messageService.getPathRowsToNodeTx(dbh.db, 'pending-assistant', { topicId: 'source-pending' })

      const { copiedActiveNodeId } = dbh.db.transaction((tx) =>
        messageService.copyPathRowsTx(tx, pathRows, { topicId: 'target-pending' })
      )

      const copied = messageService.getById(copiedActiveNodeId)
      expect(copied.status).toBe('error')
      expect(copied.data.parts).toEqual([
        expect.objectContaining({
          type: 'data-error',
          data: expect.objectContaining({ i18nKey: 'turn.interrupted', errorSource: 'local' })
        })
      ])
    })
  })

  describe('virtual root — single-root invariant', () => {
    it('getRootMessageIdTx throws for a topic with no virtual root', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-noroot', orderKey: 'a0' })

      // getRootMessageIdTx is synchronous under better-sqlite3, so it throws inline
      // rather than returning a rejected promise.
      try {
        messageService.getRootMessageIdTx(dbh.db, 'topic-noroot')
        throw new Error('expected getRootMessageIdTx to throw')
      } catch (error) {
        expect(error).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
      }
    })

    it('a second createRootMessageTx on the same topic violates message_topic_root_uniq', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-dupe-root', orderKey: 'a0' })
      const firstRootId = messageService.createRootMessageTx(dbh.db, 'topic-dupe-root')

      // The partial unique index (message_topic_root_uniq) rejects the second root insert.
      // createRootMessageTx is synchronous under better-sqlite3, so it throws the raw
      // SqliteError inline, with the constraint code directly on the error.
      try {
        messageService.createRootMessageTx(dbh.db, 'topic-dupe-root')
        throw new Error('expected the second createRootMessageTx to throw')
      } catch (error) {
        expect(error).toMatchObject({ code: 'SQLITE_CONSTRAINT_UNIQUE' })
      }

      // getRootMessageIdTx still resolves the single surviving root.
      expect(messageService.getRootMessageIdTx(dbh.db, 'topic-dupe-root')).toBe(firstRootId)
      const rootRows = await dbh.db
        .select()
        .from(messageTable)
        .where(and(eq(messageTable.topicId, 'topic-dupe-root'), isNull(messageTable.parentId)))
      expect(rootRows).toHaveLength(1)
    })

    it('createRootMessageTx inserts a content-less role=root virtual root', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-root-shape', orderKey: 'a0' })
      const rootId = messageService.createRootMessageTx(dbh.db, 'topic-root-shape')

      const [root] = await dbh.db.select().from(messageTable).where(eq(messageTable.id, rootId))
      expect(root.parentId).toBeNull()
      expect(root.role).toBe('root')
      expect(root.data).toEqual({ parts: [] })
      expect(root.status).toBe('success')
      expect(root.siblingsGroupId).toBe(0)
    })

    it('a role-filtered content query (role = system) excludes the virtual root', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-role-query', orderKey: 'a0' })
      const rootId = messageService.createRootMessageTx(dbh.db, 'topic-role-query')
      // A real system-prompt content message hanging off the virtual root.
      const systemMsg = messageService.create('topic-role-query', {
        role: 'system',
        parentId: null,
        data: mainText('you are a helpful assistant'),
        status: 'success'
      })

      // The dedicated role = 'root' means a plain `WHERE role = 'system'` lookup
      // returns content rows only — no `parentId IS NOT NULL` caveat needed.
      const systemRows = await dbh.db
        .select()
        .from(messageTable)
        .where(and(eq(messageTable.topicId, 'topic-role-query'), eq(messageTable.role, 'system')))
      expect(systemRows.map((r) => r.id)).toEqual([systemMsg.id])
      expect(systemRows.some((r) => r.id === rootId)).toBe(false)
    })
  })

  describe('create — first-turn resolution', () => {
    it('two parentId:null creates become first-turn siblings under the SAME virtual root', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-first', activeNodeId: null, orderKey: 'a0' })
      const rootId = messageService.createRootMessageTx(dbh.db, 'topic-first')

      // setAsActive:false so the second create still auto-resolves to the root (not the first message).
      const first = messageService.create('topic-first', {
        role: 'user',
        parentId: null,
        data: mainText('first'),
        status: 'success',
        setAsActive: false
      })
      const second = messageService.create('topic-first', {
        role: 'user',
        parentId: null,
        data: mainText('resend'),
        status: 'success',
        setAsActive: false
      })

      expect(first.parentId).toBe(rootId)
      expect(second.parentId).toBe(rootId)

      // Exactly one physical root row; the two first-turn messages hang off it.
      const rootRows = await dbh.db
        .select()
        .from(messageTable)
        .where(and(eq(messageTable.topicId, 'topic-first'), isNull(messageTable.parentId)))
      expect(rootRows.map((r) => r.id)).toEqual([rootId])
      const children = await dbh.db
        .select({ id: messageTable.id })
        .from(messageTable)
        .where(eq(messageTable.parentId, rootId))
      expect(children.map((c) => c.id).sort()).toEqual([first.id, second.id].sort())
    })

    it('parentId:undefined on an empty topic resolves to the virtual root', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-auto', activeNodeId: null, orderKey: 'a0' })
      const rootId = messageService.createRootMessageTx(dbh.db, 'topic-auto')

      const message = messageService.create('topic-auto', {
        role: 'user',
        data: mainText('hi'),
        status: 'success'
      })

      expect(message.parentId).toBe(rootId)
    })
  })

  describe('deleteBranch', () => {
    const topicId = 'topic-delete-branch'

    async function seedBranch(activeNodeId = 'L') {
      const rootId = await seedTopicWithRoot(topicId)
      dbh.db
        .insert(messageTable)
        .values([
          treeRow(topicId, 'P', rootId, 0),
          treeRow(topicId, 'F', 'P', 1),
          treeRow(topicId, 'A', 'F', 2),
          treeRow(topicId, 'B', 'A', 3),
          treeRow(topicId, 'L', 'B', 4),
          treeRow(topicId, 'O', 'F', 5)
        ])
        .run()
      dbh.db
        .update(messageTable)
        .set({
          stats: { contextTokens: 42 },
          compactionSummary: 'retained summary'
        })
        .where(inArray(messageTable.id, ['P', 'F', 'O']))
        .run()
      topicService.setActiveNode(topicId, activeNodeId)
      notifyDataApiDataChangeMock.mockClear()
      return rootId
    }

    function expectRejected(id: string, expectedTopicId: string, reason?: string, awaitingInputOnly = false) {
      const before = dbh.sqlite.serialize()
      notifyDataApiDataChangeMock.mockClear()
      const run = () =>
        awaitingInputOnly
          ? messageService.delete(id, false, 'parent', true)
          : messageService.deleteBranch(id, expectedTopicId)
      expect(run).toThrowError(
        expect.objectContaining({
          code: reason ? ErrorCode.INVALID_OPERATION : ErrorCode.NOT_FOUND,
          ...(reason ? { message: expect.stringContaining(reason) } : {})
        })
      )
      expect(dbh.sqlite.serialize().equals(before)).toBe(true)
      expect(notifyDataApiDataChangeMock.mock.calls).toEqual([])
    }

    // Catches suffix truncation, ancestor over-deletion, and unintended survivor rewrites.
    it.each(['L', 'A'])('deletes exactly A, B, L when selecting %s', async (selectedId) => {
      const rootId = await seedBranch()
      const retainedIds = [rootId, 'P', 'F', 'O']
      const before = retainedIds.map((id) => messageService.getById(id))
      const result = messageService.deleteBranch(selectedId, topicId)
      expect(result.deletedIds.slice().sort()).toEqual(['A', 'B', 'L'])
      expect(result.reparentedIds ?? []).toEqual([])
      for (const id of ['A', 'B', 'L']) {
        expect(() => messageService.getById(id)).toThrowError(expect.objectContaining({ code: ErrorCode.NOT_FOUND }))
      }
      expect(retainedIds.map((id) => messageService.getById(id))).toEqual(before)
      expect(topicService.getById(topicId).activeNodeId).toBe('O')
      expect(result.newActiveNodeId).toBe('O')
      expect(messageService.getPathToNode('O').map((row) => row.id)).toEqual(['P', 'F', 'O'])
    })

    it('rejects a selected subtree with two live leaves without changing any database byte', async () => {
      await seedBranch()
      expectRejected('F', topicId, 'select a branch that leads to a single path')
    })

    it('rejects the only path and keeps its active pointer', async () => {
      await seedBranch()
      dbh.db.delete(messageTable).where(eq(messageTable.id, 'O')).run()
      expectRejected('L', topicId, 'the only conversation path cannot be deleted as a branch')
      expect(topicService.getById(topicId).activeNodeId).toBe('L')
    })

    it('rejects the virtual root before reservation validation', async () => {
      const rootId = await seedBranch()
      expectRejected(rootId, topicId, 'the virtual root cannot be deleted', true)
    })

    it('keeps an active node on a retained path unchanged', async () => {
      await seedBranch('O')
      const before = topicService.getById(topicId)
      expect(messageService.deleteBranch('L', topicId).newActiveNodeId).toBeUndefined()
      expect(topicService.getById(topicId)).toEqual(before)
      expect(messageService.getById('O').parentId).toBe('F')
    })

    it('preserves regeneration membership, parents and content down to a single surviving member', async () => {
      await seedBranch()
      dbh.db
        .update(messageTable)
        .set({ role: 'assistant', siblingsGroupId: 7 })
        .where(inArray(messageTable.id, ['A', 'O']))
        .run()
      dbh.db
        .insert(messageTable)
        .values([
          { ...treeRow(topicId, 'R', 'F', 6), role: 'assistant', siblingsGroupId: 7 },
          treeRow(topicId, 'R-leaf', 'R', 7),
          treeRow(topicId, 'O-leaf', 'O', 8)
        ])
        .run()
      const survivors = ['O', 'O-leaf', 'R', 'R-leaf'].map((id) => messageService.getById(id))
      expect(messageService.deleteBranch('L', topicId).deletedIds.slice().sort()).toEqual(['A', 'B', 'L'])
      expect(['O', 'O-leaf', 'R', 'R-leaf'].map((id) => messageService.getById(id))).toEqual(survivors)
      expect(messageService.deleteBranch('R-leaf', topicId).deletedIds.slice().sort()).toEqual(['R', 'R-leaf'])
      expect(['O', 'O-leaf'].map((id) => messageService.getById(id))).toEqual(survivors.slice(0, 2))
      expect(messageService.getById('O').siblingsGroupId).toBe(7)
    })

    it('rejects a pending ancestor even when the selected descendant is complete', async () => {
      await seedBranch()
      dbh.db.update(messageTable).set({ status: 'pending' }).where(eq(messageTable.id, 'A')).run()
      expectRejected('L', topicId, 'a message in this branch is still running')
    })

    it('rejects an approval-requested tool part on an ancestor', async () => {
      await seedBranch()
      const data: MessageData = {
        parts: [
          {
            type: 'tool-fetch_url',
            toolCallId: 'branch-call',
            state: 'approval-requested',
            input: {},
            approval: { id: 'branch-approval' }
          }
        ]
      }
      dbh.db.update(messageTable).set({ data }).where(eq(messageTable.id, 'B')).run()
      expectRejected('L', topicId, 'a message in this branch is still running')
    })

    it('allows deletion while a retained path is pending', async () => {
      await seedBranch()
      dbh.db.update(messageTable).set({ status: 'pending' }).where(eq(messageTable.id, 'O')).run()
      expect(messageService.deleteBranch('L', topicId).deletedIds.slice().sort()).toEqual(['A', 'B', 'L'])
      expect(messageService.getById('O')).toMatchObject({ status: 'pending', parentId: 'F' })
    })

    it('deletes only a reservation and keeps its assistant anchor and other reservation', async () => {
      const { anchor, awaitingInput } = await seedAwaitingInputBranch(topicId)
      const reservation = messageService.reserveBranch(anchor.id)
      const before = [anchor.id, awaitingInput.id].map((id) => messageService.getById(id))
      const result = messageService.delete(reservation.id, false, 'parent', true)
      expect(result.deletedIds).toEqual([reservation.id])
      expect([anchor.id, awaitingInput.id].map((id) => messageService.getById(id))).toEqual(before)
      expect(() => messageService.getById(reservation.id)).toThrowError(
        expect.objectContaining({ code: ErrorCode.NOT_FOUND })
      )
      expect(topicService.getById(topicId).activeNodeId).toBe(awaitingInput.id)
    })

    it.each(['content', 'child'])('rejects a reservation that gained %s', async (change) => {
      const { anchor } = await seedAwaitingInputBranch(topicId)
      const reservation = messageService.reserveBranch(anchor.id)
      if (change === 'content') {
        messageService.update(reservation.id, { data: mainText('filled') })
      } else {
        dbh.db
          .insert(messageTable)
          .values(treeRow(topicId, 'reservation-child', reservation.id, 0))
          .run()
      }
      expectRejected(reservation.id, topicId, 'the message is no longer an empty user leaf', true)
    })

    it('deletes an empty reservation on the only path while preserving its ancestors', async () => {
      const { anchor, awaitingInput } = await seedAwaitingInputBranch(topicId)
      const before = messageService.getById(anchor.id)
      expect(messageService.delete(awaitingInput.id, false, 'parent', true)).toMatchObject({
        deletedIds: [awaitingInput.id],
        newActiveNodeId: anchor.id
      })
      expect(messageService.getById(anchor.id)).toEqual(before)
      expect(topicService.getById(topicId).activeNodeId).toBe(anchor.id)
    })

    it('clears the pointer when deleting the only first-turn reservation', async () => {
      const rootId = await seedTopicWithRoot(topicId)
      const reservation = messageService.create(topicId, {
        parentId: rootId,
        role: 'user',
        data: { parts: [] },
        status: 'success'
      })
      expect(messageService.delete(reservation.id, false, 'parent', true)).toMatchObject({
        deletedIds: [reservation.id],
        newActiveNodeId: null
      })
      expect(dbh.db.select().from(topicTable).where(eq(topicTable.id, topicId)).get()?.activeNodeId).toBeNull()
      expect(messageService.getById(rootId).role).toBe('root')
    })

    it('rejects wrong-topic, missing and repeated requests without touching either topic', async () => {
      await seedBranch()
      const otherRoot = await seedTopicWithRoot('other-topic')
      const otherTopic = topicService.getById('other-topic')
      expectRejected('L', 'other-topic')
      expectRejected('missing', topicId)
      messageService.deleteBranch('L', topicId)
      expectRejected('L', topicId)
      expect(messageService.getById(otherRoot).topicId).toBe('other-topic')
      expect(topicService.getById('other-topic')).toEqual(otherTopic)
    })

    it.each(['message', 'topic'])('rejects a trashed %s', async (target) => {
      await seedBranch()
      if (target === 'message') {
        dbh.db.update(messageTable).set({ deletedAt: 999 }).where(eq(messageTable.id, 'L')).run()
      } else {
        topicService.delete(topicId)
      }
      expectRejected('L', topicId)
    })

    it.each([false, true])(
      'rejects cross-topic descendants before mutation (other topic trashed=%s)',
      async (trashed) => {
        await seedBranch()
        await seedTopicWithRoot('other-topic')
        dbh.db.update(messageTable).set({ topicId: 'other-topic' }).where(eq(messageTable.id, 'B')).run()
        if (trashed) topicService.delete('other-topic')
        expectRejected('L', topicId, 'the branch crosses topic boundaries')
      }
    )

    it('allows a fork directly under the virtual root without deleting the root', async () => {
      const rootId = await seedTopicWithRoot(topicId)
      dbh.db
        .insert(messageTable)
        .values([treeRow(topicId, 'first', rootId, 0), treeRow(topicId, 'other', rootId, 1)])
        .run()
      expect(messageService.deleteBranch('first', topicId).deletedIds).toEqual(['first'])
      expect(messageService.getById(rootId).role).toBe('root')
      expect(messageService.getById('other').parentId).toBe(rootId)
    })

    it('ignores soft-deleted children when counting leaves and finding the fork', async () => {
      await seedBranch()
      dbh.db
        .insert(messageTable)
        .values({ ...treeRow(topicId, 'trashed-child', 'A', 6), deletedAt: 999 })
        .run()
      expect(messageService.deleteBranch('A', topicId).deletedIds.slice().sort()).toEqual(['A', 'B', 'L'])
      expect(messageService.getById('O').parentId).toBe('F')
    })

    // Catches SQLite FK cascade depth and parameter-limit failures across 500-ID chunks.
    it.each([502, 1101])('deletes a %i-message exclusive chain and keeps the other path', async (length) => {
      const rootId = await seedTopicWithRoot(topicId)
      dbh.db
        .insert(messageTable)
        .values([treeRow(topicId, 'F', rootId, 0), treeRow(topicId, 'O', 'F', 1)])
        .run()
      for (let offset = 0; offset < length; offset += 100) {
        dbh.db
          .insert(messageTable)
          .values(
            Array.from({ length: Math.min(100, length - offset) }, (_, index) => {
              const i = offset + index
              return treeRow(topicId, `deep-${i}`, i === 0 ? 'F' : `deep-${i - 1}`, i + 2)
            })
          )
          .run()
      }
      topicService.setActiveNode(topicId, `deep-${length - 1}`)
      const result = messageService.deleteBranch(`deep-${length - 1}`, topicId)
      expect(result.deletedIds.slice().sort()).toEqual(Array.from({ length }, (_, i) => `deep-${i}`).sort())
      expect(
        dbh.db
          .select({ id: messageTable.id })
          .from(messageTable)
          .all()
          .map((row) => row.id)
          .sort()
      ).toEqual(['F', 'O', rootId].sort())
      expect(messageService.getById('O').parentId).toBe('F')
      expect(topicService.getById(topicId).activeNodeId).toBe('O')
    })

    it.each(['L', 'O'])(
      'publishes the committed deleted IDs and conditional topic effects (active=%s)',
      async (activeId) => {
        await seedBranch(activeId)
        notifyDataApiDataChangeMock.mockImplementationOnce(() => {
          expect(dbh.sqlite.inTransaction).toBe(false)
          expect(() => messageService.getById('A')).toThrowError(expect.objectContaining({ code: ErrorCode.NOT_FOUND }))
          expect(messageService.getById('O').parentId).toBe('F')
          expect(topicService.getById(topicId).activeNodeId).toBe('O')
        })
        const result = messageService.deleteBranch('L', topicId)
        expect(notifyDataApiDataChangeMock.mock.calls).toEqual([
          [
            [
              {
                endpoint: '/topics/:topicId/messages',
                kind: 'membership',
                routeParams: { topicId },
                entityIds: result.deletedIds
              },
              { endpoint: '/topics/:topicId/tree', routeParams: { topicId }, entityIds: result.deletedIds },
              { endpoint: '/messages/:id', entityIds: result.deletedIds },
              ...(activeId === 'L'
                ? [
                    { endpoint: '/topics', kind: 'projection', entityIds: [topicId] },
                    { endpoint: '/topics/:id', routeParams: { id: topicId }, entityIds: [topicId] }
                  ]
                : [])
            ]
          ]
        ])
      }
    )
  })

  describe('delete — chain longer than the SQLite trigger-recursion limit', () => {
    // A long chat is one parent chain, and SQLite aborts a self-FK cascade deeper than
    // SQLITE_MAX_TRIGGER_DEPTH (1000) with "too many levels of trigger recursion".
    const CHAIN = 1100

    async function seedChain(topicId: string) {
      await dbh.db.insert(topicTable).values({ id: topicId, orderKey: 'a0' })
      const rows = Array.from({ length: CHAIN }, (_, i) => ({
        id: `${topicId}-m${i}`,
        parentId: i === 0 ? null : `${topicId}-m${i - 1}`,
        topicId,
        role: (i % 2 === 0 ? 'user' : 'assistant') as MessageRole,
        data: mainText(`turn ${i}`),
        status: 'success',
        siblingsGroupId: 0,
        createdAt: 100 + i,
        updatedAt: 100 + i
      }))
      await dbh.db.insert(messageTable).values(withRoot(topicId, rows))
    }

    it('cascade-deletes the whole chain', async () => {
      await seedChain('topic-deep')

      const result = messageService.delete('topic-deep-m0', true)

      expect(result.deletedIds).toHaveLength(CHAIN)
      const remaining = await dbh.db
        .select({ id: messageTable.id })
        .from(messageTable)
        .where(eq(messageTable.topicId, 'topic-deep'))
      expect(remaining.map((r) => r.id)).toEqual(['vroot-topic-deep'])
    })

    it('clears the whole chain, keeping the virtual root', async () => {
      await seedChain('topic-deep-clear')

      expect(messageService.clearTopicMessages('topic-deep-clear').deletedIds).toHaveLength(CHAIN)

      const remaining = await dbh.db
        .select({ id: messageTable.id })
        .from(messageTable)
        .where(eq(messageTable.topicId, 'topic-deep-clear'))
      expect(remaining.map((r) => r.id)).toEqual(['vroot-topic-deep-clear'])
    })

    it('purges the whole chain when its topic is deleted', async () => {
      await seedChain('topic-deep-purge')

      topicService.delete('topic-deep-purge')
      topicService.delete('topic-deep-purge', { permanent: true })

      expect(await dbh.db.select().from(messageTable)).toHaveLength(0)
    })
  })

  describe('delete — virtual root guard', () => {
    const virtualRootId = 'vroot-topic-1'

    it('deletes an awaiting-input leaf when awaitingInputOnly is required', async () => {
      const { anchor, awaitingInput } = await seedAwaitingInputBranch('topic-delete-empty-branch')

      const result = messageService.delete(awaitingInput.id, false, 'parent', true)

      expect(result).toMatchObject({
        deletedIds: [awaitingInput.id],
        newActiveNodeId: anchor.id
      })
      expect(() => messageService.getById(awaitingInput.id)).toThrow()
      const [topic] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-delete-empty-branch'))
      expect(topic.activeNodeId).toBe(anchor.id)
    })

    it('rejects awaitingInputOnly after the empty message has been filled', async () => {
      const { awaitingInput } = await seedAwaitingInputBranch('topic-delete-filled-branch')
      messageService.update(awaitingInput.id, { data: mainText('filled question') })

      let err: unknown
      try {
        messageService.delete(awaitingInput.id, false, 'parent', true)
      } catch (error) {
        err = error
      }

      expect(err).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
      expect(messageService.getById(awaitingInput.id).data.parts).toEqual(mainText('filled question').parts)
    })

    it('rejects deleting the virtual root with cascade=false', async () => {
      await seedMultiModelTree()

      let err: unknown
      try {
        messageService.delete(virtualRootId, false)
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.INVALID_OPERATION
      })

      const roots = await dbh.db
        .select()
        .from(messageTable)
        .where(and(eq(messageTable.topicId, 'topic-1'), isNull(messageTable.parentId)))
      expect(roots.map((r) => r.id)).toEqual([virtualRootId])
    })

    it('rejects deleting the virtual root even with cascade=true (would leave a rootless topic)', async () => {
      await seedMultiModelTree()

      let err: unknown
      try {
        messageService.delete(virtualRootId, true)
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.INVALID_OPERATION
      })

      // The whole subtree survives — nothing was cascade-deleted.
      const rows = await dbh.db.select().from(messageTable).where(eq(messageTable.topicId, 'topic-1'))
      expect(rows.some((r) => r.id === virtualRootId)).toBe(true)
      expect(rows.some((r) => r.id === 'm-root')).toBe(true)
    })

    it('clear-topic (cascade delete of the root’s child) leaves the virtual root intact', async () => {
      await seedMultiModelTree()

      // "Clear all messages" = delete the virtual root's children, not the root itself.
      const result = messageService.delete('m-root', true)
      expect(result.deletedIds).toEqual(expect.arrayContaining(['m-root', 'm-a1', 'm-a2', 'm-follow']))

      const remaining = await dbh.db.select().from(messageTable).where(eq(messageTable.topicId, 'topic-1'))
      expect(remaining.map((r) => r.id)).toEqual([virtualRootId])
      expect(remaining[0].role).toBe('root')
      expect(remaining[0].parentId).toBeNull()
    })

    it('clearTopicMessages removes every content message, keeps the virtual root, and clears activeNodeId', async () => {
      await seedMultiModelTree() // root + m-root/m-a1/m-a2/m-follow, activeNodeId='m-follow'
      notifyDataApiDataChangeMock.mockClear()

      const result = messageService.clearTopicMessages('topic-1')
      expect(result.deletedIds.slice().sort()).toEqual(['m-a1', 'm-a2', 'm-follow', 'm-root'])

      const remaining = await dbh.db.select().from(messageTable).where(eq(messageTable.topicId, 'topic-1'))
      expect(remaining.map((r) => r.id)).toEqual([virtualRootId])
      const [topicRow] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-1'))
      expect(topicRow.activeNodeId).toBeNull()
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
        {
          endpoint: '/topics/:topicId/messages',
          kind: 'membership',
          routeParams: { topicId: 'topic-1' },
          entityIds: result.deletedIds
        },
        {
          endpoint: '/topics/:topicId/tree',
          routeParams: { topicId: 'topic-1' },
          entityIds: result.deletedIds
        },
        { endpoint: '/messages/:id', entityIds: result.deletedIds },
        { endpoint: '/topics', kind: 'projection', entityIds: ['topic-1'] },
        { endpoint: '/topics/:id', routeParams: { id: 'topic-1' }, entityIds: ['topic-1'] },
        { endpoint: '/topics/latest' }
      ])
    })

    it('clearTopicMessages on an empty topic is a no-op that keeps the root', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-empty', activeNodeId: null, orderKey: 'a0' })
      messageService.createRootMessageTx(dbh.db, 'topic-empty')
      notifyDataApiDataChangeMock.mockClear()

      const result = messageService.clearTopicMessages('topic-empty')
      expect(result.deletedIds).toEqual([])
      const rows = await dbh.db.select().from(messageTable).where(eq(messageTable.topicId, 'topic-empty'))
      expect(rows).toHaveLength(1)
      expect(rows[0].role).toBe('root')
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
    })

    it('cascade-deleting the active first-turn subtree clears activeNodeId (never points it at the root)', async () => {
      await seedMultiModelTree() // topic.activeNodeId = 'm-follow', inside m-root's subtree

      // m-root's parent is the virtual root, so the 'parent' fallback must resolve to
      // null — not the root id, which is never a valid active node.
      const result = messageService.delete('m-root', true)
      expect(result.newActiveNodeId).toBeNull()

      const [topicRow] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-1'))
      expect(topicRow.activeNodeId).toBeNull()
    })

    it('non-cascade delete of a first-turn message splices its children onto the virtual root', async () => {
      await seedMultiModelTree()

      // m-root is a first-turn message (parent = virtual root). Splicing it out reparents
      // its replies onto the root — structurally valid (they become first-turn nodes).
      const result = messageService.delete('m-root', false)
      expect(result.deletedIds).toEqual(['m-root'])
      expect(result.reparentedIds?.slice().sort()).toEqual(['m-a1', 'm-a2'])

      const rows = await dbh.db.select().from(messageTable).where(eq(messageTable.topicId, 'topic-1'))
      const byId = new Map(rows.map((r) => [r.id, r]))
      expect(byId.has('m-root')).toBe(false)
      expect(byId.get('m-a1')?.parentId).toBe('vroot-topic-1')
      expect(byId.get('m-a2')?.parentId).toBe('vroot-topic-1')
      // Exactly one null-parent row (the virtual root) remains.
      expect(rows.filter((r) => r.parentId === null).map((r) => r.id)).toEqual(['vroot-topic-1'])
    })

    it('expands a representative id to the complete reply group while preserving descendants', async () => {
      await seedMultiModelTree()
      await dbh.db.insert(messageTable).values({
        id: 'm-a1-old',
        parentId: 'm-root',
        topicId: 'topic-1',
        role: 'assistant',
        data: mainText('older regenerated reply'),
        status: 'success',
        siblingsGroupId: 1,
        modelId: createUniqueModelId('provider-a', 'model-A'),
        createdAt: 190,
        updatedAt: 190
      })

      const result = messageService.deleteReplyGroup('m-a1')

      expect(result.deletedIds.slice().sort()).toEqual(['m-a1', 'm-a1-old', 'm-a2'])
      expect(result.reparentedIds).toEqual(['m-follow'])

      const rows = await dbh.db.select().from(messageTable).where(eq(messageTable.topicId, 'topic-1'))
      const byId = new Map(rows.map((row) => [row.id, row]))
      expect(byId.has('m-root')).toBe(true)
      expect(byId.has('m-a1')).toBe(false)
      expect(byId.has('m-a2')).toBe(false)
      expect(byId.get('m-follow')?.parentId).toBe('m-root')
    })

    it('rejects the whole reply-group deletion when a hidden sibling is still generating', async () => {
      await seedMultiModelTree()
      await dbh.db.insert(messageTable).values({
        id: 'm-a1-pending',
        parentId: 'm-root',
        topicId: 'topic-1',
        role: 'assistant',
        data: mainText('regenerating reply'),
        status: 'pending',
        siblingsGroupId: 1,
        modelId: createUniqueModelId('provider-a', 'model-A'),
        createdAt: 220,
        updatedAt: 220
      })

      let error: unknown
      try {
        messageService.deleteReplyGroup('m-a1')
      } catch (caught) {
        error = caught
      }

      expect(error).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
      const rows = await dbh.db.select().from(messageTable).where(eq(messageTable.topicId, 'topic-1'))
      expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining(['m-a1', 'm-a1-pending', 'm-a2', 'm-follow']))
      expect(rows.find((row) => row.id === 'm-follow')?.parentId).toBe('m-a2')
    })

    it('treats siblingsGroupId zero as an ungrouped reply', async () => {
      await seedMultiModelTree()
      await dbh.db.update(messageTable).set({ siblingsGroupId: 0 }).where(eq(messageTable.id, 'm-a1'))

      const result = messageService.deleteReplyGroup('m-a1')

      expect(result.deletedIds).toEqual(['m-a1'])
      const rows = await dbh.db.select().from(messageTable).where(eq(messageTable.topicId, 'topic-1'))
      expect(rows.some((row) => row.id === 'm-a2')).toBe(true)
      expect(rows.find((row) => row.id === 'm-follow')?.parentId).toBe('m-a2')
    })

    it('keeps the active node on the reparented follow-up when the active reply is deleted', async () => {
      await seedMultiModelTree()
      await dbh.db.update(topicTable).set({ activeNodeId: 'm-a2' }).where(eq(topicTable.id, 'topic-1'))

      const result = messageService.deleteReplyGroup('m-a1')

      expect(result.newActiveNodeId).toBe('m-follow')
      const [topic] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-1'))
      expect(topic.activeNodeId).toBe('m-follow')
    })

    it('descends past the virtual root when the deleted group sat directly under it', async () => {
      await seedMultiModelTree()
      // Splices m-root out, so m-a1/m-a2 become first-turn replies under the virtual root.
      messageService.delete('m-root', false)
      await dbh.db.update(topicTable).set({ activeNodeId: 'm-a2' }).where(eq(topicTable.id, 'topic-1'))

      const result = messageService.deleteReplyGroup('m-a1')

      expect(result.newActiveNodeId).toBe('m-follow')
      const [topic] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-1'))
      expect(topic.activeNodeId).toBe('m-follow')
    })

    it('clears the active node when the deleted group leaves the topic empty', async () => {
      await seedMultiModelTree()
      messageService.delete('m-root', false)
      messageService.delete('m-follow', false)
      await dbh.db.update(topicTable).set({ activeNodeId: 'm-a2' }).where(eq(topicTable.id, 'topic-1'))

      const result = messageService.deleteReplyGroup('m-a1')

      expect(result.newActiveNodeId).toBeNull()
      const [topic] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-1'))
      expect(topic.activeNodeId).toBeNull()
    })

    it('rejects non-assistant and unknown representatives', async () => {
      await seedMultiModelTree()

      for (const id of ['m-root', 'missing']) {
        let error: unknown
        try {
          messageService.deleteReplyGroup(id)
        } catch (caught) {
          error = caught
        }
        expect(error).toMatchObject({
          code: id === 'missing' ? ErrorCode.NOT_FOUND : ErrorCode.INVALID_OPERATION
        })
      }
    })

    it('keeps same-number child groups distinct when deleting multiple replies', async () => {
      await seedMultiModelTree()
      await dbh.db.insert(messageTable).values({
        id: 'm-follow-a1',
        parentId: 'm-a1',
        topicId: 'topic-1',
        role: 'user',
        data: mainText('follow A'),
        status: 'success',
        siblingsGroupId: 5,
        createdAt: 290,
        updatedAt: 290
      })
      await dbh.db.update(messageTable).set({ siblingsGroupId: 5 }).where(eq(messageTable.id, 'm-follow'))

      messageService.deleteReplyGroup('m-a1')

      const rows = await dbh.db.select().from(messageTable).where(eq(messageTable.topicId, 'topic-1'))
      const byId = new Map(rows.map((row) => [row.id, row]))
      expect(byId.get('m-follow-a1')?.parentId).toBe('m-root')
      expect(byId.get('m-follow')?.parentId).toBe('m-root')
      expect(byId.get('m-follow-a1')?.siblingsGroupId).not.toBe(byId.get('m-follow')?.siblingsGroupId)
    })

    it('non-cascade delete without a remaining group member reparents children to the real parent', async () => {
      await seedMultiModelTree()
      messageService.delete('m-a1', false)

      // m-a2 is mid-conversation (parent = m-root); its child m-follow reparents to m-root.
      const result = messageService.delete('m-a2', false)
      expect(result.deletedIds).toEqual(['m-a2'])
      expect(result.reparentedIds).toEqual(['m-follow'])

      const [follow] = await dbh.db.select().from(messageTable).where(eq(messageTable.id, 'm-follow'))
      expect(follow.parentId).toBe('m-root')
    })

    it('reparent rebases a moved group id so it cannot merge with an unrelated group at the destination', async () => {
      // u1 → { x(g=0), y(g=5) };  x → { c1(g=5), c2(g=5) }
      // Deleting x moves c1/c2 to u1, where group 5 already belongs to the unrelated y.
      await dbh.db.insert(topicTable).values({ id: 'topic-rebase', activeNodeId: 'c1', orderKey: 'a0' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-rebase', [
          {
            id: 'u1',
            parentId: null,
            topicId: 'topic-rebase',
            role: 'user',
            data: mainText('q'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 10,
            updatedAt: 10
          },
          {
            id: 'x',
            parentId: 'u1',
            topicId: 'topic-rebase',
            role: 'assistant',
            data: mainText('x'),
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 20,
            updatedAt: 20
          },
          {
            id: 'y',
            parentId: 'u1',
            topicId: 'topic-rebase',
            role: 'assistant',
            data: mainText('y'),
            status: 'success',
            siblingsGroupId: 5,
            createdAt: 21,
            updatedAt: 21
          },
          {
            id: 'c1',
            parentId: 'x',
            topicId: 'topic-rebase',
            role: 'user',
            data: mainText('c1'),
            status: 'success',
            siblingsGroupId: 5,
            createdAt: 30,
            updatedAt: 30
          },
          {
            id: 'c2',
            parentId: 'x',
            topicId: 'topic-rebase',
            role: 'user',
            data: mainText('c2'),
            status: 'success',
            siblingsGroupId: 5,
            createdAt: 31,
            updatedAt: 31
          }
        ])
      )

      messageService.delete('x', false)

      const rows = await dbh.db.select().from(messageTable).where(eq(messageTable.topicId, 'topic-rebase'))
      const byId = new Map(rows.map((r) => [r.id, r]))
      expect(byId.get('c1')?.parentId).toBe('u1')
      expect(byId.get('c2')?.parentId).toBe('u1')
      expect(byId.get('c1')?.siblingsGroupId).toBe(byId.get('c2')?.siblingsGroupId)
      expect(byId.get('c1')?.siblingsGroupId).not.toBe(5)
      expect(byId.get('y')?.siblingsGroupId).toBe(5)
    })
  })

  describe('rootId — authoritative first-turn signal', () => {
    it('getBranchMessages returns the virtual-root id; first turn = parentId === rootId', async () => {
      await seedMultiModelTree()
      const res = messageService.getBranchMessages('topic-1', { nodeId: 'm-follow' })
      expect(res.rootId).toBe('vroot-topic-1')
      // m-root is the first turn — its parentId equals rootId; m-follow (deeper) does not.
      const root = res.items.find((i) => i.message.id === 'm-root')
      const follow = res.items.find((i) => i.message.id === 'm-follow')
      expect(root?.message.parentId).toBe(res.rootId)
      expect(follow?.message.parentId).not.toBe(res.rootId)
    })

    it('getTree returns the virtual-root id', async () => {
      await seedMultiModelTree()
      const tree = messageService.getTree('topic-1')
      expect(tree.rootId).toBe('vroot-topic-1')
    })
  })

  describe('sentinel-boundary guards', () => {
    const virtualRootId = 'vroot-topic-1'

    it('createSibling rejects the virtual root (no second null-parent row)', async () => {
      await seedMultiModelTree()
      let err: unknown
      try {
        messageService.createSibling(virtualRootId, mainText('x'))
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.INVALID_OPERATION
      })
    })

    it('update rejects reparenting a content message to the virtual-root slot (parentId=null)', async () => {
      await seedMultiModelTree()
      let err: unknown
      try {
        messageService.update('m-a2', { parentId: null })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.INVALID_OPERATION
      })
    })

    it('update rejects reparenting the virtual root', async () => {
      await seedMultiModelTree()
      let err: unknown
      try {
        messageService.update(virtualRootId, { parentId: 'm-root' })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({
        code: ErrorCode.INVALID_OPERATION
      })
    })

    it('CreateMessageSchema rejects role="root" at validation', () => {
      const result = CreateMessageSchema.safeParse({ role: 'root', data: { parts: [] }, status: 'success' })
      expect(result.success).toBe(false)
    })

    it('CreateMessageSchema rejects caller-owned stats', () => {
      const result = CreateMessageSchema.safeParse({
        role: 'assistant',
        data: { parts: [] },
        status: 'success',
        stats: { totalTokens: 42 }
      })
      expect(result.success).toBe(false)
    })

    it('toContentRole passes content roles through and throws on the root sentinel', () => {
      expect(toContentRole('user')).toBe('user')
      expect(toContentRole('assistant')).toBe('assistant')
      expect(toContentRole('system')).toBe('system')
      expect(() => toContentRole('root')).toThrow()
    })

    it('getPathRowsToNodeTx excludes the root, so a built history never carries role=root (toContentRole safe)', async () => {
      await seedMultiModelTree()
      const rows = messageService.getPathRowsToNodeTx(dbh.db, 'm-follow', { topicId: 'topic-1' })
      // Path excludes the virtual root → no role='root' reaches serialization.
      expect(rows.every((r) => r.role !== 'root')).toBe(true)
      expect(() => rows.map((r) => toContentRole(r.role as MessageRole))).not.toThrow()
    })

    it('a soft-deleted virtual root does not collide with a freshly created one (hardened index)', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-sd', activeNodeId: null, orderKey: 'a0' })
      const firstRoot = messageService.createRootMessageTx(dbh.db, 'topic-sd')
      // Soft-delete the root, then create a new one — the partial unique index is scoped to
      // deleted_at IS NULL, so this must not raise SQLITE_CONSTRAINT_UNIQUE.
      await dbh.db.update(messageTable).set({ deletedAt: 999 }).where(eq(messageTable.id, firstRoot))
      const secondRoot = messageService.createRootMessageTx(dbh.db, 'topic-sd')

      expect(secondRoot).not.toBe(firstRoot)
      // getRootMessageIdTx resolves the live one, not the soft-deleted row.
      expect(messageService.getRootMessageIdTx(dbh.db, 'topic-sd')).toBe(secondRoot)
    })
  })

  describe('getPathRowsToNodeTx — excludes virtual root', () => {
    it('returns a path whose head is the first-turn message (parentId = virtual root, never null)', async () => {
      await seedMultiModelTree()

      const rows = messageService.getPathRowsToNodeTx(dbh.db, 'm-follow', { topicId: 'topic-1' })

      expect(rows.map((r) => r.id)).toEqual(['m-root', 'm-a2', 'm-follow'])
      // The virtual root is excluded; the head retains its real (non-null) parentId.
      expect(rows[0].parentId).toBe('vroot-topic-1')
      expect(rows.some((r) => r.parentId === null)).toBe(false)
    })
  })

  describe('getTree — keeps first-turn parentId on the virtual root', () => {
    it('surfaces first-turn nodes with parentId set to the virtual root, which is not itself a node', async () => {
      await seedMultiModelTree()

      const result = messageService.getTree('topic-1')

      // m-root hangs off vroot-topic-1, and the response keeps that real parent.
      const rootNode = result.nodes.find((n) => n.id === 'm-root')
      expect(rootNode?.parentId).toBe('vroot-topic-1')
      // The virtual root is never surfaced as a node.
      expect(result.nodes.some((n) => n.id === 'vroot-topic-1')).toBe(false)
    })

    it('first-turn SiblingsGroup.parentId is the virtual root', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-first-group', activeNodeId: 'u-b', orderKey: 'fg0' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-first-group', [
          {
            id: 'u-a',
            parentId: null,
            topicId: 'topic-first-group',
            role: 'user',
            data: mainText('v1'),
            status: 'success',
            siblingsGroupId: 9,
            createdAt: 100,
            updatedAt: 100
          },
          {
            id: 'u-b',
            parentId: null,
            topicId: 'topic-first-group',
            role: 'user',
            data: mainText('v2'),
            status: 'success',
            siblingsGroupId: 9,
            createdAt: 200,
            updatedAt: 200
          }
        ])
      )

      const result = messageService.getTree('topic-first-group')

      expect(result.siblingsGroups).toHaveLength(1)
      expect(result.siblingsGroups[0].parentId).toBe('vroot-topic-first-group')
      expect(result.siblingsGroups[0].siblingsGroupId).toBe(9)
      expect(result.siblingsGroups[0].nodes.map((n) => n.id)).toEqual(['u-a', 'u-b'])
    })
  })

  describe('createUserMessageWithPlaceholders — placeholder id override', () => {
    it('uses the caller-supplied id when provided, generates otherwise', async () => {
      await dbh.db.insert(topicTable).values({ id: 'topic-res', activeNodeId: null, orderKey: 'a0' })
      messageService.createRootMessageTx(dbh.db, 'topic-res')

      const suppliedId = '11111111-1111-4111-8111-111111111111'
      const { userMessage, placeholders } = messageService.createUserMessageWithPlaceholders({
        topicId: 'topic-res',
        userMessage: {
          mode: 'create',
          dto: { role: 'user', parentId: null, data: mainText('hi'), status: 'success' }
        },
        placeholders: [
          { id: suppliedId, role: 'assistant', data: { parts: [] }, status: 'pending' },
          { role: 'assistant', data: { parts: [] }, status: 'pending' }
        ]
      })

      expect(userMessage.role).toBe('user')
      expect(placeholders[0].id).toBe(suppliedId)
      // Second placeholder falls back to the uuidv7 default — format check only.
      expect(placeholders[1].id).not.toBe(suppliedId)
      expect(placeholders[1].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

      // activeNodeId points at the last placeholder regardless of id source.
      const [topic] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-res')).limit(1)
      expect(topic.activeNodeId).toBe(placeholders[1].id)
    })
  })

  describe('reserveBranch', () => {
    it('creates two empty children when the anchor is a leaf', async () => {
      const rootId = await seedTopicWithRoot('topic-reserve-leaf')
      const prompt = messageService.create('topic-reserve-leaf', {
        parentId: rootId,
        role: 'user',
        data: mainText('question'),
        status: 'success'
      })
      const anchor = messageService.create('topic-reserve-leaf', {
        parentId: prompt.id,
        role: 'assistant',
        data: mainText('answer'),
        status: 'success'
      })

      const activeReservation = messageService.reserveBranch(anchor.id)
      const children = messageService.getChildrenByParentId(anchor.id)
      const [topic] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-reserve-leaf'))

      expect(children).toHaveLength(2)
      expect(children.every((message) => message.role === 'user')).toBe(true)
      expect(children.every((message) => message.status === 'success')).toBe(true)
      expect(children.every((message) => (message.data.parts?.length ?? 0) === 0)).toBe(true)
      expect(children.map((message) => message.id)).toContain(activeReservation.id)
      expect(topic.activeNodeId).toBe(activeReservation.id)
    })

    it('persists every reservation and only activates when requested', async () => {
      const { anchor, awaitingInput } = await seedAwaitingInputBranch('topic-reserve-branch')

      const inactiveReservation = messageService.reserveBranch(anchor.id, false)
      const [topicAfterInactive] = await dbh.db
        .select()
        .from(topicTable)
        .where(eq(topicTable.id, 'topic-reserve-branch'))

      expect(inactiveReservation).toMatchObject({
        topicId: 'topic-reserve-branch',
        parentId: anchor.id,
        role: 'user',
        data: { parts: [] },
        status: 'success'
      })
      expect(topicAfterInactive.activeNodeId).toBe(awaitingInput.id)

      const activeReservation = messageService.reserveBranch(anchor.id)
      const [topicAfterActive] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-reserve-branch'))
      const children = messageService.getChildrenByParentId(anchor.id)

      expect(activeReservation.id).not.toBe(inactiveReservation.id)
      expect(children.map((message) => message.id)).toEqual(
        expect.arrayContaining([awaitingInput.id, inactiveReservation.id, activeReservation.id])
      )
      expect(topicAfterActive.activeNodeId).toBe(activeReservation.id)
    })

    it('rejects non-assistant anchors without creating a node', async () => {
      const rootId = await seedTopicWithRoot('topic-reserve-invalid')
      const userMessage = messageService.create('topic-reserve-invalid', {
        parentId: rootId,
        role: 'user',
        data: mainText('question'),
        status: 'success'
      })

      expect(() => messageService.reserveBranch(userMessage.id)).toThrow()
      expect(messageService.getChildrenByParentId(userMessage.id)).toEqual([])
    })
  })

  describe('createUserMessageWithPlaceholders', () => {
    async function seedTopic(id = 'topic-1') {
      await dbh.db.insert(topicTable).values({ id, orderKey: 'a0' })
      // Every topic owns a virtual root from birth; first-turn user messages resolve to it.
      // Use the deterministic `vroot-<id>` so seeded children can reference it directly.
      await dbh.db.insert(messageTable).values(rootRow(id))
    }

    describe('fresh single-model turn', () => {
      it('creates user + 1 placeholder and points activeNodeId at the placeholder', async () => {
        await seedTopic()

        const { userMessage, placeholders } = messageService.createUserMessageWithPlaceholders({
          topicId: 'topic-1',
          userMessage: {
            mode: 'create',
            dto: { role: 'user', parentId: null, data: mainText('hi'), status: 'success' }
          },
          placeholders: [{ role: 'assistant', data: mainText(''), status: 'pending' }]
        })

        // parentId:null on an empty topic resolves to the virtual root, not a physical root.
        expect(userMessage.parentId).toBe('vroot-topic-1')
        expect(userMessage.role).toBe('user')
        expect(placeholders).toHaveLength(1)
        expect(placeholders[0].parentId).toBe(userMessage.id)
        expect(placeholders[0].siblingsGroupId).toBe(0)

        const [topic] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-1'))
        expect(topic.activeNodeId).toBe(placeholders[0].id)
      })
    })

    describe('fresh multi-model turn', () => {
      it('creates user + N placeholders sharing siblingsGroupId, activeNodeId = last placeholder', async () => {
        await seedTopic()

        const { userMessage, placeholders } = messageService.createUserMessageWithPlaceholders({
          topicId: 'topic-1',
          userMessage: {
            mode: 'create',
            dto: { role: 'user', parentId: null, data: mainText('hi'), status: 'success' }
          },
          siblingsGroupId: 42,
          placeholders: [
            { role: 'assistant', data: mainText(''), status: 'pending' },
            { role: 'assistant', data: mainText(''), status: 'pending' },
            { role: 'assistant', data: mainText(''), status: 'pending' }
          ]
        })

        expect(placeholders).toHaveLength(3)
        for (const p of placeholders) {
          expect(p.parentId).toBe(userMessage.id)
          expect(p.siblingsGroupId).toBe(42)
        }

        const [topic] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-1'))
        expect(topic.activeNodeId).toBe(placeholders.at(-1)!.id)
      })
    })

    describe('persisted awaiting-input turn', () => {
      it('fills the existing empty user row and creates its placeholder atomically', async () => {
        const { prompt, awaitingInput } = await seedAwaitingInputBranch('topic-1')

        expect(messageService.getTree('topic-1').nodes.find((node) => node.id === awaitingInput.id)).toMatchObject({
          isAwaitingInput: true
        })

        const { userMessage, placeholders } = messageService.createUserMessageWithPlaceholders({
          topicId: 'topic-1',
          userMessage: {
            mode: 'fill-reserved',
            id: awaitingInput.id,
            data: mainText('new branch question'),
            modelId: createUniqueModelId('provider-a', 'model-A')
          },
          placeholders: [{ role: 'assistant', data: { parts: [] }, status: 'pending' }]
        })

        expect(userMessage.id).toBe(awaitingInput.id)
        expect(userMessage.data).toEqual(mainText('new branch question'))
        expect(userMessage.modelId).toBe(createUniqueModelId('provider-a', 'model-A'))
        expect(placeholders).toHaveLength(1)
        expect(placeholders[0]).toMatchObject({ parentId: awaitingInput.id, status: 'pending' })

        const userRows = await dbh.db
          .select()
          .from(messageTable)
          .where(and(eq(messageTable.topicId, 'topic-1'), eq(messageTable.role, 'user')))
        expect(userRows.map((row) => row.id).sort()).toEqual([awaitingInput.id, prompt.id].sort())

        const [topic] = await dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-1'))
        expect(topic.activeNodeId).toBe(placeholders[0].id)
      })

      it('rejects a normal user message without changing its data or creating a placeholder', async () => {
        await seedTopic()
        const userMessage = messageService.create('topic-1', {
          role: 'user',
          parentId: null,
          data: mainText('normal message'),
          status: 'success'
        })

        expect(() =>
          messageService.createUserMessageWithPlaceholders({
            topicId: 'topic-1',
            userMessage: {
              mode: 'fill-reserved',
              id: userMessage.id,
              data: mainText('replacement')
            },
            placeholders: [{ role: 'assistant', data: { parts: [] }, status: 'pending' }]
          })
        ).toThrow()

        expect(messageService.getById(userMessage.id).data).toEqual(mainText('normal message'))
        expect(messageService.getChildrenByParentId(userMessage.id)).toEqual([])
      })

      it('rolls the reserved fill back when placeholder creation fails', async () => {
        const { anchor, awaitingInput } = await seedAwaitingInputBranch('topic-fill-rollback')

        expect(() =>
          messageService.createUserMessageWithPlaceholders({
            topicId: 'topic-fill-rollback',
            userMessage: {
              mode: 'fill-reserved',
              id: awaitingInput.id,
              data: mainText('must roll back')
            },
            placeholders: [{ id: anchor.id, role: 'assistant', data: { parts: [] }, status: 'pending' }]
          })
        ).toThrow()

        expect(messageService.getById(awaitingInput.id).data).toEqual({ parts: [] })
        expect(messageService.getChildrenByParentId(awaitingInput.id)).toEqual([])
      })
    })

    describe('regenerate — inherit existing group', () => {
      it('adds a new placeholder under existing user message, sharing the inherited group', async () => {
        await seedTopic()
        await dbh.db.insert(messageTable).values([
          {
            id: 'u1',
            topicId: 'topic-1',
            parentId: 'vroot-topic-1',
            role: 'user',
            data: mainText('q'),
            status: 'success',
            siblingsGroupId: 0
          },
          {
            id: 'a1',
            topicId: 'topic-1',
            parentId: 'u1',
            role: 'assistant',
            data: mainText('v1'),
            status: 'success',
            siblingsGroupId: 7
          }
        ])

        const { userMessage, placeholders } = messageService.createUserMessageWithPlaceholders({
          topicId: 'topic-1',
          userMessage: { mode: 'existing', id: 'u1' },
          siblingsGroupId: 7,
          placeholders: [{ role: 'assistant', data: mainText(''), status: 'pending' }]
        })

        expect(userMessage.id).toBe('u1')
        expect(placeholders[0].siblingsGroupId).toBe(7)

        const [a1Row] = await dbh.db.select().from(messageTable).where(eq(messageTable.id, 'a1'))
        expect(a1Row.siblingsGroupId).toBe(7)
      })
    })

    describe('regenerate — allocate new group and backfill groupId=0 children', () => {
      it('backfills existing sibling with groupId=0 and inserts placeholder with the new group', async () => {
        await seedTopic()
        await dbh.db.insert(messageTable).values([
          {
            id: 'u1',
            topicId: 'topic-1',
            parentId: 'vroot-topic-1',
            role: 'user',
            data: mainText('q'),
            status: 'success',
            siblingsGroupId: 0
          },
          {
            id: 'a-old',
            topicId: 'topic-1',
            parentId: 'u1',
            role: 'assistant',
            data: mainText('old'),
            status: 'success',
            siblingsGroupId: 0
          }
        ])

        const { placeholders } = messageService.createUserMessageWithPlaceholders({
          topicId: 'topic-1',
          userMessage: { mode: 'existing', id: 'u1' },
          siblingsGroupId: 1234,
          placeholders: [{ role: 'assistant', data: mainText(''), status: 'pending' }]
        })

        expect(placeholders[0].siblingsGroupId).toBe(1234)

        const [oldRow] = await dbh.db.select().from(messageTable).where(eq(messageTable.id, 'a-old'))
        expect(oldRow.siblingsGroupId).toBe(1234)
      })

      it('leaves siblings in other groups alone (only backfills groupId=0)', async () => {
        await seedTopic()
        await dbh.db.insert(messageTable).values([
          {
            id: 'u1',
            topicId: 'topic-1',
            parentId: 'vroot-topic-1',
            role: 'user',
            data: mainText('q'),
            status: 'success',
            siblingsGroupId: 0
          },
          {
            id: 'a-other',
            topicId: 'topic-1',
            parentId: 'u1',
            role: 'assistant',
            data: mainText('x'),
            status: 'success',
            siblingsGroupId: 99
          }
        ])

        messageService.createUserMessageWithPlaceholders({
          topicId: 'topic-1',
          userMessage: { mode: 'existing', id: 'u1' },
          siblingsGroupId: 1234,
          placeholders: [{ role: 'assistant', data: mainText(''), status: 'pending' }]
        })

        const [otherRow] = await dbh.db.select().from(messageTable).where(eq(messageTable.id, 'a-other'))
        expect(otherRow.siblingsGroupId).toBe(99)
      })
    })

    describe('input validation', () => {
      it('throws when user message id does not exist (existing mode)', async () => {
        await seedTopic()

        expect(() =>
          messageService.createUserMessageWithPlaceholders({
            topicId: 'topic-1',
            userMessage: { mode: 'existing', id: 'does-not-exist' },
            placeholders: [{ role: 'assistant', data: mainText(''), status: 'pending' }]
          })
        ).toThrow()

        // Only the seeded virtual root survives — no user/placeholder rows leaked.
        const allRows = await dbh.db.select().from(messageTable)
        expect(allRows.map((r) => r.id)).toEqual(['vroot-topic-1'])
      })

      it('throws when parent does not belong to the same topic', async () => {
        await dbh.db.insert(topicTable).values([
          { id: 'topic-1', orderKey: 'a0' },
          { id: 'topic-2', orderKey: 'a1' }
        ])
        await dbh.db.insert(messageTable).values(
          withRoot('topic-2', [
            {
              id: 'u-in-t2',
              topicId: 'topic-2',
              parentId: null,
              role: 'user',
              data: mainText('other'),
              status: 'success',
              siblingsGroupId: 0
            }
          ])
        )

        expect(() =>
          messageService.createUserMessageWithPlaceholders({
            topicId: 'topic-1',
            userMessage: {
              mode: 'create',
              dto: { role: 'user', parentId: 'u-in-t2', data: mainText('hi'), status: 'success' }
            },
            placeholders: [{ role: 'assistant', data: mainText(''), status: 'pending' }]
          })
        ).toThrow()

        const t1Rows = await dbh.db.select().from(messageTable).where(eq(messageTable.topicId, 'topic-1'))
        expect(t1Rows).toHaveLength(0)
      })
    })
  })

  describe('getPathThrough', () => {
    /**
     * Tree shared by these tests:
     *
     *   m-root (t=100)
     *   ├── m-a1 (t=200)
     *   │     └── m-q1 (t=300)
     *   │           ├── m-b1 (t=400)               ← leaf, older
     *   │           └── m-b2 (t=500)
     *   │                 └── m-deep (t=600)        ← leaf, newest in tree
     *   └── m-a2 (t=210)
     *         ├── m-q2 (t=310)                      ← live leaf
     *         └── m-del (t=350, deletedAt set)      ← skipped
     */
    async function seedPathTree() {
      await dbh.db.insert(topicTable).values({ id: 'topic-1', activeNodeId: 'm-deep', orderKey: 'a0' })
      await dbh.db.insert(topicTable).values({ id: 'topic-2', activeNodeId: null, orderKey: 'a1' })

      const rows: (typeof messageTable.$inferInsert)[] = [
        {
          id: 'm-root',
          parentId: null,
          topicId: 'topic-1',
          role: 'user',
          data: mainText('root'),
          status: 'success',
          siblingsGroupId: 0,
          createdAt: 100,
          updatedAt: 100
        },
        {
          id: 'm-a1',
          parentId: 'm-root',
          topicId: 'topic-1',
          role: 'assistant',
          data: mainText('a1'),
          status: 'success',
          siblingsGroupId: 1,
          createdAt: 200,
          updatedAt: 200
        },
        {
          id: 'm-a2',
          parentId: 'm-root',
          topicId: 'topic-1',
          role: 'assistant',
          data: mainText('a2'),
          status: 'success',
          siblingsGroupId: 1,
          createdAt: 210,
          updatedAt: 210
        },
        {
          id: 'm-q1',
          parentId: 'm-a1',
          topicId: 'topic-1',
          role: 'user',
          data: mainText('q1'),
          status: 'success',
          siblingsGroupId: 0,
          createdAt: 300,
          updatedAt: 300
        },
        {
          id: 'm-b1',
          parentId: 'm-q1',
          topicId: 'topic-1',
          role: 'assistant',
          data: mainText('b1'),
          status: 'success',
          siblingsGroupId: 2,
          createdAt: 400,
          updatedAt: 400
        },
        {
          id: 'm-b2',
          parentId: 'm-q1',
          topicId: 'topic-1',
          role: 'assistant',
          data: mainText('b2'),
          status: 'success',
          siblingsGroupId: 2,
          createdAt: 500,
          updatedAt: 500
        },
        {
          id: 'm-deep',
          parentId: 'm-b2',
          topicId: 'topic-1',
          role: 'user',
          data: mainText('deep'),
          status: 'success',
          siblingsGroupId: 0,
          createdAt: 600,
          updatedAt: 600
        },
        {
          id: 'm-q2',
          parentId: 'm-a2',
          topicId: 'topic-1',
          role: 'user',
          data: mainText('q2'),
          status: 'success',
          siblingsGroupId: 0,
          createdAt: 310,
          updatedAt: 310
        },
        {
          id: 'm-del',
          parentId: 'm-a2',
          topicId: 'topic-1',
          role: 'user',
          data: mainText('deleted'),
          status: 'success',
          siblingsGroupId: 0,
          createdAt: 350,
          updatedAt: 350,
          deletedAt: 360
        }
      ]
      await dbh.db.insert(messageTable).values(withRoot('topic-1', rows))
    }

    it('descends to the most recent leaf in the subtree', async () => {
      await seedPathTree()
      // a1's subtree leaves: m-b1 (t=400), m-deep (t=600). Should pick m-deep.
      const path = messageService.getPathThrough('topic-1', 'm-a1')
      expect(path.map((m) => m.id)).toEqual(['m-root', 'm-a1', 'm-q1', 'm-b2', 'm-deep'])
    })

    it('skips deleted children when descending', async () => {
      await seedPathTree()
      // a2's subtree: m-q2 (live, t=310), m-del (deleted). Should land on m-q2.
      const path = messageService.getPathThrough('topic-1', 'm-a2')
      expect(path.map((m) => m.id)).toEqual(['m-root', 'm-a2', 'm-q2'])
    })

    it('returns root → nodeId when nodeId is itself a leaf', async () => {
      await seedPathTree()
      const path = messageService.getPathThrough('topic-1', 'm-deep')
      expect(path.map((m) => m.id)).toEqual(['m-root', 'm-a1', 'm-q1', 'm-b2', 'm-deep'])
    })

    it('descends from root to the globally newest leaf', async () => {
      await seedPathTree()
      const path = messageService.getPathThrough('topic-1', 'm-root')
      expect(path[path.length - 1].id).toBe('m-deep')
    })

    it('keeps a shared ancestor on the selected older branch across persisted navigation', async () => {
      await seedPathTree()
      topicService.setActiveNode('topic-1', 'm-b1')
      const before = dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-1')).get()
      const path = messageService.getPathThrough('topic-1', 'm-q1')
      expect(path.map((message) => message.id)).toEqual(['m-root', 'm-a1', 'm-q1', 'm-b1'])
      expect(dbh.db.select().from(topicTable).where(eq(topicTable.id, 'topic-1')).get()).toEqual(before)
      topicService.setActiveNode('topic-1', path.at(-1)!.id)
      expect(messageService.getBranchMessages('topic-1').activeNodeId).toBe('m-b1')
      expect(messageService.getBranchMessages('topic-1').items.map((item) => item.message.id)).toContain('m-b1')
      expect(messageService.getById('m-deep').data).toEqual(mainText('deep'))
    })

    it('still locates an exclusive message on another branch and preserves explicit switching', async () => {
      await seedPathTree()
      topicService.setActiveNode('topic-1', 'm-b1')
      const path = messageService.getPathThrough('topic-1', 'm-b2')
      expect(path.at(-1)?.id).toBe('m-deep')
      expect(messageService.getBranchMessages('topic-1').activeNodeId).toBe('m-b1')
      topicService.setActiveNode('topic-1', 'm-deep')
      expect(messageService.getBranchMessages('topic-1').activeNodeId).toBe('m-deep')
    })

    it('uses the newest live path when no branch is selected', async () => {
      await seedPathTree()
      dbh.db.update(topicTable).set({ activeNodeId: null }).where(eq(topicTable.id, 'topic-1')).run()
      expect(messageService.getPathThrough('topic-1', 'm-root').at(-1)?.id).toBe('m-deep')
      expect(messageService.getBranchMessages('topic-1').activeNodeId).toBeNull()
    })

    it('throws NOT_FOUND for unknown nodeId', async () => {
      await seedPathTree()
      expect(() => messageService.getPathThrough('topic-1', 'm-nope')).toThrow(DataApiError)
    })

    it('throws NOT_FOUND when nodeId belongs to a different topic', async () => {
      await seedPathTree()
      expect(() => messageService.getPathThrough('topic-2', 'm-a1')).toThrow(DataApiError)
    })
  })

  describe('update — usage ownership', () => {
    async function seedAssistantMessage(role: 'user' | 'assistant' = 'assistant') {
      await dbh.db.insert(topicTable).values({ id: 'topic-l', activeNodeId: null, orderKey: 'c0' })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-l', [
          {
            id: 'm-usage',
            parentId: null,
            topicId: 'topic-l',
            role,
            data: mainText('hi'),
            status: 'pending',
            modelId: createUniqueModelId('provider-a', 'model-A')
          }
        ])
      )
    }

    it('persists only runtime timing without synthesizing usage', async () => {
      await seedAssistantMessage()
      const runtimeTiming = { startedAt: 1_000, completedAt: 1_100, spans: [] }

      messageService.finalizeAssistantMessage('m-usage', {
        status: 'success',
        data: mainText('done'),
        runtimeStats: { runtimeTiming }
      })

      expect(await dbh.db.select().from(aiUsageRecordTable)).toHaveLength(0)
      expect(messageService.getById('m-usage').stats).toMatchObject({ runtimeTiming })
    })

    it('does not record for updates without stats or for non-assistant roles', async () => {
      await seedAssistantMessage('user')

      messageService.update('m-usage', { status: 'success' })

      // Give any (erroneous) async hook a tick to run before asserting.
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(await dbh.db.select().from(aiUsageRecordTable)).toHaveLength(0)
    })
  })

  describe('applyToolApprovalDecisions', () => {
    const toolPart = (callId: string, approvalId: string) =>
      ({
        type: 'tool-fetch_url',
        toolCallId: callId,
        state: 'approval-requested',
        input: {},
        approval: { id: approvalId }
      }) as unknown

    const stateOf = (parts: MessageData['parts'] | undefined, approvalId: string): string | undefined => {
      const p = (parts ?? []).find((x) => (x as { approval?: { id: string } }).approval?.id === approvalId)
      return (p as { state?: string } | undefined)?.state
    }

    async function seedAnchorWithTwoApprovals() {
      await dbh.db.insert(topicTable).values({
        id: 'topic-ap',
        activeNodeId: 'anchor',
        orderKey: 'a0',
        lastActivityAt: 100,
        createdAt: 100,
        updatedAt: 100
      })
      await dbh.db.insert(messageTable).values(
        withRoot('topic-ap', [
          {
            id: 'anchor',
            parentId: null,
            topicId: 'topic-ap',
            role: 'assistant',
            data: { parts: [toolPart('c-a', 'ap-a'), toolPart('c-b', 'ap-b')] as MessageData['parts'] },
            status: 'success',
            siblingsGroupId: 0,
            createdAt: 100,
            updatedAt: 100
          }
        ])
      )
    }

    // The fix's core property: each call re-reads the anchor's CURRENT parts inside the transaction
    // and merges its decision, so a second decision sees the first's committed write (rather than a
    // stale snapshot taken before it). That re-read is exactly what makes the real `withWriteTx`
    // mutex safe under concurrency — the production mutex serializes whole calls; here we assert the
    // per-call read-modify-write picks up committed state. (The test DbService mock's `withWriteTx`
    // is a non-serializing passthrough, so true concurrency is the mutex's job, asserted at that level.)
    it('re-reads committed state per call so a later decision preserves the earlier one', async () => {
      await seedAnchorWithTwoApprovals()

      const r1 = messageService.applyToolApprovalDecisions('anchor', [{ approvalId: 'ap-a', approved: true }])
      expect(r1?.appliedApprovalIds).toEqual(['ap-a'])
      expect(r1?.alreadySettledApprovalIds).toEqual([])
      expect(stateOf(r1?.parts, 'ap-a')).toBe('approval-responded')
      expect(stateOf(r1?.parts, 'ap-b')).toBe('approval-requested')

      // The second call must re-read the row (now A=responded) and add B — NOT overwrite from a stale
      // [A:req, B:req] snapshot. So both end up responded; the returned parts drive the pending check.
      const r2 = messageService.applyToolApprovalDecisions('anchor', [{ approvalId: 'ap-b', approved: false }])
      expect(r2?.appliedApprovalIds).toEqual(['ap-b'])
      expect(r2?.alreadySettledApprovalIds).toEqual([])
      expect(stateOf(r2?.parts, 'ap-a')).toBe('approval-responded')
      expect(stateOf(r2?.parts, 'ap-b')).toBe('approval-responded')

      const committed = messageService.getById('anchor')
      expect(stateOf(committed.data.parts, 'ap-a')).toBe('approval-responded')
      expect(stateOf(committed.data.parts, 'ap-b')).toBe('approval-responded')
    })

    it('publishes the message read-model change after every committed approval decision', async () => {
      await seedAnchorWithTwoApprovals()
      const getMessageProjectionNotifications = () =>
        notifyDataApiDataChangeMock.mock.calls
          .map(([effects]) => effects)
          .filter(([effect]) => effect?.endpoint === '/topics/:topicId/messages')
      const expectedNotification = [
        {
          endpoint: '/topics/:topicId/messages',
          kind: 'projection',
          entityIds: ['anchor']
        }
      ]

      messageService.applyToolApprovalDecisions('anchor', [{ approvalId: 'ap-a', approved: true }])
      messageService.applyToolApprovalDecisions('anchor', [{ approvalId: 'ap-b', approved: false }])

      expect(getMessageProjectionNotifications()).toEqual([expectedNotification, expectedNotification])

      messageService.applyToolApprovalDecisions('anchor', [{ approvalId: 'ap-b', approved: true }])
      expect(getMessageProjectionNotifications()).toEqual([expectedNotification, expectedNotification])
    })

    it('commits the approval response and wait-span completion together', async () => {
      await seedAnchorWithTwoApprovals()
      dbh.db
        .update(messageTable)
        .set({
          stats: {
            runtimeTiming: {
              startedAt: 1_000,
              spans: [
                {
                  id: 'approval:ap-a',
                  kind: 'approval-wait',
                  approvalId: 'ap-a',
                  toolCallId: 'c-a',
                  startedAt: 1_500
                },
                {
                  id: 'approval:ap-b',
                  kind: 'approval-wait',
                  approvalId: 'ap-b',
                  toolCallId: 'c-b',
                  startedAt: 1_600
                }
              ]
            }
          }
        })
        .where(eq(messageTable.id, 'anchor'))
        .run()

      messageService.applyToolApprovalDecisions('anchor', [{ approvalId: 'ap-a', approved: false }])

      const committed = messageService.getById('anchor')
      expect(stateOf(committed.data.parts, 'ap-a')).toBe('approval-responded')
      expect(committed.stats?.runtimeTiming?.spans).toEqual([
        expect.objectContaining({ approvalId: 'ap-a', completedAt: expect.any(Number) }),
        expect.not.objectContaining({ completedAt: expect.anything() })
      ])
    })

    it('records a persisted approval as conversation activity', async () => {
      await seedAnchorWithTwoApprovals()
      const now = vi.spyOn(Date, 'now').mockReturnValue(500)

      messageService.applyToolApprovalDecisions('anchor', [{ approvalId: 'ap-a', approved: true }])

      expect(topicService.getById('topic-ap').lastActivityAt).toBe('1970-01-01T00:00:00.500Z')
      now.mockRestore()
    })

    it('returns null for a missing anchor (stale click on a deleted message)', async () => {
      await seedAnchorWithTwoApprovals()
      expect(messageService.applyToolApprovalDecisions('gone', [{ approvalId: 'ap-a', approved: true }])).toBeNull()
    })

    it('leaves the row untouched for an overlay-only decision (target part not on the row)', async () => {
      await seedAnchorWithTwoApprovals()
      const before = messageService.getById('anchor')
      const res = messageService.applyToolApprovalDecisions('anchor', [{ approvalId: 'not-on-row', approved: true }])
      expect(res).not.toBeNull()
      const after = messageService.getById('anchor')
      expect(after.updatedAt).toBe(before.updatedAt) // no write performed
      expect(res?.parts).toEqual(before.data.parts)
      expect(res?.appliedApprovalIds).toEqual([])
      expect(res?.alreadySettledApprovalIds).toEqual([])
      expect(stateOf(after.data.parts, 'ap-a')).toBe('approval-requested')
    })

    it('reports already-settled decisions so stale duplicate clicks do not re-dispatch', async () => {
      await seedAnchorWithTwoApprovals()
      messageService.applyToolApprovalDecisions('anchor', [{ approvalId: 'ap-a', approved: true }])

      const duplicate = messageService.applyToolApprovalDecisions('anchor', [{ approvalId: 'ap-a', approved: false }])

      expect(duplicate?.appliedApprovalIds).toEqual([])
      expect(duplicate?.alreadySettledApprovalIds).toEqual(['ap-a'])
      expect(stateOf(duplicate?.parts, 'ap-a')).toBe('approval-responded')
    })

    it('reverts only the specified applied approval decisions back to approval-requested', async () => {
      await seedAnchorWithTwoApprovals()
      messageService.applyToolApprovalDecisions('anchor', [
        { approvalId: 'ap-a', approved: true },
        { approvalId: 'ap-b', approved: false }
      ])

      expect(messageService.revertToolApprovalDecisions('anchor', ['ap-a'])).toBe(true)

      const reverted = messageService.getById('anchor')
      expect(stateOf(reverted.data.parts, 'ap-a')).toBe('approval-requested')
      expect(stateOf(reverted.data.parts, 'ap-b')).toBe('approval-responded')
    })
  })

  it('keeps frozen author refs through placeholder, edit, finalization and retry, then cascades on delete', async () => {
    const fileId = '019606a0-0000-7000-8000-00000000aa02'
    const topicId = 'avatar-history'
    await seedFileEntry(fileId)
    await seedTopicWithRoot(topicId)
    const snapshot = {
      id: 'author',
      name: 'Author',
      emoji: '🌟',
      avatarFileId: fileId,
      model: { id: 'm', name: 'M', provider: 'p' }
    }
    const readRefs = (id: string) =>
      dbh.db
        .select({ fileEntryId: chatMessageFileRefTable.fileEntryId, role: chatMessageFileRefTable.role })
        .from(chatMessageFileRefTable)
        .where(eq(chatMessageFileRefTable.sourceId, id))
        .all()
    const expected = [{ fileEntryId: fileId, role: 'author_avatar' }]
    const created = messageService.create(topicId, {
      role: 'assistant',
      data: mainText('initial'),
      messageSnapshot: snapshot
    })
    expect(readRefs(created.id)).toEqual(expected)
    const { placeholders } = messageService.createUserMessageWithPlaceholders({
      topicId,
      userMessage: { mode: 'create', dto: { role: 'user', data: mainText('Q') } },
      placeholders: [{ role: 'assistant', data: mainText(''), messageSnapshot: snapshot }]
    })
    const id = placeholders[0].id
    expect(readRefs(id)).toEqual(expected)
    messageService.update(id, { data: mainText('edited') })
    expect(readRefs(id)).toEqual(expected)
    messageService.finalizeAssistantMessage(id, { data: mainText('failed'), status: 'error' })
    expect(readRefs(id)).toEqual(expected)
    messageService.resetAssistantForRetry(id)
    expect(readRefs(id)).toEqual(expected)
    expect(messageService.getById(id).messageSnapshot).toEqual(snapshot)
    messageService.delete(id)
    expect(readRefs(id)).toEqual([])
  })

  it('preserves searchable_text bucket ordering across mixed text and code parts', async () => {
    const topicId = 'fts-bucket-order'
    await seedTopicWithRoot(topicId)
    const msg = messageService.create(topicId, {
      role: 'assistant',
      data: {
        parts: [
          { type: 'text', text: 'alpha' },
          { type: 'data-code', data: { content: 'code123', language: 'ts' } },
          { type: 'text', text: 'omega' }
        ]
      }
    })
    const row = dbh.sqlite.prepare('SELECT searchable_text FROM message WHERE id = ?').get(msg.id) as {
      searchable_text: string
    }
    expect(row.searchable_text).toBe('alpha omega code123')
  })

  it.each([
    'QA BEFORE\u0000QA AFTER visible text',
    '\n  \u0000QA AFTER visible text \u3000',
    'a'.repeat(49) + '\u0000',
    'a'.repeat(50) + '\u0000after',
    '\u0000' + '中'.repeat(70),
    'a\u0000' + '😀'.repeat(52)
  ])('preserves NUL and applies the tree preview limit to %j', async (text) => {
    const topicId = 'tree-nul'
    await seedTopicWithRoot(topicId)
    messageService.create(topicId, { role: 'user', data: mainText(text) })

    const trimmed = text.trim()
    expect(messageService.getTree(topicId).nodes[0].preview).toBe(
      trimmed.length > 50 ? trimmed.slice(0, 50) + '...' : trimmed
    )
  })

  it.each<CherryMessagePart>([
    { type: 'text', text: 'first\u0000visible' },
    { type: 'data-code', data: { content: 'first\u0000visible', language: 'ts' } },
    { type: 'data-translation', data: { content: 'first\u0000visible', targetLanguage: 'en' } },
    { type: 'data-compact', data: { content: 'first\u0000visible', compactedContent: 'secondary' } },
    { type: 'data-compact', data: { compactedContent: 'first\u0000visible' } } as CherryMessagePart,
    { type: 'data-error', data: { message: 'first\u0000visible' } }
  ])('preserves NUL in the first nonblank $type preview ($#)', async (part) => {
    const topicId = 'tree-fallback'
    await seedTopicWithRoot(topicId)
    messageService.create(topicId, {
      role: 'assistant',
      data: { parts: [{ type: 'text', text: '\n\t' }, part, { type: 'text', text: 'later' }] }
    })

    expect(messageService.getTree(topicId).nodes[0].preview).toBe('first\u0000visible')
  })

  it.each([
    { data: mainText(' \t\n'), awaiting: undefined },
    { data: { parts: [] }, awaiting: true }
  ])('keeps empty previews with awaiting input set to $awaiting', async ({ data, awaiting }) => {
    const topicId = 'tree-empty'
    await seedTopicWithRoot(topicId)
    messageService.create(topicId, { role: 'user', status: 'success', data })

    expect(messageService.getTree(topicId).nodes[0]).toMatchObject({ preview: '', isAwaitingInput: awaiting })
  })

  it('skips JS whitespace-only parts when computing getTree previews', async () => {
    const topicId = 'tree-whitespace-preview'
    await seedTopicWithRoot(topicId)
    const msg = messageService.create(topicId, {
      role: 'assistant',
      data: {
        parts: [
          { type: 'text', text: '\n\t  \u00a0' },
          { type: 'text', text: '\n  Actual message  ' }
        ]
      }
    })
    const tree = messageService.getTree(topicId)
    expect(tree.nodes.find((node) => node.id === msg.id)?.preview).toBe('Actual message')
  })

  it('getBranchMessages excludes unrelated sibling groups under the same parent', async () => {
    const topicId = 'branch-siblings-filter'
    const rootId = await seedTopicWithRoot(topicId)
    const userMsg = messageService.create(topicId, {
      parentId: rootId,
      role: 'user',
      data: mainText('Prompt')
    })
    const group1a = messageService.create(topicId, {
      parentId: userMsg.id,
      role: 'assistant',
      siblingsGroupId: 1,
      data: mainText('Group 1 A')
    })
    const group1b = messageService.create(topicId, {
      parentId: userMsg.id,
      role: 'assistant',
      siblingsGroupId: 1,
      data: mainText('Group 1 B')
    })
    const unrelated = messageService.create(topicId, {
      parentId: userMsg.id,
      role: 'assistant',
      siblingsGroupId: 2,
      data: mainText('Unrelated Group 2')
    })
    topicService.setActiveNode(topicId, group1a.id)

    const result = messageService.getBranchMessages(topicId, { includeSiblings: true })
    const entry = result.items.find((item) => item.message.id === group1a.id)
    expect(entry?.siblingsGroup?.map((s) => s.id)).toEqual([group1b.id])
    expect(entry?.siblingsGroup?.some((s) => s.id === unrelated.id)).toBe(false)
  })
})
