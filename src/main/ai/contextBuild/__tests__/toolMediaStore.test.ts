import '@data/services/TopicService'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { CallToolResultSchema } from '@modelcontextprotocol/core'
import { setupTestDatabase } from '@test-helpers/db'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import { convertToModelMessages, generateText, type ModelMessage, tool, type UIMessage } from 'ai'
import { eq } from 'drizzle-orm'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionToolOutputTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable, chatMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { topicTable } from '@data/db/schemas/topic'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { fileEntryService } from '@data/services/FileEntryService'
import { messageService } from '@data/services/MessageService'
import { registerMcpToolResources } from '@main/ai/messages/mcpToolResources'
import { resolveToolResultMediaCapabilities, routeToolResultMedia } from '@main/ai/messages/messageCapabilities'
import { prefixUserMessageTimestamps, toModelMessages } from '@main/ai/messages/messageRules'
import { DEFAULT_UPSTREAM_BODY_LIMIT, outboundMediaBudgetFor } from '@main/ai/messages/outboundMediaBudget'
import { readToolResultImage } from '@main/ai/messages/toolResultImageResources'
import { trimOversizedToolOutputs } from '@main/ai/streamManager/persistence/trimToolOutputs'
import { readScopedMcpResource } from '@main/ai/tools/adapters/aiSdk/mcp/scopedResources'
import { mcpResultToModelOutput } from '@main/ai/tools/adapters/aiSdk/mcp/utils'
import { BaseService } from '@main/core/lifecycle'
import { ENTRY_CLEANUP_GRACE_MS } from '@main/services/file/internal/entryCleanup'
import { asMessagePartId, MessagePartBody } from '@main/utils/MessagePartBody'
import { type CherryMessagePart, toContentRole } from '@shared/data/types/message'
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
  disposeRetentions,
  externalizePersistedAgentSessionToolMedia,
  externalizeToolOutputMediaInParts,
  hydrateToolOutputMedia,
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
    expect(await externalizePersistedAgentSessionToolMedia('session-post', savedSmall.id)).toBe(true)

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
    expect(await externalizePersistedAgentSessionToolMedia('session-post', savedLarge.id)).toBe(true)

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
    expect(await externalizePersistedAgentSessionToolMedia('session-post', savedSmall.id)).toBe(false)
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

  it('externalizes early saveCompletedMessageParts offloads even when caller passes no live payload (Finding #1)', async () => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-early', name: 'Workspace', path: '/tmp/ws-early', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-early', workspaceId: 'ws-early', name: 'Session', orderKey: 'a0' })
      .run()

    const pending = agentSessionMessageService.saveMessage({
      sessionId: 'session-early',
      message: { role: 'assistant', status: 'pending', data: {} }
    })
    const largeBytes = Buffer.concat([PNG_BYTES, Buffer.alloc(40 * 1024, 0x41)])
    const partId = asMessagePartId('part-early-1')
    const part: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'call_early_shot',
      toolName: 'read',
      state: 'output-available',
      input: { path: '/tmp/ws-early/shot.png' },
      output: {
        content: [{ type: 'image', mimeType: 'image/png', data: largeBytes.toString('base64') }]
      }
    }

    expect(
      agentSessionMessageService.saveCompletedMessageParts('session-early', pending.id, {
        order: { partId, pos: 0 },
        parts: new Map([[partId, part]]),
        positions: new Map([[partId, 0]])
      })
    ).toBe(true)

    const beforeRows = dbh.db
      .select()
      .from(agentSessionToolOutputTable)
      .where(eq(agentSessionToolOutputTable.messageId, pending.id))
      .all()
    expect(beforeRows).toHaveLength(1)
    expect(JSON.stringify(beforeRows[0].output)).toContain('"type":"image"')

    // Externalize without passing partBody (simulating deferred-only finalize / early-save hook)
    expect(await externalizePersistedAgentSessionToolMedia('session-early', pending.id)).toBe(true)

    const stored = agentSessionMessageService.getSessionToolOutput('session-early', pending.id, 'call_early_shot')
    expect(stored.found).toBe(true)
    if (stored.found) {
      expect(stored.output).toMatchObject({
        content: [{ type: 'image_ref', mimeType: 'image/png', bytes: largeBytes.byteLength }]
      })
    }
    const refs = dbh.db
      .select()
      .from(agentSessionMessageFileRefTable)
      .where(eq(agentSessionMessageFileRefTable.sourceId, pending.id))
      .all()
    expect(refs.map((r) => r.role)).toEqual(['tool_output'])
  })

  it('retains reused past-grace blobs across DB ref creation and deduplicates concurrent identical images (Findings #4 & #5)', async () => {
    // 1. Concurrent identical images produce a single FileEntry
    const b64 = PNG_BYTES.toString('base64')
    const parts = await externalizeToolOutputMediaInParts([
      {
        type: 'dynamic-tool',
        toolCallId: 'call_dup',
        toolName: 'mcp_shot',
        state: 'output-available',
        input: {},
        output: {
          content: [
            { type: 'image', mimeType: 'image/png', data: b64 },
            { type: 'image', mimeType: 'image/png', data: b64 }
          ]
        }
      }
    ])
    const output = (parts[0] as { output: { content: Array<{ fileEntryId: string }> } }).output
    expect(output.content[0].fileEntryId).toBe(output.content[1].fileEntryId)
    const entryId = output.content[0].fileEntryId

    // 2. Age past 1h grace window and hold retention during persistence -> cleanup cannot reap reused entry
    dbh.db
      .update(fileEntryTable)
      .set({ createdAt: Date.now() - ENTRY_CLEANUP_GRACE_MS - 60_000 })
      .where(eq(fileEntryTable.id, entryId))
      .run()
    const retentions: Array<{ dispose(): void }> = []
    await externalizeToolOutputMediaInParts(
      [
        {
          type: 'dynamic-tool',
          toolCallId: 'call_reuse',
          toolName: 'mcp_shot',
          state: 'output-available',
          input: {},
          output: { content: [{ type: 'image', mimeType: 'image/png', data: b64 }] }
        }
      ],
      { retentions }
    )
    expect(retentions).toHaveLength(1)
    expect(await fm.runEntryCleanup()).toMatchObject({ outcome: 'completed', deleted: 0 })
    expect(fileEntryService.findById(entryId)).not.toBeNull()

    disposeRetentions(retentions)
    expect(await fm.runEntryCleanup()).toMatchObject({ outcome: 'completed', deleted: 1 })
  })

  it('preserves MCP block annotations/metadata, skips structuredContent, and throws on strict missing hydration (Findings #2, #6 & #12)', async () => {
    const b64 = PNG_BYTES.toString('base64')
    const structuredSentinel = { type: 'image', mimeType: 'image/png', data: b64 }
    const mcpOutput = {
      content: [
        {
          type: 'image',
          mimeType: 'image/png',
          data: b64,
          annotations: { audience: ['assistant'], priority: 0.9 },
          _meta: { traceId: 'abc' }
        }
      ],
      structuredContent: { nested: structuredSentinel }
    }

    const { output: externalized } = await import('../toolMediaStore').then((m) =>
      m.externalizeToolOutputMediaInOutput(mcpOutput)
    )
    const extTyped = externalized as typeof mcpOutput & { content: Array<Record<string, unknown>> }
    expect(extTyped.structuredContent.nested).toEqual(structuredSentinel)
    expect(extTyped.content[0]).toMatchObject({
      type: 'image_ref',
      mimeType: 'image/png',
      annotations: { audience: ['assistant'], priority: 0.9 },
      _meta: { traceId: 'abc' }
    })

    const hydrated = (await hydrateToolOutputMedia(externalized, { strict: true })) as typeof mcpOutput
    expect(CallToolResultSchema.safeParse(hydrated).success).toBe(true)
    expect(hydrated.content[0]).toEqual(mcpOutput.content[0])
    expect(hydrated.structuredContent.nested).toEqual(structuredSentinel)

    // Missing entry -> strict hydration throws & scoped resource read returns { error }
    const entryId = String(extTyped.content[0].fileEntryId)
    dbh.db.delete(fileEntryTable).where(eq(fileEntryTable.id, entryId)).run()
    await expect(hydrateToolOutputMedia(externalized, { strict: true })).rejects.toThrow()

    const missingResource = await readScopedMcpResource([], {
      serverId: 's1',
      uri: 'memory://gone.bin',
      embeddedResources: new Map([
        [
          JSON.stringify(['s1', 'memory://gone.bin']),
          {
            uri: 'memory://gone.bin',
            name: 'memory://gone.bin',
            serverId: 's1',
            serverName: 'Docs',
            mimeType: 'application/pdf',
            blobRef: { fileEntryId: entryId, mimeType: 'application/pdf', bytes: 10 }
          }
        ]
      ]),
      charCap: 1000
    })
    expect(missingResource).toHaveProperty('error')
  })

  it('hydrates saved MCP media on follow-up vision Chat turns and skips/omits when non-vision or over budget (Finding #3)', async () => {
    const b64 = PNG_BYTES.toString('base64')
    const [part1] = await externalizeToolOutputMediaInParts([
      {
        type: 'tool-mcp_shot',
        toolCallId: 'call_hist',
        state: 'output-available',
        input: { path: '/tmp/hist.png' },
        output: { content: [{ type: 'image', mimeType: 'image/png', data: b64 }] }
      }
    ])
    const [part2] = await externalizeToolOutputMediaInParts([
      {
        type: 'tool-mcp_shot',
        toolCallId: 'call_recent',
        state: 'output-available',
        input: { path: '/tmp/recent.png' },
        output: { content: [{ type: 'image', mimeType: 'image/png', data: b64 }] }
      }
    ])

    const messages: UIMessage[] = [
      { id: 'u0', role: 'user', parts: [{ type: 'text', text: 'turn 1' }] },
      { id: 'a0', role: 'assistant', parts: [part1] },
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'turn 2' }] },
      { id: 'a1', role: 'assistant', parts: [part2] },
      {
        id: 'u2',
        role: 'user',
        metadata: { createdAt: '2026-11-05T05:03:54.000Z' },
        parts: [{ type: 'text', text: 'compare both' }]
      }
    ]
    const tools = {
      mcp_shot: tool({
        inputSchema: z.object({}),
        toModelOutput: ({ output }) => mcpResultToModelOutput(output)
      })
    }

    // 1. Vision model within budget -> restores native image-data parts
    const visionModelMessages = await toModelMessages(
      messages,
      { image: true, audio: true, video: true },
      tools,
      { image: true, audio: true, video: true },
      {
        mediaBudget: {
          bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT,
          budget: outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT)
        }
      }
    )
    expect(JSON.stringify(visionModelMessages)).toContain(`"data":"${b64}"`)

    // 2. Non-vision model -> never restores image-data
    const textModelMessages = await toModelMessages(messages, { image: false, audio: false, video: false }, tools, {
      image: false,
      audio: false,
      video: false
    })
    expect(JSON.stringify(textModelMessages)).not.toContain(`"data":"${b64}"`)
    expect(JSON.stringify(textModelMessages)).toContain('the model cannot see this content')

    // 3. Over-budget on image count -> omits oldest image_ref while keeping recent image_ref
    const tightBudget = {
      bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT,
      budget: { ...outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT), highImages: 1, targetImages: 1, stepImages: 1 }
    }
    const tightMessages = await toModelMessages(
      prefixUserMessageTimestamps(messages),
      { image: true, audio: true, video: true },
      tools,
      { image: true, audio: true, video: true },
      { mediaBudget: tightBudget }
    )
    const serializedTight = JSON.stringify(tightMessages)
    expect(serializedTight).toContain('media omitted from this request to fit budget')
    expect(tightMessages.at(-1)).toMatchObject({
      role: 'user',
      content: [
        { type: 'text', text: expect.stringMatching(/^<message-time>.*<\/message-time>$/) },
        { type: 'text', text: 'compare both' }
      ]
    })
    expect(serializedTight).toContain(`"data":"${b64}"`)
  })

  it('replays the original MCP PNG on OpenAI-compatible Chat Completions after reloading chat history', async () => {
    const png = await sharp({ create: { width: 180, height: 130, channels: 3, background: 'red' } })
      .png()
      .toBuffer()
    const toolCallId = 'call_shot'
    const shot = {
      type: 'tool-mcp_shot',
      toolCallId,
      state: 'output-available',
      input: {},
      output: { content: [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }] }
    } satisfies CherryMessagePart
    const tools = {
      mcp_shot: tool({ inputSchema: z.object({}), toModelOutput: ({ output }) => mcpResultToModelOutput(output) })
    }
    const caps = { image: true, audio: false, video: false }
    const toolCaps = resolveToolResultMediaCapabilities(caps, 'openai')
    const send = async (messages: ModelMessage[], prompt: string) => {
      const model = createOpenAICompatible({
        name: 'test',
        baseURL: 'https://example.test/v1',
        apiKey: 'test',
        fetch: async (url, init) => {
          expect(String(url)).toBe('https://example.test/v1/chat/completions')
          const body = String(init?.body)
          expect(body).toContain(prompt)
          const { messages: wire } = JSON.parse(body) as {
            messages: { role: string; content: string | { type: string; image_url?: { url: string } }[] | null }[]
          }
          const images = wire.flatMap(({ role, content }) =>
            role === 'user' && Array.isArray(content) ? content.filter((part) => part.type === 'image_url') : []
          )
          expect.soft(body).not.toContain('the model cannot see this content')
          expect(images).toHaveLength(1)
          const urlData = images[0].image_url?.url ?? ''
          expect(urlData).toMatch(/^data:image\/png;base64,/)
          const bytes = Buffer.from(urlData.split(',')[1], 'base64')
          expect(bytes).toEqual(png)
          expect(await sharp(bytes).metadata()).toMatchObject({ format: 'png', width: 180, height: 130 })
          return Response.json({
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }]
          })
        }
      }).chatModel('vision')
      await generateText({ model, messages, maxRetries: 0 })
    }

    const topicId = 'topic-shot'
    dbh.db.insert(topicTable).values({ id: topicId, activeNodeId: null, orderKey: 'a0' }).run()
    messageService.createRootMessageTx(dbh.db, topicId)
    const question = { type: 'text', text: 'Take a screenshot' } as const
    messageService.create(topicId, { role: 'user', data: { parts: [question] }, status: 'success' })
    const assistant = messageService.create(topicId, { role: 'assistant', data: { parts: [] }, status: 'pending' })
    const live = await convertToModelMessages(
      [
        { role: 'user', parts: [question] },
        { role: 'assistant', parts: [shot] }
      ],
      { tools }
    )
    await send(routeToolResultMedia(live, caps, toolCaps), question.text)

    const parts = await trimOversizedToolOutputs([shot, { type: 'text', text: 'OK' }])
    messageService.finalizeAssistantMessage(assistant.id, { data: { parts }, status: 'success' })
    const followUp = 'What color was it?'
    const next = messageService.create(topicId, {
      role: 'user',
      data: { parts: [{ type: 'text', text: followUp }] },
      status: 'success'
    })
    const history = messageService.getPathToNode(next.id).map(({ id, role, data }) => ({
      id,
      role: toContentRole(role),
      parts: data.parts ?? []
    }))
    const refs = dbh.db
      .select()
      .from(chatMessageFileRefTable)
      .where(eq(chatMessageFileRefTable.sourceId, assistant.id))
      .all()
    expect(refs).toMatchObject([{ role: 'tool_output', fileEntryId: expect.any(String) }])
    expect(history[1].parts[0]).toMatchObject({
      output: { content: [{ type: 'image_ref', fileEntryId: refs[0].fileEntryId }] }
    })
    const messages = await toModelMessages(history, caps, tools, toolCaps)
    await send(messages, followUp)
    const preview = await readToolResultImage({ topicId, messageId: assistant.id, toolCallId }, 0)
    expect(preview).toEqual({ data: png, mimeType: 'image/png' })
  })

  it('hydrates persisted image_ref for OpenAI/Ollama vision models while keeping tool-unsupported audio_ref unhydrated', async () => {
    const b64 = PNG_BYTES.toString('base64')
    const audioB64 = Buffer.from('ID3mock-audio').toString('base64')
    const [part1] = await externalizeToolOutputMediaInParts([
      {
        type: 'tool-mcp_shot',
        toolCallId: 'call_hist',
        state: 'output-available',
        input: { path: '/tmp/hist.png' },
        output: {
          content: [
            { type: 'image', mimeType: 'image/png', data: b64 },
            { type: 'audio', mimeType: 'audio/mpeg', data: audioB64 }
          ]
        }
      }
    ])
    const [part2] = await externalizeToolOutputMediaInParts([
      {
        type: 'tool-mcp_shot',
        toolCallId: 'call_recent',
        state: 'output-available',
        input: { path: '/tmp/recent.png' },
        output: { content: [{ type: 'image', mimeType: 'image/png', data: b64 }] }
      }
    ])

    const messages: UIMessage[] = [
      { id: 'u0', role: 'user', parts: [{ type: 'text', text: 'turn 1' }] },
      { id: 'a0', role: 'assistant', parts: [part1] },
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'turn 2' }] },
      { id: 'a1', role: 'assistant', parts: [part2] },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'compare both' }] }
    ]
    const tools = {
      mcp_shot: tool({
        inputSchema: z.object({}),
        toModelOutput: ({ output }) => mcpResultToModelOutput(output)
      })
    }

    const modelCaps = { image: true, audio: true, video: false }
    const openaiToolCaps = resolveToolResultMediaCapabilities(modelCaps, 'openai')
    const routedUsers = (list: Awaited<ReturnType<typeof toModelMessages>>) =>
      list.filter(
        (m) =>
          m.role === 'user' &&
          (m.providerOptions as { cherry?: { toolResultMedia?: boolean } } | undefined)?.cherry?.toolResultMedia ===
            true
      )

    // 1. Within budget on OpenAI/Ollama wire -> hydrates image_ref for relocation while keeping audio_ref unhydrated
    const routedMessages = await toModelMessages(messages, modelCaps, tools, openaiToolCaps, {
      mediaBudget: {
        bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT,
        budget: outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT)
      }
    })
    const syntheticUsers = routedUsers(routedMessages)
    expect(syntheticUsers).toHaveLength(2)
    expect(syntheticUsers[0].content).toEqual([
      { type: 'text', text: '[tool-result attachment call_id="call_hist" image=1]' },
      { type: 'image', image: b64, mediaType: 'image/png' }
    ])
    expect(syntheticUsers[1].content).toEqual([
      { type: 'text', text: '[tool-result attachment call_id="call_recent" image=1]' },
      { type: 'image', image: b64, mediaType: 'image/png' }
    ])
    const serializedRouted = JSON.stringify(routedMessages)
    expect(serializedRouted).not.toContain('[Image: image/png')
    expect(serializedRouted).not.toContain(audioB64)
    expect(serializedRouted).toContain('[Audio: audio/mpeg — the model cannot see this content]')

    // 2. Over budget on OpenAI/Ollama wire -> omits oldest image_ref and relocates remaining recent image_ref
    const tightBudget = {
      bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT,
      budget: { ...outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT), highImages: 1, targetImages: 1, stepImages: 1 }
    }
    const tightMessages = await toModelMessages(messages, modelCaps, tools, openaiToolCaps, {
      mediaBudget: tightBudget
    })
    const tightUsers = routedUsers(tightMessages)
    expect(tightUsers).toHaveLength(1)
    expect(tightUsers[0].content).toEqual([
      { type: 'text', text: '[tool-result attachment call_id="call_recent" image=1]' },
      { type: 'image', image: b64, mediaType: 'image/png' }
    ])
    expect(JSON.stringify(tightMessages)).toContain('media omitted from this request to fit budget')

    // 3. Non-vision model on OpenAI/Ollama wire -> never hydrates or relocates image_ref
    const nonVisionMessages = await toModelMessages(
      messages,
      { image: false, audio: false, video: false },
      tools,
      openaiToolCaps
    )
    expect(routedUsers(nonVisionMessages)).toHaveLength(0)
    const serializedNonVision = JSON.stringify(nonVisionMessages)
    expect(serializedNonVision).not.toContain(b64)
    expect(serializedNonVision).toContain('[Image: image/png — the model cannot see this content]')
  })

  it('safely relocates or gates hydrated tool images on OpenAI/Ollama wires even when the historical tool is absent', async () => {
    const b64 = PNG_BYTES.toString('base64')
    const [part] = await externalizeToolOutputMediaInParts([
      {
        type: 'tool-mcp_disabled_shot',
        toolCallId: 'call_disabled',
        state: 'output-available',
        input: { path: '/tmp/disabled.png' },
        output: { content: [{ type: 'image', mimeType: 'image/png', data: b64 }] }
      }
    ])

    const messages: UIMessage[] = [
      { id: 'u0', role: 'user', parts: [{ type: 'text', text: 'take a screenshot' }] },
      { id: 'a0', role: 'assistant', parts: [part] },
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'what is in that screenshot?' }] }
    ]

    const modelCaps = { image: true, audio: false, video: false }
    const openaiToolCaps = resolveToolResultMediaCapabilities(modelCaps, 'openai')
    const routedMessages = await toModelMessages(messages, modelCaps, undefined, openaiToolCaps, {
      mediaBudget: {
        bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT,
        budget: outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT)
      }
    })

    const toolMessages = routedMessages.filter((m) => m.role === 'tool')
    expect(toolMessages).toHaveLength(1)
    expect(JSON.stringify(toolMessages)).not.toContain(b64)
    expect(JSON.stringify(toolMessages)).toContain('attached in the following user message')

    const syntheticUsers = routedMessages.filter(
      (m) =>
        m.role === 'user' &&
        (m.providerOptions as { cherry?: { toolResultMedia?: boolean } } | undefined)?.cherry?.toolResultMedia === true
    )
    expect(syntheticUsers).toHaveLength(1)
    expect(syntheticUsers[0].content).toEqual([
      { type: 'text', text: '[tool-result attachment call_id="call_disabled" image=1]' },
      { type: 'image', image: b64, mediaType: 'image/png' }
    ])

    const nonVisionMessages = await toModelMessages(messages, { image: false, audio: false, video: false }, undefined, {
      image: false,
      audio: false,
      video: false
    })
    expect(JSON.stringify(nonVisionMessages)).not.toContain(b64)
    expect(JSON.stringify(nonVisionMessages)).toContain('[Image: image/png — the model cannot see this content]')
    expect(JSON.stringify(nonVisionMessages)).not.toMatch(/image_ref|fileEntryId/)

    const inlineNonVisionMessages = await toModelMessages(
      [
        { id: 'u0', role: 'user', parts: [{ type: 'text', text: 'take a screenshot' }] },
        {
          id: 'a0',
          role: 'assistant',
          parts: [
            {
              type: 'tool-mcp_disabled_shot',
              toolCallId: 'call_inline_disabled',
              state: 'output-available',
              input: {},
              output: { content: [{ type: 'image', mimeType: 'image/png', data: b64 }] }
            }
          ]
        }
      ],
      { image: false, audio: false, video: false },
      undefined,
      { image: false, audio: false, video: false }
    )
    expect(JSON.stringify(inlineNonVisionMessages)).not.toContain(b64)
    expect(JSON.stringify(inlineNonVisionMessages)).toContain('image attachment omitted')
  })

  function inventoryTool(bound: boolean) {
    const data = PNG_BYTES.toString('base64')
    const structuredContent = { inventoryId: 'INV-123' }
    const part: CherryMessagePart = {
      type: 'tool-mcp_inventory',
      toolCallId: 'lookup',
      state: 'output-available',
      input: {},
      output: {
        content: [{ type: 'image', mimeType: 'image/png', data }],
        structuredContent,
        _meta: { viewOnly: 'private' },
        metadata: { type: 'mcp', serverId: 'internal' },
        isError: false
      }
    }
    const tools = bound
      ? {
          mcp_inventory: tool({
            inputSchema: z.object({}),
            toModelOutput: ({ output }) => mcpResultToModelOutput(output)
          })
        }
      : undefined

    return { data, structuredContent, part, tools }
  }

  it.each([
    { wire: 'openai', bound: false, scenario: 'saved' },
    { wire: 'native', bound: false, scenario: 'saved' },
    { wire: 'openai', bound: true, scenario: 'saved' },
    { wire: 'native', bound: true, scenario: 'saved' },
    { wire: 'openai', bound: false, scenario: 'inline' },
    { wire: 'openai', bound: false, scenario: 'budget' },
    { wire: 'native', bound: false, scenario: 'missing' }
  ])(
    'omits the image and private envelope but keeps inventory ($scenario, bound=$bound, wire=$wire)',
    async ({ wire, bound, scenario }) => {
      const { data, part, tools } = inventoryTool(bound)
      if (part.type !== 'tool-mcp_inventory' || part.state !== 'output-available') throw new Error('Expected inventory')
      const output = part.output as { content: unknown[] }
      output.content.push({
        type: 'resource',
        _meta: { viewOnly: 'block-private' },
        resource: {
          uri: 'inventory://item',
          mimeType: 'text/plain',
          text: 'Resource body remains visible',
          _meta: { viewOnly: 'resource-private' }
        }
      })
      const [result] = scenario === 'inline' ? [part] : await externalizeToolOutputMediaInParts([part])
      if (scenario === 'missing') {
        const [id] = collectToolOutputMediaRefIds(result)
        await rm(fm.getPhysicalPath(id))
      }
      const history: UIMessage[] = [
        { id: 'u0', role: 'user', parts: [{ type: 'text', text: 'show item' }] },
        { id: 'a0', role: 'assistant', parts: [JSON.parse(JSON.stringify(result))] },
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'which ID?' }] }
      ]
      const caps = { image: scenario === 'budget' || scenario === 'missing', audio: false, video: false }
      const toolCaps = wire === 'openai' ? resolveToolResultMediaCapabilities(caps, 'openai') : caps
      const bodyLimit = DEFAULT_UPSTREAM_BODY_LIMIT
      const mediaBudget =
        scenario === 'budget'
          ? {
              bodyLimit,
              budget: { ...outboundMediaBudgetFor(bodyLimit), highImages: 0, targetImages: 0, stepImages: 1 }
            }
          : undefined
      const messages = await toModelMessages(history, caps, tools, toolCaps, { mediaBudget })
      let body = JSON.stringify(messages)
      if (wire === 'openai') {
        body = ''
        const model = createOpenAICompatible({
          name: 'test',
          baseURL: 'https://example.test/v1',
          apiKey: 'test',
          fetch: async (_url, init) => {
            body = String(init?.body)
            return Response.json({
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
            })
          }
        }).chatModel('inventory')
        await generateText({ model, messages, maxRetries: 0 })
      }
      expect(body).not.toMatch(/_meta|viewOnly|private|metadata|internal|isError|image_ref|fileEntryId|sourcePath/)
      expect(body).not.toMatch(/"type":"image(-data|_url)?"/)
      expect(body).not.toContain(data)
      expect(body.match(/inventoryId/g)).toHaveLength(1)
      expect(body.match(/INV-123/g)).toHaveLength(1)
      expect(body.match(/Resource body remains visible/g)).toHaveLength(1)
      if (scenario === 'budget') expect(body).toContain('media omitted from this request to fit budget')
      if (scenario === 'missing') expect(body).toContain('image attachment unavailable')
    }
  )

  it.each([
    { bound: false, wire: 'openai' },
    { bound: false, wire: 'native' },
    { bound: true, wire: 'native' },
    { bound: true, wire: 'openai' }
  ])('replays the original MCP image and inventory ID once (bound=$bound, wire=$wire)', async ({ bound, wire }) => {
    const { data, structuredContent, part, tools } = inventoryTool(bound)
    const caps = { image: true, audio: false, video: false }
    const toolCaps = wire === 'openai' ? resolveToolResultMediaCapabilities(caps, 'openai') : caps

    async function checkReplay(result: CherryMessagePart, followUp: boolean) {
      const history: UIMessage[] = [
        { id: 'u0', role: 'user', parts: [{ type: 'text', text: 'show item' }] },
        { id: 'a0', role: 'assistant', parts: [result] }
      ]
      if (followUp) history.push({ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'which ID?' }] })
      const messages = await toModelMessages(history, caps, tools, toolCaps)
      if (wire === 'openai') {
        expect(messages).toContainEqual(
          expect.objectContaining({
            role: 'user',
            providerOptions: { cherry: { toolResultMedia: true } },
            content: expect.arrayContaining([{ type: 'image', image: data, mediaType: 'image/png' }])
          })
        )
      }
      const serialized = JSON.stringify(messages)
      expect(serialized).not.toMatch(/cannot see this content|viewOnly|private|internal|isError|_meta|metadata/)
      expect(serialized.split(data)).toHaveLength(2)
      const resultPart = messages.find((m) => m.role === 'tool')?.content[0]
      expect(resultPart).toMatchObject({
        type: 'tool-result',
        output: {
          type: 'content',
          value: [
            wire === 'openai'
              ? { type: 'text', text: expect.stringContaining('attached in the following user message') }
              : { type: 'image-data', data, mediaType: 'image/png' },
            { type: 'text', text: JSON.stringify(structuredContent) }
          ]
        }
      })
      expect(serialized.match(/INV-123/g)).toHaveLength(1)
    }

    if (bound) await checkReplay(part, false)
    const [stored] = await externalizeToolOutputMediaInParts([part])
    expect(stored).toMatchObject({ output: { content: [{ type: 'image_ref' }], structuredContent } })
    await checkReplay(JSON.parse(JSON.stringify(stored)), true)
  })

  it('emits an unavailable notice when a persisted MCP tool image file is moved away, and replays after restoring it', async () => {
    const png = await sharp({ create: { width: 120, height: 80, channels: 3, background: 'green' } })
      .png()
      .toBuffer()
    const summaryText = 'Chart summary: Q4 revenue up 12%'
    const shot = {
      type: 'tool-mcp_shot',
      toolCallId: 'call_moved_shot',
      state: 'output-available',
      input: {},
      output: {
        content: [
          { type: 'text', text: summaryText },
          { type: 'image', mimeType: 'image/png', data: png.toString('base64') }
        ]
      }
    } satisfies CherryMessagePart
    const tools = {
      mcp_shot: tool({ inputSchema: z.object({}), toModelOutput: ({ output }) => mcpResultToModelOutput(output) })
    }
    const caps = { image: true, audio: false, video: false }
    const toolCaps = resolveToolResultMediaCapabilities(caps, 'openai')

    const topicId = 'topic-moved-shot'
    dbh.db.insert(topicTable).values({ id: topicId, activeNodeId: null, orderKey: 'a0' }).run()
    messageService.createRootMessageTx(dbh.db, topicId)
    messageService.create(topicId, {
      role: 'user',
      data: { parts: [{ type: 'text', text: 'Inspect chart' }] },
      status: 'success'
    })
    const assistant = messageService.create(topicId, { role: 'assistant', data: { parts: [] }, status: 'pending' })
    const parts = await trimOversizedToolOutputs([shot, { type: 'text', text: 'Done' }])
    messageService.finalizeAssistantMessage(assistant.id, { data: { parts }, status: 'success' })
    const next = messageService.create(topicId, {
      role: 'user',
      data: { parts: [{ type: 'text', text: 'Explain the chart again' }] },
      status: 'success'
    })
    const history = messageService.getPathToNode(next.id).map(({ id, role, data }) => ({
      id,
      role: toContentRole(role),
      parts: data.parts ?? []
    }))
    const [{ fileEntryId }] = dbh.db
      .select()
      .from(chatMessageFileRefTable)
      .where(eq(chatMessageFileRefTable.sourceId, assistant.id))
      .all()
    const physicalPath = fm.getPhysicalPath(fileEntryId)
    const movedPath = path.join(tmp, 'moved-away.png')

    await rename(physicalPath, movedPath)
    let capturedBody = ''
    const boundMessages = await toModelMessages(history, caps, tools, toolCaps)
    const model = createOpenAICompatible({
      name: 'test',
      baseURL: 'https://example.test/v1',
      apiKey: 'test',
      fetch: async (_url, init) => {
        capturedBody = String(init?.body)
        return Response.json({
          choices: [{ index: 0, message: { role: 'assistant', content: 'Image unavailable' }, finish_reason: 'stop' }]
        })
      }
    }).chatModel('vision')
    await generateText({ model, messages: boundMessages, maxRetries: 0 })

    const { messages: wire } = JSON.parse(capturedBody) as {
      messages: { role: string; content: string | { type: string; text?: string }[] | null }[]
    }
    const wireImages = wire.flatMap(({ content }) =>
      Array.isArray(content) ? content.filter((part) => part.type === 'image_url') : []
    )
    expect(wireImages).toHaveLength(0)
    const toolWireText = JSON.stringify(wire.filter((message) => message.role === 'tool'))
    expect(toolWireText).toContain(summaryText)
    expect(toolWireText).toMatch(/image attachment unavailable.*could not be read/i)
    expect(toolWireText).toContain('image/png')
    expect(capturedBody).not.toContain('the model cannot see this content')
    expect(capturedBody).not.toContain('"image_ref"')
    expect(capturedBody).not.toContain(fileEntryId)

    const unboundSerialized = JSON.stringify(await toModelMessages(history, caps, undefined, toolCaps))
    expect(unboundSerialized).toContain(summaryText)
    expect(unboundSerialized).toMatch(/image attachment unavailable.*could not be read/i)
    expect(unboundSerialized).toContain('image/png')
    expect(unboundSerialized).not.toContain('"image_ref"')
    expect(unboundSerialized).not.toContain(fileEntryId)
    expect(unboundSerialized).not.toContain('the model cannot see this content')

    const nonVisionSerialized = JSON.stringify(
      await toModelMessages(history, { image: false, audio: false, video: false }, tools, {
        image: false,
        audio: false,
        video: false
      })
    )
    expect(nonVisionSerialized).toContain('[Image: image/png — the model cannot see this content]')
    expect(nonVisionSerialized).not.toMatch(/could not be read/i)

    await rename(movedPath, physicalPath)
    const restoredMessages = await toModelMessages(history, caps, tools, toolCaps)
    expect(restoredMessages).toContainEqual(
      expect.objectContaining({
        role: 'user',
        providerOptions: { cherry: { toolResultMedia: true } },
        content: expect.arrayContaining([{ type: 'image', image: png.toString('base64'), mediaType: 'image/png' }])
      })
    )
  })

  it('keeps sibling readable tool images while reporting unreadable ones with sourcePath on OpenAI and native wires', async () => {
    const readablePng = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'red' } })
      .png()
      .toBuffer()
    const missingPng = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'blue' } })
      .png()
      .toBuffer()
    const readableB64 = readablePng.toString('base64')
    const missingSourcePath = '/tmp/missing.png'

    const [readablePart] = await externalizeToolOutputMediaInParts([
      {
        type: 'tool-mcp_shot',
        toolCallId: 'call_readable',
        state: 'output-available',
        input: { path: '/tmp/readable.png' },
        output: { content: [{ type: 'image', mimeType: 'image/png', data: readableB64 }] }
      }
    ])
    const [missingPart] = await externalizeToolOutputMediaInParts([
      {
        type: 'tool-mcp_shot',
        toolCallId: 'call_missing',
        state: 'output-available',
        input: { path: missingSourcePath },
        output: { content: [{ type: 'image', mimeType: 'image/png', data: missingPng.toString('base64') }] }
      }
    ])
    const readableRef = (readablePart as { output: { content: Array<{ fileEntryId: string }> } }).output.content[0]
    const missingRef = (missingPart as { output: { content: Array<{ fileEntryId: string }> } }).output.content[0]
    await rm(fm.getPhysicalPath(missingRef.fileEntryId))

    const mixedHistory: UIMessage[] = [
      { id: 'u0', role: 'user', parts: [{ type: 'text', text: 'Compare both' }] },
      {
        id: 'a0',
        role: 'assistant',
        parts: [
          {
            type: 'tool-mcp_shot',
            toolCallId: 'call_mixed',
            state: 'output-available',
            input: {},
            output: { content: [{ type: 'text', text: 'Comparison notes' }, readableRef, missingRef] }
          }
        ]
      },
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Follow up' }] }
    ]
    const tools = {
      mcp_shot: tool({ inputSchema: z.object({}), toModelOutput: ({ output }) => mcpResultToModelOutput(output) })
    }
    const caps = { image: true, audio: false, video: false }

    for (const wire of ['openai', 'native'] as const) {
      const toolCaps = wire === 'openai' ? resolveToolResultMediaCapabilities(caps, 'openai') : caps
      const messages = await toModelMessages(mixedHistory, caps, tools, toolCaps)
      const serialized = JSON.stringify(messages)
      const toolResult = messages.find((message) => message.role === 'tool')?.content[0]
      const toolText =
        toolResult?.type === 'tool-result' && toolResult.output.type === 'content'
          ? toolResult.output.value
              .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
              .map((item) => item.text)
              .join('\n')
          : ''
      expect(toolText).toContain('Comparison notes')
      expect(serialized).toContain(readableB64)
      expect(toolText).toMatch(/image attachment unavailable.*could not be read/i)
      expect(toolText).toContain('"missing.png"')
      expect(toolText).toContain(`Original path: ${JSON.stringify(missingSourcePath)}`)
      expect(serialized).not.toContain(missingRef.fileEntryId)
      expect(serialized).not.toContain('the model cannot see this content')
      if (wire === 'openai') {
        expect(messages).toContainEqual(
          expect.objectContaining({
            role: 'user',
            providerOptions: { cherry: { toolResultMedia: true } },
            content: expect.arrayContaining([{ type: 'image', image: readableB64, mediaType: 'image/png' }])
          })
        )
      }
    }
  })
})
