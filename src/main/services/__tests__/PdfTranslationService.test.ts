import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { fileEntryTable } from '@data/db/schemas/file'
import { translateHistoryFileRefTable } from '@data/db/schemas/fileRelations'
import { translateHistoryTable } from '@data/db/schemas/translateHistory'
import { translateLanguageTable } from '@data/db/schemas/translateLanguage'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { TranslateLanguageSeeder } from '@data/db/seeding/seeders/translateLanguageSeeder'
import { fileEntryService } from '@data/services/FileEntryService'
import { BaseService } from '@main/core/lifecycle'
import { getShellEnv } from '@main/utils/shellEnv'
import { FileEntryIdSchema, type FileEntryId } from '@shared/data/types/file'
import { translateErrorCodes } from '@shared/ipc/errors/translate'
import { IpcChannel } from '@shared/IpcChannel'
import type { AbsoluteFilePath } from '@shared/types/file'

const mocks = vi.hoisted(() => ({
  getBinaryPath: vi.fn(),
  isInChina: vi.fn(),
  spawn: vi.fn()
}))

vi.mock('@main/utils/binaryResolver', () => ({ getBinaryPath: mocks.getBinaryPath }))
vi.mock('@main/services/RegionService', () => ({ regionService: { isInChina: mocks.isInChina } }))
vi.mock('@main/utils/processRunner', () => ({
  crossPlatformSpawn: mocks.spawn,
  killProcessTree: (child: { kill: () => void }) => child.kill()
}))
vi.mock('@main/utils/shellEnv', () => ({
  getShellEnv: vi.fn(() => Promise.resolve({ OPENAI_API_KEY: 'shell-secret', PATH: '/usr/bin' }))
}))
const TEST_ROOT = path.join(os.tmpdir(), 'cherry-pdf-translation-service-test')
const SOURCE_PATH = path.join(TEST_ROOT, 'source', 'research paper.pdf') as AbsoluteFilePath
const MANAGED_BINARY = path.join(TEST_ROOT, 'managed', 'babeldoc-stream')
const TRANSLATED_ENTRY_ID = FileEntryIdSchema.parse('019606a0-0000-7000-8000-000000000001')
const SOURCE_ENTRY_ID = FileEntryIdSchema.parse('019606a0-0000-7000-8000-000000000002')
/** Where `getPhysicalPath` puts an internal entry — `{userData}/Data/Files/{id}.{ext}` in production. */
const managedPath = (id: string) => path.join(TEST_ROOT, 'files', `${id}.pdf`)

const binaryManager = { getToolSnapshots: vi.fn() }
const apiGateway = {
  createScopedCredential: vi.fn()
}
const disposeCredential = vi.fn()
const fileManager = {
  createInternalEntry: vi.fn(),
  ensureExternalEntry: vi.fn(),
  getPhysicalPath: vi.fn(),
  permanentDelete: vi.fn(),
  rename: vi.fn()
}
const streamEvent = (event: Record<string, unknown>) =>
  `${JSON.stringify({ schema: 'babeldoc-stream/v2', ...event })}\n`
const finishEvent = () =>
  streamEvent({
    type: 'finish',
    result: {
      original_pdf_path: SOURCE_PATH,
      mono_pdf_path: null,
      dual_pdf_path: null,
      total_seconds: 1
    }
  })

const { PdfTranslationService } = await import('../PdfTranslationService')
const dataChangeBroadcast = vi.mocked(application.get('WindowManager').broadcast)
let service: InstanceType<typeof PdfTranslationService>

