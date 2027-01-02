import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { net } from 'electron'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { fileEntryTable } from '@data/db/schemas/file'
import { jobTable } from '@data/db/schemas/job'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { AiService } from '@main/ai/AiService'
import { imageGenerationJobHandler } from '@main/ai/provider/custom/tasks/imageGenerationJobHandler'
import type { ImageGenerationJobPayload } from '@main/ai/provider/custom/tasks/jobTypes'
import type { JobContext } from '@main/core/job/types'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { providerRegistryService } from '@main/data/services/ProviderRegistryService'
import { PaintingGenerateError } from '@shared/ai/paintingGenerateError'
import type { CleanupPolicy, FileEntry } from '@shared/data/types/file'
import { MODEL_CAPABILITY } from '@shared/data/types/model'

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64')
const ASSET_PUBLIC_URL = 'https://cdn.tokenhub.example/assets/hy35.png'

interface CapturedRequest {
  method: string
  path: string
  authorization: string | undefined
  body: Record<string, unknown>
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(payload))
}

function parseBase64DataUrl(dataUrl: string): { mime: string; base64: string } {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl)
  if (!match) throw new Error(`Expected base64 data URL, received: ${dataUrl.slice(0, 32)}`)
  return { mime: match[1], base64: match[2] }
}

