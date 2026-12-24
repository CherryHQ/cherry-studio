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
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import type { JobContext } from '@main/core/job/types'
import { BaseService } from '@main/core/lifecycle'
import { MessagePartBody } from '@main/utils/MessagePartBody'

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
const { createToolMediaBackfillJobHandler, isToolMediaBackfillDone, listInlineToolMediaMessages } =
  await import('../toolMediaBackfillJobHandler')

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
)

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
    const smallBody = MessagePartBody.fromFreshParts([
      {
        type: 'dynamic-tool',
        toolCallId: 'call_small',
        toolName: 'read',
        state: 'output-available',
        input: { path: '/tmp/ws-backfill/small.png' },
        output: { content: [{ type: 'image', mimeType: 'image/png', data: PNG_BYTES.toString('base64') }] }
      }
    ])
    const savedSmall = agentSessionMessageService.saveMessage({
      sessionId: 'session-backfill',
      partBody: smallBody,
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
    expect(listInlineToolMediaMessages()).toEqual([
      { id: savedSmall.id, sessionId: 'session-backfill' },
      { id: savedLarge.id, sessionId: 'session-backfill' }
    ])

    const handler = createToolMediaBackfillJobHandler()
    const summary = await handler.execute(makeCtx())
    expect(summary).toEqual({ total: 2, changed: 2, failed: 0 })
    expect(isToolMediaBackfillDone()).toBe(true)
    expect(listInlineToolMediaMessages()).toEqual([])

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

  it('records the marker even when there is nothing to backfill', async () => {
    const handler = createToolMediaBackfillJobHandler()
    const summary = await handler.execute(makeCtx())
    expect(summary).toEqual({ total: 0, changed: 0, failed: 0 })
    expect(isToolMediaBackfillDone()).toBe(true)
  })
})