describe('PdfTranslationService', () => {
  const dbh = setupTestDatabase()

  function createManagedEntry(name: string) {
    const now = Date.now()
    dbh.db
      .insert(fileEntryTable)
      .values({
        id: TRANSLATED_ENTRY_ID,
        origin: 'internal',
        name,
        ext: 'pdf',
        size: 2048,
        cleanupPolicy: 'delete_when_unreferenced',
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoUpdate({ target: fileEntryTable.id, set: { name } })
      .run()
    return fileEntryService.getById(TRANSLATED_ENTRY_ID)
  }

  function ensureSourceEntry(externalPath: string) {
    const now = Date.now()
    const name = path.parse(externalPath).name
    dbh.db
      .insert(fileEntryTable)
      .values({
        id: SOURCE_ENTRY_ID,
        origin: 'external',
        name,
        ext: 'pdf',
        externalPath,
        cleanupPolicy: 'delete_when_unreferenced',
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoUpdate({ target: fileEntryTable.id, set: { name, externalPath } })
      .run()
    return fileEntryService.getById(SOURCE_ENTRY_ID)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    BaseService.resetInstances()
    service = new PdfTranslationService()
    MockApplicationUtils.resetServices()
    MockApplicationUtils.setService('BinaryManager', binaryManager)
    MockApplicationUtils.setService('ApiGatewayService', apiGateway)
    MockApplicationUtils.setService('FileManager', fileManager)
    vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
      let base = path.join(TEST_ROOT, key)
      if (key === 'feature.pdf_translation.temp') base = TEST_ROOT
      if (key === 'feature.pdf_translation.babeldoc') base = path.join(TEST_ROOT, 'runtime')
      if (key === 'feature.binary.data') base = path.join(TEST_ROOT, 'binary')
      if (key === 'feature.binary.data.isolated.rustup') base = path.join(TEST_ROOT, 'binary', 'rustup')
      if (key === 'feature.binary.data.isolated.cargo') base = path.join(TEST_ROOT, 'binary', 'cargo')
      return filename ? path.join(base, filename) : base
    })
    new TranslateLanguageSeeder().run(dbh.db)
    dbh.db.insert(userProviderTable).values({ providerId: 'openai', name: 'OpenAI', orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'openai::gpt-4.1',
        providerId: 'openai',
        modelId: 'gpt-4.1',
        name: 'GPT-4.1',
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0'
      })
      .run()
    fs.rmSync(TEST_ROOT, { force: true, recursive: true })
    fs.mkdirSync(path.dirname(SOURCE_PATH), { recursive: true })
    fs.writeFileSync(SOURCE_PATH, '%PDF-test')
    fs.mkdirSync(path.dirname(MANAGED_BINARY), { recursive: true })
    fs.writeFileSync(MANAGED_BINARY, '#!/bin/sh')
    fs.chmodSync(MANAGED_BINARY, 0o755)

    fileManager.createInternalEntry.mockImplementation(async ({ path: artifact }: { path: string }) =>
      createManagedEntry(path.parse(artifact).name)
    )
    fileManager.rename.mockImplementation(async (id: FileEntryId, name: string) => {
      dbh.db.update(fileEntryTable).set({ name }).where(eq(fileEntryTable.id, id)).run()
      return fileEntryService.getById(id)
    })
    fileManager.ensureExternalEntry.mockImplementation(async ({ externalPath }: { externalPath: string }) =>
      ensureSourceEntry(externalPath)
    )
    fileManager.getPhysicalPath.mockImplementation(managedPath)
    fileManager.permanentDelete.mockImplementation(async (id: FileEntryId) => fileEntryService.delete(id))
    mocks.getBinaryPath.mockResolvedValue(MANAGED_BINARY)
    mocks.isInChina.mockResolvedValue(false)
    binaryManager.getToolSnapshots.mockResolvedValue({
      'babeldoc-stream': {
        name: 'babeldoc-stream',
        availability: { source: 'mise', path: MANAGED_BINARY },
        application: { status: 'applied', version: '0.6.4.post4' }
      }
    })
    apiGateway.createScopedCredential.mockResolvedValue({
      baseUrl: 'http://127.0.0.1:23333',
      apiKey: 'cs-sk-test',
      dispose: disposeCredential
    })

    mocks.spawn.mockImplementation((_command: string, args: string[]) => {
      const child = new EventEmitter() as EventEmitter & {
        stderr: PassThrough
        stdout: PassThrough
        kill: ReturnType<typeof vi.fn>
      }
      child.stderr = new PassThrough()
      child.stdout = new PassThrough()
      child.kill = vi.fn()

      const outputDir = args[args.indexOf('--output') + 1]
      fs.mkdirSync(outputDir, { recursive: true })
      const targetLanguage = args[args.indexOf('--lang-out') + 1]
      fs.writeFileSync(path.join(outputDir, `research paper.no_watermark.${targetLanguage}.mono.pdf`), '%PDF-mono')
      queueMicrotask(() => {
        child.stdout.write(finishEvent())
        child.stdout.end()
        child.emit('close', 0, null)
      })
      return child
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    fs.rmSync(TEST_ROOT, { force: true, recursive: true })
  })

  it('uses the manually installed BabelDOC, routes the selected model through Cherry Gateway, and returns the translated PDF', async () => {
    const result = await service.translate({
      jobId: 'job-1',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    expect(binaryManager.getToolSnapshots).toHaveBeenCalledTimes(1)
    expect(apiGateway.createScopedCredential).toHaveBeenCalledWith({
      paths: ['/v1/chat/completions'],
      model: 'openai:gpt-4.1'
    })
    expect(mocks.spawn).toHaveBeenCalledWith(
      MANAGED_BINARY,
      expect.arrayContaining([
        SOURCE_PATH,
        '--files',
        '--openai',
        '--openai-model',
        'openai:gpt-4.1',
        '--openai-base-url',
        'http://127.0.0.1:23333/v1',
        '--lang-in',
        'en-US',
        '--lang-out',
        'zh-CN',
        '--progress-json',
        '--progress-json-version',
        '2'
      ]),
      expect.objectContaining({
        cwd: expect.stringContaining('job-1'),
        // POSIX runs BabelDOC as its own process-group leader so the whole tree can be reaped.
        detached: process.platform !== 'win32',
        env: expect.not.objectContaining({ OPENAI_API_KEY: 'shell-secret' })
      })
    )
    expect(mocks.spawn.mock.calls[0][2].env).toEqual(
      expect.objectContaining({ HOME: expect.stringContaining('runtime') })
    )
    expect(mocks.spawn.mock.calls[0][2].env).not.toHaveProperty('PYTHONPATH')
    const args = mocks.spawn.mock.calls[0][1] as string[]
    const configPath = args[args.indexOf('--config') + 1]
    expect(configPath).toContain('job-1')
    expect(args).not.toContain('cs-sk-test')
    expect(fs.existsSync(configPath)).toBe(false)
    expect(disposeCredential).toHaveBeenCalledOnce()
    expect(result).toEqual({
      fileName: 'research paper.zh-CN.pdf',
      outputPath: managedPath(TRANSLATED_ENTRY_ID)
    })
  })

  it('streams validated monotonic progress from the BabelDOC Stream protocol', async () => {
    mocks.spawn.mockImplementationOnce((_command: string, args: string[]) => {
      const child = new EventEmitter() as EventEmitter & {
        stderr: PassThrough
        stdout: PassThrough
        kill: ReturnType<typeof vi.fn>
      }
      child.stderr = new PassThrough()
      child.stdout = new PassThrough()
      child.kill = vi.fn()

      const outputDir = args[args.indexOf('--output') + 1]
      fs.writeFileSync(path.join(outputDir, 'research paper.no_watermark.zh-CN.mono.pdf'), '%PDF-mono')
      queueMicrotask(() => {
        child.stdout.write(
          streamEvent({ type: 'progress', stage: 'checking_assets', stage_progress: null, overall_progress: 0 })
        )
        child.stdout.write(
          streamEvent({ type: 'progress', stage: 'downloading_assets', stage_progress: 42.3, overall_progress: 2.1 })
        )
        child.stdout.write('not-json\n')
        child.stdout.write(
          `${JSON.stringify({
            schema: 'babeldoc-stream/v1',
            type: 'progress',
            stage: 'Translate Paragraphs',
            progress: 50
          })}\n`
        )
        child.stdout.write(
          streamEvent({ type: 'progress', stage: 'translating', stage_progress: 55.4, overall_progress: 58.2 })
        )
        child.stdout.write(
          streamEvent({ type: 'progress', stage: 'parsing', stage_progress: 90, overall_progress: 40 })
        )
        child.stdout.write(finishEvent())
        child.stdout.end()
        child.emit('close', 0, null)
      })
      return child
    })
    const onStage = vi.fn()
    const onProgress = vi.fn()

    await service.translate(
      {
        jobId: 'job-progress',
        modelId: 'openai::gpt-4.1',
        sourcePath: SOURCE_PATH,
        sourceLangCode: 'en-us',
        targetLangCode: 'zh-cn'
      },
      onStage,
      onProgress
    )

    expect(onStage.mock.calls.map(([stage]) => stage)).toEqual(['preparing', 'translating'])
    expect(onProgress.mock.calls.map(([progress]) => progress)).toEqual([
      { stage: 'checking_assets', stageProgress: null, overallProgress: 0 },
      { stage: 'downloading_assets', stageProgress: 42.3, overallProgress: 2.1 },
      { stage: 'translating', stageProgress: 55.4, overallProgress: 58.2 },
      { stage: 'rendering', stageProgress: 100, overallProgress: 100 }
    ])
  })

  it('uses BabelDOC language aliases for simplified and traditional Chinese', async () => {
    dbh.db
      .insert(translateLanguageTable)
      .values([
        { langCode: 'zh-hans', value: 'Chinese (Simplified)', emoji: '🇨🇳' },
        { langCode: 'zh-hant', value: 'Chinese (Traditional)', emoji: '🇭🇰' }
      ])
      .run()
    const result = await service.translate({
      jobId: 'job-language-aliases',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'zh-hans',
      targetLangCode: 'zh-hant'
    })

    const args = mocks.spawn.mock.calls[0][1] as string[]
    expect(args).toEqual(expect.arrayContaining(['--lang-in', 'zh-CN', '--lang-out', 'zh-TW']))
    expect(result.fileName).toBe('research paper.zh-TW.pdf')
    expect(dbh.db.select().from(translateHistoryTable).all()).toMatchObject([
      { sourceLanguage: 'zh-hans', targetLanguage: 'zh-hant' }
    ])
  })

  it('records the translation in history and hands both PDFs to FileManager', async () => {
    await service.translate({
      jobId: 'job-history',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    // The artifact is copied in and kept alive only by the history ref…
    expect(fileManager.createInternalEntry).toHaveBeenCalledWith({
      source: 'path',
      path: path.join(TEST_ROOT, 'job-history', 'research paper.no_watermark.zh-CN.mono.pdf'),
      cleanupPolicy: 'delete_when_unreferenced'
    })
    expect(fileManager.rename).toHaveBeenCalledWith(TRANSLATED_ENTRY_ID, 'research paper.zh-CN')
    // …while the user's original is only referenced, never copied.
    expect(fileManager.ensureExternalEntry).toHaveBeenCalledWith({
      externalPath: SOURCE_PATH,
      cleanupPolicy: 'delete_when_unreferenced'
    })
    const histories = dbh.db.select().from(translateHistoryTable).all()
    expect(histories).toHaveLength(1)
    expect(histories[0]).toMatchObject({
      kind: 'file',
      sourceText: 'research paper.pdf',
      targetText: 'research paper.zh-CN.pdf',
      sourceLanguage: 'en-us',
      targetLanguage: 'zh-cn'
    })
    expect(dbh.db.select().from(translateHistoryFileRefTable).all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceId: histories[0].id, fileEntryId: TRANSLATED_ENTRY_ID, role: 'target' }),
        expect.objectContaining({ sourceId: histories[0].id, fileEntryId: SOURCE_ENTRY_ID, role: 'source' })
      ])
    )
    expect(dataChangeBroadcast).toHaveBeenCalledWith(IpcChannel.DataApi_DataChanged, [
      { endpoint: '/translate/histories', kind: 'membership', entityIds: [histories[0].id] }
    ])
    expect(fileManager.permanentDelete).not.toHaveBeenCalled()
    // The temp dir is gone even though the run succeeded — its content now lives in FileManager.
    expect(fs.existsSync(path.join(TEST_ROOT, 'job-history'))).toBe(false)
  })

  it('records an auto-detected source language as null', async () => {
    await service.translate({
      jobId: 'job-auto-lang',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'auto',
      targetLangCode: 'zh-cn'
    })

    expect(dbh.db.select().from(translateHistoryTable).get()).toMatchObject({ sourceLanguage: null })
  })

  it('keeps the translation when the source PDF cannot be referenced', async () => {
    fileManager.ensureExternalEntry.mockRejectedValueOnce(new Error('case-collision'))

    const result = await service.translate({
      jobId: 'job-source-unreferenceable',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    expect(result.fileName).toBe('research paper.zh-CN.pdf')
    expect(dbh.db.select().from(translateHistoryTable).all()).toHaveLength(1)
    expect(dbh.db.select().from(translateHistoryFileRefTable).all()).toEqual([
      expect.objectContaining({ fileEntryId: TRANSLATED_ENTRY_ID, role: 'target' })
    ])
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'Failed to reference the source PDF; recording the translation without it',
      expect.objectContaining({ jobId: 'job-source-unreferenceable', sourcePath: SOURCE_PATH })
    )
  })

  it('cancels before writing history when source registration is still pending', async () => {
    let resolveSourceEntry!: (entry: { id: string; name: string; ext: string }) => void
    fileManager.ensureExternalEntry.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSourceEntry = resolve
        })
    )

    const translation = service.translate({
      jobId: 'job-cancel-persistence',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })
    await vi.waitFor(() => expect(fileManager.ensureExternalEntry).toHaveBeenCalledTimes(1))

    service.cancel('job-cancel-persistence')
    resolveSourceEntry({ id: SOURCE_ENTRY_ID, name: 'research paper', ext: 'pdf' })

    await expect(translation).rejects.toThrow('PDF translation cancelled')
    expect(dbh.db.select().from(translateHistoryTable).all()).toEqual([])
    expect(fileManager.permanentDelete).toHaveBeenCalledWith(TRANSLATED_ENTRY_ID)
    expect(mockMainLoggerService.error).not.toHaveBeenCalledWith(
      'Failed to persist translated PDF result',
      expect.anything(),
      expect.anything()
    )
  })

  it('deletes the translated entry when the history write fails', async () => {
    fileManager.ensureExternalEntry.mockImplementationOnce(async ({ externalPath }: { externalPath: string }) => {
      const source = ensureSourceEntry(externalPath)
      fileEntryService.delete(source.id)
      return source
    })

    const translation = service.translate({
      jobId: 'job-history-failure',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    await expect(translation).rejects.toMatchObject({
      code: translateErrorCodes.PDF_RESULT_PERSIST_FAILED,
      message: 'The PDF was translated, but its result could not be saved'
    })
    // Without the compensating delete the entry would sit in the file manager as an
    // unexplained PDF until the cleanup grace window elapsed.
    expect(fileManager.permanentDelete).toHaveBeenCalledWith(TRANSLATED_ENTRY_ID)
    expect(dataChangeBroadcast).not.toHaveBeenCalled()
    expect(dbh.db.select().from(translateHistoryTable).all()).toEqual([])
    expect(dbh.db.select().from(translateHistoryFileRefTable).all()).toEqual([])
    expect(dbh.db.select().from(fileEntryTable).where(eq(fileEntryTable.id, TRANSLATED_ENTRY_ID)).get()).toBeUndefined()
    expect(fs.existsSync(SOURCE_PATH)).toBe(true)
  })

  it('reports a persistence failure when the translated entry cannot be created', async () => {
    fileManager.createInternalEntry.mockRejectedValueOnce(new Error('copy failed'))

    const translation = service.translate({
      jobId: 'job-entry-failure',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    await expect(translation).rejects.toMatchObject({
      code: translateErrorCodes.PDF_RESULT_PERSIST_FAILED,
      message: 'The PDF was translated, but its result could not be saved'
    })
    expect(fileManager.permanentDelete).not.toHaveBeenCalled()
    expect(dbh.db.select().from(translateHistoryTable).all()).toEqual([])
  })

  it('keeps the BabelDOC-derived name when the display name is too long', async () => {
    const stem = 'a'.repeat(250)
    const sourcePath = path.join(TEST_ROOT, 'source', `${stem}.pdf`) as AbsoluteFilePath
    fs.writeFileSync(sourcePath, '%PDF-test')
    vi.spyOn(fs.promises, 'access').mockResolvedValue(undefined)
    fileManager.createInternalEntry.mockImplementationOnce(async () =>
      createManagedEntry('research.no_watermark.zh-CN.mono')
    )
    mocks.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter() as EventEmitter & {
        stderr: PassThrough
        stdout: PassThrough
        kill: ReturnType<typeof vi.fn>
      }
      child.stderr = new PassThrough()
      child.stdout = new PassThrough()
      child.kill = vi.fn()
      queueMicrotask(() => {
        child.stdout.write(finishEvent())
        child.stdout.end()
        child.emit('close', 0, null)
      })
      return child
    })

    const result = await service.translate({
      jobId: 'job-unsafe-display-name',
      modelId: 'openai::gpt-4.1',
      sourcePath,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    expect(result.fileName).toContain('.no_watermark.zh-CN.mono.pdf')
    expect(fileManager.rename).not.toHaveBeenCalled()
    expect(fileManager.permanentDelete).not.toHaveBeenCalled()
  })

  it('keeps the BabelDOC-derived name when applying the display name fails', async () => {
    fileManager.rename.mockRejectedValueOnce(new Error('rename failed'))

    const result = await service.translate({
      jobId: 'job-display-name-failed',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    expect(result.fileName).toBe('research paper.no_watermark.zh-CN.mono.pdf')
    expect(fileManager.permanentDelete).not.toHaveBeenCalled()
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'Failed to apply the translated PDF display name; keeping the BabelDOC-derived name',
      expect.objectContaining({
        entryId: TRANSLATED_ENTRY_ID,
        error: 'Error: rename failed',
        jobId: 'job-display-name-failed'
      })
    )
  })

  it.each([
    ['missing', {}],
    [
      'not applied',
      {
        'babeldoc-stream': {
          name: 'babeldoc-stream',
          availability: { source: 'none' },
          application: { status: 'absent' }
        }
      }
    ]
  ])('requires BabelDOC to be installed manually when it is %s', async (_case, snapshots) => {
    binaryManager.getToolSnapshots.mockResolvedValueOnce(snapshots)

    const translation = service.translate({
      jobId: 'job-reconcile-failed',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    await expect(translation).rejects.toMatchObject({
      code: translateErrorCodes.PDF_DEPENDENCY_NOT_INSTALLED
    })

    expect(mocks.getBinaryPath).not.toHaveBeenCalled()
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  it('requires an update when the installed BabelDOC cannot provide v2 progress', async () => {
    binaryManager.getToolSnapshots.mockResolvedValueOnce({
      'babeldoc-stream': {
        name: 'babeldoc-stream',
        availability: { source: 'mise', path: MANAGED_BINARY },
        application: { status: 'applied', version: '0.6.4.post1' }
      }
    })

    const translation = service.translate({
      jobId: 'job-outdated',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    await expect(translation).rejects.toMatchObject({ code: translateErrorCodes.PDF_DEPENDENCY_OUTDATED })
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  it('requires OCR when BabelDOC detects a scanned PDF', async () => {
    mocks.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter() as EventEmitter & {
        stderr: PassThrough
        stdout: PassThrough
        kill: ReturnType<typeof vi.fn>
      }
      child.stderr = new PassThrough()
      child.stdout = new PassThrough()
      child.kill = vi.fn()
      queueMicrotask(() => {
        child.stdout.write(streamEvent({ type: 'error', name: 'ScannedPDFError', message: 'Scanned PDF detected.' }))
        child.stdout.end()
        child.emit('close', 1, null)
      })
      return child
    })

    const translation = service.translate({
      jobId: 'job-scanned-pdf',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    await expect(translation).rejects.toMatchObject({ code: translateErrorCodes.PDF_OCR_REQUIRED })
    expect(fs.existsSync(path.join(TEST_ROOT, 'job-scanned-pdf'))).toBe(false)
  })

  it('terminates the sidecar and cleans partial output when the job is cancelled', async () => {
    let child: (EventEmitter & { stderr: PassThrough; stdout: PassThrough; kill: ReturnType<typeof vi.fn> }) | undefined
    mocks.spawn.mockImplementationOnce(() => {
      child = new EventEmitter() as typeof child & EventEmitter
      child.stderr = new PassThrough()
      child.stdout = new PassThrough()
      child.kill = vi.fn()
      return child
    })
    const pending = service.translate({
      jobId: 'job-cancel',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    await vi.waitFor(() => expect(child).toBeDefined())
    service.cancel('job-cancel')
    child!.emit('close', null, 'SIGTERM')

    await expect(pending).rejects.toThrow('PDF translation cancelled')
    expect(child!.kill).toHaveBeenCalledTimes(1)
    expect(disposeCredential).toHaveBeenCalledOnce()
    expect(fs.existsSync(path.join(TEST_ROOT, 'job-cancel'))).toBe(false)
    // Cancellation is expected — it must not be logged as a failure.
    expect(mockMainLoggerService.error).not.toHaveBeenCalledWith(
      'PDF translation failed',
      expect.anything(),
      expect.anything()
    )
  })

  it('kills the sidecar when cancel lands in the window between the last check and spawn', async () => {
    type TestChild = EventEmitter & { stderr: PassThrough; stdout: PassThrough; kill: ReturnType<typeof vi.fn> }
    let child: TestChild | undefined
    mocks.spawn.mockImplementationOnce(() => {
      child = new EventEmitter() as TestChild
      child.stderr = new PassThrough()
      child.stdout = new PassThrough()
      // Killing the child mimics the OS reaping the process we just spawned.
      child.kill = vi.fn(() => queueMicrotask(() => child!.emit('close', null, 'SIGTERM')))
      // A cancel that raced in after the last throwIfCancelled but before job.child was assigned:
      // cancel() sees a null child and kills nothing, so only the post-spawn re-check can stop it.
      service.cancel('job-cancel-race')
      return child
    })

    const pending = service.translate({
      jobId: 'job-cancel-race',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    await expect(pending).rejects.toThrow('PDF translation cancelled')
    expect(child!.kill).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(path.join(TEST_ROOT, 'job-cancel-race'))).toBe(false)
  })

  it('waits for active translation cleanup before stopping', async () => {
    type TestChild = EventEmitter & { stderr: PassThrough; stdout: PassThrough; kill: ReturnType<typeof vi.fn> }
    let child: TestChild | undefined
    mocks.spawn.mockImplementationOnce(() => {
      child = new EventEmitter() as TestChild
      child.stderr = new PassThrough()
      child.stdout = new PassThrough()
      child.kill = vi.fn()
      return child
    })
    class TestPdfTranslationService extends PdfTranslationService {
      public stopForTest() {
        return this.onStop()
      }
    }
    const service = new TestPdfTranslationService()
    const translation = service.translate({
      jobId: 'job-stop',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    await vi.waitFor(() => expect(child).toBeDefined())
    let stopped = false
    const stopping = service.stopForTest().then(() => {
      stopped = true
    })
    await Promise.resolve()

    expect(child!.kill).toHaveBeenCalledTimes(1)
    expect(stopped).toBe(false)

    child!.emit('close', null, 'SIGTERM')
    await Promise.all([stopping, expect(translation).rejects.toThrow('PDF translation cancelled')])

    expect(fs.existsSync(path.join(TEST_ROOT, 'job-stop'))).toBe(false)
  })

  it('takes and releases exactly one gateway lease per concurrent job', async () => {
    type TestChild = EventEmitter & { stderr: PassThrough; stdout: PassThrough; kill: ReturnType<typeof vi.fn> }
    const children = new Map<string, TestChild>()
    mocks.spawn.mockImplementation((_command: string, args: string[]) => {
      const child = new EventEmitter() as TestChild
      child.stderr = new PassThrough()
      child.stdout = new PassThrough()
      child.kill = vi.fn()
      const outputDir = args[args.indexOf('--output') + 1]
      fs.mkdirSync(outputDir, { recursive: true })
      fs.writeFileSync(path.join(outputDir, 'research paper.no_watermark.zh-CN.mono.pdf'), '%PDF-mono')
      children.set(path.basename(outputDir), child)
      return child
    })
    const translate = (jobId: string) =>
      service.translate({
        jobId,
        modelId: 'openai::gpt-4.1',
        sourcePath: SOURCE_PATH,
        sourceLangCode: 'en-us',
        targetLangCode: 'zh-cn'
      })

    const first = translate('job-first')
    const second = translate('job-second')
    await vi.waitFor(() => expect(children.size).toBe(2))

    children.get('job-first')!.stdout.write(finishEvent())
    children.get('job-first')!.emit('close', 0, null)
    await first

    children.get('job-second')!.stdout.write(finishEvent())
    children.get('job-second')!.emit('close', 0, null)
    await second
  })

  it('logs the failure and surfaces the stderr tail when the sidecar exits non-zero', async () => {
    mocks.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter() as EventEmitter & {
        stderr: PassThrough
        stdout: PassThrough
        kill: ReturnType<typeof vi.fn>
      }
      child.stderr = new PassThrough()
      child.stdout = new PassThrough()
      child.kill = vi.fn()
      queueMicrotask(() => {
        child.stderr.write('babeldoc: fatal: model download failed\n')
        child.stderr.end()
        child.emit('close', 1, null)
      })
      return child
    })

    const translation = service.translate({
      jobId: 'job-nonzero-exit',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    await expect(translation).rejects.toThrow('babeldoc: fatal: model download failed')
    expect(mockMainLoggerService.error).toHaveBeenCalledWith(
      'PDF translation failed',
      expect.any(Error),
      expect.objectContaining({ jobId: 'job-nonzero-exit' })
    )
    expect(fs.existsSync(path.join(TEST_ROOT, 'job-nonzero-exit'))).toBe(false)
  })

  it('rejects an exit-zero sidecar that omits the terminal finish event', async () => {
    mocks.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter() as EventEmitter & {
        stderr: PassThrough
        stdout: PassThrough
        kill: ReturnType<typeof vi.fn>
      }
      child.stderr = new PassThrough()
      child.stdout = new PassThrough()
      child.kill = vi.fn()
      queueMicrotask(() => child.emit('close', 0, null))
      return child
    })

    const translation = service.translate({
      jobId: 'job-missing-finish',
      modelId: 'openai::gpt-4.1',
      sourcePath: SOURCE_PATH,
      sourceLangCode: 'en-us',
      targetLangCode: 'zh-cn'
    })

    await expect(translation).rejects.toThrow('without a finish event')
    expect(fs.existsSync(path.join(TEST_ROOT, 'job-missing-finish'))).toBe(false)
  })

  it('sweeps stale temp output directories on init', async () => {
    const staleDir = path.join(TEST_ROOT, 'job-stale')
    fs.mkdirSync(staleDir, { recursive: true })
    fs.writeFileSync(path.join(staleDir, 'leftover.pdf'), '%PDF-old')
    class TestPdfTranslationService extends PdfTranslationService {
      public initForTest() {
        return this.onInit()
      }
    }
    const service = new TestPdfTranslationService()

    await service.initForTest()

    expect(fs.existsSync(staleDir)).toBe(false)
  })

  describe('sidecar proxy environment', () => {
    const PROXY_KEYS = ['ALL_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']

    beforeEach(() => {
      // The sidecar reads proxy settings off `process.env`, so a proxy configured on the
      // machine running the suite would otherwise leak into these assertions.
      for (const key of PROXY_KEYS) {
        vi.stubEnv(key, '')
        vi.stubEnv(key.toLowerCase(), '')
      }
    })

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    const spawnedEnv = async (): Promise<Record<string, string>> => {
      await service.translate({
        jobId: 'job-proxy',
        modelId: 'openai::gpt-4.1',
        sourcePath: SOURCE_PATH,
        sourceLangCode: 'en-us',
        targetLangCode: 'zh-cn'
      })
      return mocks.spawn.mock.calls[0][2].env
    }

    it("inherits Cherry's proxy decision and exempts the loopback gateway from it", async () => {
      vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:7890')
      vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:7890')
      vi.stubEnv('NO_PROXY', 'localhost,*.local')

      const env = await spawnedEnv()

      expect(env.HTTP_PROXY).toBe('http://127.0.0.1:7890')
      expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
      expect(env.NO_PROXY.split(',')).toEqual(['localhost', '*.local', '127.0.0.1'])
      expect(env.no_proxy).toBe(env.NO_PROXY)
    })

    it('exempts the gateway even when no proxy is configured', async () => {
      // Windows Python resolves proxies from the WinINET registry when the env carries none,
      // which sends the loopback gateway call through the system proxy and 502s every paragraph.
      const env = await spawnedEnv()

      expect(env.NO_PROXY).toBe('127.0.0.1')
    })

    it('strips the brackets an IPv6 gateway host carries', async () => {
      apiGateway.createScopedCredential.mockResolvedValue({
        baseUrl: 'http://[::1]:23333',
        apiKey: 'cs-sk-test',
        dispose: disposeCredential
      })

      const env = await spawnedEnv()

      expect(env.NO_PROXY).toBe('::1')
    })

    it.each([
      ['NO_PROXY', '127.0.0.1', '127.0.0.1'],
      ['no_proxy', '127.0.0.1', '127.0.0.1'],
      ['shell', '127.0.0.1', '127.0.0.1'],
      ['NO_PROXY', '[::1]', '::1'],
      ['no_proxy', '[::1]', '::1'],
      ['shell', '[::1]', '::1']
    ])('normalizes exact IPv6 bypass entries from %s for gateway %s', async (source, gatewayHost, gatewayBypass) => {
      const bypass = 'localhost,127.0.0.1,::1,[::1],[2001:db8::1],2001:db8::1,example.com,.internal,*.local,127.*'
      const proxyUrl = 'http://127.0.0.1:7890'
      vi.stubEnv('HTTP_PROXY', proxyUrl)
      vi.stubEnv('HTTPS_PROXY', proxyUrl)
      vi.stubEnv('ALL_PROXY', proxyUrl)
      if (source === 'shell') {
        const { getShellEnv } = await import('@main/utils/shellEnv')
        vi.mocked(getShellEnv).mockResolvedValueOnce({ PATH: '/usr/bin', no_proxy: bypass })
      } else {
        vi.stubEnv(source, bypass)
      }
      apiGateway.createScopedCredential.mockResolvedValue({
        baseUrl: `http://${gatewayHost}:23333`,
        apiKey: 'cs-sk-test',
        dispose: disposeCredential
      })

      const env = await spawnedEnv()

      expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1,2001:db8::1,example.com,.internal,*.local,127.*')
      expect(env.no_proxy).toBe(env.NO_PROXY)
      expect(env.NO_PROXY.split(',')).toContain(gatewayBypass)
      expect(env.HTTP_PROXY).toBe(proxyUrl)
      expect(env.HTTPS_PROXY).toBe(proxyUrl)
      expect(env.ALL_PROXY).toBe(proxyUrl)
      if (source !== 'shell') expect(process.env[source]).toBe(bypass)
    })

    it('preserves bypass rules that are not exact IPv6 addresses', async () => {
      vi.stubEnv('NO_PROXY', '[::1]:8080,http://[::1],*.example.com,example.com:8080,[example.com],localhost,localhost')

      const env = await spawnedEnv()

      expect(env.NO_PROXY).toBe(
        '[::1]:8080,http://[::1],*.example.com,example.com:8080,[example.com],localhost,localhost,127.0.0.1'
      )
    })

    it('leaves a bypass list that already covers the gateway untouched', async () => {
      vi.stubEnv('NO_PROXY', '127.0.0.1,localhost')

      const env = await spawnedEnv()

      expect(env.NO_PROXY).toBe('127.0.0.1,localhost')
    })
  })

  describe('sidecar CA bundle environment', () => {
    const spawnedEnv = async (): Promise<Record<string, string>> => {
      await service.translate({
        jobId: 'job-ca-bundle',
        modelId: 'openai::gpt-4.1',
        sourcePath: SOURCE_PATH,
        sourceLangCode: 'en-us',
        targetLangCode: 'zh-cn'
      })
      return mocks.spawn.mock.calls[0][2].env
    }

    it('uses SSL_CERT_FILE for Requests asset downloads', async () => {
      vi.mocked(getShellEnv).mockResolvedValueOnce({ SSL_CERT_FILE: '/etc/ssl/corp/ca-bundle.pem' })

      const env = await spawnedEnv()

      expect(env.REQUESTS_CA_BUNDLE).toBe('/etc/ssl/corp/ca-bundle.pem')
      expect(env.CURL_CA_BUNDLE).toBe('/etc/ssl/corp/ca-bundle.pem')
    })

    it('does not shadow an explicit curl bundle with the SSL_CERT_FILE bundle', async () => {
      vi.mocked(getShellEnv).mockResolvedValueOnce({ SSL_CERT_FILE: '/a.pem', CURL_CA_BUNDLE: '/b.pem' })

      const env = await spawnedEnv()

      expect(env.CURL_CA_BUNDLE).toBe('/b.pem')
      expect(env).not.toHaveProperty('REQUESTS_CA_BUNDLE')
    })

    it('preserves an explicit Requests bundle without deriving a curl bundle', async () => {
      vi.mocked(getShellEnv).mockResolvedValueOnce({ SSL_CERT_FILE: '/a.pem', REQUESTS_CA_BUNDLE: '/b.pem' })

      const env = await spawnedEnv()

      expect(env.REQUESTS_CA_BUNDLE).toBe('/b.pem')
      expect(env).not.toHaveProperty('CURL_CA_BUNDLE')
    })

    it('forwards an explicit Requests bundle without SSL_CERT_FILE', async () => {
      vi.mocked(getShellEnv).mockResolvedValueOnce({ REQUESTS_CA_BUNDLE: '/b.pem' })

      const env = await spawnedEnv()

      expect(env.REQUESTS_CA_BUNDLE).toBe('/b.pem')
      expect(env).not.toHaveProperty('CURL_CA_BUNDLE')
    })

    it('leaves the CA bundle environment unset when the shell has no CA variables', async () => {
      vi.mocked(getShellEnv).mockResolvedValueOnce({ PATH: '/usr/bin' })

      const env = await spawnedEnv()

      expect(env).not.toHaveProperty('REQUESTS_CA_BUNDLE')
      expect(env).not.toHaveProperty('CURL_CA_BUNDLE')
    })

    it('recognizes SSL_CERT_FILE with Windows casing', async () => {
      vi.mocked(getShellEnv).mockResolvedValueOnce({ ssl_cert_file: '/ca.pem' })

      const env = await spawnedEnv()

      expect(env.REQUESTS_CA_BUNDLE).toBe('/ca.pem')
      expect(env.CURL_CA_BUNDLE).toBe('/ca.pem')
    })
  })
})