describe('TokenHub hy-image-v3.5 loopback integration', () => {
  const dbh = setupTestDatabase()
  const originalGetPath = vi.mocked(application.getPath).getMockImplementation()

  let server: http.Server
  let baseUrl: string
  let emptyOverrideDir: string
  let capturedRequests: CapturedRequest[]
  let assetRequests: number
  let submitResponder: (req: CapturedRequest) => { status: number; body: unknown }
  let storedFiles: Map<string, { base64: string; mime: string }>
  let lastHandlerError: unknown
  let aiService: AiService

  beforeAll(async () => {
    emptyOverrideDir = mkdtempSync(path.join(os.tmpdir(), 'tokenhub-registry-override-'))
    capturedRequests = []
    assetRequests = 0
    submitResponder = () => ({
      status: 200,
      body: {
        object: 'image.chat.completion.chunk',
        status: 'succeeded',
        error: null,
        choices: [{ delta: { type: 'image', image: { url: ASSET_PUBLIC_URL } } }]
      }
    })

    server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'POST' && url.pathname === '/v1/wand/hunyuan-image/generation') {
        const body = await readJsonBody(req)
        const captured: CapturedRequest = {
          method: req.method,
          path: url.pathname,
          authorization: req.headers.authorization,
          body
        }
        capturedRequests.push(captured)
        const reply = submitResponder(captured)
        sendJson(res, reply.status, reply.body)
        return
      }
      if (req.method === 'GET' && url.pathname === '/assets/hy35.png') {
        assetRequests += 1
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(PNG_BYTES.length) })
        res.end(PNG_BYTES)
        return
      }
      sendJson(res, 404, { error: { message: `Unhandled route: ${req.method} ${url.pathname}` } })
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP server address')
    baseUrl = `http://127.0.0.1:${address.port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    rmSync(emptyOverrideDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    capturedRequests = []
    assetRequests = 0
    storedFiles = new Map()
    lastHandlerError = undefined
    submitResponder = () => ({
      status: 200,
      body: {
        object: 'image.chat.completion.chunk',
        status: 'succeeded',
        error: null,
        choices: [{ delta: { type: 'image', image: { url: ASSET_PUBLIC_URL } } }]
      }
    })

    vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
      if (key === 'feature.provider_registry.data') {
        return path.resolve(process.cwd(), 'packages/provider-registry/data', filename ?? '')
      }
      if (key === 'feature.provider_registry.override') {
        return path.join(emptyOverrideDir, filename ?? '')
      }
      return originalGetPath ? originalGetPath(key, filename) : path.resolve('/mock', key, filename ?? '')
    })

    // Route Electron net.fetch to real Node fetch; map the public CDN test host to loopback
    // so downloadImageAsBase64 still exercises sanitizeRemoteUrl before hitting the server.
    vi.spyOn(net, 'fetch').mockImplementation(async (input: string | Request, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input.url
      const targetUrl = rawUrl.startsWith('https://cdn.tokenhub.example/')
        ? rawUrl.replace('https://cdn.tokenhub.example', baseUrl)
        : rawUrl
      return globalThis.fetch(targetUrl, init)
    })

    providerRegistryService.clearCache()

    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'tokenhub',
        presetProviderId: 'tokenhub',
        name: 'TokenHub',
        isEnabled: true,
        orderKey: 'a0',
        endpointConfigs: { 'openai-chat-completions': { baseUrl: `${baseUrl}/v1` } },
        apiKeys: [{ id: 'key-1', key: 'th-loopback-key', label: 'Primary', isEnabled: true }]
      })
      .run()

    dbh.db
      .insert(userModelTable)
      .values({
        id: 'tokenhub::hy-image-v3.5',
        providerId: 'tokenhub',
        modelId: 'hy-image-v3.5',
        presetModelId: null,
        name: 'hy-image-v3.5',
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
        supportsStreaming: false,
        isEnabled: true,
        orderKey: 'a0'
      })
      .run()

    const fileManager = {
      createInternalEntry: vi.fn(async (params: { source: string; data: string; cleanupPolicy: CleanupPolicy }) => {
        const { mime, base64 } = parseBase64DataUrl(params.data)
        const id = randomUUID()
        const ext = mime === 'image/png' ? 'png' : 'bin'
        const size = Buffer.from(base64, 'base64').length
        const now = Date.now()
        dbh.db
          .insert(fileEntryTable)
          .values({
            id,
            origin: 'internal',
            name: `img-${id}`,
            ext,
            size,
            cleanupPolicy: params.cleanupPolicy,
            createdAt: now,
            updatedAt: now
          })
          .run()
        storedFiles.set(id, { base64, mime })
        return {
          id,
          origin: 'internal',
          name: `img-${id}`,
          ext,
          size,
          cleanupPolicy: params.cleanupPolicy
        } as unknown as FileEntry
      }),
      read: vi.fn(async (fileId: string) => {
        const stored = storedFiles.get(fileId)
        if (!stored) throw new Error(`Missing test file entry: ${fileId}`)
        return { content: stored.base64, mime: stored.mime }
      }),
      permanentDelete: vi.fn(async (fileId: string) => {
        storedFiles.delete(fileId)
        dbh.db.delete(fileEntryTable).where(eq(fileEntryTable.id, fileId)).run()
      })
    }

    const jobManager = {
      enqueueTx: vi.fn((tx: typeof dbh.db, type: string, payload: ImageGenerationJobPayload) => {
        const jobId = randomUUID()
        const now = Date.now()
        tx.insert(jobTable)
          .values({
            id: jobId,
            type,
            status: 'running',
            queue: 'image-generation.tokenhub',
            scheduledAt: now,
            input: payload,
            createdAt: now,
            updatedAt: now
          })
          .run()

        const controller = new AbortController()
        const ctx: JobContext<ImageGenerationJobPayload> = {
          jobId,
          input: payload,
          attempt: 0,
          parentId: null,
          signal: controller.signal,
          metadata: {},
          patchMetadata: vi.fn(async () => {}),
          reportProgress: vi.fn(),
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never
        }

        const finished = Promise.resolve().then(async () => {
          try {
            const output = await imageGenerationJobHandler.execute(ctx)
            return { status: 'completed' as const, output, error: null }
          } catch (error) {
            lastHandlerError = error
            return {
              status: 'failed' as const,
              output: null,
              error: {
                code: 'HANDLER_ERROR',
                message: error instanceof Error ? error.message : String(error),
                retryable: false
              }
            }
          }
        })

        return { id: jobId, snapshot: { id: jobId, status: 'running' }, finished }
      }),
      cancel: vi.fn(async () => ({ outcome: 'cancelled' as const }))
    }

    MockApplicationUtils.setService('FileManager', fileManager)
    MockApplicationUtils.setService('JobManager', jobManager)

    BaseService.resetInstances()
    aiService = new AiService()
  })

  afterEach(() => {
    providerRegistryService.clearCache()
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
  })

  it('resolves dotted custom hy-image-v3.5 from the real catalog, submits text2image, and persists the downloaded image', async () => {
    const result = await aiService.generateImage({
      uniqueModelId: 'tokenhub::hy-image-v3.5',
      prompt: 'a mountain lake',
      paramValues: { size: '1280x768', seed: 99 },
      cleanupPolicy: 'delete_when_unreferenced'
    })

    expect(capturedRequests).toHaveLength(1)
    expect(capturedRequests[0]).toEqual({
      method: 'POST',
      path: '/v1/wand/hunyuan-image/generation',
      authorization: 'Bearer th-loopback-key',
      body: {
        model: 'hy-image-v3.5',
        task_type: 'text2image',
        messages: [{ role: 'user', content: 'a mountain lake' }],
        size: '1280x768',
        seed: 99
      }
    })
    expect(assetRequests).toBe(1)
    expect(result.files).toHaveLength(1)
    const persisted = dbh.db.select().from(fileEntryTable).where(eq(fileEntryTable.id, result.files[0].id)).get()
    expect(persisted).toMatchObject({ id: result.files[0].id, origin: 'internal', ext: 'png', size: PNG_BYTES.length })
    expect(storedFiles.get(result.files[0].id)).toEqual({ base64: PNG_BASE64, mime: 'image/png' })
  })

  it('submits image2image with persisted reference inputs and persists the returned image', async () => {
    const result = await aiService.generateImage({
      uniqueModelId: 'tokenhub::hy-image-v3.5',
      prompt: 'oil painting style',
      inputImages: [`data:image/png;base64,${PNG_BASE64}`],
      paramValues: {},
      cleanupPolicy: 'delete_when_unreferenced'
    })

    expect(capturedRequests).toHaveLength(1)
    expect(capturedRequests[0]).toMatchObject({
      method: 'POST',
      path: '/v1/wand/hunyuan-image/generation',
      authorization: 'Bearer th-loopback-key',
      body: {
        model: 'hy-image-v3.5',
        task_type: 'image2image',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) } },
              { type: 'text', text: 'oil painting style' }
            ]
          }
        ]
      }
    })
    expect(assetRequests).toBe(1)
    expect(result.files).toHaveLength(1)
    expect(storedFiles.get(result.files[0].id)).toEqual({ base64: PNG_BASE64, mime: 'image/png' })
  })

  it('surfaces HTTP 200 business failures as PaintingGenerateError in the handler and rejects generateImage', async () => {
    submitResponder = () => ({
      status: 200,
      body: {
        status: 'failed',
        error: { message: 'safety blocked' },
        choices: []
      }
    })

    await expect(
      aiService.generateImage({
        uniqueModelId: 'tokenhub::hy-image-v3.5',
        prompt: 'blocked prompt',
        paramValues: {},
        cleanupPolicy: 'delete_when_unreferenced'
      })
    ).rejects.toThrow('safety blocked')

    expect(lastHandlerError).toBeInstanceOf(PaintingGenerateError)
    expect(lastHandlerError).toMatchObject({ code: 'REMOTE_ERROR', message: 'safety blocked' })
    expect(assetRequests).toBe(0)
  })
})
