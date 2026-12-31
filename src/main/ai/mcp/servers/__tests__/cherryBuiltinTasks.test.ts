import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { CallToolResultSchema } from '@modelcontextprotocol/core'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { ClientMcpConnection } from '../../connections/ClientMcpConnection'
import type { McpConnectionEvents } from '../../connections/McpConnection'

const mocks = vi.hoisted(() => ({
  generateImageFromPrompt: vi.fn(),
  fileRead: vi.fn(),
  inspectPdfText: vi.fn(),
  startTask: vi.fn(),
  cancelTask: vi.fn()
}))

vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name === 'PreferenceService') return { get: () => false }
      if (name === 'FileManager') return { read: mocks.fileRead }
      if (name === 'FileProcessingService') {
        return {
          startTask: mocks.startTask,
          cancelTask: mocks.cancelTask
        }
      }
      if (name === 'AgentSessionRuntimeService') return { getMcpInteractionHost: () => undefined }
      throw new Error(`Unexpected application.get(${name})`)
    },
    getPath: (_key: string, suffix = '') => path.join(osTempRoot(), suffix)
  }
}))

let currentTempRoot = ''
function osTempRoot() {
  if (!currentTempRoot) {
    currentTempRoot = mkdtempSync(path.join(tmpdir(), 'cherry-builtin-tasks-'))
  }
  return currentTempRoot
}

vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: { getById: () => ({ id: 'sess-1', agentId: 'agent-1' }) }
}))

vi.mock('@data/services/AgentService', () => ({
  agentService: { listAgents: () => ({ agents: [] }), getAgent: () => undefined }
}))

vi.mock('@main/ai/messages/agentSessionAttachments', () => ({
  listAgentSessionAttachments: () => []
}))

vi.mock('@main/utils/pdfText', () => ({
  extractPdfTextLayerMarkdown: vi.fn(async () => ''),
  inspectPdfText: mocks.inspectPdfText,
  isMalformedPdfError: () => false,
  isScannedPdfError: () => false
}))

vi.mock('@main/ai/tools/painting', () => ({
  GENERATE_IMAGE_TITLE: 'Generate image',
  GENERATE_IMAGE_DESCRIPTION: 'Generate image',
  generateImageFromPrompt: mocks.generateImageFromPrompt,
  isPaintingError: (value: unknown) => !Array.isArray(value),
  paintingModelOutput: (value: unknown) => ({ value: Array.isArray(value) ? 'Generated 1 image' : String(value) }),
  resolveConfiguredPaintingModel: () => undefined
}))

const { createFilesServer } = await import('../filesServer')
const { createImageGenerationServer } = await import('../imageGenerationServer')
const { GENERATED_IMAGES_META_KEY, extractGeneratedImagesMeta } = await import('../registerImageGenerationTools')

function createEvents(): McpConnectionEvents {
  return {
    toolsChanged: vi.fn(),
    promptsChanged: vi.fn(),
    resourcesChanged: vi.fn(),
    resourceUpdated: vi.fn(),
    taskUpdated: vi.fn(),
    log: vi.fn()
  }
}

