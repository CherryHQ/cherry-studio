import '@data/services/TopicService'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessagePartTable, agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import type { JobContext } from '@main/core/job/types'
import { BaseService } from '@main/core/lifecycle'
import { MessagePartBody } from '@main/utils/MessagePartBody'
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
const { createToolMediaBackfillJobHandler, isToolMediaBackfillDone } =
  await import('../tasks/toolMediaBackfillJobHandler')

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
)
const AUDIO_BYTES = Buffer.from('audio-bytes')

function makeCtx(signal: AbortSignal = new AbortController().signal): JobContext<Record<string, never>> {
  return {
    jobId: 'tool-media-backfill-test',
    input: {},
    attempt: 0,
    parentId: null,
    signal,
    metadata: {},
    patchMetadata: vi.fn().mockResolvedValue(undefined),
    reportProgress: vi.fn(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  } as unknown as JobContext<Record<string, never>>
}

function scanAllTargets(): Array<{ id: string; sessionId: string }> {
  const targets: Array<{ id: string; sessionId: string }> = []
  let cursor: string | null = null
  for (;;) {
    const batch = agentSessionMessageService.listInlineToolMediaMessageBatch(cursor, 50)
    targets.push(...batch.targets)
    if (batch.nextCursor === null) return targets
    cursor = batch.nextCursor
  }
}

function inlineToolParts(toolCallId: string) {
  return MessagePartBody.fromFreshParts([
    {
      type: 'dynamic-tool',
      toolCallId,
      toolName: 'read',
      state: 'output-available',
      input: { path: `/tmp/ws-backfill/${toolCallId}.png` },
      output: { content: [{ type: 'image', mimeType: 'image/png', data: PNG_BYTES.toString('base64') }] }
    }
  ])
}

describe('toolMediaBackfillJobHandler', () => {
  const dbh = setupTestDatabase()
  let tmp: string
  let internalRoot: string
  let fm: InstanceType<typeof FileManager>

  beforeEach(async () => {
    MockMainDbServiceUtils.setDb(dbh.db)
    MockMainCacheServiceUtils.resetMocks()
    tmp = await mkdtemp(path.join(tmpdir(), 'cherry-tool-media-backfill-'))
    internalRoot = path.join(tmp, 'files-internal')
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

    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-backfill', name: 'Workspace', path: '/tmp/ws-backfill', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-backfill', workspaceId: 'ws-backfill', name: 'Session', orderKey: 'a0' })
      .run()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(tmp, { recursive: true, force: true })
  })

  it('externalizes inline tool images of persisted messages and records the done marker', async () => {
    // small image stays in agent_session_message_part
    const savedSmall = agentSessionMessageService.saveMessage({
      sessionId: 'session-backfill',
      partBody: inlineToolParts('call_small'),
      message: { role: 'assistant', status: 'success', data: {} }
    })
    // large image is offloaded to agent_session_tool_output
    const largeBytes = Buffer.concat([PNG_BYTES, Buffer.alloc(40 * 1024, 0x2a)])
    const largeBody = MessagePartBody.fromFreshParts([
      {
        type: 'dynamic-tool',
        toolCallId: 'call_large',
        toolName: 'read',
        state: 'output-available',
        input: { path: '/tmp/ws-backfill/large.png' },
        output: { content: [{ type: 'image', mimeType: 'image/png', data: largeBytes.toString('base64') }] }
      }
    ])
    const savedLarge = agentSessionMessageService.saveMessage({
      sessionId: 'session-backfill',
      partBody: largeBody,
      message: { role: 'assistant', status: 'success', data: {} }
    })

    expect(isToolMediaBackfillDone()).toBe(false)
    expect(scanAllTargets()).toEqual([
      { id: savedSmall.id, sessionId: 'session-backfill' },
      { id: savedLarge.id, sessionId: 'session-backfill' }
    ])

    const handler = createToolMediaBackfillJobHandler()
    const summary = await handler.execute(makeCtx())
    expect(summary).toEqual({ total: 2, changed: 2, failed: 0, abandoned: 0 })
    expect(isToolMediaBackfillDone()).toBe(true)
    expect(scanAllTargets()).toEqual([])

    const refs = dbh.db
      .select()
      .from(agentSessionMessageFileRefTable)
      .where(eq(agentSessionMessageFileRefTable.sourceId, savedSmall.id))
      .all()
    expect(refs).toHaveLength(1)

    const storedLarge = agentSessionMessageService.getSessionToolOutput('session-backfill', savedLarge.id, 'call_large')
    expect(storedLarge.found).toBe(true)
    if (storedLarge.found) {
      expect(JSON.stringify(storedLarge.output)).toContain('"type":"image_ref"')
      expect(JSON.stringify(storedLarge.output)).not.toContain('"data":"')
    }
  })

  it('externalizes legacy static tool-* parts and non-image inline media', async () => {
    const staticBody = MessagePartBody.fromFreshParts([
      {
        type: 'tool-read',
        toolCallId: 'call_static',
        state: 'output-available',
        input: { path: '/tmp/ws-backfill/static.png' },
        output: {
          content: [
            { type: 'image', mimeType: 'image/png', data: PNG_BYTES.toString('base64') },
            { type: 'audio', mimeType: 'audio/mpeg', data: AUDIO_BYTES.toString('base64') }
          ]
        }
      } as unknown as CherryMessagePart
    ])
    const saved = agentSessionMessageService.saveMessage({
      sessionId: 'session-backfill',
      partBody: staticBody,
      message: { role: 'assistant', status: 'success', data: {} }
    })

    const summary = await createToolMediaBackfillJobHandler().execute(makeCtx())
    expect(summary).toEqual({ total: 1, changed: 1, failed: 0, abandoned: 0 })
    expect(isToolMediaBackfillDone()).toBe(true)

    const rows = dbh.db
      .select({ payload: agentSessionMessagePartTable.payload })
      .from(agentSessionMessagePartTable)
      .where(eq(agentSessionMessagePartTable.messageId, saved.id))
      .all()
    const serialized = JSON.stringify(rows[0]?.payload)
    expect(serialized).toContain('"type":"image_ref"')
    expect(serialized).toContain('"type":"audio_ref"')
    expect(serialized).not.toContain('"data":"')
  })

  it('retries only failed messages on the next run', async () => {
    const savedSmall = agentSessionMessageService.saveMessage({
      sessionId: 'session-backfill',
      partBody: inlineToolParts('call_small'),
      message: { role: 'assistant', status: 'success', data: {} }
    })
    const savedOther = agentSessionMessageService.saveMessage({
      sessionId: 'session-backfill',
      partBody: inlineToolParts('call_other'),
      message: { role: 'assistant', status: 'success', data: {} }
    })

    const original = agentSessionMessageService.replaceToolOutputMedia.bind(agentSessionMessageService)
    const replaceSpy = vi
      .spyOn(agentSessionMessageService, 'replaceToolOutputMedia')
      .mockImplementation((sessionId, messageId, replacements) => {
        if (messageId === savedSmall.id) throw new Error('simulated failure')
        return original(sessionId, messageId, replacements)
      })

    const handler = createToolMediaBackfillJobHandler()
    expect(await handler.execute(makeCtx())).toEqual({ total: 2, changed: 1, failed: 1, abandoned: 0 })
    expect(isToolMediaBackfillDone()).toBe(false)
    expect(scanAllTargets()).toEqual([{ id: savedSmall.id, sessionId: 'session-backfill' }])

    replaceSpy.mockRestore()
    expect(await handler.execute(makeCtx())).toEqual({ total: 1, changed: 1, failed: 0, abandoned: 0 })
    expect(isToolMediaBackfillDone()).toBe(true)
    expect(scanAllTargets()).toEqual([])

    const stored = agentSessionMessageService.getSessionToolOutput('session-backfill', savedOther.id, 'call_other')
    expect(stored.found).toBe(true)
    if (stored.found) expect(JSON.stringify(stored.output)).toContain('"type":"image_ref"')
  })

  it('abandons a message after bounded retry attempts and records the done marker', async () => {
    const saved = agentSessionMessageService.saveMessage({
      sessionId: 'session-backfill',
      partBody: inlineToolParts('call_poison'),
      message: { role: 'assistant', status: 'success', data: {} }
    })
    const replaceSpy = vi.spyOn(agentSessionMessageService, 'replaceToolOutputMedia').mockImplementation(() => {
      throw new Error('persistent failure')
    })

    const handler = createToolMediaBackfillJobHandler()
    expect(await handler.execute(makeCtx())).toEqual({ total: 1, changed: 0, failed: 1, abandoned: 0 })
    expect(isToolMediaBackfillDone()).toBe(false)
    expect(await handler.execute(makeCtx())).toEqual({ total: 1, changed: 0, failed: 1, abandoned: 0 })
    expect(isToolMediaBackfillDone()).toBe(false)
    expect(await handler.execute(makeCtx())).toEqual({ total: 1, changed: 0, failed: 1, abandoned: 1 })
    expect(isToolMediaBackfillDone()).toBe(true)
    expect(scanAllTargets()).toEqual([{ id: saved.id, sessionId: 'session-backfill' }])

    replaceSpy.mockRestore()
    expect(await handler.execute(makeCtx())).toEqual({ total: 0, changed: 0, failed: 0, abandoned: 0 })
  })

  it('scans messages in id-ordered pages and advances the cursor past non-candidates', async () => {
    const savedTextBefore = agentSessionMessageService.saveMessage({
      sessionId: 'session-backfill',
      partBody: MessagePartBody.fromFreshParts([{ type: 'text', text: 'before' }]),
      message: { role: 'assistant', status: 'success', data: {} }
    })
    const savedImage = agentSessionMessageService.saveMessage({
      sessionId: 'session-backfill',
      partBody: inlineToolParts('call_paged'),
      message: { role: 'assistant', status: 'success', data: {} }
    })
    const savedTextAfter = agentSessionMessageService.saveMessage({
      sessionId: 'session-backfill',
      partBody: MessagePartBody.fromFreshParts([{ type: 'text', text: 'after' }]),
      message: { role: 'assistant', status: 'success', data: {} }
    })

    const targets: Array<{ id: string; sessionId: string }> = []
    const cursors: string[] = []
    let cursor: string | null = null
    for (;;) {
      const batch = agentSessionMessageService.listInlineToolMediaMessageBatch(cursor, 1)
      expect(batch.scanned).toBeLessThanOrEqual(1)
      targets.push(...batch.targets)
      if (batch.nextCursor === null) break
      cursors.push(batch.nextCursor)
      cursor = batch.nextCursor
    }

    const allMessageIds = dbh.db
      .select({ id: agentSessionMessageTable.id })
      .from(agentSessionMessageTable)
      .all()
      .map((row) => row.id)
      .sort()
    expect(cursors).toEqual(allMessageIds)
    expect(allMessageIds).toEqual(expect.arrayContaining([savedTextBefore.id, savedImage.id, savedTextAfter.id]))
    expect(targets).toEqual([{ id: savedImage.id, sessionId: 'session-backfill' }])
  })

  it('records the marker even when there is nothing to backfill', async () => {
    const handler = createToolMediaBackfillJobHandler()
    const summary = await handler.execute(makeCtx())
    expect(summary).toEqual({ total: 0, changed: 0, failed: 0, abandoned: 0 })
    expect(isToolMediaBackfillDone()).toBe(true)
  })

  it('leaves the marker unset when aborted before processing', async () => {
    const saved = agentSessionMessageService.saveMessage({
      sessionId: 'session-backfill',
      partBody: inlineToolParts('call_abort'),
      message: { role: 'assistant', status: 'success', data: {} }
    })
    const controller = new AbortController()
    controller.abort(new Error('stop'))

    await expect(createToolMediaBackfillJobHandler().execute(makeCtx(controller.signal))).rejects.toThrow('stop')
    expect(isToolMediaBackfillDone()).toBe(false)
    expect(scanAllTargets()).toEqual([{ id: saved.id, sessionId: 'session-backfill' }])
  })
})
