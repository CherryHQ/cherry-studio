import type * as FsPromises from 'node:fs/promises'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { JSONParseError } from 'ai'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { ipcMain } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import winston from 'winston'

import { application } from '@application'
import { fileEntryService } from '@data/services/FileEntryService'
import { PersistenceListener, TerminalPersistenceError } from '@main/ai/streamManager/listeners/PersistenceListener'
import { BaseService, ErrorHandling, Injectable, LifecycleManager, Phase, ServiceContainer } from '@main/core/lifecycle'
import { logFailure } from '@main/core/logger/logFailure'
import { ApiServer } from '@main/data/api/core/ApiServer'
import { messageTable } from '@main/data/db/schemas/message'
import { classifyDatabaseFailure } from '@main/data/failureFacts'
import { fileHandlers } from '@main/ipc/handlers/file'
import { IpcApiService } from '@main/ipc/IpcApiService'
import { IpcRouter } from '@main/ipc/IpcRouter'
import { FileEditService, FileManager } from '@main/services/file'
import * as fileUtils from '@main/utils/file'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { FileHandle } from '@shared/data/types/file'
import { fileErrorCodes } from '@shared/ipc/errors/file'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { IpcChannel } from '@shared/IpcChannel'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'
import { markReportingHandled } from '@shared/utils/errorReporting'
import { sanitizeSentryEvent } from '@shared/utils/sentry'

const { captureExceptionMock, captureEventMock, preferences, tmpLogsDir } = vi.hoisted(() => {
  const { mkdtempSync } = require('node:fs')
  const { tmpdir } = require('node:os')
  const { join } = require('node:path')
  const preferences: Record<string, unknown> = {}
  return {
    captureExceptionMock: vi.fn(),
    captureEventMock: vi.fn(),
    preferences,
    tmpLogsDir: mkdtempSync(join(tmpdir(), 'sentry-log-test-')) as string
  }
})

vi.unmock('@logger')
vi.unmock('winston')
vi.unmock('winston-daily-rotate-file')
vi.mock('@main/core/paths/constants', () => ({ LOGS_DIR: tmpLogsDir }))
vi.mock('@main/ipc/handlers/ipcHandlers', async () => {
  const { agentHandlers } = await import('@main/ipc/handlers/agent')
  return {
    ipcHandlers: {
      'agent.memory.read': agentHandlers['agent.memory.read'],
      'agent.memory.write': agentHandlers['agent.memory.write']
    }
  }
})
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return { ...actual, access: vi.fn(actual.access), writeFile: vi.fn(actual.writeFile) }
})
vi.mock('@sentry/electron/main', () => ({
  captureException: captureExceptionMock,
  captureEvent: captureEventMock,
  addIntegration: vi.fn(),
  sentryMinidumpIntegration: () => ({ name: 'SentryMinidump' })
}))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    PreferenceService: {
      isReady: true,
      get: (key: string) => preferences[key],
      subscribeChange: () => () => {}
    }
  })
})

import { loggerService } from '@logger'

import { AnalyticsService } from '../../AnalyticsService'
import { ErrorReportingService } from '../ErrorReportingService'

// LoggerService registers this handler when @logger is imported; clearMocks wipes that call before each test.
const logToMainHandler = vi
  .mocked(ipcMain.handle)
  .mock.calls.find(([channel]) => channel === IpcChannel.App_LogToMain)![1]

let service: ErrorReportingService
const reportableFailure = {
  failure: { source: 'application', kind: 'defect', reason: 'execution_failed', outcome: 'failed' }
} as const
const drainLogs = () => new Promise((resolve) => setImmediate(resolve))
const sentryRequire = createRequire(createRequire(import.meta.url).resolve('@sentry/electron/main'))
const { defaultStackParser } = sentryRequire('@sentry/node')
const { exceptionFromError } = sentryRequire('@sentry/core')

function setConsent(granted: boolean) {
  preferences['app.privacy.data_collection.enabled'] = granted
  preferences['app.privacy.policy_version'] = granted ? LATEST_PRIVACY_POLICY_VERSION : ''
}

beforeEach(async () => {
  BaseService.resetInstances()
  captureExceptionMock.mockReset()
  captureEventMock.mockReset()
  vi.stubEnv('DEV', false)
  setConsent(false)
  loggerService.getBaseLogger().clear()
  loggerService.getBaseLogger().add(new winston.transports.Console({ silent: true }))
  service = new ErrorReportingService()
  await service._doInit()
})

afterEach(async () => {
  await service._doDestroy()
  vi.unstubAllEnvs()
})