describe('cherry-tools internal MCP Tasks dogfooding', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentTempRoot = mkdtempSync(path.join(tmpdir(), 'cherry-builtin-tasks-'))
    mkdirSync(path.join(currentTempRoot, 'workspace'), { recursive: true })
    mkdirSync(path.join(currentTempRoot, 'agent-data'), { recursive: true })
    onTestFinished(() => {
      rmSync(currentTempRoot, { recursive: true, force: true })
      currentTempRoot = ''
    })
  })

  function buildServer() {
    return createImageGenerationServer()
  }

  it('elevates generate_image to a SEP-2663 task on 2026-07-28 and returns synchronous result on 2025 legacy', async () => {
    mocks.generateImageFromPrompt.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
      return [{ id: 'img-1', name: 'fox.png' }]
    })
    mocks.fileRead.mockResolvedValue({ content: 'ZmFrZS1wbmc=', mime: 'image/png' })

    // 2026-07-28 client with TasksClientExtension receives a CreateTaskResult and polls to completion.
    const [modernClientT, modernServerT] = InMemoryTransport.createLinkedPair()
    const serverHandle = serveStdio(() => buildServer(), { transport: modernServerT, legacy: 'reject' })
    const connection = new ClientMcpConnection(
      { name: 'modern', version: '1.0.0' },
      {
        capabilities: { elicitation: { form: {}, url: {} }, sampling: {}, roots: {} },
        versionNegotiation: { mode: { pin: '2026-07-28' } }
      },
      createEvents()
    )
    await connection.connect(modernClientT)
    onTestFinished(async () => {
      await connection.close().catch(() => undefined)
      await serverHandle.close().catch(() => undefined)
    })

    const initial = await connection.callToolOrTask(
      'generate_image',
      { prompt: 'A red fox' },
      { signal: new AbortController().signal, timeoutMs: 10_000 }
    )
    expect(initial.kind).toBe('task')
    if (initial.kind !== 'task') return
    expect(initial.task.statusMessage).toBe('Generating image...')

    let finalTask = await connection.getTask(initial.task.taskId)
    for (let i = 0; i < 20 && finalTask.status === 'working'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      finalTask = await connection.getTask(initial.task.taskId)
    }
    expect(finalTask.status).toBe('completed')
    if (finalTask.status !== 'completed') return
    expect(finalTask.statusMessage).toBeUndefined()
    expect(finalTask).not.toHaveProperty('statusMessage')
    expect(finalTask.result).toMatchObject({
      content: [
        { type: 'text', text: 'Generated 1 image' },
        { type: 'image', data: 'ZmFrZS1wbmc=', mimeType: 'image/png' }
      ],
      _meta: { [GENERATED_IMAGES_META_KEY]: [{ id: 'img-1', name: 'fox.png' }] }
    })
    const parsedTaskResult = CallToolResultSchema.safeParse(finalTask.result)
    expect(parsedTaskResult.success).toBe(true)
    expect(parsedTaskResult.success && extractGeneratedImagesMeta(parsedTaskResult.data._meta)).toEqual([
      { id: 'img-1', name: 'fox.png' }
    ])

    // 2025-era legacy client stays synchronous and never sees resultType: 'task'.
    const serverLegacy = buildServer()
    const [legacyClientT, legacyServerT] = InMemoryTransport.createLinkedPair()
    const legacyClient = new Client({ name: 'legacy', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
    await serverLegacy.connect(legacyServerT)
    await legacyClient.connect(legacyClientT)
    onTestFinished(async () => {
      await legacyClient.close().catch(() => undefined)
      await serverLegacy.close().catch(() => undefined)
    })

    const legacyResult = await legacyClient.callTool({ name: 'generate_image', arguments: { prompt: 'A blue fox' } })
    expect(legacyResult.content).toEqual([
      { type: 'text', text: 'Generated 1 image' },
      { type: 'image', data: 'ZmFrZS1wbmc=', mimeType: 'image/png' }
    ])
    expect(legacyResult._meta).toEqual({ [GENERATED_IMAGES_META_KEY]: [{ id: 'img-1', name: 'fox.png' }] })
  })

  it('elevates scanned PDF to_markdown OCR to a cancellable MCP Task', async () => {
    const pdfPath = path.join(currentTempRoot, 'workspace', 'scan.pdf')
    writeFileSync(pdfPath, Buffer.from('%PDF-1.4\n%%EOF\n'))

    mocks.inspectPdfText.mockResolvedValue({ hasTextlessPages: true })
    mocks.cancelTask.mockResolvedValue(undefined)
    let rejectDone!: (err: Error) => void
    mocks.startTask.mockImplementation(async () => ({
      task: { id: 'ocr-task-99' },
      done: new Promise((_resolve, reject) => {
        rejectDone = reject
      })
    }))
    mocks.cancelTask.mockImplementation(async () => {
      rejectDone(new DOMException('Cancelled', 'AbortError'))
    })

    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    const serverHandle = serveStdio(
      () =>
        createFilesServer({
          agentId: 'agent-1',
          agentDataPath: path.join(currentTempRoot, 'agent-data'),
          sessionId: 'sess-1',
          workspacePath: path.join(currentTempRoot, 'workspace'),
          workspaceType: 'system',
          hostFiles: false
        }),
      { transport: serverT, legacy: 'reject' }
    )
    const connection = new ClientMcpConnection(
      { name: 'modern', version: '1.0.0' },
      {
        capabilities: { elicitation: { form: {}, url: {} }, sampling: {}, roots: {} },
        versionNegotiation: { mode: { pin: '2026-07-28' } }
      },
      createEvents()
    )
    await connection.connect(clientT)
    onTestFinished(async () => {
      await connection.close().catch(() => undefined)
      await serverHandle.close().catch(() => undefined)
    })

    const outcome = await connection.callToolOrTask(
      'to_markdown',
      { path: 'scan.pdf' },
      { signal: new AbortController().signal, timeoutMs: 10_000 }
    )
    expect(outcome.kind).toBe('task')
    if (outcome.kind !== 'task') return
    expect(outcome.task.statusMessage).toBe('Running OCR on scanned PDF...')

    await vi.waitFor(() => expect(mocks.startTask).toHaveBeenCalledTimes(1))
    await connection.cancelTask(outcome.task.taskId)

    await vi.waitFor(() => expect(mocks.cancelTask).toHaveBeenCalledWith('ocr-task-99'))
    const status = await connection.getTask(outcome.task.taskId)
    expect(status.status).toBe('cancelled')
    expect(status.statusMessage).toBeUndefined()
    expect(status).not.toHaveProperty('statusMessage')
  })
})
