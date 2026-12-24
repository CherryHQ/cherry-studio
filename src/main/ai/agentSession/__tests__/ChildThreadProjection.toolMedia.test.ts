import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { runtimeId, type ObservationSink, type RuntimeMessage, type ThreadHandle } from '@cherrystudio/agent-runtime'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessagePartTable, agentSessionToolOutputTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { ensureAgentSessionRootTx } from '@data/services/agentSessionMessageTree'
import { prepareDurableBranch } from '@main/ai/runtime/piDurable/durableContext'
import { BaseService } from '@main/core/lifecycle'
import { hasInlineToolMedia, isPersistedToolImageRef } from '@shared/ai/toolMediaRef'
import type { CherryMessagePart } from '@shared/data/types/message'

const electronMocks = vi.hoisted(() => ({
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  shell: { openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() }
}))
vi.mock('electron', () => electronMocks)

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

const { FileManager } = await import('@main/services/file/FileManager')
const { externalizePersistedAgentSessionToolMedia } = await import('@main/ai/contextBuild/toolMediaStore')
const { ChildThreadProjection } = await import('../ChildThreadProjection')

// 1x1 PNG plus a padded PNG payload large enough to exceed the sidecar offload threshold (agent_session_tool_output).
const SMALL_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
const LARGE_PNG_BYTES = Buffer.concat([Buffer.from(SMALL_PNG_BASE64, 'base64'), Buffer.alloc(40_000, 0x42)])
const LARGE_PNG_BASE64 = LARGE_PNG_BYTES.toString('base64')