describe('Sentry log reporting', () => {
  it.each([
    { kind: 'conflict', message: 'AGENT_MEMORY_CONFLICT', reports: 0 },
    { kind: 'read-only', message: 'AGENT_MEMORY_READ_ONLY', reports: 0 },
    { kind: 'draft-too-large', message: 'AGENT_MEMORY_TOO_LARGE', reports: 0 },
    { kind: 'stored-too-large', message: 'AGENT_MEMORY_TOO_LARGE', reports: 0 },
    { kind: 'io-fault', message: 'Agent memory fixture write failed', reports: 1 },
    { kind: 'application-fault', message: 'Agent memory fixture write failed', reports: 1 }
  ])('preserves memory contents and reporting policy for $kind writes', async ({ kind, message, reports }) => {
    setConsent(true)
    const root = await mkdtemp(path.join(tmpdir(), 'agent-memory-reporting-'))
    const agentId = 'reporting-agent'
    const directory = path.join(root, agentId)
    const memoryDirectory = path.join(directory, 'memory')
    await mkdir(memoryDirectory, { recursive: true })
    await writeFile(path.join(directory, 'SOUL.md'), '# Soul\n')
    await writeFile(path.join(directory, 'USER.md'), '# User\n')
    const key = kind === 'read-only' ? 'journal' : 'fact'
    const target = path.join(memoryDirectory, key === 'journal' ? 'JOURNAL.jsonl' : 'FACT.md')
    let expectedContent = kind === 'stored-too-large' ? 'x'.repeat(1024 * 1024 + 1) : '# Stored memory\n'
    await writeFile(target, expectedContent)
    const appRoot = vi.spyOn(application, 'getPath').mockReturnValue(root)
    const ipc = new IpcApiService()
    try {
      await ipc._doInit()
      const request = vi
        .mocked(ipcMain.handle)
        .mock.calls.find(([channel]) => channel === IpcChannel.IpcApi_Request)![1]
      const event = {
        sender: { getType: () => 'window' },
        senderFrame: { url: pathToFileURL(path.join(root, 'index.html')).href, parent: null }
      } as Electron.IpcMainInvokeEvent
      const snapshot = await request(event, 'agent.memory.read', { agentId })
      expect(snapshot.ok).toBe(true)
      const version = snapshot.data.files.find((file: { key: string }) => file.key === key).version
      if (kind === 'conflict') {
        expectedContent = '# Changed by another editor\n'
        await writeFile(target, expectedContent)
      } else if (kind === 'io-fault' || kind === 'application-fault') {
        const error = kind === 'io-fault' ? Object.assign(new Error(message), { code: 'EIO' }) : new TypeError(message)
        vi.mocked(writeFile).mockRejectedValueOnce(error)
      }

      const result = await request(event, 'agent.memory.write', {
        agentId,
        key,
        content: kind === 'draft-too-large' ? '中'.repeat(400_000) : '# My edit\n',
        expectedVersion: version
      })
      await drainLogs()
      expect(result).toEqual({ ok: false, error: { code: 'INTERNAL', message, reportingHandled: true } })
      expect(await readFile(target, 'utf8')).toBe(expectedContent)
      expect(captureExceptionMock.mock.calls).toHaveLength(reports)
      expect(captureEventMock.mock.calls).toHaveLength(0)
      if (reports) {
        const [, context] = captureExceptionMock.mock.calls[0]
        expect(context.tags).toMatchObject({ operation: 'agent.memory.write', 'failure.kind': 'unknown' })
      }
    } finally {
      await ipc._doDestroy()
      appRoot.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(['AbortError', 'ERR_CANCELED'])('keeps %s IPC cancellations local', async (kind) => {
    setConsent(true)
    const error = Object.assign(new Error('cancelled'), kind === 'AbortError' ? { name: kind } : { code: kind })
    const appRoot = vi.spyOn(application, 'getPath').mockReturnValue(tmpLogsDir)
    const dispatch = vi.spyOn(IpcRouter.prototype, 'dispatch').mockRejectedValue(error)
    const ipc = new IpcApiService()
    try {
      await ipc._doInit()
      const request = vi
        .mocked(ipcMain.handle)
        .mock.calls.find(([channel]) => channel === IpcChannel.IpcApi_Request)![1]
      const event = {
        sender: { getType: () => 'window' },
        senderFrame: { url: pathToFileURL(path.join(tmpLogsDir, 'index.html')).href, parent: null }
      } as Electron.IpcMainInvokeEvent
      await expect(request(event, 'file.get_metadata', {})).resolves.toEqual({
        ok: false,
        error: { code: 'INTERNAL', message: 'cancelled', reportingHandled: true }
      })
      await drainLogs()
      expect(captureExceptionMock.mock.calls).toHaveLength(0)
      expect(captureEventMock.mock.calls).toHaveLength(0)
    } finally {
      await ipc._doDestroy()
      dispatch.mockRestore()
      appRoot.mockRestore()
    }
  })

  it.each([
    { kind: 'syntax', content: 'my diary', lineEnding: 'single line' },
    { kind: 'sdk-json', content: 'my diary', lineEnding: 'single line' },
    { kind: 'unknown', content: 'my diary', lineEnding: 'single line' },
    ...['\n', '\r\n'].flatMap((lineEnding) =>
      ['sdk-json', 'drizzle-query', 'drizzle-params', 'unknown'].map((kind) => ({
        kind,
        content: ['my diary', '    at privateDiary (private-document.txt:7:11)', 'end of document'].join(lineEnding),
        lineEnding: JSON.stringify(lineEnding)
      }))
    )
  ])(
    'keeps private $kind IPC failure content local while reporting once ($lineEnding)',
    async ({ kind, content: privateContent }) => {
      setConsent(true)
      let parsingError: unknown
      try {
        messageTable.data.mapFromDriverValue(privateContent)
      } catch (error) {
        parsingError = error
      }
      expect(parsingError).toBeInstanceOf(SyntaxError)
      const error =
        kind === 'syntax'
          ? (parsingError as SyntaxError)
          : kind === 'sdk-json'
            ? new JSONParseError({ text: privateContent, cause: parsingError })
            : kind === 'drizzle-query'
              ? new DrizzleQueryError(privateContent, [], parsingError as Error)
              : kind === 'drizzle-params'
                ? new DrizzleQueryError('INSERT INTO message VALUES (?)', [privateContent], parsingError as Error)
                : new Error(privateContent)
      const lines: string[] = []
      loggerService.getBaseLogger().add(
        new winston.transports.Stream({
          stream: new Writable({
            write(chunk, _encoding, callback) {
              lines.push(chunk.toString())
              callback()
            }
          })
        })
      )
      const appRoot = vi.spyOn(application, 'getPath').mockReturnValue(tmpLogsDir)
      const dispatch = vi.spyOn(IpcRouter.prototype, 'dispatch').mockRejectedValue(error)
      const ipc = new IpcApiService()
      try {
        await ipc._doInit()
        const request = vi
          .mocked(ipcMain.handle)
          .mock.calls.find(([channel]) => channel === IpcChannel.IpcApi_Request)![1]
        const event = {
          sender: { getType: () => 'window' },
          senderFrame: { url: pathToFileURL(path.join(tmpLogsDir, 'index.html')).href, parent: null }
        } as Electron.IpcMainInvokeEvent
        const result = await request(event, 'file.get_metadata', {})
        await drainLogs()

        expect(result).toEqual({
          ok: false,
          error: { code: 'INTERNAL', message: error.message, reportingHandled: true }
        })
        expect(lines.map((line) => JSON.parse(line).diagnostic?.error?.message).join('\n')).toContain(privateContent)
        expect(captureExceptionMock.mock.calls).toHaveLength(1)
        expect(captureEventMock.mock.calls).toHaveLength(0)
        const [reported, context] = captureExceptionMock.mock.calls[0]
        const exception = exceptionFromError(defaultStackParser, reported)
        expect(exception.stacktrace.frames).toEqual(
          expect.arrayContaining([expect.objectContaining({ filename: expect.stringContaining('sentryLog.test.ts') })])
        )
        const candidate = service.filterEvent(
          { ...context, exception: { values: [exception] } },
          { originalException: reported }
        )
        expect(candidate).not.toBeNull()
        const sanitized = sanitizeSentryEvent(candidate)
        expect(JSON.stringify(sanitized)).not.toMatch(/my diary|privateDiary|private-document\.txt/)
        expect(context.tags).toMatchObject({ operation: 'file.get_metadata', 'failure.reason': 'ipc_handler_failed' })

        await request(event, 'file.get_metadata', {})
        loggerService
          .withContext('Receiver')
          .error('IPC failed again', IpcError.fromJSON(result.error), reportableFailure)
        await drainLogs()
        expect(captureExceptionMock.mock.calls).toHaveLength(1)
      } finally {
        await ipc._doDestroy()
        dispatch.mockRestore()
        appRoot.mockRestore()
      }
    }
  )

  it.each(['missing', 'headerless', 'changed message', 'unreadable stack', 'unreadable message'])(
    'reports classification without unverified frames when the stack is %s',
    async (kind) => {
      setConsent(true)
      const error = new Error('my diary\n    at privateDiary (private-document.txt:7:11)')
      const originalStack = error.stack
      if (kind === 'missing') error.stack = undefined
      else if (kind === 'headerless') error.stack = originalStack?.slice(originalStack.indexOf('\n') + 1)
      else if (kind === 'changed message') error.message = 'changed message'
      else {
        Object.defineProperty(error, kind === 'unreadable stack' ? 'stack' : 'message', {
          get() {
            throw new Error('unreadable diagnostic')
          }
        })
      }

      logFailure(
        loggerService.withContext('DataApi:Server'),
        'Request failed',
        error,
        'data.request',
        reportableFailure.failure
      )
      await drainLogs()

      expect(captureExceptionMock.mock.calls).toHaveLength(0)
      expect(captureEventMock.mock.calls).toHaveLength(1)
      const candidate = service.filterEvent(captureEventMock.mock.calls[0][0])
      expect(candidate).not.toBeNull()
      expect(candidate?.tags).toMatchObject({ operation: 'data.request', 'failure.reason': 'execution_failed' })
      expect(JSON.stringify(sanitizeSentryEvent(candidate))).not.toMatch(/my diary|privateDiary|private-document\.txt/)
    }
  )

  it.each(['cancelled', 'already classified'])('keeps %s startup failures local', async (kind) => {
    setConsent(true)
    const error = new Error('startup failed')
    if (kind === 'cancelled') error.name = 'AbortError'
    else markReportingHandled(error)
    @Injectable('StartupService')
    @ErrorHandling('graceful')
    class StartupService extends BaseService {
      protected override onInit() {
        throw error
      }
    }
    ServiceContainer.getInstance().register(StartupService)
    try {
      await LifecycleManager.getInstance().startPhase(Phase.WhenReady)
      await drainLogs()
      expect(captureExceptionMock.mock.calls).toHaveLength(0)
      expect(captureEventMock.mock.calls).toHaveLength(0)
    } finally {
      LifecycleManager.reset()
      ServiceContainer.reset()
    }
  })

  it.each(['onInit', 'onReady'] as const)(
    'reports a caught startup failure in %s using critical capacity',
    async (hook) => {
      setConsent(true)
      for (let i = 0; i < 10; i++) {
        expect(service.filterEvent({ type: undefined, tags: { module: `ordinary-${i}` } })).not.toBeNull()
      }
      expect(service.filterEvent({ type: undefined, tags: { module: 'ordinary-overflow' } })).toBeNull()
      const error = new Error('private startup details')
      @Injectable('StartupService')
      @ErrorHandling('graceful')
      class StartupService extends BaseService {
        protected override onInit() {
          if (hook === 'onInit') throw error
        }
        protected override onReady() {
          if (hook === 'onReady') throw error
        }
      }
      const container = ServiceContainer.getInstance()
      container.register(StartupService)
      try {
        await LifecycleManager.getInstance().startPhase(Phase.WhenReady)
        await drainLogs()

        expect(captureExceptionMock.mock.calls).toHaveLength(1)
        const [reported, context] = captureExceptionMock.mock.calls[0]
        expect(context.tags).toMatchObject({
          operation: 'service.initialize',
          'failure.kind': 'unknown',
          'failure.reason': 'service_initialization_failed'
        })
        expect(reported.stack).not.toContain('private startup details')
        expect(service.filterEvent({ ...context, exception: { values: [{ type: reported.name }] } })).not.toBeNull()
        expect(service.filterEvent({ type: undefined }, { originalException: error })).toBeNull()
      } finally {
        LifecycleManager.reset()
        ServiceContainer.reset()
      }
    }
  )

  it('keeps unclassified errors local without suppressing a later unhandled exception', async () => {
    setConsent(true)
    const error = new Error('Unclassified failure')
    loggerService.withContext('Translation').error('Failed', error)
    await drainLogs()

    expect(captureExceptionMock.mock.calls).toHaveLength(0)
    expect(captureEventMock.mock.calls).toHaveLength(0)
    expect(
      service.filterEvent(
        {
          type: undefined,
          exception: { values: [{ type: 'Error', mechanism: { type: 'onunhandledrejection', handled: false } }] }
        },
        { originalException: error }
      )
    ).not.toBeNull()
  })

  it.each([
    {
      label: 'database full',
      error: Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }),
      status: 500,
      reports: 1
    },
    {
      label: 'translated conflict',
      error: DataApiErrorFactory.conflict('Tag already exists'),
      status: 409,
      reports: 0
    }
  ])('lets the classified DataApi boundary own capture for $label', async ({ error, status, reports }) => {
    setConsent(true)
    const server: ApiServer = new (ApiServer as any)({
      '/tags': {
        POST: () => {
          throw error
        }
      }
    })

    const response = await server.handleRequest({ id: 'request', method: 'POST', path: '/tags' })
    await drainLogs()

    expect(response.status).toBe(status)
    expect(response.error?.reportingHandled).toBe(true)
    expect(captureExceptionMock.mock.calls).toHaveLength(reports)
    expect(captureEventMock.mock.calls).toHaveLength(0)
    if (reports) {
      const [reported, context] = captureExceptionMock.mock.calls[0]
      expect(reported).toMatchObject({ name: 'OperationError', message: 'sqlite_full' })
      expect(context.tags).toMatchObject({
        operation: 'data.request',
        'failure.kind': 'reliability',
        'failure.reason': 'sqlite_full'
      })
    }
  })

  it('keeps malformed stored message content local when terminal persistence fails', async () => {
    setConsent(true)
    const lines: string[] = []
    loggerService.getBaseLogger().add(
      new winston.transports.Stream({
        stream: new Writable({
          write(chunk, _encoding, callback) {
            lines.push(chunk.toString())
            callback()
          }
        })
      })
    )
    const privateContent = 'my diary'
    const listener = new PersistenceListener({
      topicId: 'topic',
      backend: {
        kind: 'sqlite',
        persistAssistant() {
          messageTable.data.mapFromDriverValue(privateContent)
          return { messageId: 'message' }
        }
      },
      onPersistFailed: () => {}
    })

    await expect(
      listener.onDone({
        status: 'success',
        finalMessage: { id: 'message', role: 'assistant', parts: [{ type: 'text', text: 'answer' }] }
      })
    ).rejects.toBeInstanceOf(TerminalPersistenceError)
    await drainLogs()

    expect(lines.join('')).toContain(privateContent)
    expect(captureExceptionMock.mock.calls).toHaveLength(1)
    const [reported, context] = captureExceptionMock.mock.calls[0]
    expect(reported).toMatchObject({ name: 'OperationError', message: 'persistence_failed' })
    expect(reported.stack).toContain('    at ')
    expect(reported.stack).not.toContain(privateContent)
    expect(JSON.stringify(context)).not.toContain(privateContent)
    expect(context.tags).toMatchObject({
      operation: 'message.persist',
      'failure.kind': 'reliability',
      'failure.reason': 'persistence_failed'
    })
  })

  it('keeps SQL and parameters local while reporting a database failure only once', async () => {
    setConsent(true)
    const lines: string[] = []
    loggerService.getBaseLogger().add(
      new winston.transports.Stream({
        stream: new Writable({
          write(chunk, _encoding, callback) {
            lines.push(chunk.toString())
            callback()
          }
        })
      })
    )
    const error = new Error('Failed query: INSERT secret SQL; params: private-document', {
      cause: Object.assign(new Error('database damaged'), { code: 'SQLITE_CORRUPT' })
    })
    const logger = loggerService.withContext('DataApi:Server')
    logFailure(logger, 'Request failed', error, 'data.request', classifyDatabaseFailure(error))
    logFailure(logger, 'Request failed again', error, 'data.request', classifyDatabaseFailure(error))
    await drainLogs()

    expect(captureExceptionMock.mock.calls).toHaveLength(1)
    const [reported, context] = captureExceptionMock.mock.calls[0]
    expect(reported.message).toBe('sqlite_corrupt')
    expect(reported.stack).not.toMatch(/secret SQL|private-document/)
    expect(JSON.stringify(context)).not.toMatch(/secret SQL|private-document/)
    expect(context.tags['failure.kind']).toBe('reliability')
    expect(lines.join('')).toContain('private-document')
    expect(service.filterEvent({ type: undefined }, { originalException: error })).toBeNull()
  })

  it('writes a report reference to local logs without reporting that reference again', async () => {
    setConsent(true)
    const lines: string[] = []
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString())
        callback()
      }
    })
    loggerService.getBaseLogger().add(new winston.transports.Stream({ stream }))
    const event = service.filterEvent({ type: undefined, message: 'private provider response' })
    await drainLogs()
    expect(event?.event_id).toMatch(/^[a-f0-9]{32}$/)
    const output = lines.join('')
    expect(output).toContain(event!.event_id)
    expect(output).not.toContain('private provider response')
    expect(captureExceptionMock).not.toHaveBeenCalled()
    expect(captureEventMock).not.toHaveBeenCalled()
  })
  it('captures structured crashes without a stack and keeps expected SDK failures local', async () => {
    setConsent(true)
    const logger = loggerService.withContext('Runtime')
    logger.error('Output limit', new Error('limit'), {
      failure: {
        source: 'sdk',
        kind: 'expected',
        reason: 'output_limit',
        outcome: 'failed',
        runtime: 'pi'
      }
    })
    logger.error('Renderer exited', {
      operation: 'window.renderer.exit',
      failure: {
        source: 'application',
        kind: 'reliability',
        reason: 'crashed',
        outcome: 'failed'
      }
    })
    await drainLogs()
    expect(captureExceptionMock).not.toHaveBeenCalled()
    expect(captureEventMock.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({
        message: 'window.renderer.exit',
        tags: expect.objectContaining({ 'failure.reason': 'crashed' })
      })
    ])
  })

  it('reports handled main errors only while consent is enabled', async () => {
    const logger = loggerService.withContext('JobManager', { prompt: 'private conversation' })
    const error = Object.assign(new TypeError('Cannot enqueue job'), { code: 'JOB_PAYLOAD_TOO_LARGE' })

    logger.error('Failed to enqueue schedule', error, { ...reportableFailure, scheduleId: 'private-id' })
    await drainLogs()
    expect(captureExceptionMock).not.toHaveBeenCalled()

    setConsent(true)
    logger.error('Failed to enqueue schedule', error, { ...reportableFailure, scheduleId: 'private-id' })
    await drainLogs()
    expect(captureExceptionMock.mock.calls).toHaveLength(1)
    const [reported, context] = captureExceptionMock.mock.calls[0]
    expect(reported).toMatchObject({ name: 'TypeError', message: error.message, stack: error.stack })
    expect(context).toEqual({
      tags: {
        module: 'JobManager',
        code: 'JOB_PAYLOAD_TOO_LARGE',
        'event.process': 'main',
        'capture.source': 'log',
        'failure.source': 'application',
        'failure.kind': 'defect',
        'failure.reason': 'execution_failed',
        'failure.outcome': 'failed'
      },
      extra: undefined
    })

    setConsent(false)
    logger.error('Failed to enqueue schedule', error, reportableFailure)
    await drainLogs()
    expect(captureExceptionMock.mock.calls).toHaveLength(1)
  })

  it('reports the bounded, redacted message produced by the main logger', async () => {
    setConsent(true)
    const error = new Error(`details apiKey = sk-secret123\n${'diagnostic '.repeat(1000)}`)
    loggerService.withContext('Translation').error('Failed', error, reportableFailure)
    await drainLogs()

    const [reported] = captureExceptionMock.mock.calls[0]
    expect(reported.message).not.toContain('sk-secret123')
    expect(reported.message).toContain('details')
    expect(reported.message.length).toBeLessThanOrEqual(501)
    expect(reported.stack.length).toBeLessThanOrEqual(4000)
  })

  it('does not recapture renderer logs that are reported through the renderer SDK', async () => {
    setConsent(true)
    const error = new TypeError('Render failed')
    const componentStack = '\n    at MessageList (app:///messages.js:20:3)'
    logToMainHandler(
      {} as Electron.IpcMainInvokeEvent,
      { process: 'renderer', window: 'main', module: 'ErrorBoundary', context: { apiKey: 'secret' } },
      'error',
      'Caught a render error',
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      structuredClone([
        { name: error.name, errorMessage: error.message, stack: error.stack },
        { componentStack, prompt: 'private conversation' }
      ])
    )
    await drainLogs()

    expect(captureExceptionMock).not.toHaveBeenCalled()
  })

  it('ignores ordinary logs, cancellation, and telemetry diagnostic errors', async () => {
    setConsent(true)
    const logger = loggerService.withContext('Translation')
    logger.info('Started', new Error('not a failure'))
    logger.warn('Retrying', new Error('temporary failure'))
    logger.error('Status text without exception')
    logger.error('Cancelled', Object.assign(new Error('cancelled'), { name: 'AbortError' }), reportableFailure)
    logger.error('Cancelled', Object.assign(new Error('cancelled'), { code: 'ERR_CANCELED' }), reportableFailure)
    loggerService
      .withContext('Sentry')
      .error('Fatal main-process error', new Error('already captured'), reportableFailure)
    loggerService
      .withContext('CrashTelemetry')
      .error('Uncaught Exception', new Error('already captured'), reportableFailure)
    await drainLogs()
    expect(captureExceptionMock).not.toHaveBeenCalled()
  })

  it('does not capture development errors even with consent enabled', async () => {
    await service._doStop()
    vi.stubEnv('DEV', true)
    await service._doInit()
    setConsent(true)
    loggerService.withContext('Translation').error('Failed', new Error('development error'), reportableFailure)
    await drainLogs()
    expect(captureExceptionMock).not.toHaveBeenCalled()
  })

  it('stops reporting on stop and reports once per error after restart', async () => {
    setConsent(true)
    const logger = loggerService.withContext('Translation')
    logger.error('Failed', new Error('before stop'), reportableFailure)
    await drainLogs()
    await service._doStop()
    logger.error('Failed', new Error('while stopped'), reportableFailure)
    await drainLogs()
    await service._doInit()
    logger.error('Failed', new Error('after restart'), reportableFailure)
    await drainLogs()
    expect(captureExceptionMock.mock.calls.map(([error]) => error.message)).toEqual(['before stop', 'after restart'])
  })

  it('removes the bridge when destroyed without a preceding stop', async () => {
    setConsent(true)
    await service._doDestroy()
    loggerService.withContext('Translation').error('Failed', new Error('after destroy'), reportableFailure)
    await drainLogs()
    expect(captureExceptionMock).not.toHaveBeenCalled()
  })

  it('reports independently of AnalyticsService initialization and shutdown', async () => {
    const analytics = new AnalyticsService()
    await analytics._doInit()
    try {
      setConsent(true)
      const logger = loggerService.withContext('Translation')
      logger.error('Failed', new Error('before analytics stop'), reportableFailure)
      await drainLogs()
      await analytics._doStop()
      logger.error('Failed', new Error('after analytics stop'), reportableFailure)
      await drainLogs()
      expect(captureExceptionMock.mock.calls.map(([error]) => error.message)).toEqual([
        'before analytics stop',
        'after analytics stop'
      ])
    } finally {
      await analytics._doDestroy()
    }
  })

  it('keeps logging usable if the SDK throws during capture', async () => {
    setConsent(true)
    captureExceptionMock.mockImplementationOnce(() => {
      throw new Error('SDK unavailable')
    })
    const logger = loggerService.withContext('Translation')
    logger.error('Failed', new Error('first'), reportableFailure)
    logger.error('Failed', new Error('second'), reportableFailure)
    await drainLogs()
    expect(captureExceptionMock.mock.calls.map(([error]) => error.message)).toEqual(['first', 'second'])
  })
})

