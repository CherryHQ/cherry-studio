import '@data/services/TopicService'
import { existsSync } from 'node:fs'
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
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable, chatMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { topicTable } from '@data/db/schemas/topic'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { fileEntryService } from '@data/services/FileEntryService'
import { messageService } from '@data/services/MessageService'
import { registerMcpToolResources } from '@main/ai/messages/mcpToolResources'
import { readToolResultImage } from '@main/ai/messages/toolResultImageResources'
import { readScopedMcpResource } from '@main/ai/tools/adapters/aiSdk/mcp/scopedResources'
import { BaseService } from '@main/core/lifecycle'
import { ENTRY_CLEANUP_GRACE_MS } from '@main/services/file/internal/entryCleanup'
import { MessagePartBody } from '@main/utils/MessagePartBody'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { McpResource } from '@shared/types/mcp'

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
const {
  collectToolOutputMediaRefIds,
  externalizePersistedAgentSessionToolMedia,
  externalizeToolOutputMediaInParts,
  persistToolOutputMedia
} = await import('../toolMediaStore')

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
)

describe('toolMediaStore', () => {
  const dbh = setupTestDatabase()
  let tmp: string
  let internalRoot: string
  let fm: InstanceType<typeof FileManager>

  beforeEach(async () => {
    MockMainDbServiceUtils.setDb(dbh.db)
    MockMainCacheServiceUtils.resetMocks()
    tmp = await mkdtemp(path.join(tmpdir(), 'cherry-tool-media-'))
    internalRoot = path.join(tmp, 'files-internal')
    await mkdir(internalRoot, { recursive: true })
    vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) => {
      if (key === 'feature.files.data') {
        return filename ? path.join(internalRoot, filename) : internalRoot
      }
      const dir = key === 'feature.mcp.resource_results.temp' ? path.join(tmp, 'mcp-temp') : path.join(tmp, key)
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
    vi.restoreAllMocks()
    await rm(tmp, { recursive: true, force: true })
  })

  it('deduplicates identical image bytes by contentHash while separating distinct MIME types', async () => {
    const first = await persistToolOutputMedia(PNG_BYTES, 'image/png')
    const second = await persistToolOutputMedia(PNG_BYTES, 'image/png')
    const differentExt = await persistToolOutputMedia(PNG_BYTES, 'image/webp')

    expect(second.id).toBe(first.id)
    expect(differentExt.id).not.toBe(first.id)
    expect(first).toMatchObject({ origin: 'internal', cleanupPolicy: 'delete_when_unreferenced', ext: 'png' })
  })

  it('externalizes inline images into image_ref with sourcePath and falls back safely on FileManager errors', async () => {
    const toolPart: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'call_1',
      toolName: 'read',
      state: 'output-available',
      input: { path: '/workspace/shot.png' },
      output: {
        content: [
          { type: 'text', text: 'Screenshot loaded' },
          { type: 'image', mimeType: 'image/png', data: PNG_BYTES.toString('base64') }
        ]
      }
    }

    const updated = await externalizeToolOutputMediaInParts([toolPart])
    expect(updated).not.toBe([toolPart])
    const updatedPart = updated[0] as typeof toolPart
    const refs = collectToolOutputMediaRefIds(updatedPart.output)
    expect(refs).toHaveLength(1)
    expect(updatedPart.output).toEqual({
      content: [
        { type: 'text', text: 'Screenshot loaded' },
        {
          type: 'image_ref',
          fileEntryId: refs[0],
          mimeType: 'image/png',
          bytes: PNG_BYTES.byteLength,
          sourcePath: '/workspace/shot.png'
        }
      ]
    })

    // Non-fatal fallback: keep original inline image when FileManager fails
    vi.spyOn(fm, 'findInternalByContentHash').mockRejectedValueOnce(new Error('disk full'))
    const untouched = await externalizeToolOutputMediaInParts([toolPart])
    expect(untouched).toEqual([toolPart])
  })

  it('externalizes audio, video, and embedded resource blobs and hydrates resource.blobRef on MCP read-back', async () => {
    const audioBytes = Buffer.from('RIFFaudio')
    const videoBytes = Buffer.from('ftypmp42')
    const pdfBytes = Buffer.from('%PDF-1.7')
    const mixedPart: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'call_mixed',
      toolName: 'mcp_media',
      state: 'output-available',
      input: { path: '/workspace/clip' },
      output: {
        content: [
          { type: 'audio', mimeType: 'audio/wav', data: audioBytes.toString('base64') },
          { type: 'video', mimeType: 'video/mp4', data: videoBytes.toString('base64') },
          {
            type: 'resource',
            resource: {
              uri: 'memory://report.pdf',
              mimeType: 'application/pdf',
              blob: pdfBytes.toString('base64')
            }
          }
        ]
      }
    }

    const updated = await externalizeToolOutputMediaInParts([mixedPart])
    const updatedPart = updated[0] as typeof mixedPart
    const refIds = collectToolOutputMediaRefIds(updatedPart.output)
    expect(refIds).toHaveLength(3)
    expect(updatedPart.output).toEqual({
      content: [
        {
          type: 'audio_ref',
          fileEntryId: refIds[0],
          mimeType: 'audio/wav',
          bytes: audioBytes.byteLength,
          sourcePath: '/workspace/clip'
        },
        {
          type: 'video_ref',
          fileEntryId: refIds[1],
          mimeType: 'video/mp4',
          bytes: videoBytes.byteLength,
          sourcePath: '/workspace/clip'
        },
        {
          type: 'resource',
          resource: {
            uri: 'memory://report.pdf',
            mimeType: 'application/pdf',
            blobRef: { fileEntryId: refIds[2], mimeType: 'application/pdf', bytes: pdfBytes.byteLength }
          }
        }
      ]
    })

    // Wire MCP embedded resource registry + readScopedMcpResource round-trip over blobRef
    const resources = new Map<string, McpResource>()
    registerMcpToolResources(resources, updatedPart.output, { serverId: 's1', serverName: 'Docs' })
    await mkdir(path.join(tmp, 'mcp-temp'), { recursive: true })
    const readBack = await readScopedMcpResource([], {
      serverId: 's1',
      uri: 'memory://report.pdf',
      embeddedResources: resources,
      charCap: 1000
    })
    expect(readBack).toMatchObject({
      uri: 'memory://report.pdf',
      mimeType: 'application/pdf',
      blobs: [expect.objectContaining({ uri: 'memory://report.pdf', blobSavedTo: expect.any(String) })]
    })

    // Persistence writes agent_session_message_file_ref rows for all externalized refs
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-mixed', name: 'Workspace', path: '/tmp/ws-mixed', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-mixed', workspaceId: 'ws-mixed', name: 'Session', orderKey: 'a0' })
      .run()
    const savedMixed = agentSessionMessageService.saveMessage({
      sessionId: 'session-mixed',
      message: { role: 'assistant', status: 'success', data: { parts: updated } }
    })
    const rows = dbh.db
      .select()
      .from(agentSessionMessageFileRefTable)
      .where(eq(agentSessionMessageFileRefTable.sourceId, savedMixed.id))
      .all()
    expect(rows.map((r) => [r.fileEntryId, r.role])).toEqual(refIds.map((id) => [id, 'tool_output']))
  })

  it('writes agent_session_message_file_ref rows with role tool_output and cascades on message delete', async () => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-1', name: 'Workspace', path: '/tmp/ws', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-1', workspaceId: 'ws-1', name: 'Session', orderKey: 'a0' })
      .run()

    const parts = await externalizeToolOutputMediaInParts([
      {
        type: 'dynamic-tool',
        toolCallId: 'call_media',
        toolName: 'read',
        state: 'output-available',
        input: { path: '/tmp/ws/screen.png' },
        output: {
          content: [{ type: 'image', mimeType: 'image/png', data: PNG_BYTES.toString('base64') }]
        }
      }
    ])
    const expectedIds = collectToolOutputMediaRefIds(parts)
    expect(expectedIds).toHaveLength(1)

    const saved = agentSessionMessageService.saveMessage({
      sessionId: 'session-1',
      message: { role: 'assistant', status: 'success', data: { parts } }
    })

    const refRows = dbh.db
      .select()
      .from(agentSessionMessageFileRefTable)
      .where(eq(agentSessionMessageFileRefTable.sourceId, saved.id))
      .all()
    expect(refRows).toHaveLength(1)
    expect(refRows[0]).toMatchObject({
      fileEntryId: expectedIds[0],
      sourceId: saved.id,
      role: 'tool_output'
    })

    agentSessionMessageService.deleteSessionMessage('session-1', saved.id)
    const remaining = dbh.db
      .select()
      .from(agentSessionMessageFileRefTable)
      .where(eq(agentSessionMessageFileRefTable.sourceId, saved.id))
      .all()
    expect(remaining).toEqual([])
  })

  it('externalizes small and offloaded saved agent-session tool media in place and tolerates deleted messages', async () => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-post', name: 'Workspace', path: '/tmp/ws-post', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-post', workspaceId: 'ws-post', name: 'Session', orderKey: 'a0' })
      .run()

    // 1. Small inline image stays in agent_session_message_part initially
    const smallPartBody = MessagePartBody.fromFreshParts([
      {
        type: 'dynamic-tool',
        toolCallId: 'call_small',
        toolName: 'read',
        state: 'output-available',
        input: { path: '/tmp/ws-post/small.png' },
        output: {
          content: [{ type: 'image', mimeType: 'image/png', data: PNG_BYTES.toString('base64') }]
        }
      }
    ])
    const savedSmall = agentSessionMessageService.saveMessage({
      sessionId: 'session-post',
      partBody: smallPartBody,
      message: { role: 'assistant', status: 'success', data: {} }
    })
    expect(await externalizePersistedAgentSessionToolMedia('session-post', savedSmall.id, smallPartBody)).toBe(true)

    const smallRefs = dbh.db
      .select()
      .from(agentSessionMessageFileRefTable)
      .where(eq(agentSessionMessageFileRefTable.sourceId, savedSmall.id))
      .all()
    expect(smallRefs).toHaveLength(1)
    expect(smallRefs[0].role).toBe('tool_output')

    const readSmall = await readToolResultImage(
      { topicId: 'agent-session:session-post', messageId: savedSmall.id, toolCallId: 'call_small' },
      0
    )
    expect(readSmall).toEqual({ data: PNG_BYTES, mimeType: 'image/png' })

    // 2. Large (>32 KiB) tool output offloads to agent_session_tool_output initially
    const largeBytes = Buffer.concat([PNG_BYTES, Buffer.alloc(40 * 1024, 0x2a)])
    const largePartBody = MessagePartBody.fromFreshParts([
      {
        type: 'dynamic-tool',
        toolCallId: 'call_large',
        toolName: 'read',
        state: 'output-available',
        input: { path: '/tmp/ws-post/large.png' },
        output: {
          content: [{ type: 'image', mimeType: 'image/png', data: largeBytes.toString('base64') }]
        }
      }
    ])
    const savedLarge = agentSessionMessageService.saveMessage({
      sessionId: 'session-post',
      partBody: largePartBody,
      message: { role: 'assistant', status: 'success', data: {} }
    })
    expect(await externalizePersistedAgentSessionToolMedia('session-post', savedLarge.id, largePartBody)).toBe(true)

    const storedLarge = agentSessionMessageService.getSessionToolOutput('session-post', savedLarge.id, 'call_large')
    expect(storedLarge.found).toBe(true)
    if (storedLarge.found) {
      const refIds = collectToolOutputMediaRefIds(storedLarge.output)
      expect(refIds).toHaveLength(1)
      expect(storedLarge.output).toEqual({
        content: [
          {
            type: 'image_ref',
            fileEntryId: refIds[0],
            mimeType: 'image/png',
            bytes: largeBytes.byteLength,
            sourcePath: '/tmp/ws-post/large.png'
          }
        ]
      })
    }

    // 3. Concurrent delete before async externalization completes returns false safely
    agentSessionMessageService.deleteSessionMessage('session-post', savedSmall.id)
    expect(await externalizePersistedAgentSessionToolMedia('session-post', savedSmall.id, smallPartBody)).toBe(false)
  })

  it('reclaims externalized agent-session tool media blobs only after all refs drop and the 1-hour grace window passes', async () => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-gc', name: 'Workspace', path: '/tmp/ws-gc', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-gc', workspaceId: 'ws-gc', name: 'Session', orderKey: 'a0' })
      .run()

    const makeImageParts = (toolCallId: string) =>
      externalizeToolOutputMediaInParts([
        {
          type: 'dynamic-tool',
          toolCallId,
          toolName: 'read',
          state: 'output-available',
          input: { path: '/tmp/ws-gc/shared.png' },
          output: { content: [{ type: 'image', mimeType: 'image/png', data: PNG_BYTES.toString('base64') }] }
        }
      ])

    const partsA = await makeImageParts('call_a')
    const partsB = await makeImageParts('call_b')
    const [fileEntryId] = collectToolOutputMediaRefIds(partsA)
    expect(collectToolOutputMediaRefIds(partsB)).toEqual([fileEntryId])

    const msgA = agentSessionMessageService.saveMessage({
      sessionId: 'session-gc',
      message: { role: 'assistant', status: 'success', data: { parts: partsA } }
    })
    const msgB = agentSessionMessageService.saveMessage({
      sessionId: 'session-gc',
      message: { role: 'assistant', status: 'success', data: { parts: partsB } }
    })

    const blobPath = path.join(internalRoot, `${fileEntryId}.png`)
    expect(existsSync(blobPath)).toBe(true)

    const pastGrace = Date.now() - ENTRY_CLEANUP_GRACE_MS - 60_000
    dbh.db.update(fileEntryTable).set({ createdAt: pastGrace }).where(eq(fileEntryTable.id, fileEntryId)).run()

    // 1. Referenced by msgA + msgB -> protected even past grace window
    expect(await fm.runEntryCleanup()).toMatchObject({ outcome: 'completed', deleted: 0 })
    expect(fileEntryService.findById(fileEntryId)).not.toBeNull()
    expect(existsSync(blobPath)).toBe(true)

    // 2. Delete msgA only -> msgB still holds the deduplicated ref
    agentSessionMessageService.deleteSessionMessage('session-gc', msgA.id)
    expect(await fm.runEntryCleanup()).toMatchObject({ outcome: 'completed', deleted: 0 })
    expect(fileEntryService.findById(fileEntryId)).not.toBeNull()
    expect(existsSync(blobPath)).toBe(true)

    // 3. Delete msgB (0 refs), but reset createdAt inside 1h grace window -> still protected
    dbh.db.update(fileEntryTable).set({ createdAt: Date.now() }).where(eq(fileEntryTable.id, fileEntryId)).run()
    agentSessionMessageService.deleteSessionMessage('session-gc', msgB.id)
    expect(await fm.runEntryCleanup()).toMatchObject({ outcome: 'completed', deleted: 0 })
    expect(fileEntryService.findById(fileEntryId)).not.toBeNull()
    expect(existsSync(blobPath)).toBe(true)

    // 4. Past 1h grace window with 0 refs -> FileEntry row + physical blob are reclaimed
    dbh.db.update(fileEntryTable).set({ createdAt: pastGrace }).where(eq(fileEntryTable.id, fileEntryId)).run()
    expect(await fm.runEntryCleanup()).toMatchObject({
      outcome: 'completed',
      candidates: 1,
      deleted: 1,
      unlinkFailures: 0
    })
    expect(fileEntryService.findById(fileEntryId)).toBeNull()
    expect(existsSync(blobPath)).toBe(false)
  })

  it('reclaims externalized chat-message tool media blobs after message deletion and grace window', async () => {
    dbh.db.insert(topicTable).values({ id: 'topic-gc', activeNodeId: null, orderKey: 'a0' }).run()
    messageService.createRootMessageTx(dbh.db, 'topic-gc')

    const pdfBytes = Buffer.from('%PDF-1.7-cleanup')
    const parts = await externalizeToolOutputMediaInParts([
      {
        type: 'dynamic-tool',
        toolCallId: 'call_chat_pdf',
        toolName: 'mcp_fetch',
        state: 'output-available',
        input: {},
        output: {
          content: [
            {
              type: 'resource',
              resource: { uri: 'memory://gc.pdf', mimeType: 'application/pdf', blob: pdfBytes.toString('base64') }
            }
          ]
        }
      }
    ])
    const [fileEntryId] = collectToolOutputMediaRefIds(parts)
    const saved = messageService.create('topic-gc', { role: 'assistant', data: { parts }, status: 'success' })

    const refs = dbh.db
      .select()
      .from(chatMessageFileRefTable)
      .where(eq(chatMessageFileRefTable.sourceId, saved.id))
      .all()
    expect(refs.map((r) => [r.fileEntryId, r.role])).toEqual([[fileEntryId, 'tool_output']])

    const blobPath = path.join(internalRoot, `${fileEntryId}.pdf`)
    expect(existsSync(blobPath)).toBe(true)

    dbh.db
      .update(fileEntryTable)
      .set({ createdAt: Date.now() - ENTRY_CLEANUP_GRACE_MS - 60_000 })
      .where(eq(fileEntryTable.id, fileEntryId))
      .run()

    // Protected while chat_message_file_ref exists
    expect(await fm.runEntryCleanup()).toMatchObject({ outcome: 'completed', deleted: 0 })
    expect(existsSync(blobPath)).toBe(true)

    // Deleting chat message cascades chat_message_file_ref -> next cleanup deletes DB row and .pdf blob
    messageService.delete(saved.id)
    expect(await fm.runEntryCleanup()).toMatchObject({
      outcome: 'completed',
      candidates: 1,
      deleted: 1,
      unlinkFailures: 0
    })
    expect(fileEntryService.findById(fileEntryId)).toBeNull()
    expect(existsSync(blobPath)).toBe(false)
  })
})