describe('ChildThreadProjection — durable child tool media externalization (#29989)', () => {
  const dbh = setupTestDatabase()
  const projections: InstanceType<typeof ChildThreadProjection>[] = []
  let tmp: string
  let fm: InstanceType<typeof FileManager>

  beforeEach(async () => {
    MockMainDbServiceUtils.setDb(dbh.db)
    MockMainCacheServiceUtils.resetMocks()
    tmp = await mkdtemp(path.join(tmpdir(), 'cherry-child-media-'))
    const internalRoot = path.join(tmp, 'files-internal')
    await mkdir(internalRoot, { recursive: true })
    vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) => {
      if (key === 'feature.files.data') {
        return filename ? path.join(internalRoot, filename) : internalRoot
      }
      const dir = path.join(tmp, key)
      return filename ? path.join(dir, filename) : dir
    })
    BaseService.resetInstances()
    fm = new FileManager()
    const container = application.getContainer()
    vi.mocked(application.get).mockImplementation((name: string) => {
      if (name === 'FileManager') return fm
      if (name === 'AiStreamManager') return { getDeferredToolOutput: () => ({ found: false as const }) } as never
      return container.get(name)
    })
  })

  afterEach(async () => {
    for (const projection of projections.splice(0)) await projection.stop()
    vi.restoreAllMocks()
    if (tmp) await rm(tmp, { recursive: true, force: true })
  })

  function createChildContext() {
    const workspaceId = randomUUID()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Work', type: 'user', path: `/test/${workspaceId}`, orderKey: 'a0' })
      .run()
    const root = randomUUID()
    dbh.db.insert(agentSessionTable).values({ id: root, workspaceId, name: 'Root', orderKey: 'a0' }).run()
    const parent = prepareDurableBranch(root)
    const context = contexts.child(parent.id, 'child-1', 'spawn-1', 'Child')
    const thread = {
      backendId: runtimeId<'backend'>(parent.durableStoreId ?? parent.id),
      id: runtimeId<'thread'>('child-1')
    }
    return { context, thread }
  }

  function createHandle(thread: ThreadHandle['thread']) {
    let sink!: ObservationSink
    const handle: ThreadHandle = {
      thread,
      contextUsage: async () => ({
        status: 'unsupported',
        error: { operation: 'contextUsage', code: 'fixture', message: 'fixture' }
      }),
      observe: async (consumer) => {
        sink = consumer
        await consumer({
          type: 'snapshot',
          messages: [],
          inputs: [],
          activity: { state: 'idle' }
        })
        return { status: 'confirmed', value: { drain: async () => {}, stop: async () => {} } }
      },
      release: async () => {}
    }
    return { handle, send: (event: Parameters<ObservationSink>[0]) => sink(event) }
  }

  function inlineImageToolMessage(id: string, trailingText?: string): RuntimeMessage {
    return {
      id,
      role: 'assistant',
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'Read',
          toolCallId: 'tc-large',
          state: 'output-available',
          input: { file_path: '/workspace/screenshot.png' },
          output: {
            content: [
              { type: 'text', text: 'Read image file' },
              { type: 'image', data: LARGE_PNG_BASE64, mimeType: 'image/png' }
            ]
          }
        },
        {
          type: 'dynamic-tool',
          toolName: 'Read',
          toolCallId: 'tc-small',
          state: 'output-available',
          input: { file_path: '/workspace/tiny.png' },
          output: {
            content: [{ type: 'image', data: SMALL_PNG_BASE64, mimeType: 'image/png' }]
          }
        },
        ...(trailingText ? [{ type: 'text' as const, text: trailingText, state: 'done' as const }] : [])
      ],
      metadata: { completeness: 'complete' }
    }
  }

  it('externalizes inline tool images before persisting child messages and links tool_output file refs', async () => {
    const { context, thread } = createChildContext()
    const { handle } = createHandle(thread)
    const archive = { messages: [inlineImageToolMessage('native-1')], aliases: {} }
    const projection = new ChildThreadProjection(context, handle, async () => archive)
    projections.push(projection)

    await projection.attach()
    await projection.stop()
    projections.pop()

    const partRows = dbh.db.select().from(agentSessionMessagePartTable).all()
    const toolOutputRows = dbh.db.select().from(agentSessionToolOutputTable).all()
    const fileRefs = dbh.db
      .select()
      .from(agentSessionMessageFileRefTable)
      .where(eq(agentSessionMessageFileRefTable.role, 'tool_output'))
      .all()

    expect(partRows.length).toBeGreaterThanOrEqual(2)
    expect(toolOutputRows.length).toBe(0)
    for (const row of partRows) {
      if (row.payload.type === 'dynamic-tool' && row.payload.state === 'output-available') {
        expect(hasInlineToolMedia(row.payload.output)).toBe(false)
        const content = (row.payload.output as { content: unknown[] }).content
        const imageBlock = content.find((item) => isPersistedToolImageRef(item))
        expect(imageBlock).toBeDefined()
      }
    }
    expect(fileRefs).toHaveLength(2)
  })

  it('does not re-inline previously externalized tool outputs when a durable child archive is re-projected on reopen', async () => {
    const { context, thread } = createChildContext()
    const rawMessage = inlineImageToolMessage('native-1')
    const archive = { messages: [rawMessage], aliases: {} }
    const savedMsgId = randomUUID()
    const partIds = [randomUUID(), randomUUID()]

    // Seed legacy persisted DB rows containing inline base64 (large tool result offloaded into
    // agent_session_tool_output, small one in agent_session_message_part), then externalize with
    // the same helper used by live completion / #29988 backfill.
    application.get('DbService').withWriteTx((tx) => {
      messages.saveMessagesTx(tx, {
        sessionId: context.sessionId,
        parentId: ensureAgentSessionRootTx(tx, context.sessionId),
        partIdsByMessage: new Map([[savedMsgId, partIds]]),
        messages: [
          {
            id: savedMsgId,
            role: 'assistant',
            data: { parts: rawMessage.parts as CherryMessagePart[] },
            status: 'success'
          }
        ]
      })
      contexts.saveProjectionTx(tx, context.id, { 'native-1': savedMsgId }, undefined, [], {
        [savedMsgId]: [
          { messageId: savedMsgId, parts: [] },
          { messageId: savedMsgId, parts: [0] },
          { messageId: savedMsgId, parts: [1] }
        ]
      })
    })
    expect(dbh.db.select().from(agentSessionToolOutputTable).all()).toHaveLength(1)
    expect(await externalizePersistedAgentSessionToolMedia(context.sessionId, savedMsgId)).toBe(true)

    const entriesBefore = dbh.db.select().from(fileEntryTable).all()
    const toolOutputBefore = dbh.db.select().from(agentSessionToolOutputTable).all()
    expect(toolOutputBefore).toHaveLength(1)
    expect(hasInlineToolMedia(toolOutputBefore[0].output)).toBe(false)
    const expectedLargeFileId = (
      (toolOutputBefore[0].output as { content: unknown[] }).content.find((item) => isPersistedToolImageRef(item)) as {
        fileEntryId: string
      }
    ).fileEntryId

    // Reopen a fresh ChildThreadProjection from the persisted context (simulating app restart / parent reopen)
    // while the durable archive STILL contains the original inline base64 images.
    const reopenedContext = contexts.context(context.id)
    const second = createHandle(thread)
    const secondProjection = new ChildThreadProjection(reopenedContext, second.handle, async () => archive)
    projections.push(secondProjection)

    await secondProjection.attach()
    await secondProjection.stop()
    projections.pop()

    const toolOutputAfter = dbh.db.select().from(agentSessionToolOutputTable).all()
    const partRowsAfter = dbh.db.select().from(agentSessionMessagePartTable).all()
    for (const row of toolOutputAfter) {
      expect(hasInlineToolMedia(row.output)).toBe(false)
    }
    const largePartAfter = partRowsAfter.find(
      (row) => row.payload.type === 'dynamic-tool' && row.payload.toolCallId === 'tc-large'
    )
    expect(largePartAfter).toBeDefined()
    for (const row of partRowsAfter) {
      if (row.payload.type === 'dynamic-tool' && row.payload.state === 'output-available') {
        expect(hasInlineToolMedia(row.payload.output)).toBe(false)
      }
    }
    const largeImageRef = (
      (largePartAfter!.payload as { output: { content: unknown[] } }).output.content.find((item) =>
        isPersistedToolImageRef(item)
      ) as { fileEntryId: string } | undefined
    )?.fileEntryId
    expect(largeImageRef).toBe(expectedLargeFileId)
    expect(dbh.db.select().from(fileEntryTable).all()).toHaveLength(entriesBefore.length)

    // Subsequent reopens are complete no-ops: zero DB writes and zero inline media.
    const thirdContext = contexts.context(context.id)
    const third = createHandle(thread)
    const writes = vi.spyOn(messages, 'saveMessagesTx')
    const thirdProjection = new ChildThreadProjection(thirdContext, third.handle, async () => archive)
    projections.push(thirdProjection)

    await thirdProjection.attach()
    await thirdProjection.stop()
    projections.pop()

    expect(writes).not.toHaveBeenCalled()
    expect(dbh.db.select().from(fileEntryTable).all()).toHaveLength(entriesBefore.length)
  })

  it('keeps tool outputs externalized and marks unchanged tool calls when trailing text updates on reopen', async () => {
    const { context, thread } = createChildContext()
    const archive = { messages: [inlineImageToolMessage('native-1')], aliases: {} }

    const first = createHandle(thread)
    const firstProjection = new ChildThreadProjection(context, first.handle, async () => archive)
    projections.push(firstProjection)
    await firstProjection.attach()
    await firstProjection.stop()
    projections.pop()

    const reopenedContext = contexts.context(context.id)
    const second = createHandle(thread)
    const writes = vi.spyOn(messages, 'saveMessagesTx')
    const updatedArchive = { messages: [inlineImageToolMessage('native-1', 'Summary complete')], aliases: {} }
    const secondProjection = new ChildThreadProjection(reopenedContext, second.handle, async () => updatedArchive)
    projections.push(secondProjection)

    await secondProjection.attach()
    await secondProjection.stop()
    projections.pop()

    expect(writes).toHaveBeenCalledTimes(1)
    const unchangedMap = writes.mock.calls[0][1].unchangedToolCallIds
    const unchanged = unchangedMap ? [...unchangedMap.values()][0] : undefined
    expect(unchanged).toEqual(new Set(['tc-large', 'tc-small']))

    const partRows = dbh.db.select().from(agentSessionMessagePartTable).all()
    for (const row of partRows) {
      if (row.payload.type === 'dynamic-tool' && row.payload.state === 'output-available') {
        expect(hasInlineToolMedia(row.payload.output)).toBe(false)
      }
    }
  })
})