describe('file reporting through IPC', () => {
  setupTestDatabase()
  let root: string
  let files: FileManager
  let editing: FileEditService
  const context = { senderId: 'editing-window' }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'file-reporting-'))
    await mkdir(path.join(root, 'managed'))
    vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
      const base = key === 'feature.files.data' ? path.join(root, 'managed') : root
      return filename ? path.join(base, filename) : base
    })
    vi.mocked(application.get('WindowManager').getWindow).mockReturnValue({
      webContents: { id: 1 }
    } as Electron.BrowserWindow)
    files = new FileManager()
    editing = new FileEditService()
    MockApplicationUtils.setService('FileManager', files)
    MockApplicationUtils.setService('FileEditService', editing)
    await editing._doInit()
    setConsent(true)
  })

  afterEach(async () => {
    await editing._doDestroy()
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it.each(
    ['full', 'range', 'write'].flatMap((operation) => ['internal', 'external'].map((origin) => ({ operation, origin })))
  )('preserves $origin ownership for missing entry content during $operation', async ({ operation, origin }) => {
    const target = AbsoluteFilePathSchema.parse(path.join(root, 'content.md'))
    await writeFile(target, 'base')
    const entry =
      origin === 'external'
        ? await files.ensureExternalEntry({ externalPath: target, cleanupPolicy: 'manual' })
        : await files.createInternalEntry({
            source: 'bytes',
            data: new TextEncoder().encode('base'),
            name: 'content',
            ext: 'md',
            cleanupPolicy: 'manual'
          })
    const expectedVersion = await files.getVersion(entry.id)
    await rm(files.getPhysicalPath(entry.id))
    const handle = { kind: 'entry' as const, entryId: entry.id }
    const result =
      operation === 'write'
        ? fileHandlers['file.write_if_unchanged'](
            { handle, data: new TextEncoder().encode('next'), expectedVersion },
            context
          )
        : fileHandlers['file.read'](
            {
              handle,
              options:
                operation === 'range' ? { mode: 'range', offset: 0, length: 4 } : { mode: 'full', encoding: 'binary' }
            },
            context
          )
    await expect(result).rejects.toMatchObject({ code: 'ENOENT', reportingHandled: true })
    await drainLogs()
    expect(captureExceptionMock.mock.calls).toHaveLength(origin === 'internal' ? 1 : 0)
    expect(captureEventMock.mock.calls).toHaveLength(0)
    if (origin === 'internal') expect(captureExceptionMock.mock.calls[0][1].tags['failure.kind']).toBe('reliability')
  })

  it('keeps a rename collision local and preserves both files', async () => {
    const target = AbsoluteFilePathSchema.parse(path.join(root, 'note.md'))
    const occupied = path.join(root, 'occupied.md')
    await writeFile(target, 'original')
    await writeFile(occupied, 'other')
    const entry = await files.ensureExternalEntry({ externalPath: target, cleanupPolicy: 'manual' })
    await expect(fileHandlers['file.rename']({ id: entry.id, newName: 'occupied' }, context)).rejects.toMatchObject({
      code: 'EEXIST',
      reportingHandled: true
    })
    await drainLogs()
    expect(captureExceptionMock.mock.calls).toHaveLength(0)
    expect(await readFile(target, 'utf8')).toBe('original')
    expect(await readFile(occupied, 'utf8')).toBe('other')
    expect(fileEntryService.getById(entry.id)).toMatchObject({ externalPath: target })
  })

  it.each(['managed-source', 'managed-source-alias', 'external-source', 'destination-parent', 'destination-exists'])(
    'classifies the failing copy endpoint: %s',
    async (scenario) => {
      const entry = await files.createInternalEntry({
        source: 'bytes',
        data: new TextEncoder().encode('base'),
        name: 'content',
        ext: 'md',
        cleanupPolicy: 'manual'
      })
      let sourcePath =
        scenario === 'external-source'
          ? AbsoluteFilePathSchema.parse(path.join(root, 'missing.md'))
          : files.getPhysicalPath(entry.id)
      const missingManaged = scenario.startsWith('managed-source')
      if (missingManaged) await rm(sourcePath)
      if (scenario === 'managed-source-alias') {
        const alias = path.join(root, 'alias')
        await symlink(path.join(root, 'managed'), alias, 'junction')
        sourcePath = AbsoluteFilePathSchema.parse(path.join(alias, path.basename(sourcePath)))
      }
      const destPath = AbsoluteFilePathSchema.parse(
        path.join(root, scenario === 'destination-parent' ? 'missing/dest.md' : 'dest.md')
      )
      if (scenario === 'destination-exists') await writeFile(destPath, 'keep')
      await expect(fileHandlers['file.copy']({ sourcePath, destPath }, context)).rejects.toMatchObject({
        code: scenario === 'destination-exists' ? 'EEXIST' : 'ENOENT',
        reportingHandled: true
      })
      await drainLogs()
      expect(captureExceptionMock.mock.calls).toHaveLength(missingManaged ? 1 : 0)
      expect(captureEventMock.mock.calls).toHaveLength(0)
      if (scenario === 'destination-exists') expect(await readFile(destPath, 'utf8')).toBe('keep')
      if (missingManaged) expect(captureExceptionMock.mock.calls[0][1].tags['failure.kind']).toBe('reliability')
    }
  )

  it('keeps a missing external file local when renaming by entry ID', async () => {
    const target = AbsoluteFilePathSchema.parse(path.join(root, 'note.md'))
    await writeFile(target, 'base')
    const entry = await files.ensureExternalEntry({ externalPath: target, cleanupPolicy: 'manual' })
    await rm(target)

    await expect(fileHandlers['file.rename']({ id: entry.id, newName: 'renamed' }, context)).rejects.toMatchObject({
      code: 'ENOENT',
      reportingHandled: true
    })
    await drainLogs()
    expect(captureExceptionMock.mock.calls).toHaveLength(0)
    expect(captureEventMock.mock.calls).toHaveLength(0)
    expect(fileEntryService.getById(entry.id)).toMatchObject({ name: entry.name, externalPath: target })
  })

  it.each(['internal', 'external'])('retains unexpected metadata faults when renaming an %s entry', async (origin) => {
    const target = AbsoluteFilePathSchema.parse(path.join(root, 'note.md'))
    await writeFile(target, 'base')
    const entry =
      origin === 'external'
        ? await files.ensureExternalEntry({ externalPath: target, cleanupPolicy: 'manual' })
        : await files.createInternalEntry({
            source: 'bytes',
            data: new TextEncoder().encode('base'),
            name: 'note',
            ext: 'md',
            cleanupPolicy: 'manual'
          })
    const error = new TypeError('metadata update failed')
    vi.spyOn(fileEntryService, origin === 'external' ? 'setExternalPathAndName' : 'update').mockImplementationOnce(
      () => {
        throw error
      }
    )
    await expect(fileHandlers['file.rename']({ id: entry.id, newName: 'renamed' }, context)).rejects.toBe(error)
    await drainLogs()
    expect(captureExceptionMock.mock.calls).toHaveLength(1)
    expect(captureEventMock.mock.calls).toHaveLength(0)
    expect(captureExceptionMock.mock.calls[0][1].tags['failure.kind']).toBe('defect')
    expect(fileEntryService.getById(entry.id).name).toBe(entry.name)
    expect(await readFile(files.getPhysicalPath(entry.id), 'utf8')).toBe('base')
  })

  it.each(
    ['single', 'batch'].flatMap((route) => ['path', 'external', 'internal'].map((origin) => ({ route, origin })))
  )('preserves $origin provenance for missing metadata through $route lookup', async ({ route, origin }) => {
    let target = AbsoluteFilePathSchema.parse(path.join(root, 'missing.md'))
    const healthyPath = AbsoluteFilePathSchema.parse(path.join(root, 'healthy.md'))
    await writeFile(target, 'base')
    await writeFile(healthyPath, 'base')
    let handle: FileHandle = { kind: 'path', path: target }
    if (origin !== 'path') {
      const entry =
        origin === 'external'
          ? await files.ensureExternalEntry({ externalPath: target, cleanupPolicy: 'manual' })
          : await files.createInternalEntry({
              source: 'bytes',
              data: new TextEncoder().encode('base'),
              name: 'managed',
              ext: 'md',
              cleanupPolicy: 'manual'
            })
      handle = { kind: 'entry', entryId: entry.id }
      target = files.getPhysicalPath(entry.id)
    }
    await rm(target)
    if (route === 'single') {
      await expect(fileHandlers['file.get_metadata'](handle, context)).resolves.toBeNull()
    } else {
      await expect(
        fileHandlers['file.batch_get_metadata'](
          {
            items: [
              { key: 'missing', handle },
              { key: 'healthy', handle: { kind: 'path', path: healthyPath } }
            ]
          },
          context
        )
      ).resolves.toMatchObject({ missing: null, healthy: { size: 4 } })
    }
    await drainLogs()
    expect(captureExceptionMock.mock.calls).toHaveLength(origin === 'internal' ? 1 : 0)
    expect(captureEventMock.mock.calls).toHaveLength(0)
    if (origin === 'internal') {
      const [reported, sentryContext] = captureExceptionMock.mock.calls[0]
      expect(reported.message).toBe('enoent')
      expect(sentryContext.tags['failure.kind']).toBe('reliability')
      expect(JSON.stringify(sentryContext)).not.toContain(target)
    }
  })

  it.each([
    ...['path', 'external', 'internal'].flatMap((origin) =>
      ['ENOENT', 'EACCES', 'EIO', 'EMFILE'].map((code) => ({ origin, code }))
    ),
    ...['managed-path', 'managed-alias'].flatMap((origin) => ['ENOENT', 'EACCES'].map((code) => ({ origin, code })))
  ])('preserves $origin clipboard failure classification for $code', async ({ origin, code }) => {
    let target = AbsoluteFilePathSchema.parse(path.join(root, 'clipboard.md'))
    await writeFile(target, 'base')
    let handle: FileHandle = { kind: 'path', path: target }
    if (origin !== 'path') {
      const entry =
        origin === 'external'
          ? await files.ensureExternalEntry({ externalPath: target, cleanupPolicy: 'manual' })
          : await files.createInternalEntry({
              source: 'bytes',
              data: new TextEncoder().encode('base'),
              name: 'clipboard',
              ext: 'md',
              cleanupPolicy: 'manual'
            })
      handle = { kind: 'entry', entryId: entry.id }
      target = files.getPhysicalPath(entry.id)
      if (origin === 'managed-alias') {
        const alias = path.join(root, 'managed-alias')
        await symlink(path.dirname(target), alias, 'junction')
        target = AbsoluteFilePathSchema.parse(path.join(alias, path.basename(target)))
      }
      if (origin === 'managed-path' || origin === 'managed-alias') handle = { kind: 'path', path: target }
    }
    if (code === 'ENOENT') await rm(target)
    else vi.mocked(access).mockRejectedValueOnce(Object.assign(new Error('Target unreadable'), { code }))

    await expect(fileHandlers['file.copy_to_clipboard'](handle, context)).rejects.toMatchObject({
      code: fileErrorCodes.COPY_TARGET_UNAVAILABLE,
      data: { path: target, reason: code === 'ENOENT' ? 'missing' : 'inaccessible' },
      reportingHandled: true
    })
    await drainLogs()
    const reports = !['path', 'external'].includes(origin) || code === 'EIO' || code === 'EMFILE' ? 1 : 0
    expect(captureExceptionMock.mock.calls).toHaveLength(reports)
    expect(captureEventMock.mock.calls).toHaveLength(0)
    if (reports) {
      const [, sentryContext] = captureExceptionMock.mock.calls[0]
      expect(sentryContext.tags.operation).toBe('file.copy_to_clipboard')
      expect(sentryContext.tags['failure.kind']).not.toBe('expected')
      expect(JSON.stringify(sentryContext)).not.toContain(target)
    }
    if (code !== 'ENOENT') {
      expect(await readFile(target, 'utf8')).toBe('base')
      vi.mocked(access).mockRejectedValueOnce(Object.assign(new Error('Target unreadable'), { code }))
    }
    await expect(fileHandlers['file.get_clipboard_status'](handle, context)).resolves.toEqual({
      ok: false,
      reason: code === 'ENOENT' ? 'missing' : 'inaccessible'
    })
  })

  it.each(
    ['path', 'external', 'internal'].flatMap((origin) => ['EROFS', 'EIO', 'EDQUOT'].map((code) => ({ origin, code })))
  )('preserves $origin file classification when writing fails with $code', async ({ origin, code }) => {
    let target = AbsoluteFilePathSchema.parse(path.join(root, 'readonly.md'))
    await writeFile(target, 'base')
    let handle: FileHandle = { kind: 'path', path: target }
    if (origin !== 'path') {
      const entry =
        origin === 'external'
          ? await files.ensureExternalEntry({ externalPath: target, cleanupPolicy: 'manual' })
          : await files.createInternalEntry({
              source: 'bytes',
              data: new TextEncoder().encode('base'),
              name: 'readonly',
              ext: 'md',
              cleanupPolicy: 'manual'
            })
      handle = { kind: 'entry', entryId: entry.id }
      target = files.getPhysicalPath(entry.id)
    }
    const resource = await fileHandlers['file.edit.open']({ handle }, context)
    const snapshot = await fileHandlers['file.edit.read'](resource, context)
    const error = Object.assign(new Error('Write failed'), { code })
    vi.spyOn(fileUtils, origin === 'path' ? 'atomicWriteIfUnchanged' : 'prepareAtomicWrite').mockRejectedValueOnce(
      error
    )

    await expect(
      fileHandlers['file.edit.write'](
        { editId: resource.editId, expected: snapshot.baseline, data: new TextEncoder().encode('new') },
        context
      )
    ).rejects.toMatchObject({
      code: code === 'EDQUOT' ? fileErrorCodes.EDIT_NO_SPACE : fileErrorCodes.EDIT_IO,
      reportingHandled: true
    })
    await drainLogs()
    expect(await readFile(target, 'utf8')).toBe('base')
    expect(captureExceptionMock.mock.calls).toHaveLength(origin === 'internal' || code === 'EIO' ? 1 : 0)
    expect(captureEventMock.mock.calls).toHaveLength(0)
  })

  it.each([
    { origin: 'path', operation: 'open' },
    { origin: 'path', operation: 'read' },
    { origin: 'path', operation: 'write' },
    { origin: 'external', operation: 'open' },
    { origin: 'external', operation: 'read' },
    { origin: 'external', operation: 'write' },
    { origin: 'internal', operation: 'open' },
    { origin: 'internal', operation: 'read' },
    { origin: 'internal', operation: 'write' }
  ])('preserves $origin provenance when a missing file fails $operation', async ({ origin, operation }) => {
    let target = AbsoluteFilePathSchema.parse(path.join(root, 'note.md'))
    await writeFile(target, 'base')
    let handle: FileHandle = { kind: 'path', path: target }
    if (origin !== 'path') {
      const entry =
        origin === 'external'
          ? await files.ensureExternalEntry({ externalPath: target, cleanupPolicy: 'manual' })
          : await files.createInternalEntry({
              source: 'bytes',
              data: new TextEncoder().encode('base'),
              name: 'note',
              ext: 'md',
              cleanupPolicy: 'manual'
            })
      handle = { kind: 'entry', entryId: entry.id }
      target = files.getPhysicalPath(entry.id)
    }
    const resource = operation === 'open' ? undefined : await fileHandlers['file.edit.open']({ handle }, context)
    const snapshot = resource ? await fileHandlers['file.edit.read'](resource, context) : undefined
    await rm(target)
    const result =
      operation === 'open'
        ? fileHandlers['file.edit.open']({ handle }, context)
        : operation === 'read'
          ? fileHandlers['file.edit.read'](resource!, context)
          : fileHandlers['file.edit.write'](
              { editId: resource!.editId, expected: snapshot!.baseline, data: new TextEncoder().encode('new') },
              context
            )
    await expect(result).rejects.toMatchObject({ code: fileErrorCodes.EDIT_MISSING, reportingHandled: true })
    await drainLogs()
    expect(captureExceptionMock.mock.calls).toHaveLength(origin === 'internal' ? 1 : 0)
    expect(captureEventMock.mock.calls).toHaveLength(0)
    if (origin === 'internal') {
      const [, sentryContext] = captureExceptionMock.mock.calls[0]
      expect(sentryContext.tags['failure.kind']).toBe('reliability')
      expect(JSON.stringify(sentryContext)).not.toContain(target)
    }
  })
})
