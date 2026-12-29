import type * as ChildProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import { resolve as resolvePath } from 'node:path'
import path from 'node:path'
import { PassThrough } from 'node:stream'

import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { attachOpenClawGateway } from '@cherrystudio/agent-runtime-openclaw-acp'
import { ENDPOINT_TYPE, type Model as DataModel, MODEL_CAPABILITY, type UniqueModelId } from '@shared/data/types/model'
import type { Provider as DataProvider } from '@shared/data/types/provider'

const binaryManagerMock = vi.hoisted(() => ({ getToolSnapshots: vi.fn() }))
const launchLeaseMock = vi.hoisted(() => vi.fn(() => ({ dispose: vi.fn() })))
const crossPlatformSpawnMock = vi.hoisted(() => vi.fn())
const terminateProcessTreeMock = vi.hoisted(() => vi.fn())
const execSyncMock = vi.hoisted(() => vi.fn())
const execFileSyncMock = vi.hoisted(() => vi.fn())
const platformMock = vi.hoisted(() => ({ isWin: false }))
const broadcastMock = vi.hoisted(() => vi.fn())
const cacheSetSharedMock = vi.hoisted(() => vi.fn())
const preferenceGetMock = vi.hoisted(() => vi.fn<(key: string) => unknown>(() => 'en-US'))
const apiGatewayMock = vi.hoisted(() => {
  // Each credential authorizes requests only while it is in liveKeys.
  const liveKeys = new Set<string>()
  let issued = 0
  return {
    liveKeys,
    createScopedCredential: async () => {
      const apiKey = `cs-internal-${++issued}`
      liveKeys.add(apiKey)
      return { baseUrl: 'http://127.0.0.1:44444', apiKey, dispose: () => void liveKeys.delete(apiKey) }
    }
  }
})

function createSpawnChild() {
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
    unref: vi.fn()
  })
}

function queueSpawnResult({ stdout = '', stderr = '', exitCode = 0 } = {}) {
  const child = createSpawnChild()

  crossPlatformSpawnMock.mockImplementationOnce(() => {
    queueMicrotask(() => {
      child.stdout.write(stdout)
      child.stderr.write(stderr)
      child.stdout.end()
      child.stderr.end()
      child.emit('exit', exitCode, null)
      child.emit('close', exitCode, null)
    })
    return child
  })

  return child
}

function createRuntimeConfigSchema(
  modelFields = ['contextWindow', 'maxTokens', 'reasoning', 'input', 'cost'],
  providerFields = ['headers']
) {
  return {
    type: 'object',
    properties: {
      models: {
        type: 'object',
        properties: {
          providers: {
            type: 'object',
            additionalProperties: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ...Object.fromEntries(providerFields.map((field) => [field, {}])),
                models: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: Object.fromEntries(modelFields.map((field) => [field, {}]))
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}

// --- Mocks for OpenClawService dependencies ---

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcess>()),
  execSync: execSyncMock,
  execFileSync: execFileSyncMock
}))

vi.mock('@main/core/lifecycle', () => {
  class MockBaseService {}
  return {
    BaseService: MockBaseService,
    Injectable: () => (target: unknown) => target,
    ServicePhase: () => (target: unknown) => target,
    DependsOn: () => (target: unknown) => target,
    Phase: { Background: 'background', WhenReady: 'whenReady', BeforeReady: 'beforeReady' }
  }
})

vi.mock('@application', () => ({
  application: {
    get: vi.fn((name: string) => {
      if (name === 'ProcessManager') return processManager
      if (name === 'MainWindowService') {
        return {
          getMainWindow: vi.fn(() => ({
            webContents: { send: vi.fn() }
          }))
        }
      }
      if (name === 'WindowManager') {
        return { broadcastToType: vi.fn(), getWindowsByType: vi.fn(() => []) }
      }
      if (name === 'BinaryManager') return binaryManagerMock
      if (name === 'IpcApiService') return { broadcast: broadcastMock }
      if (name === 'CacheService') return { setShared: cacheSetSharedMock }
      if (name === 'LocalAgentInstallService') return { acquirePresetLaunchLease: launchLeaseMock }
      if (name === 'PreferenceService') return { get: preferenceGetMock }
      if (name === 'ApiGatewayService') return apiGatewayMock
      throw new Error(`[MockApplication] Unknown service: ${name}`)
    }),
    getPath: vi.fn()
  }
}))

vi.mock('@data/services/ModelService', () => ({
  modelService: {
    getByKey: vi.fn(),
    list: vi.fn()
  }
}))

vi.mock('@data/services/ProviderService', () => ({
  providerService: {
    getApiKeys: vi.fn(),
    getByProviderId: vi.fn()
  }
}))

vi.mock('@main/utils/shellEnv', () => ({
  refreshShellEnv: vi.fn(() =>
    Promise.resolve({
      PATH: [resolvePath('/mock/bin'), resolvePath('/usr/bin')].join(path.delimiter),
      MISE_DATA_DIR: resolvePath('/mock/mise')
    })
  ),
  getRawShellEnv: vi.fn(() =>
    Promise.resolve({
      PATH: [resolvePath('/usr/local/bin'), resolvePath('/usr/bin')].join(path.delimiter),
      MISE_DATA_DIR: resolvePath('/user/mise')
    })
  )
}))

vi.mock('@main/services/RegionService', () => ({
  regionService: { isInChina: vi.fn(() => Promise.resolve(false)) }
}))

// Pin Windows behavior without depending on the host platform.
vi.mock('@main/core/platform', () => ({
  get isWin() {
    return platformMock.isWin
  }
}))

vi.mock('@main/utils/processRunner', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    crossPlatformSpawn: crossPlatformSpawnMock,
    terminateProcessTree: terminateProcessTreeMock
  }
})

vi.mock('@shared/utils', () => ({
  hasApiVersion: vi.fn(() => false),
  withoutTrailingSlash: vi.fn((url: string) => url.replace(/\/+$/, ''))
}))

// openClawParsers: not mocked — tested directly below

vi.mock('../VertexAiService', () => ({
  vertexAiService: { getAccessToken: vi.fn(() => Promise.resolve('mock-token')) }
}))

// --- Import service after mocks are set up ---

async function createService() {
  const { OpenClawService } = await import('../OpenClawService')
  return new OpenClawService()
}

function createProvider(overrides: Partial<DataProvider> = {}): DataProvider {
  return {
    id: 'openai',
    name: 'OpenAI',
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.openai.com' }
    },
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    apiKeys: [{ id: 'key-1', label: 'Primary', isEnabled: true }],
    authType: 'api-key',
    reportsActualCost: false,
    settings: {},
    isEnabled: true,
    ...overrides
  }
}

function createModel(overrides: Partial<DataModel> = {}): DataModel {
  return {
    id: 'openai::gpt-4o',
    providerId: 'openai',
    apiModelId: 'gpt-4o',
    name: 'GPT-4o',
    capabilities: [],
    endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false,
    ...overrides
  }
}

const { DEFAULT_KILL_TIMEOUT_MS, ProcessManager } = await import('@main/services/process')
let processManager: InstanceType<typeof ProcessManager>

describe('OpenClawService gateway status state machine', () => {
  let service: Awaited<ReturnType<typeof createService>>
  let checkHealthSpy: ReturnType<typeof vi.spyOn>
  let findBinarySpy: ReturnType<typeof vi.spyOn>
  let checkPortOpenSpy: ReturnType<typeof vi.spyOn>
  let startAndWaitSpy: ReturnType<typeof vi.spyOn>
  let runOpenClawCommandSpy: ReturnType<typeof vi.spyOn>
  let schemaCapabilitySpy: ReturnType<typeof vi.spyOn>
  let validateConfigSpy: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    processManager = new ProcessManager()
    vi.clearAllMocks()
    execSyncMock.mockReset().mockReturnValue('')
    execFileSyncMock.mockReset().mockReturnValue('')
    platformMock.isWin = false
    terminateProcessTreeMock.mockReset()
    preferenceGetMock.mockReset().mockReturnValue('en-US')
    binaryManagerMock.getToolSnapshots.mockResolvedValue({
      openclaw: {
        name: 'openclaw',
        availability: { source: 'mise', path: resolvePath('/mock/bin/openclaw'), version: '1.0.0' }
      }
    })
    vi.mocked(application.getPath).mockReturnValue(resolvePath('/mock/openclaw'))
    service = await createService()

    // Reset internal state via reflection
    ;(service as any).gatewayStatus = 'stopped'
    ;(service as any).gatewayPort = 18790
    ;(service as any).gatewayAuthToken = ''

    // Spy on private methods via prototype
    checkHealthSpy = vi.spyOn(service as any, 'checkGatewayHealth')
    findBinarySpy = vi.spyOn(service as any, 'findOpenClawBinary')
    checkPortOpenSpy = vi.spyOn(service as any, 'checkPortOpen')
    startAndWaitSpy = vi.spyOn(service as any, 'startAndWaitForGateway')
    runOpenClawCommandSpy = vi.spyOn(service as any, 'runOpenClawCommand').mockResolvedValue({
      exitCode: 0,
      stdout: '{}',
      stderr: '',
      outputTruncated: false
    })
    schemaCapabilitySpy = vi
      .spyOn(service as any, 'assertSchemaCapability')
      .mockResolvedValue(createRuntimeConfigSchema())
    validateConfigSpy = vi.spyOn(service as any, 'validateConfig').mockResolvedValue({
      valid: true,
      path: resolvePath('/mock/.openclaw/openclaw.json'),
      issues: [],
      warnings: []
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  describe('OpenClaw config preflight boundaries', () => {
    it('preserves JSON validation output when validate exits with code 1', async () => {
      runOpenClawCommandSpy.mockRestore()
      const stdout = JSON.stringify({
        valid: false,
        issues: [{ path: 'models.providers.cherry-openai.apiKey', message: 'Invalid value' }]
      })
      queueSpawnResult({ stdout, stderr: 'configuration rejected', exitCode: 1 })

      await expect(
        (service as any).runOpenClawCommand(resolvePath('/mock/bin/openclaw'), ['config', 'validate', '--json'], {
          PATH: resolvePath('/mock/bin')
        })
      ).resolves.toEqual({
        exitCode: 1,
        stdout,
        stderr: 'configuration rejected',
        outputTruncated: false
      })
      expect(crossPlatformSpawnMock).toHaveBeenCalledWith(
        resolvePath('/mock/bin/openclaw'),
        ['config', 'validate', '--json'],
        expect.objectContaining({
          env: { PATH: resolvePath('/mock/bin') },
          stdio: ['ignore', 'pipe', 'pipe']
        })
      )
    })

    it('accepts the schema when the command exits non-zero on an experimental warning', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      const schema = createRuntimeConfigSchema()
      queueSpawnResult({
        stdout: JSON.stringify(schema),
        stderr:
          '(node:28108) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n(Use `node --trace-warnings ...` to show where the warning was created)\n',
        exitCode: 1
      })
      await expect(
        (service as any).assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), env: {} })
      ).resolves.toEqual(schema)
    })

    it('reports the real stderr error instead of the experimental warning', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      queueSpawnResult({
        stderr:
          '(node:28108) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n(Use `node --trace-warnings ...` to show where the warning was created)\nError: node:sqlite: unsupported NUL in TEXT\n',
        exitCode: 1
      })
      const error = await (service as any)
        .assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), version: '2026.10.2', env: {} })
        .catch((error: Error) => error)
      expect(error).toMatchObject({ kind: 'schema_check_failed' })
      expect(error.message).toContain('config schema')
      expect(error.message).toContain('exit code 1')
      expect(error.message).toContain('Error: node:sqlite: unsupported NUL in TEXT')
      expect(error.message).not.toContain('ExperimentalWarning')
      expect(error.message).not.toContain('--trace-warnings')
      expect(error.message).not.toMatch(/incompatible|Upgrade OpenClaw/i)
    })

    it('names the detected OpenClaw version in the schema failure', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      queueSpawnResult({
        stderr:
          '(node:28108) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n(Use `node --trace-warnings ...` to show where the warning was created)\nError: node:sqlite: unsupported NUL in TEXT\n',
        exitCode: 1
      })
      await expect(
        (service as any).assertSchemaCapability({
          path: resolvePath('/mock/bin/openclaw'),
          version: '2026.10.2',
          env: {}
        })
      ).rejects.toMatchObject({ kind: 'schema_check_failed', message: expect.stringContaining('2026.10.2') })
    })

    it('falls back to the binary version when the runtime has none', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      queueSpawnResult({
        stderr:
          '(node:28108) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n(Use `node --trace-warnings ...` to show where the warning was created)\nError: node:sqlite: unsupported NUL in TEXT\n',
        exitCode: 1
      })
      queueSpawnResult({ stdout: 'OpenClaw 2026.3.13 (61d171a)\n' })
      await expect(
        (service as any).assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), env: {} })
      ).rejects.toMatchObject({ kind: 'schema_check_failed', message: expect.stringContaining('2026.3.13') })
      expect(crossPlatformSpawnMock.mock.calls[1][1]).toEqual(['--version'])
    })

    it('keeps the schema failure when the version probe also fails', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      queueSpawnResult({ stderr: 'Error: node:sqlite: unsupported NUL in TEXT', exitCode: 1 })
      queueSpawnResult({ stderr: 'boom', exitCode: 1 })
      await expect(
        (service as any).assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), env: {} })
      ).rejects.toMatchObject({ kind: 'schema_check_failed', message: expect.stringContaining('unknown') })
    })

    it.each(['ExperimentalWarning', 'DeprecationWarning', 'TimeoutOverflowWarning', 'Warning'])(
      'skips prefixed %s lines with a deprecation code',
      (warning) => {
        const stderr =
          `  (node:28108) [DEP0005] ${warning}: notice\n  (Use ` +
          '`node --trace-warnings ...` to show where the warning was created)\nError: actual failure'
        expect((service as any).firstMeaningfulStderrLine(stderr)).toEqual({
          kind: 'error',
          line: 'Error: actual failure'
        })
      }
    )

    it('keeps the warning text when stderr carries only warnings', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      queueSpawnResult({
        stderr:
          '(node:28108) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n(Use `node --trace-warnings ...` to show where the warning was created)\n',
        exitCode: 1
      })
      await expect(
        (service as any).assertSchemaCapability({
          path: resolvePath('/mock/bin/openclaw'),
          version: '2026.10.2',
          env: {}
        })
      ).rejects.toMatchObject({
        kind: 'schema_check_failed',
        message: expect.stringContaining(
          'stderr carried only warnings: (node:28108) ExperimentalWarning: SQLite is an experimental feature'
        )
      })
    })

    it('keeps warning continuations out of the schema failure', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      queueSpawnResult({
        stderr:
          'Warning: first\n    extra detail about the warning\n(Use `node --trace-warnings ...` to show where the warning was created)',
        exitCode: 1
      })
      const error = await (service as any)
        .assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), version: '1.0.0', env: {} })
        .catch((error: Error) => error)
      expect(error).toMatchObject({ kind: 'schema_check_failed' })
      expect(error.message).toContain('stderr carried only warnings: Warning: first')
      expect(error.message).not.toContain('extra detail about the warning')
    })

    it.each([
      {
        kind: 'other',
        line: 'openclaw: Node 24.14.0: node:sqlite truncates TEXT at embedded NUL (nodejs/node#61954); use 24.16+/26.1+ or a build with the fix',
        stack: ''
      },
      {
        kind: 'error',
        line: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/opt/openclaw/dist/cli.js' imported from /opt/openclaw/bin.js",
        stack: '\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1234:15)'
      }
    ])('reports the post-warning $kind diagnostic: $line', async ({ kind, line, stack }) => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      const stderr =
        '(node:28108) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n(Use `node --trace-warnings ...` to show where the warning was created)\n' +
        line +
        stack
      queueSpawnResult({ stderr, exitCode: 1 })

      const error = await (service as any)
        .assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), version: '2026.10.2', env: {} })
        .catch((error: Error) => error)
      expect(error).toMatchObject({ kind: 'schema_check_failed' })
      expect(error.message).toContain('exit code 1')
      expect(error.message).toContain(line)
      expect(error.message).not.toContain('ExperimentalWarning')
      expect(error.message).not.toContain('--trace-warnings')
      expect(error.message).not.toContain('stderr carried only warnings')
      expect(error.message).not.toContain('Module._resolveFilename')
      expect((service as any).firstMeaningfulStderrLine(stderr)).toEqual({ kind, line })
    })

    it('reports the fatal diagnostic after a deprecation trailer', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      const line =
        'openclaw: Node 24.14.0: node:sqlite truncates TEXT at embedded NUL (nodejs/node#61954); use 24.16+/26.1+ or a build with the fix'
      const stderr =
        '(node:78903) DeprecationWarning: SQLite is an experimental feature\n(Use `node --trace-deprecation ...` to show where the warning was created)\n' +
        line
      queueSpawnResult({ stderr, exitCode: 1 })

      const error = await (service as any)
        .assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), version: '2026.10.2', env: {} })
        .catch((error: Error) => error)
      expect.soft((service as any).firstMeaningfulStderrLine(stderr)).toEqual({ kind: 'other', line })
      expect.soft(error).toMatchObject({
        kind: 'schema_check_failed',
        message: expect.stringContaining(`config schema check failed with exit code 1: ${line}`)
      })
      expect.soft(error.message).not.toMatch(/trace-deprecation|stderr carried only warnings/)
    })

    it('reports the actual error after an error-shaped warning continuation', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      const stderr =
        '(node:78907) Warning: first\n    Error: warning detail\n(Use `node --trace-warnings ...` to show where the warning was created)\nError: actual schema failure'
      queueSpawnResult({ stderr, exitCode: 1 })

      const error = await (service as any)
        .assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), version: '2026.10.2', env: {} })
        .catch((error: Error) => error)
      expect.soft((service as any).firstMeaningfulStderrLine(stderr)).toEqual({
        kind: 'error',
        line: 'Error: actual schema failure'
      })
      expect.soft(error).toMatchObject({
        kind: 'schema_check_failed',
        message: expect.stringContaining('Error: actual schema failure')
      })
      expect.soft(error.message).not.toContain('warning detail')
    })

    it('keeps an error-shaped warning continuation in a warnings-only block', () => {
      const stderr = '(node:78907) Warning: first\n    Error: warning detail'
      expect((service as any).firstMeaningfulStderrLine(stderr)).toEqual({
        kind: 'warnings-only',
        line: '(node:78907) Warning: first'
      })
    })

    it('ends warning continuations at a stack frame without reporting the frame', () => {
      const stderr = 'Warning: first\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1234:15)'
      expect((service as any).firstMeaningfulStderrLine(stderr)).toEqual({
        kind: 'warnings-only',
        line: 'Warning: first'
      })
      expect((service as any).firstMeaningfulStderrLine(`${stderr}\n    configuration could not be loaded`)).toEqual({
        kind: 'other',
        line: 'configuration could not be loaded'
      })
    })

    it('prefers a bracketed error code over an earlier retained diagnostic', () => {
      const line = 'Error [MODULE_NOT_FOUND]: Cannot find module openclaw'
      expect((service as any).firstMeaningfulStderrLine(`Warning: first\nopenclaw: startup failed\n${line}`)).toEqual({
        kind: 'error',
        line
      })
    })

    it('skips bare Node runtime banners when retaining a diagnostic', () => {
      expect((service as any).firstMeaningfulStderrLine('Node.js v24.14.0\nopenclaw: startup failed')).toEqual({
        kind: 'other',
        line: 'openclaw: startup failed'
      })
    })

    it('does not report stack frames as warnings or errors', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      queueSpawnResult({
        stderr: 'node:internal/modules/cjs/loader:1404\n    at Module._load (node:internal/modules/cjs/loader:1030:12)',
        exitCode: 1
      })
      const error = await (service as any)
        .assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), version: '1.0.0', env: {} })
        .catch((error: Error) => error)
      expect(error).toMatchObject({ kind: 'schema_check_failed' })
      expect(error.message).toContain('config schema check failed with exit code 1')
      expect(error.message).not.toContain('only warnings')
      expect(error.message).not.toContain('node:internal')
    })

    it('does not classify a command phrase in a warning as incompatibility', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      queueSpawnResult({
        stderr: '(node:1) Warning: plugin ignored unknown subcommand legacy\nError: EACCES: permission denied',
        exitCode: 1
      })
      await expect(
        (service as any).assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), version: '1.0.0', env: {} })
      ).rejects.toMatchObject({
        kind: 'schema_check_failed',
        message: expect.stringContaining('EACCES: permission denied')
      })
    })

    it('prefers the version on stdout over a warning on stderr', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      queueSpawnResult({ stderr: 'Error: schema failed', exitCode: 1 })
      queueSpawnResult({ stdout: '2026.3.13\n', stderr: '(node:9) Warning: OpenClaw uses Node.js v24.14.0\n' })
      const error = await (service as any)
        .assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), env: {} })
        .catch((error: Error) => error)
      expect(error).toMatchObject({ kind: 'schema_check_failed', message: expect.stringContaining('2026.3.13') })
      expect(error.message).not.toContain('24.14.0')
    })

    it.each([
      [
        'multiline warning',
        '(node:1) Warning: first\ncontinuation of warning\nError: actual failure\n',
        'Error: actual failure'
      ],
      ['node option error', 'node: bad option: --foo', 'node: bad option: --foo'],
      [
        'unrecognized configuration key',
        'Error: unrecognized configuration key "foo"',
        'unrecognized configuration key'
      ]
    ])('reports the actual schema failure for %s', async (_name, stderr, expected) => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      queueSpawnResult({ stderr, exitCode: 1 })
      await expect(
        (service as any).assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), version: '1.0.0', env: {} })
      ).rejects.toMatchObject({ kind: 'schema_check_failed', message: expect.stringContaining(expected) })
    })

    it.each([
      "error: too many arguments for 'config'. Expected 0 arguments but got 1.",
      'error: too many arguments for "config"',
      'error: unknown subcommand schema',
      'error: unrecognized subcommand schema',
      'error: invalid subcommand schema'
    ])('recognizes unsupported schema command: %s', async (stderr) => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      queueSpawnResult({ stderr, exitCode: 1 })
      await expect(
        (service as any).assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), env: {} })
      ).rejects.toMatchObject({ kind: 'binary_incompatible' })
    })

    it('rejects an array as a schema', async () => {
      schemaCapabilitySpy.mockRestore()
      runOpenClawCommandSpy.mockResolvedValue({ stdout: '[]', stderr: '', exitCode: 0, outputTruncated: false })
      await expect(
        (service as any).assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), env: {} })
      ).rejects.toMatchObject({ kind: 'binary_incompatible' })
    })

    it('reports truncated output even when the schema command fails', async () => {
      schemaCapabilitySpy.mockRestore()
      runOpenClawCommandSpy.mockResolvedValue({ stdout: '{}', stderr: '', exitCode: 1, outputTruncated: true })
      await expect(
        (service as any).assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), env: {} })
      ).rejects.toMatchObject({
        kind: 'binary_incompatible',
        message: expect.stringContaining('config schema output exceeded the capture limit')
      })
    })

    it('does not attribute the Node.js version to OpenClaw', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      queueSpawnResult({ stderr: 'Error: schema failed', exitCode: 1 })
      queueSpawnResult({ stderr: '(node:9) Warning: x\nNode.js v24.14.0\n' })
      const error = await (service as any)
        .assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), env: {} })
        .catch((error: Error) => error)
      expect(error).toMatchObject({ kind: 'schema_check_failed', message: expect.stringContaining('unknown') })
      expect(error.message).not.toContain('24.14.0')
    })

    it('propagates the managed binary version to the runtime', async () => {
      binaryManagerMock.getToolSnapshots.mockResolvedValue({
        openclaw: { availability: { source: 'mise', path: resolvePath('/mock/bin/openclaw'), version: '2026.6.11' } }
      })
      await expect((service as any).resolveOpenClawRuntime()).resolves.toMatchObject({ version: '2026.6.11' })
    })

    it('returns unknown when the version probe times out', async () => {
      runOpenClawCommandSpy.mockRestore()
      const child = createSpawnChild()
      crossPlatformSpawnMock.mockReturnValue(child)
      vi.useFakeTimers()
      const pending = (service as any).detectOpenClawVersion({ path: resolvePath('/mock/bin/openclaw'), env: {} })
      await vi.advanceTimersByTimeAsync(5000)
      await expect(pending).resolves.toBe('unknown')
    })

    it('reports binary incompatibility for invalid JSON with a zero exit code', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      queueSpawnResult({ stdout: 'not json' })
      await expect(
        (service as any).assertSchemaCapability({ path: resolvePath('/mock/bin/openclaw'), env: {} })
      ).rejects.toMatchObject({
        kind: 'binary_incompatible',
        message: expect.stringContaining('config schema did not return valid JSON')
      })
    })

    it('reports binary incompatibility when the schema command is unavailable', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      queueSpawnResult({ stderr: 'error: unknown command schema', exitCode: 1 })

      await expect(
        (service as any).assertSchemaCapability({
          source: 'mise',
          path: resolvePath('/mock/bin/openclaw'),
          version: '1.0.0',
          env: { PATH: resolvePath('/mock/bin') }
        })
      ).rejects.toMatchObject({ kind: 'binary_incompatible' })
      expect(crossPlatformSpawnMock).toHaveBeenCalledWith(
        resolvePath('/mock/bin/openclaw'),
        ['config', 'schema'],
        expect.objectContaining({
          env: { PATH: resolvePath('/mock/bin'), OPENCLAW_CONFIG_PATH: resolvePath('/mock/openclaw/openclaw.json') },
          stdio: ['ignore', 'pipe', 'pipe']
        })
      )
    })

    it('reports schema timeouts without suggesting an incompatible binary and kills the command', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      const child = createSpawnChild()
      crossPlatformSpawnMock.mockReturnValue(child)
      vi.useFakeTimers()

      const pending = (service as any).assertSchemaCapability({
        path: '/mock/bin/openclaw',
        env: { PATH: '/mock/bin' }
      })
      const caught = pending.catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(30000)

      const error = await caught
      expect(error).toMatchObject({
        kind: 'preflight_timeout',
        message: expect.stringContaining('did not return its configuration schema within 30 seconds')
      })
      expect(error.message).not.toMatch(/incompatible|Upgrade OpenClaw/i)
      expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    })

    it('keeps waiting for a slow schema command past 12.5 seconds and times out at 30 seconds', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      const child = createSpawnChild()
      crossPlatformSpawnMock.mockReturnValue(child)
      vi.useFakeTimers()

      const pending = (service as any).assertSchemaCapability({
        path: '/mock/bin/openclaw',
        env: { PATH: '/mock/bin' }
      })
      let settled = false
      void pending.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        }
      )
      const caught = pending.catch((error: unknown) => error)

      await vi.advanceTimersByTimeAsync(12500)
      expect(settled).toBe(false)
      expect(child.kill).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(17500)
      expect(await caught).toMatchObject({ kind: 'preflight_timeout' })
      expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    })

    it('returns the schema timeout message from syncProviderConfig', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      const child = createSpawnChild()
      crossPlatformSpawnMock.mockReturnValue(child)
      vi.useFakeTimers()

      const provider = {
        id: 'openai',
        type: 'openai',
        name: 'OpenAI',
        apiKey: 'sk-test',
        apiHost: 'https://api.openai.com',
        models: [{ id: 'gpt-4o', name: 'GPT-4o' }]
      } as any
      const model = { id: 'gpt-4o', provider: 'openai', name: 'GPT-4o' } as any
      const pending = service.syncProviderConfig(provider, model)
      await vi.advanceTimersByTimeAsync(30000)

      const result = await pending
      expect(result.success).toBe(false)
      const message = 'message' in result ? result.message : ''
      expect(message).toContain('did not return its configuration schema within 30 seconds')
      expect(message).not.toMatch(/incompatible|Upgrade OpenClaw/i)
      expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    })

    it('returns the runtime schema reported by the resolved OpenClaw binary', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      const schema = createRuntimeConfigSchema()
      queueSpawnResult({ stdout: JSON.stringify(schema) })

      await expect(
        (service as any).assertSchemaCapability({
          source: 'mise',
          path: resolvePath('/mock/bin/openclaw'),
          version: '1.0.0',
          env: { PATH: resolvePath('/mock/bin') }
        })
      ).resolves.toEqual(schema)
    })

    it('accepts a runtime schema larger than the diagnostic capture limit', async () => {
      runOpenClawCommandSpy.mockRestore()
      schemaCapabilitySpy.mockRestore()
      const schema = {
        ...createRuntimeConfigSchema(),
        description: 'x'.repeat(1024 * 1024)
      }
      queueSpawnResult({ stdout: JSON.stringify(schema) })

      await expect(
        (service as any).assertSchemaCapability({
          source: 'mise',
          path: resolvePath('/mock/bin/openclaw'),
          version: '1.0.0',
          env: { PATH: resolvePath('/mock/bin') }
        })
      ).resolves.toEqual(schema)
    })

    it('redacts secrets and bounds diagnostic output', () => {
      const basicSecret = 'dXNlcjpwYXNz'
      const customSecret = 'credential with spaces'
      const diagnostic = [
        '{"apiKey":"sk-sensitive-value"}',
        'Authorization: Bearer bearer-sensitive-value',
        `Authorization: Basic ${basicSecret}`,
        `Authorization: Custom ${customSecret}`,
        'x'.repeat(2500)
      ].join('\n')

      const sanitized = (service as any).sanitizeDiagnostic(diagnostic)

      expect(sanitized).not.toContain('sk-sensitive-value')
      expect(sanitized).not.toContain('bearer-sensitive-value')
      expect(sanitized).not.toContain(basicSecret)
      expect(sanitized).not.toContain(customSecret)
      expect(sanitized).toContain('<redacted>')
      expect(sanitized.length).toBeLessThanOrEqual(2000)
    })

    it('runs config validation against the explicit candidate path and accepts a valid invalid report', async () => {
      validateConfigSpy.mockRestore()
      runOpenClawCommandSpy.mockResolvedValue({
        exitCode: 1,
        stdout: JSON.stringify({
          valid: false,
          path: resolvePath('/mock/openclaw/openclaw.json.cherry-candidate-id'),
          issues: [{ path: 'tools.web.fetch.ssrfPolicy', message: 'Unsupported field' }]
        }),
        stderr: 'ignored diagnostic',
        outputTruncated: false
      })
      const runtime = {
        source: 'mise',
        path: resolvePath('/mock/bin/openclaw'),
        version: '1.0.0',
        env: { PATH: resolvePath('/mock/bin'), MISE_DATA_DIR: resolvePath('/mock/mise') }
      }

      await expect(
        (service as any).validateConfig(runtime, resolvePath('/mock/openclaw/openclaw.json.cherry-candidate-id'))
      ).resolves.toEqual({
        valid: false,
        path: resolvePath('/mock/openclaw/openclaw.json.cherry-candidate-id'),
        issues: [{ path: 'tools.web.fetch.ssrfPolicy', message: 'Unsupported field' }],
        warnings: []
      })
      expect(runOpenClawCommandSpy).toHaveBeenCalledWith(
        resolvePath('/mock/bin/openclaw'),
        ['config', 'validate', '--json'],
        {
          PATH: resolvePath('/mock/bin'),
          MISE_DATA_DIR: resolvePath('/mock/mise'),
          OPENCLAW_CONFIG_PATH: resolvePath('/mock/openclaw/openclaw.json.cherry-candidate-id')
        }
      )
    })

    it('accepts a successful OpenClaw validation report without an issues field', () => {
      const path = resolvePath('/mock/openclaw/openclaw.json.cherry-candidate-id')

      expect(
        (service as any).parseValidationResult({
          exitCode: 0,
          stdout: JSON.stringify({ valid: true, path, warnings: [] }),
          stderr: '',
          outputTruncated: false
        })
      ).toEqual({ valid: true, path, issues: [], warnings: [] })
    })

    it.each([1, 0])(
      'accepts a fresh-install missing-config report (file not found, exitCode %i) as missing',
      (exitCode) => {
        const configPath = resolvePath('/mock/openclaw/openclaw.json')

        expect(
          (service as any).parseValidationResult({
            exitCode,
            stdout: JSON.stringify({ valid: false, path: configPath, error: 'file not found' }),
            stderr: '',
            outputTruncated: false
          })
        ).toEqual({ valid: false, missing: true, path: configPath, issues: [], warnings: [] })
      }
    )

    it.each([
      { name: 'missing', reportPath: undefined },
      { name: 'different', reportPath: resolvePath('/mock/openclaw/openclaw.json') }
    ])('rejects a successful validation report with a $name config path', async ({ reportPath }) => {
      validateConfigSpy.mockRestore()
      const candidatePath = resolvePath('/mock/openclaw/openclaw.json.cherry-candidate-id')
      runOpenClawCommandSpy.mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          valid: true,
          ...(reportPath === undefined ? {} : { path: reportPath }),
          warnings: []
        }),
        stderr: '',
        outputTruncated: false
      })

      await expect(
        (service as any).validateConfig(
          { path: resolvePath('/mock/bin/openclaw'), env: { PATH: resolvePath('/mock/bin') } },
          candidatePath
        )
      ).rejects.toMatchObject({ kind: 'binary_incompatible' })
    })

    it('accepts a validation report whose config path resolves to the requested path', async () => {
      validateConfigSpy.mockRestore()
      const candidatePath = resolvePath('/mock/openclaw/openclaw.json.cherry-candidate-id')
      runOpenClawCommandSpy.mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          valid: true,
          path: resolvePath('/mock/openclaw/nested/../openclaw.json.cherry-candidate-id'),
          warnings: []
        }),
        stderr: '',
        outputTruncated: false
      })

      await expect(
        (service as any).validateConfig(
          { path: resolvePath('/mock/bin/openclaw'), env: { PATH: resolvePath('/mock/bin') } },
          candidatePath
        )
      ).resolves.toMatchObject({
        valid: true,
        path: resolvePath('/mock/openclaw/nested/../openclaw.json.cherry-candidate-id')
      })
    })

    it('rejects an invalid validation report that omits the config path as binary incompatible', async () => {
      validateConfigSpy.mockRestore()
      runOpenClawCommandSpy.mockResolvedValueOnce({
        exitCode: 1,
        stdout: JSON.stringify({
          valid: false,
          issues: [{ path: 'models.providers.cherry-openai', message: 'Unsupported field' }]
        }),
        stderr: '',
        outputTruncated: false
      })

      await expect(
        (service as any).validateConfig(
          { path: resolvePath('/mock/bin/openclaw'), env: { PATH: resolvePath('/mock/bin') } },
          resolvePath('/mock/openclaw/openclaw.json.cherry-candidate-id')
        )
      ).rejects.toMatchObject({ kind: 'binary_incompatible' })
    })

    it.each([
      {
        name: 'valid false with missing issues',
        result: { exitCode: 1, stdout: JSON.stringify({ valid: false }), outputTruncated: false }
      },
      {
        name: 'valid false with no issues',
        result: { exitCode: 1, stdout: JSON.stringify({ valid: false, issues: [] }), outputTruncated: false }
      },
      {
        name: 'non-boolean valid field',
        result: { exitCode: 1, stdout: JSON.stringify({ valid: 'false', issues: [] }), outputTruncated: false }
      },
      {
        name: 'non-string issue path',
        result: {
          exitCode: 1,
          stdout: JSON.stringify({ valid: false, issues: [{ path: 1, message: 'bad' }] }),
          outputTruncated: false
        }
      },
      {
        name: 'non-array allowed values',
        result: {
          exitCode: 1,
          stdout: JSON.stringify({
            valid: false,
            issues: [{ path: 'tools.web.fetch', message: 'bad', allowedValues: 'none' }]
          }),
          outputTruncated: false
        }
      },
      {
        name: 'malformed warnings',
        result: {
          exitCode: 0,
          stdout: JSON.stringify({ valid: true, issues: [], warnings: [{ path: 'x', message: 1 }] }),
          outputTruncated: false
        }
      },
      {
        name: 'truncated output',
        result: { exitCode: 0, stdout: JSON.stringify({ valid: true, issues: [] }), outputTruncated: true }
      },
      {
        name: 'valid report with non-zero exit',
        result: { exitCode: 1, stdout: JSON.stringify({ valid: true, issues: [] }), outputTruncated: false }
      }
    ])('rejects $name as a preflight failure without exposing command output', ({ result }) => {
      let thrown: unknown
      try {
        ;(service as any).parseValidationResult({ ...result, stderr: 'apiKey: stderr-secret' })
      } catch (error) {
        thrown = error
      }

      expect(thrown).toMatchObject({ kind: 'preflight_failed' })
      expect((thrown as Error).message).not.toContain(result.stdout)
      expect((thrown as Error).message).not.toContain('stderr-secret')
    })

    it('classifies a rejected Cherry-managed provider field as binary incompatibility', async () => {
      validateConfigSpy.mockResolvedValueOnce({
        valid: false,
        issues: [
          {
            path: 'models.providers.cherry-openai.models.0.contextWindow',
            message: 'Unsupported generated field'
          }
        ],
        warnings: []
      })

      await expect(
        (service as any).assertConfigValid(
          { source: 'mise', path: resolvePath('/mock/bin/openclaw'), env: { PATH: resolvePath('/mock/bin') } },
          resolvePath('/mock/openclaw/openclaw.json.cherry-candidate-id')
        )
      ).rejects.toMatchObject({
        kind: 'binary_incompatible',
        message: expect.stringContaining('incompatible with the generated configuration')
      })
    })

    it.each(['tools.web.fetch.ssrfPolicy', 'gateway.bind'])(
      'keeps rejected user-owned path %s classified as external config',
      async (issuePath) => {
        validateConfigSpy.mockResolvedValueOnce({
          valid: false,
          issues: [{ path: issuePath, message: 'Unsupported external field' }],
          warnings: []
        })

        await expect(
          (service as any).assertConfigValid(
            { source: 'mise', path: resolvePath('/mock/bin/openclaw'), env: { PATH: resolvePath('/mock/bin') } },
            resolvePath('/mock/openclaw/openclaw.json.cherry-candidate-id')
          )
        ).rejects.toMatchObject({
          kind: 'external_config_invalid',
          message: expect.stringContaining("outside Cherry Studio's managed provider section")
        })
      }
    )
  })

  describe('getDashboardUrl', () => {
    it('uses fragment token to keep dashboard auth client-side', () => {
      // @ts-expect-error -- accessing private field for testing
      service.gatewayAuthToken = 'a b+c'

      const url = service.getDashboardUrl()
      expect(url).toBe(`http://127.0.0.1:18790#token=${encodeURIComponent('a b+c')}`)
    })
  })

  describe('gateway health probe', () => {
    it('uses the canonical /healthz endpoint when /health serves HTML', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input)
        if (url.endsWith('/healthz')) {
          return new Response(JSON.stringify({ ok: true, status: 'live' }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        }

        return new Response('<!doctype html><html></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' }
        })
      })

      await expect((service as any).checkGatewayHealthWithError()).resolves.toEqual({ status: 'healthy' })
      expect(fetchSpy).toHaveBeenCalledWith(
        'http://127.0.0.1:18790/healthz',
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      )
    })

    it('reports an HTML health response without exposing a JSON parser error', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('<!doctype html><html></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' }
        })
      )

      await expect((service as any).checkGatewayHealthWithError()).resolves.toEqual({
        status: 'unhealthy',
        error: 'Invalid JSON from /healthz (text/html)'
      })
    })
  })

  // ─── getStatus ───────────────────────────────────────────────

  describe('getStatus', () => {
    it('returns "starting" immediately without probing health', async () => {
      ;(service as any).gatewayStatus = 'starting'

      const result = await service.getStatus()

      expect(result).toEqual({ status: 'starting', port: 18790 })
      expect(checkHealthSpy).not.toHaveBeenCalled()
    })

    it('detects externally running gateway when stopped', async () => {
      ;(service as any).gatewayStatus = 'stopped'
      checkHealthSpy.mockResolvedValue({ status: 'healthy', gatewayPort: 18790 })

      const result = await service.getStatus()

      expect(result).toEqual({ status: 'running', port: 18790 })
    })

    it('detects externally running gateway when in error state', async () => {
      ;(service as any).gatewayStatus = 'error'
      checkHealthSpy.mockResolvedValue({ status: 'healthy', gatewayPort: 18790 })

      const result = await service.getStatus()

      expect(result).toEqual({ status: 'running', port: 18790 })
    })

    it('detects crashed gateway and transitions running → stopped', async () => {
      ;(service as any).gatewayStatus = 'running'
      checkHealthSpy.mockResolvedValue({ status: 'unhealthy', gatewayPort: 18790 })

      const result = await service.getStatus()

      expect(result).toEqual({ status: 'stopped', port: 18790 })
    })

    it('stays running when health probe is healthy', async () => {
      ;(service as any).gatewayStatus = 'running'
      checkHealthSpy.mockResolvedValue({ status: 'healthy', gatewayPort: 18790 })

      const result = await service.getStatus()

      expect(result).toEqual({ status: 'running', port: 18790 })
    })

    it('stays stopped when health probe is unhealthy', async () => {
      ;(service as any).gatewayStatus = 'stopped'
      checkHealthSpy.mockResolvedValue({ status: 'unhealthy', gatewayPort: 18790 })

      const result = await service.getStatus()

      expect(result).toEqual({ status: 'stopped', port: 18790 })
    })

    it('stays in error when health probe is unhealthy', async () => {
      ;(service as any).gatewayStatus = 'error'
      checkHealthSpy.mockResolvedValue({ status: 'unhealthy', gatewayPort: 18790 })

      const result = await service.getStatus()

      expect(result).toEqual({ status: 'error', port: 18790 })
    })

    it('discards a probe that resolves after a transition completed mid-flight', async () => {
      ;(service as any).gatewayStatus = 'stopped'
      let resolveProbe!: (value: { status: string; gatewayPort: number }) => void
      checkHealthSpy.mockImplementationOnce(() => new Promise((resolve) => (resolveProbe = resolve)))

      const pending = service.getStatus()
      ;(service as any).setGatewayStatus('starting') // startGateway began while the probe was pending
      resolveProbe({ status: 'healthy', gatewayPort: 18790 })

      // Returns the newer authoritative state instead of reviving 'running' from the stale probe.
      await expect(pending).resolves.toEqual({ status: 'starting', port: 18790 })
      expect(cacheSetSharedMock).not.toHaveBeenCalledWith('feature.openclaw.gateway_status', 'running')
    })
  })

  // ─── startGateway ────────────────────────────────────────────

  describe('startGateway', () => {
    it('resolves a system OpenClaw through BinaryManager availability', async () => {
      binaryManagerMock.getToolSnapshots.mockResolvedValue({
        openclaw: { name: 'openclaw', availability: { source: 'system', path: resolvePath('/usr/local/bin/openclaw') } }
      })

      await expect((service as any).findOpenClawBinary()).resolves.toEqual({
        source: 'system',
        path: resolvePath('/usr/local/bin/openclaw')
      })
      expect(binaryManagerMock.getToolSnapshots).toHaveBeenCalledWith(['openclaw'])
    })

    it('fails startup without spawning when the agent installation is being updated', async () => {
      launchLeaseMock.mockImplementationOnce(() => {
        throw new Error('Local agent is being updated')
      })

      await expect(service.startGateway()).resolves.toEqual({
        success: false,
        message: 'Local agent is being updated'
      })
      expect(startAndWaitSpy).not.toHaveBeenCalled()
    })

    it('rejects concurrent startup calls', async () => {
      ;(service as any).gatewayStatus = 'starting'

      const result = await service.startGateway()

      expect(result).toEqual({ success: false, message: 'Gateway is already starting' })
    })

    it('rejects overlapping startGateway calls while preflight is still running', async () => {
      let resolveBinary!: (value: { source: 'mise'; path: string }) => void
      findBinarySpy.mockImplementationOnce(() => new Promise((resolve) => (resolveBinary = resolve)))
      checkPortOpenSpy.mockResolvedValue(false)
      startAndWaitSpy.mockResolvedValue(undefined)

      const first = service.startGateway()
      await expect(service.startGateway()).resolves.toEqual({ success: false, message: 'Gateway is already starting' })

      resolveBinary({ source: 'mise', path: resolvePath('/mock/bin/openclaw') })
      await expect(first).resolves.toEqual({ success: true })
      expect(startAndWaitSpy).toHaveBeenCalledTimes(1)
    })

    it('cancels preflight on stop before a gateway can be spawned', async () => {
      const binary = Promise.withResolvers<{ source: 'mise'; path: string }>()
      findBinarySpy.mockReturnValueOnce(binary.promise)
      checkPortOpenSpy.mockResolvedValue(false)
      startAndWaitSpy.mockResolvedValue(undefined)

      const starting = service.startGateway()
      await vi.waitFor(() => expect(findBinarySpy).toHaveBeenCalledOnce())
      const stopping = service.stopGateway()
      binary.resolve({ source: 'mise', path: resolvePath('/mock/bin/openclaw') })

      await expect(starting).resolves.toMatchObject({ success: false })
      await expect(stopping).resolves.toEqual({ success: true })
      expect(startAndWaitSpy).not.toHaveBeenCalled()
      expect(service.isRunning()).toBe(false)
    })

    it('stops a starting gateway once and waits for its delayed exit', async () => {
      vi.useFakeTimers()
      const child = Object.assign(createSpawnChild(), { exitCode: null, signalCode: null })
      startAndWaitSpy.mockRestore()
      checkPortOpenSpy.mockResolvedValue(false)
      crossPlatformSpawnMock.mockReturnValue(child)
      vi.spyOn(service as any, 'checkGatewayHealthWithError').mockResolvedValue({
        status: 'unhealthy',
        error: 'refused'
      })
      terminateProcessTreeMock.mockImplementation(async () => {
        setTimeout(() => child.emit('exit', null, 'SIGKILL'), 25)
      })

      const starting = service.startGateway()
      await vi.advanceTimersByTimeAsync(1000)
      const stopping = service.stopGateway()
      await vi.advanceTimersByTimeAsync(25)

      await expect(starting).resolves.toMatchObject({ success: false })
      await expect(stopping).resolves.toEqual({ success: true })
      expect(terminateProcessTreeMock).toHaveBeenCalledOnce()
      expect(processManager.get('openclaw-gateway')).toBeUndefined()
      expect(service.isRunning()).toBe(false)
    })

    it('discards a healthy response that arrives after the gateway closed without an exit event', async () => {
      vi.useFakeTimers()
      const child = Object.assign(createSpawnChild(), { exitCode: null, signalCode: null })
      const health = Promise.withResolvers<{ status: 'healthy' }>()
      startAndWaitSpy.mockRestore()
      checkPortOpenSpy.mockResolvedValue(false)
      crossPlatformSpawnMock.mockReturnValue(child)
      const probe = vi.spyOn(service as any, 'checkGatewayHealthWithError').mockReturnValue(health.promise)

      const starting = service.startGateway()
      await vi.advanceTimersByTimeAsync(1000)
      expect(probe).toHaveBeenCalledOnce()
      child.emit('close', 1, null)
      health.resolve({ status: 'healthy' })

      await expect(starting).resolves.toMatchObject({ success: false })
      expect(cacheSetSharedMock).toHaveBeenCalledWith('feature.openclaw.gateway_owned', false)
      expect(processManager.get('openclaw-gateway')).toBeUndefined()
      expect(service.isRunning()).toBe(false)
      expect(terminateProcessTreeMock).not.toHaveBeenCalled()
    })

    it('serializes concurrent acquireGateway calls and stops only after the last lease disposes', async () => {
      let resolveStart!: (value: { success: true }) => void
      const startSpy = vi
        .spyOn(service, 'startGateway')
        .mockImplementationOnce(() => new Promise((resolve) => (resolveStart = resolve)))
      const stopSpy = vi.spyOn(service, 'stopGateway').mockResolvedValue({ success: true })

      const firstPromise = service.acquireGateway(new AbortController().signal)
      const secondPromise = service.acquireGateway(new AbortController().signal)
      await Promise.resolve()
      expect(startSpy).toHaveBeenCalledTimes(1)

      resolveStart({ success: true })
      const [firstLease, secondLease] = await Promise.all([firstPromise, secondPromise])

      expect(startSpy).toHaveBeenCalledTimes(1)
      await firstLease.dispose()
      expect(stopSpy).not.toHaveBeenCalled()
      await secondLease.dispose()
      expect(stopSpy).toHaveBeenCalledTimes(1)
    })

    it('keeps a manually started gateway running after an ACP lease closes', async () => {
      const child = Object.assign(createSpawnChild(), { exitCode: null, signalCode: null })
      let listening = false
      startAndWaitSpy.mockRestore()
      crossPlatformSpawnMock.mockImplementation(() => {
        listening = true
        return child
      })
      terminateProcessTreeMock.mockImplementation(async () => {
        listening = false
        child.emit('exit', 0)
      })
      checkPortOpenSpy.mockImplementation(async () => listening)
      checkHealthSpy.mockResolvedValue({ status: 'healthy', gatewayPort: 18790 })
      vi.spyOn(service as any, 'checkGatewayHealthWithError').mockResolvedValue({ status: 'healthy' })
      vi.useFakeTimers()

      const started = service.startGateway()
      await vi.advanceTimersByTimeAsync(1000)
      await expect(started).resolves.toEqual({ success: true })

      const lease = await service.acquireGateway(new AbortController().signal)
      await lease.dispose()

      expect(listening).toBe(true)
      await expect(service.stopGateway()).resolves.toEqual({ success: true })
      expect(listening).toBe(false)
    })

    it('rejects an invalid formal config before checking or stopping the gateway port', async () => {
      checkPortOpenSpy.mockResolvedValue(true)
      checkHealthSpy.mockResolvedValue({ status: 'healthy', gatewayPort: 18790 })
      const stopGatewaySpy = vi.spyOn(service, 'stopGateway').mockResolvedValue({ success: true })
      validateConfigSpy.mockResolvedValueOnce({
        valid: false,
        path: resolvePath('/mock/openclaw/openclaw.json'),
        issues: [{ path: 'tools.web.fetch.ssrfPolicy', message: 'Unrecognized key' }],
        warnings: []
      })

      const result = await service.startGateway()

      expect(result.success).toBe(false)
      expect(validateConfigSpy).toHaveBeenCalledWith(expect.any(Object), resolvePath('/mock/openclaw/openclaw.json'))
      expect(checkPortOpenSpy).not.toHaveBeenCalled()
      expect(stopGatewaySpy).not.toHaveBeenCalled()
      expect(startAndWaitSpy).not.toHaveBeenCalled()
    })

    it('retains a healthy chat-started gateway for the WebUI when config preflight is unavailable', async () => {
      const child = Object.assign(createSpawnChild(), { exitCode: null, signalCode: null })
      startAndWaitSpy.mockRestore()
      crossPlatformSpawnMock.mockReturnValue(child)
      checkPortOpenSpy.mockResolvedValueOnce(false).mockResolvedValue(true)
      checkHealthSpy.mockResolvedValue({ status: 'healthy', gatewayPort: 18790 })
      vi.spyOn(service as any, 'checkGatewayHealthWithError').mockResolvedValue({ status: 'healthy' })
      vi.useFakeTimers()

      const acquiring = service.acquireGateway(new AbortController().signal)
      await vi.advanceTimersByTimeAsync(1000)
      const lease = await acquiring
      validateConfigSpy.mockRejectedValueOnce(new Error('OpenClaw preflight command timed out'))
      const stopSpy = vi.spyOn(service, 'stopGateway')

      await expect(service.startGateway()).resolves.toEqual({ success: true })
      await lease.dispose()

      expect(validateConfigSpy).toHaveBeenCalledTimes(1)
      expect(crossPlatformSpawnMock).toHaveBeenCalledTimes(1)
      expect(stopSpy).not.toHaveBeenCalled()
    })

    it('runs formal config validation with the explicit OpenClaw config path', async () => {
      validateConfigSpy.mockRestore()
      runOpenClawCommandSpy.mockReset()
      runOpenClawCommandSpy.mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          valid: true,
          path: resolvePath('/mock/openclaw/openclaw.json'),
          issues: [],
          warnings: []
        }),
        stderr: '',
        outputTruncated: false
      })
      checkPortOpenSpy.mockResolvedValue(false)
      startAndWaitSpy.mockResolvedValue(undefined)

      await expect(service.startGateway()).resolves.toEqual({ success: true })

      expect(runOpenClawCommandSpy.mock.calls[0][2]).toMatchObject({
        OPENCLAW_CONFIG_PATH: resolvePath('/mock/openclaw/openclaw.json')
      })
    })

    it('bootstraps minimal local gateway config and starts when openclaw.json does not exist yet', async () => {
      validateConfigSpy.mockRestore()
      const freshConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-fresh-'))
      vi.mocked(application.getPath).mockReturnValue(freshConfigDir)
      const formalPath = path.join(freshConfigDir, 'openclaw.json')
      runOpenClawCommandSpy.mockReset()
      runOpenClawCommandSpy
        .mockResolvedValueOnce({
          exitCode: 1,
          stdout: JSON.stringify({ valid: false, path: formalPath, error: 'file not found' }),
          stderr: '',
          outputTruncated: false
        })
        .mockImplementationOnce(async (_path, _args, env) => ({
          exitCode: 0,
          stdout: JSON.stringify({ valid: true, path: env.OPENCLAW_CONFIG_PATH, warnings: [] }),
          stderr: '',
          outputTruncated: false
        }))
      checkPortOpenSpy.mockResolvedValue(false)
      startAndWaitSpy.mockResolvedValue(undefined)

      try {
        await expect(service.startGateway()).resolves.toEqual({ success: true })

        const written = JSON.parse(fs.readFileSync(formalPath, 'utf-8'))
        expect(written).toMatchObject({
          gateway: { mode: 'local', port: 18790, auth: { token: expect.any(String) } },
          update: { checkOnStart: false }
        })
        expect(written.gateway.auth.token.length).toBeGreaterThan(10)
      } finally {
        fs.rmSync(freshConfigDir, { recursive: true, force: true })
      }
    })

    it('spawns a system OpenClaw with the raw user environment and formal config path', async () => {
      const child = createSpawnChild()
      checkPortOpenSpy.mockResolvedValue(false)
      findBinarySpy.mockResolvedValue({ source: 'system', path: resolvePath('/usr/local/bin/openclaw') })
      startAndWaitSpy.mockRestore()
      crossPlatformSpawnMock.mockReturnValue(child)
      vi.spyOn(service as any, 'checkGatewayHealthWithError').mockResolvedValue({
        status: 'healthy',
        gatewayPort: 18790
      })
      vi.useFakeTimers()

      const started = service.startGateway()
      await vi.advanceTimersByTimeAsync(1000)

      await expect(started).resolves.toEqual({ success: true })
      expect(crossPlatformSpawnMock).toHaveBeenCalledWith(
        resolvePath('/usr/local/bin/openclaw'),
        ['gateway', 'run'],
        expect.objectContaining({
          env: {
            PATH: [resolvePath('/usr/local/bin'), resolvePath('/usr/bin')].join(path.delimiter),
            MISE_DATA_DIR: resolvePath('/user/mise'),
            OPENCLAW_CONFIG_PATH: resolvePath('/mock/openclaw/openclaw.json'),
            OPENCLAW_NO_AUTO_UPDATE: '1'
          }
        })
      )
      expect(child.unref).toHaveBeenCalledOnce()
    })

    it('accepts a gateway whose cold start takes longer than 30 seconds', async () => {
      startAndWaitSpy.mockRestore()
      checkPortOpenSpy.mockResolvedValue(false)
      crossPlatformSpawnMock.mockReturnValue(createSpawnChild())
      vi.useFakeTimers()
      const readyAt = Date.now() + 35_000
      vi.spyOn(service as any, 'checkGatewayHealthWithError').mockImplementation(async () =>
        Date.now() >= readyAt ? { status: 'healthy' } : { status: 'unhealthy', error: 'Connection refused' }
      )

      const started = service.startGateway()
      await vi.advanceTimersByTimeAsync(35_000)
      await expect(started).resolves.toEqual({ success: true })
    })

    it('spawns a managed OpenClaw with the refreshed environment and formal config path', async () => {
      const child = createSpawnChild()
      checkPortOpenSpy.mockResolvedValue(false)
      findBinarySpy.mockResolvedValue({ source: 'mise', path: resolvePath('/mock/bin/openclaw'), version: '1.0.0' })
      startAndWaitSpy.mockRestore()
      crossPlatformSpawnMock.mockReturnValue(child)
      vi.spyOn(service as any, 'checkGatewayHealthWithError').mockResolvedValue({
        status: 'healthy',
        gatewayPort: 18790
      })
      vi.useFakeTimers()

      const started = service.startGateway()
      await vi.advanceTimersByTimeAsync(1000)

      await expect(started).resolves.toEqual({ success: true })
      expect(crossPlatformSpawnMock).toHaveBeenCalledWith(
        resolvePath('/mock/bin/openclaw'),
        ['gateway', 'run'],
        expect.objectContaining({
          env: {
            PATH: [resolvePath('/mock/bin'), resolvePath('/usr/bin')].join(path.delimiter),
            MISE_DATA_DIR: resolvePath('/mock/mise'),
            OPENCLAW_CONFIG_PATH: resolvePath('/mock/openclaw/openclaw.json'),
            OPENCLAW_NO_AUTO_UPDATE: '1'
          }
        })
      )
      expect(child.unref).toHaveBeenCalledOnce()
    })

    it('launches a system OpenClaw .cmd through the process runner on Windows', async () => {
      platformMock.isWin = true
      const child = createSpawnChild()
      crossPlatformSpawnMock.mockReturnValue(child)
      vi.spyOn(service as any, 'checkGatewayHealthWithError').mockResolvedValue({
        status: 'healthy',
        gatewayPort: 18790
      })
      vi.useFakeTimers()

      const started = (service as any).startAndWaitForGateway('C:\\Users\\V\\AppData\\Roaming\\npm\\openclaw.cmd', {
        Path: 'C:\\Windows\\System32'
      })
      await vi.advanceTimersByTimeAsync(1000)

      await expect(started).resolves.toBeUndefined()
      expect(crossPlatformSpawnMock).toHaveBeenCalledWith(
        'C:\\Users\\V\\AppData\\Roaming\\npm\\openclaw.cmd',
        ['gateway', 'run'],
        expect.objectContaining({
          detached: false,
          env: {
            Path: 'C:\\Windows\\System32',
            OPENCLAW_CONFIG_PATH: resolvePath('/mock/openclaw/openclaw.json'),
            OPENCLAW_NO_AUTO_UPDATE: '1'
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        })
      )
      expect(child.unref).toHaveBeenCalledOnce()
    })

    it('strips proxy variables from the gateway spawn env without mutating the source shellEnv', async () => {
      const child = createSpawnChild()
      startAndWaitSpy.mockRestore()
      crossPlatformSpawnMock.mockReturnValue(child)
      vi.spyOn(service as any, 'checkGatewayHealthWithError').mockResolvedValue({
        status: 'healthy',
        gatewayPort: 18790
      })
      vi.useFakeTimers()

      const shellEnv = {
        PATH: [resolvePath('/usr/local/bin'), resolvePath('/usr/bin')].join(path.delimiter),
        HTTP_PROXY: 'socks5://127.0.0.1:1080',
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        http_proxy: 'socks5://127.0.0.1:1080',
        ALL_PROXY: 'socks5://127.0.0.1:1080',
        SOCKS_PROXY: 'socks5://127.0.0.1:1080',
        NO_PROXY: 'localhost',
        GRPC_PROXY: 'http://proxy.example',
        CHERRY_STUDIO_NODE_PROXY_RULES: 'socks5://127.0.0.1:1080',
        CHERRY_STUDIO_NODE_PROXY_BYPASS_RULES: 'localhost',
        USER_DEFINED_TOKEN: 'keep-me',
        MISE_DATA_DIR: resolvePath('/user/mise')
      }
      const sourceSnapshot = { ...shellEnv }

      const started = (service as any).startAndWaitForGateway(resolvePath('/usr/local/bin/openclaw'), shellEnv)
      await vi.advanceTimersByTimeAsync(1000)
      await expect(started).resolves.toBeUndefined()

      expect(crossPlatformSpawnMock.mock.calls[0][2].env).toEqual({
        PATH: [resolvePath('/usr/local/bin'), resolvePath('/usr/bin')].join(path.delimiter),
        USER_DEFINED_TOKEN: 'keep-me',
        MISE_DATA_DIR: resolvePath('/user/mise'),
        OPENCLAW_CONFIG_PATH: resolvePath('/mock/openclaw/openclaw.json'),
        OPENCLAW_NO_AUTO_UPDATE: '1'
      })
      expect(shellEnv).toEqual(sourceSnapshot)
    })

    async function startSpawnedGateway(health: 'healthy' | 'unhealthy') {
      const child = Object.assign(createSpawnChild(), {
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null
      })
      startAndWaitSpy.mockRestore()
      crossPlatformSpawnMock.mockReturnValue(child)
      vi.spyOn(service as any, 'checkGatewayHealthWithError').mockResolvedValue({ status: health, error: 'refused' })
      vi.useFakeTimers()
      const started: Promise<void> = (service as any).startAndWaitForGateway(resolvePath('/usr/local/bin/openclaw'), {})
      return { child, started }
    }

    function gatewayExitWarnings() {
      return mockMainLoggerService.warn.mock.calls.filter(
        ([message]) => message === 'OpenClaw gateway exited unexpectedly'
      )
    }

    it('reports the stderr of a gateway that crashes before becoming healthy', async () => {
      const { child, started } = await startSpawnedGateway('unhealthy')
      const failure = expect(started).rejects.toThrow('Error: missing gateway.mode')

      child.stderr.write('Error: missing gateway.mode\n')
      await vi.advanceTimersByTimeAsync(0)
      child.emit('exit', 1, null)
      await vi.advanceTimersByTimeAsync(1000)

      await failure
    })

    it.each([
      ['succeeds', async () => {}],
      [
        'fails',
        async () => {
          throw new Error('taskkill failed')
        }
      ]
    ])(
      'terminates a gateway that never became healthy and keeps the timeout error when the kill %s',
      async (_, kill) => {
        const { child, started } = await startSpawnedGateway('unhealthy')
        terminateProcessTreeMock.mockImplementation(kill)
        const failure = expect(started).rejects.toThrow('Gateway failed to start within')

        await vi.advanceTimersByTimeAsync(60_000)

        await failure
        expect(terminateProcessTreeMock).toHaveBeenCalledWith(child, true, 'OpenClaw gateway')
      }
    )

    it('logs the recent output of a running gateway that exits on its own, without retaining all of it', async () => {
      const { child, started } = await startSpawnedGateway('healthy')
      await vi.advanceTimersByTimeAsync(1000)
      await started
      mockMainLoggerService.warn.mockClear()

      child.stdout.write('request handled\n'.repeat(100_000))
      child.stderr.write('Error: gateway ran out of memory\n')
      await vi.advanceTimersByTimeAsync(0)
      child.emit('exit', 1, null)
      child.emit('close', 1, null)

      const [[, context]] = gatewayExitWarnings()
      expect(context).toMatchObject({ code: 1, signal: null })
      expect(context.stderr).toContain('Error: gateway ran out of memory')
      expect(context.stdout).toContain('request handled')
      expect(context.stdout.length).toBeLessThan(16 * 1024)
    })

    it('does not report a gateway that Cherry stopped as an unexpected exit', async () => {
      const { child, started } = await startSpawnedGateway('healthy')
      await vi.advanceTimersByTimeAsync(1000)
      await started
      mockMainLoggerService.warn.mockClear()
      checkPortOpenSpy.mockResolvedValue(false)
      terminateProcessTreeMock.mockImplementation(async () => {
        child.signalCode = 'SIGKILL'
        child.emit('exit', null, 'SIGKILL')
        child.emit('close', null, 'SIGKILL')
      })

      await expect(service.stopGateway()).resolves.toEqual({ success: true })

      expect(terminateProcessTreeMock).toHaveBeenCalledWith(child, true, 'OpenClaw gateway', DEFAULT_KILL_TIMEOUT_MS)
      expect(gatewayExitWarnings()).toEqual([])
    })

    it('reuses a healthy externally started gateway', async () => {
      checkPortOpenSpy.mockResolvedValue(true)
      checkHealthSpy.mockResolvedValue({ status: 'healthy', gatewayPort: 18790 })
      findBinarySpy.mockResolvedValue({ source: 'mise', path: resolvePath('/mock/bin/openclaw'), version: '1.0.0' })
      startAndWaitSpy.mockRejectedValue(new Error('Cannot bind an occupied port'))

      const result = await service.startGateway()

      expect(result).toEqual({ success: true })
      expect((service as any).gatewayStatus).toBe('running')
    })

    it('fails when port is in use by another application', async () => {
      checkPortOpenSpy.mockResolvedValue(true)
      checkHealthSpy.mockResolvedValue({ status: 'unhealthy', gatewayPort: 18790 })

      const result = await service.startGateway()

      expect(result.success).toBe(false)
      expect('message' in result && result.message).toContain('already in use')
    })

    it('fails when binary is not found', async () => {
      checkPortOpenSpy.mockResolvedValue(false)
      findBinarySpy.mockResolvedValue(null)

      const result = await service.startGateway()

      expect(result).toEqual({
        success: false,
        message: 'OpenClaw binary not found. Please install OpenClaw first.'
      })
    })

    it('transitions to running on successful start', async () => {
      checkPortOpenSpy.mockResolvedValue(false)
      findBinarySpy.mockResolvedValue({ source: 'mise', path: resolvePath('/mock/bin/openclaw'), version: '1.0.0' })
      startAndWaitSpy.mockResolvedValue(undefined)

      const result = await service.startGateway()

      expect(result).toEqual({ success: true })
      expect((service as any).gatewayStatus).toBe('running')
    })

    it('transitions to error when start fails', async () => {
      checkPortOpenSpy.mockResolvedValue(false)
      findBinarySpy.mockResolvedValue({ source: 'mise', path: resolvePath('/mock/bin/openclaw'), version: '1.0.0' })
      startAndWaitSpy.mockRejectedValue(new Error('Gateway timeout'))

      const result = await service.startGateway()

      expect(result).toEqual({ success: false, message: 'Gateway timeout' })
      expect((service as any).gatewayStatus).toBe('error')
    })

    it('sets status to starting during startup', async () => {
      checkPortOpenSpy.mockResolvedValue(false)
      findBinarySpy.mockResolvedValue({ source: 'mise', path: resolvePath('/mock/bin/openclaw'), version: '1.0.0' })

      let statusDuringStart: string | undefined
      startAndWaitSpy.mockImplementation(async () => {
        statusDuringStart = (service as any).gatewayStatus
      })

      await service.startGateway()

      expect(statusDuringStart).toBe('starting')
    })

    it('uses custom port when provided', async () => {
      checkPortOpenSpy.mockResolvedValue(false)
      findBinarySpy.mockResolvedValue({ source: 'mise', path: resolvePath('/mock/bin/openclaw'), version: '1.0.0' })
      startAndWaitSpy.mockResolvedValue(undefined)

      await service.startGateway(9999)

      expect((service as any).gatewayPort).toBe(9999)
    })
  })

  // ─── stopGateway ─────────────────────────────────────────────

  describe('stopGateway', () => {
    function mockGatewayListeners(windows: boolean, commandLine: string | Error) {
      platformMock.isWin = windows
      ;(service as any).gatewayPort = 1879
      const listeners = new Map([
        [12341, 1879],
        [12342, 18790]
      ])
      const netstat = () =>
        [...listeners].map(([pid, port]) => `  TCP  127.0.0.1:${port}  0.0.0.0:0  LISTENING  ${pid}`).join('\n')
      const command = (file: string, args: string[] = []) => {
        if (file === 'netstat') return netstat()
        if (file === 'ps' || file === 'powershell.exe') {
          if (commandLine instanceof Error) throw commandLine
          return commandLine
        }
        if (file === 'lsof') {
          const port = Number(args.find((arg) => arg.startsWith('-iTCP:'))?.split(':')[1])
          return [...listeners]
            .filter(([, listeningPort]) => listeningPort === port)
            .map(([pid]) => pid)
            .join('\n')
        }
        if (file === 'taskkill') listeners.delete(Number(args[args.indexOf('/PID') + 1]))
        return ''
      }
      execFileSyncMock.mockImplementation(command)
      execSyncMock.mockImplementation((text: string) => {
        if (text.startsWith('pkill')) listeners.clear()
        else if (text.startsWith('netstat')) return netstat()
        else command(text.split(' ')[0], text.split(' ').slice(1))
        return ''
      })
      vi.spyOn(process, 'kill').mockImplementation((pid) => {
        listeners.delete(pid)
        return true
      })
      checkPortOpenSpy.mockImplementation(async (port: number) => [...listeners.values()].includes(port))
      return listeners
    }

    it.each([
      [false, 'active'],
      [true, 'active'],
      [false, 'exited'],
      [true, 'exited'],
      [false, 'different-port'],
      [true, 'different-port']
    ] as const)('retains spawned gateway ownership after argv changes (Windows: %s, %s)', async (windows, state) => {
      vi.useFakeTimers()
      const listeners = mockGatewayListeners(windows, 'openclaw')
      listeners.delete(12341)
      const child = Object.assign(createSpawnChild(), {
        pid: 12341,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null
      })
      startAndWaitSpy.mockRestore()
      crossPlatformSpawnMock.mockReturnValue(child)
      vi.spyOn(service as any, 'checkGatewayHealthWithError').mockResolvedValue({ status: 'healthy' })
      crossPlatformSpawnMock.mockImplementationOnce(() => {
        listeners.set(child.pid, 1879)
        return child
      })
      terminateProcessTreeMock.mockImplementation(async (owned) => {
        if (owned !== child) throw new Error('An unrelated process handle was selected')
        listeners.delete(owned.pid)
        owned.signalCode = 'SIGKILL'
        owned.emit('exit', null, 'SIGKILL')
        owned.emit('close', null, 'SIGKILL')
      })

      const started = service.startGateway()
      await vi.advanceTimersByTimeAsync(1000)
      await expect(started).resolves.toEqual({ success: true })
      if (state === 'exited') {
        child.exitCode = 0
        child.emit('exit', 0, null)
      } else if (state === 'different-port') {
        ;(service as any).gatewayPort = 18790
      }
      const stopped = service.stopGateway()
      await vi.runAllTimersAsync()

      await expect(stopped).resolves.toMatchObject({ success: true })
      expect([...listeners]).toEqual(
        state !== 'exited'
          ? [[12342, 18790]]
          : [
              [12342, 18790],
              [12341, 1879]
            ]
      )
    })

    it.each([
      [false, 'openclaw-gateway'],
      [false, '/usr/local/bin/openclaw gateway run --force'],
      [false, '/usr/bin/node /opt/node_modules/openclaw/openclaw.mjs gateway run'],
      [
        true,
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\Program Files\\node_modules\\openclaw\\dist\\index.js" gateway run'
      ],
      [true, 'C:\\tools\\bun.exe C:\\tools\\node_modules\\openclaw\\openclaw.mjs gateway run'],
      [true, 'C:\\tools\\openclaw.exe gateway run']
    ] as const)(
      'keeps external gateways listening when stopping or preparing to uninstall (Windows: %s, %s)',
      async (windows, commandLine) => {
        const listeners = mockGatewayListeners(windows, commandLine)

        await expect(service.stopGateway()).resolves.toEqual({ success: true })
        await expect(service.stopGateway({ requirePortFree: true })).resolves.toMatchObject({ success: false })
        expect([...listeners]).toEqual([
          [12341, 1879],
          [12342, 18790]
        ])
      }
    )

    it.each([false, true])(
      'preserves unrelated and unreadable listeners on the configured port (Windows: %s)',
      async (windows) => {
        vi.useFakeTimers()
        for (const commandLine of [
          'openclaw',
          '/usr/bin/node /workspace/server.js',
          '/usr/bin/node /workspace/server.js openclaw gateway',
          '/usr/bin/node /workspace/openclaw-helper.js gateway',
          '/usr/bin/node /opt/node_modules/openclaw/openclaw.mjs doctor',
          '',
          new Error('process metadata unavailable')
        ]) {
          const listeners = mockGatewayListeners(windows, commandLine)
          const result = service.stopGateway()
          await vi.runAllTimersAsync()

          await expect(result).resolves.toMatchObject({ success: true })
          expect([...listeners]).toEqual([
            [12341, 1879],
            [12342, 18790]
          ])
        }
      }
    )

    it.each([false, true])(
      'leaves another application alive on shutdown when no gateway was started (Windows: %s)',
      async (windows) => {
        vi.useFakeTimers()
        const listeners = mockGatewayListeners(windows, '/usr/bin/node /workspace/server.js')

        const stopped = (service as any).onStop()
        await vi.runAllTimersAsync()
        await stopped

        expect([...listeners]).toEqual([
          [12341, 1879],
          [12342, 18790]
        ])
      }
    )

    it.each([false, true])(
      'preserves an externally started gateway during application shutdown (Windows: %s)',
      async (windows) => {
        const listeners = mockGatewayListeners(
          windows,
          windows
            ? 'C:\\tools\\node.exe C:\\tools\\node_modules\\openclaw\\openclaw.mjs gateway run'
            : 'openclaw-gateway'
        )

        await (service as any).onStop()

        expect([...listeners]).toEqual([
          [12341, 1879],
          [12342, 18790]
        ])
      }
    )

    it.each([
      [false, false],
      [true, false],
      [false, true],
      [true, true]
    ] as const)(
      'shutdown stops only a live spawned gateway after a port change (Windows: %s, exited: %s)',
      async (windows, exited) => {
        vi.useFakeTimers()
        const listeners = mockGatewayListeners(
          windows,
          windows ? 'C:\\tools\\openclaw.exe gateway run' : 'openclaw-gateway'
        )
        listeners.delete(12341)
        const child = Object.assign(createSpawnChild(), {
          pid: 12341,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null
        })
        startAndWaitSpy.mockRestore()
        vi.spyOn(service as any, 'checkGatewayHealthWithError').mockResolvedValue({ status: 'healthy' })
        crossPlatformSpawnMock.mockImplementationOnce(() => {
          listeners.set(child.pid, 1879)
          return child
        })
        terminateProcessTreeMock.mockImplementation(async (owned) => {
          if (owned !== child) throw new Error('An unrelated process handle was selected')
          listeners.delete(owned.pid)
        })
        const started = service.startGateway()
        await vi.advanceTimersByTimeAsync(1000)
        await expect(started).resolves.toEqual({ success: true })
        ;(service as any).gatewayPort = 18790
        if (exited) {
          child.exitCode = 0
          child.emit('exit', 0, null)
        }

        await (service as any).onStop()

        expect([...listeners]).toEqual(
          exited
            ? [
                [12342, 18790],
                [12341, 1879]
              ]
            : [[12342, 18790]]
        )
      }
    )

    it('transitions to stopped on successful stop', async () => {
      ;(service as any).gatewayStatus = 'running'
      checkPortOpenSpy.mockResolvedValue(false)

      const result = await service.stopGateway()

      expect(result).toEqual({ success: true })
      expect((service as any).gatewayStatus).toBe('stopped')
      expect(checkHealthSpy).not.toHaveBeenCalled()
    })

    it('transitions to error when gateway fails to stop', async () => {
      vi.useFakeTimers()
      ;(service as any).gatewayStatus = 'running'
      ;(service as any).gatewayProcess = {
        port: (service as any).gatewayPort,
        child: Object.assign(createSpawnChild(), { exitCode: null, signalCode: null })
      }
      checkPortOpenSpy.mockResolvedValue(true)

      const resultPromise = service.stopGateway()
      await vi.runAllTimersAsync()
      const result = await resultPromise

      expect(result.success).toBe(false)
      expect((service as any).gatewayStatus).toBe('error')

      expect(checkHealthSpy).not.toHaveBeenCalled()
    })
  })

  // ─── shared status snapshots + periodic probe ───────────────

  describe('gateway shared status', () => {
    const statusPayloads = () =>
      cacheSetSharedMock.mock.calls
        .filter((call) => call[0] === 'feature.openclaw.gateway_status')
        .map((call) => call[1])

    it('publishes starting then running on a successful start', async () => {
      checkPortOpenSpy.mockResolvedValue(false)
      findBinarySpy.mockResolvedValue({ source: 'mise', path: resolvePath('/mock/bin/openclaw'), version: '1.0.0' })
      startAndWaitSpy.mockResolvedValue(undefined)

      await expect(service.startGateway()).resolves.toEqual({ success: true })

      expect(statusPayloads()).toEqual(['starting', 'running'])
    })

    it('publishes error when the start fails', async () => {
      checkPortOpenSpy.mockResolvedValue(false)
      findBinarySpy.mockResolvedValue({ source: 'mise', path: resolvePath('/mock/bin/openclaw'), version: '1.0.0' })
      startAndWaitSpy.mockRejectedValue(new Error('Gateway timeout'))

      await expect(service.startGateway()).resolves.toMatchObject({ success: false })

      expect(statusPayloads().at(-1)).toBe('error')
    })

    it('announces stopped when a stop completes', async () => {
      ;(service as any).gatewayStatus = 'running'
      checkPortOpenSpy.mockResolvedValue(false)

      await expect(service.stopGateway()).resolves.toEqual({ success: true })

      expect(statusPayloads().at(-1)).toBe('stopped')
    })

    it('confirms stopped on a no-op stop so a stale renderer is corrected', async () => {
      ;(service as any).gatewayStatus = 'stopped'
      checkPortOpenSpy.mockResolvedValue(false)
      cacheSetSharedMock.mockClear()

      await expect(service.stopGateway()).resolves.toEqual({ success: true })

      expect(cacheSetSharedMock).toHaveBeenCalledWith('feature.openclaw.gateway_status', 'stopped')
    })

    it('keeps the current custom port when startGateway is called without one', async () => {
      ;(service as any).gatewayPort = 18888
      checkPortOpenSpy.mockResolvedValue(false)
      findBinarySpy.mockResolvedValue({ source: 'mise', path: resolvePath('/mock/bin/openclaw'), version: '1.0.0' })
      startAndWaitSpy.mockResolvedValue(undefined)

      await expect(service.startGateway()).resolves.toEqual({ success: true })

      expect((service as any).gatewayPort).toBe(18888)
    })
  })

  describe('gateway port preference sync', () => {
    it('defers preference changes through preflight and adopts them after a failed start', async () => {
      findBinarySpy.mockRejectedValueOnce(new Error('unavailable'))
      const start = service.startGateway(19123)
      preferenceGetMock.mockImplementation((key) => (key === 'feature.openclaw.gateway_port' ? 19234 : 'en-US'))
      ;(service as any).onGatewayPortPreferenceChanged()
      expect(service.gatewayUrl).toBe('ws://127.0.0.1:19123/ws')
      await expect(start).resolves.toMatchObject({ success: false })
      expect(service.gatewayUrl).toBe('ws://127.0.0.1:19234/ws')
    })

    it('adopts the persisted custom gateway port at readiness', () => {
      preferenceGetMock.mockImplementation((key: string) =>
        key === 'feature.openclaw.gateway_port' ? 18888 : undefined
      )

      ;(service as any).syncGatewayPortFromPreference()

      expect((service as any).gatewayPort).toBe(18888)
    })

    it('keeps the default port when the preference value is not a positive integer', () => {
      preferenceGetMock.mockReturnValue('en-US')

      const originalPort = (service as any).gatewayPort
      ;(service as any).syncGatewayPortFromPreference()

      expect((service as any).gatewayPort).toBe(originalPort)
    })

    it('keeps the current port when the preference value exceeds the valid range', () => {
      ;(service as any).gatewayPort = 18888
      preferenceGetMock.mockReturnValue(70000)

      ;(service as any).syncGatewayPortFromPreference()

      expect((service as any).gatewayPort).toBe(18888)
    })

    it('adopts a changed custom port while the gateway is idle', () => {
      ;(service as any).gatewayStatus = 'stopped'
      preferenceGetMock.mockImplementation((key: string) =>
        key === 'feature.openclaw.gateway_port' ? 19999 : undefined
      )

      ;(service as any).onGatewayPortPreferenceChanged()

      expect((service as any).gatewayPort).toBe(19999)
    })

    it('keeps the running gateway port when the preference changes mid-run', () => {
      ;(service as any).gatewayStatus = 'running'
      ;(service as any).gatewayPort = 18888
      // A valid changed preference: without the running guard this would be adopted.
      preferenceGetMock.mockImplementation((key: string) =>
        key === 'feature.openclaw.gateway_port' ? 19999 : undefined
      )

      ;(service as any).onGatewayPortPreferenceChanged()

      expect((service as any).gatewayPort).toBe(18888)
    })

    it('adopts a port change deferred during a run once the gateway becomes idle', () => {
      ;(service as any).gatewayStatus = 'running'
      ;(service as any).gatewayPort = 18888
      // Preference changed to 19999 mid-run (deferred), then the gateway stopped.
      preferenceGetMock.mockImplementation((key: string) =>
        key === 'feature.openclaw.gateway_port' ? 19999 : undefined
      )

      ;(service as any).setGatewayStatus('stopped')

      expect((service as any).gatewayPort).toBe(19999)
    })
  })

  describe('probeGatewayTick (liveness of a running gateway)', () => {
    it('marks a dead gateway stopped when the probe goes unhealthy', async () => {
      ;(service as any).gatewayStatus = 'running'
      checkHealthSpy.mockResolvedValue({ status: 'unhealthy', gatewayPort: 18790 })

      await (service as any).probeGatewayTick()

      expect((service as any).gatewayStatus).toBe('stopped')
      expect(cacheSetSharedMock).toHaveBeenCalledWith('feature.openclaw.gateway_status', 'stopped')
    })

    // The tick only watches what this service believes it owns. Discovering a gateway
    // started outside the app is getStatus()'s read-time job, so an idle service does
    // no background IO at all — the interval must not probe on behalf of every user.
    it.each(['stopped', 'error', 'starting'] as const)('does no IO while %s', async (status) => {
      ;(service as any).gatewayStatus = status

      await (service as any).probeGatewayTick()

      expect(checkHealthSpy).not.toHaveBeenCalled()
      expect(broadcastMock).not.toHaveBeenCalled()
    })

    it('broadcasts nothing while the gateway stays healthy', async () => {
      ;(service as any).gatewayStatus = 'running'
      checkHealthSpy.mockResolvedValue({ status: 'healthy', gatewayPort: 18790 })

      await (service as any).probeGatewayTick()

      expect(broadcastMock).not.toHaveBeenCalled()
    })

    it('swallows a probe failure instead of throwing', async () => {
      ;(service as any).gatewayStatus = 'running'
      checkHealthSpy.mockRejectedValue(new Error('ECONNREFUSED'))

      await expect((service as any).probeGatewayTick()).resolves.toBeUndefined()
    })

    // A probe result is only valid for the transition/port generation it started against.
    it('discards a healthy probe that resolves after a stop completed mid-flight', async () => {
      ;(service as any).gatewayStatus = 'running'
      let resolveProbe!: (value: { status: string; gatewayPort: number }) => void
      checkHealthSpy.mockImplementationOnce(() => new Promise((resolve) => (resolveProbe = resolve)))

      const tick = (service as any).probeGatewayTick()
      ;(service as any).setGatewayStatus('stopped') // stopGateway completed while the probe was pending
      resolveProbe({ status: 'healthy', gatewayPort: 18790 })
      await tick

      expect((service as any).gatewayStatus).toBe('stopped')
      expect(cacheSetSharedMock).not.toHaveBeenCalledWith('feature.openclaw.gateway_status', 'running')
    })

    it('discards an unhealthy probe when the gateway port changed mid-flight', async () => {
      ;(service as any).gatewayStatus = 'running'
      let resolveProbe!: (value: { status: string; gatewayPort: number }) => void
      checkHealthSpy.mockImplementationOnce(() => new Promise((resolve) => (resolveProbe = resolve)))

      const tick = (service as any).probeGatewayTick()
      ;(service as any).gatewayPort = 18888 // syncConfig-style port change during the probe
      resolveProbe({ status: 'unhealthy', gatewayPort: 18790 }) // result belongs to the old port
      await tick

      expect((service as any).gatewayStatus).toBe('running')
      expect((service as any).gatewayPort).toBe(18888)
      expect(cacheSetSharedMock).not.toHaveBeenCalledWith('feature.openclaw.gateway_status', 'stopped')
    })

    it('discards an unhealthy probe after a restart returned to the same status and port', async () => {
      ;(service as any).gatewayStatus = 'running'
      let resolveProbe!: (value: { status: string; gatewayPort: number }) => void
      checkHealthSpy.mockImplementationOnce(() => new Promise((resolve) => (resolveProbe = resolve)))

      const tick = (service as any).probeGatewayTick()
      // A full restart completes inside the probe window: same terminal values, newer generation.
      ;(service as any).setGatewayStatus('stopped')
      ;(service as any).setGatewayStatus('running')
      resolveProbe({ status: 'unhealthy', gatewayPort: 18790 }) // stale result from the dying old gateway
      await tick

      expect((service as any).gatewayStatus).toBe('running')
      // Exactly the two simulated transitions — the stale probe contributed nothing.
      const payloads = cacheSetSharedMock.mock.calls
        .filter((call) => call[0] === 'feature.openclaw.gateway_status')
        .map((call) => call[1])
      expect(payloads).toEqual(['stopped', 'running'])
    })
  })

  // ─── syncConfig ─────────────────────────────────────────────

  describe('syncConfig', () => {
    it('maps input-token pricing tiers to OpenClaw whole-request ranges', () => {
      const model = createModel({
        pricing: {
          input: { perMillionTokens: 10 },
          output: { perMillionTokens: 50 },
          cacheRead: { perMillionTokens: 1 },
          cacheWrite: { perMillionTokens: 12.5 },
          inputTokenTiers: [
            {
              minInputTokens: 272001,
              input: { perMillionTokens: 20 },
              output: { perMillionTokens: 75 },
              cacheRead: { perMillionTokens: 2 },
              cacheWrite: { perMillionTokens: 25 }
            }
          ]
        }
      })

      expect((service as any).toOpenClawCost(model)).toEqual({
        input: 10,
        output: 50,
        cacheRead: 1,
        cacheWrite: 12.5,
        tieredPricing: [
          { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, range: [0, 272001] },
          { input: 20, output: 75, cacheRead: 2, cacheWrite: 25, range: [272001] }
        ]
      })
    })

    // Regression: syncProviderConfig writes config.gateway.port from this.gatewayPort, but sync
    // runs before startGateway(port) updates it. A caller-supplied port must be applied first, or
    // a custom port is written as the stale default (18790) and the gateway binds the wrong port.
    it('applies the caller port before syncProviderConfig writes the config', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(createProvider())
      const model = createModel()
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model])
      vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-1', key: 'sk-test', isEnabled: true }])

      let portAtWrite: number | undefined
      vi.spyOn(service, 'syncProviderConfig').mockImplementation(async () => {
        portAtWrite = (service as any).gatewayPort
        return { success: true }
      })

      await service.syncConfig('openai::gpt-4o', 20000)

      expect(portAtWrite).toBe(20000)
      expect((service as any).gatewayPort).toBe(20000)
    })

    it('leaves the current gateway port unchanged when no port is supplied', async () => {
      ;(service as any).gatewayPort = 12345
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(createProvider())
      const model = createModel()
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model])
      vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-1', key: 'sk-test', isEnabled: true }])
      vi.spyOn(service, 'syncProviderConfig').mockResolvedValue({ success: true })

      await service.syncConfig('openai::gpt-4o')

      expect((service as any).gatewayPort).toBe(12345)
    })

    it('resolves a unique model id before syncing OpenClaw config', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(createProvider())
      const model = createModel({
        contextWindow: 128000,
        maxOutputTokens: 16384,
        capabilities: [MODEL_CAPABILITY.REASONING],
        inputModalities: ['text', 'image'],
        pricing: {
          input: { perMillionTokens: 2 },
          output: { perMillionTokens: 8 },
          cacheRead: { perMillionTokens: 0.2 },
          cacheWrite: { perMillionTokens: 2.5 }
        }
      })
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model])
      vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-1', key: 'sk-test', isEnabled: true }])
      const syncProviderConfigSpy = vi.spyOn(service, 'syncProviderConfig').mockResolvedValue({ success: true })

      const result = await service.syncConfig('openai::gpt-4o')

      expect(result).toEqual({ success: true })
      expect(syncProviderConfigSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'openai',
          apiKey: 'sk-test',
          apiHost: 'https://api.openai.com',
          anthropicApiHost: undefined,
          models: [
            expect.objectContaining({
              id: 'gpt-4o',
              endpoint_type: 'openai',
              contextWindow: 128000,
              maxTokens: 16384,
              reasoning: true,
              input: ['text', 'image'],
              cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 }
            })
          ]
        }),
        expect.objectContaining({ id: 'gpt-4o', endpoint_type: 'openai' })
      )
      expect(modelService.list).toHaveBeenCalledWith({ providerId: 'openai', enabled: true })
    })

    it('does not route a mixed provider OpenAI model through the Anthropic endpoint', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(
        createProvider({
          id: 'new-api',
          presetProviderId: 'new-api',
          name: 'New API',
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
              baseUrl: 'https://new-api.example.com/openai',
              adapterFamily: 'newapi'
            },
            [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
              baseUrl: 'https://new-api.example.com/anthropic',
              adapterFamily: 'newapi'
            }
          }
        })
      )
      const model = createModel({ id: 'new-api::gpt-4o', providerId: 'new-api' })
      const anthropicModel = createModel({
        id: 'new-api::claude-sonnet-4',
        providerId: 'new-api',
        apiModelId: 'claude-sonnet-4',
        name: 'Claude Sonnet 4',
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
      })
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model, anthropicModel])
      vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-1', key: 'sk-test', isEnabled: true }])
      const syncProviderConfigSpy = vi.spyOn(service, 'syncProviderConfig').mockResolvedValue({ success: true })

      const result = await service.syncConfig('new-api::gpt-4o')

      expect(result).toEqual({ success: true })
      expect(syncProviderConfigSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          apiHost: 'https://new-api.example.com/openai',
          anthropicApiHost: undefined,
          models: [expect.objectContaining({ id: 'gpt-4o', endpoint_type: 'openai' })]
        }),
        expect.objectContaining({ endpoint_type: 'openai' })
      )
    })

    it('excludes hidden models from the synced model list', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(createProvider())
      const visibleModel = createModel()
      const hiddenModel = createModel({ id: 'openai::hidden-model', apiModelId: 'hidden-model', isHidden: true })
      vi.mocked(modelService.getByKey).mockReturnValue(visibleModel)
      vi.mocked(modelService.list).mockReturnValue([visibleModel, hiddenModel])
      vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-1', key: 'sk-test', isEnabled: true }])
      const syncProviderConfigSpy = vi.spyOn(service, 'syncProviderConfig').mockResolvedValue({ success: true })

      const result = await service.syncConfig('openai::gpt-4o')

      expect(result).toEqual({ success: true })
      expect(syncProviderConfigSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          models: [expect.objectContaining({ id: 'gpt-4o' })]
        }),
        expect.anything()
      )
    })

    it('excludes non-chat models from the synced model list', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(createProvider())
      const chatModel = createModel()
      const embeddingModel = createModel({
        id: 'openai::text-embedding-3-large',
        apiModelId: 'text-embedding-3-large',
        name: 'Text Embedding 3 Large',
        capabilities: [MODEL_CAPABILITY.EMBEDDING]
      })
      vi.mocked(modelService.getByKey).mockReturnValue(chatModel)
      vi.mocked(modelService.list).mockReturnValue([chatModel, embeddingModel])
      vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-1', key: 'sk-test', isEnabled: true }])
      const syncProviderConfigSpy = vi.spyOn(service, 'syncProviderConfig').mockResolvedValue({ success: true })

      const result = await service.syncConfig('openai::gpt-4o')

      expect(result).toEqual({ success: true })
      expect(syncProviderConfigSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          models: [expect.objectContaining({ id: 'gpt-4o' })]
        }),
        expect.anything()
      )
    })

    it('returns an error for invalid model selections', async () => {
      // Bypasses the compile-time UniqueModelId contract on purpose: the service's
      // runtime safeParse is the boundary defense for non-IPC callers.
      const result = await service.syncConfig('invalid-model-id' as UniqueModelId)

      expect(result).toEqual({ success: false, message: 'Invalid OpenClaw model selection' })
    })

    it('returns an error when the selected endpoint has no API host', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(
        createProvider({
          endpointConfigs: {}
        })
      )
      const model = createModel()
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model])
      vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-1', key: 'sk-test', isEnabled: true }])

      const result = await service.syncConfig('openai::gpt-4o')

      expect(result).toEqual({
        success: false,
        message: `Provider openai has no API host configured for ${ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS}`
      })
    })

    it('does not borrow an API host from another endpoint type', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(
        createProvider({
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.openai.com' }
          }
        })
      )
      const model = createModel({
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
      })
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model])
      vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-1', key: 'sk-test', isEnabled: true }])
      const syncProviderConfigSpy = vi.spyOn(service, 'syncProviderConfig').mockResolvedValue({ success: true })

      const result = await service.syncConfig('openai::gpt-4o')

      expect(result).toEqual({
        success: false,
        message: `Provider openai has no API host configured for ${ENDPOINT_TYPE.ANTHROPIC_MESSAGES}`
      })
      expect(syncProviderConfigSpy).not.toHaveBeenCalled()
    })

    it('returns an error when an API-key provider has no enabled API key', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(createProvider())
      const model = createModel()
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model])
      vi.mocked(providerService.getApiKeys).mockReturnValue([])

      const result = await service.syncConfig('openai::gpt-4o')

      expect(result).toEqual({ success: false, message: 'Provider openai has no enabled API key configured' })
    })

    it('does not treat inherited object members as placeholder providers for an API-key provider without a key', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(
        createProvider({ id: 'constructor', name: 'Constructor' })
      )
      const model = createModel({ id: 'constructor::gpt-4o', providerId: 'constructor' })
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model])
      vi.mocked(providerService.getApiKeys).mockReturnValue([])
      const syncProviderConfigSpy = vi.spyOn(service, 'syncProviderConfig').mockResolvedValue({ success: true })

      const result = await service.syncConfig('constructor::gpt-4o')

      expect(result).toEqual({ success: false, message: 'Provider constructor has no enabled API key configured' })
      expect(syncProviderConfigSpy).not.toHaveBeenCalled()
    })

    it('uses the generic placeholder instead of an inherited object member for a keyless provider', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(
        createProvider({ id: 'toString', name: 'ToString', authOptional: true })
      )
      const model = createModel({ id: 'toString::gpt-4o', providerId: 'toString' })
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model])
      vi.mocked(providerService.getApiKeys).mockReturnValue([])
      const syncProviderConfigSpy = vi.spyOn(service, 'syncProviderConfig').mockResolvedValue({ success: true })

      const result = await service.syncConfig('toString::gpt-4o')

      expect(result).toEqual({ success: true })
      expect(syncProviderConfigSpy).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'toString', apiKey: 'no-key-required' }),
        expect.objectContaining({ id: 'gpt-4o' })
      )
    })

    it('returns an error when the selected OpenClaw model is non-chat', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(createProvider())
      const embeddingModel = createModel({
        id: 'openai::text-embedding-3-large',
        apiModelId: 'text-embedding-3-large',
        name: 'Text Embedding 3 Large',
        capabilities: [MODEL_CAPABILITY.EMBEDDING]
      })
      vi.mocked(modelService.getByKey).mockReturnValue(embeddingModel)
      vi.mocked(modelService.list).mockReturnValue([embeddingModel])
      vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-1', key: 'sk-test', isEnabled: true }])
      const syncProviderConfigSpy = vi.spyOn(service, 'syncProviderConfig').mockResolvedValue({ success: true })

      const result = await service.syncConfig('openai::text-embedding-3-large')

      expect(result).toEqual({ success: false, message: 'Selected OpenClaw model must support chat' })
      expect(syncProviderConfigSpy).not.toHaveBeenCalled()
    })

    it('allows keyless GPUStack providers during sync', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(
        createProvider({
          id: 'gpustack',
          name: 'GPUStack',
          presetProviderId: 'gpustack',
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'http://127.0.0.1:8080/v1' }
          }
        })
      )
      const model = createModel({
        id: 'gpustack::qwen3',
        providerId: 'gpustack',
        apiModelId: 'qwen3',
        name: 'Qwen3'
      })
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model])
      vi.mocked(providerService.getApiKeys).mockReturnValue([])
      const syncProviderConfigSpy = vi.spyOn(service, 'syncProviderConfig').mockResolvedValue({ success: true })

      const result = await service.syncConfig('gpustack::qwen3')

      expect(result).toEqual({ success: true })
      expect(syncProviderConfigSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'gpustack',
          apiKey: 'gpustack',
          apiHost: 'http://127.0.0.1:8080/v1'
        }),
        expect.objectContaining({ id: 'qwen3' })
      )
    })

    it('syncs a keyless provider with no dedicated placeholder by authOptional', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(
        createProvider({
          id: 'ovms',
          name: 'OVMS',
          presetProviderId: 'ovms',
          authOptional: true,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'http://127.0.0.1:8000/v3' }
          }
        })
      )
      const model = createModel({
        id: 'ovms::qwen3',
        providerId: 'ovms',
        apiModelId: 'qwen3',
        name: 'Qwen3'
      })
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model])
      vi.mocked(providerService.getApiKeys).mockReturnValue([])
      const syncProviderConfigSpy = vi.spyOn(service, 'syncProviderConfig').mockResolvedValue({ success: true })

      const result = await service.syncConfig('ovms::qwen3')

      expect(result).toEqual({ success: true })
      expect(syncProviderConfigSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'ovms',
          apiKey: 'no-key-required'
        }),
        expect.objectContaining({ id: 'qwen3' })
      )
    })

    it('allows keyless oMLX providers during sync', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(
        createProvider({
          id: 'omlx',
          name: 'oMLX',
          presetProviderId: 'omlx',
          authOptional: true,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'http://127.0.0.1:8000' }
          }
        })
      )
      const model = createModel({
        id: 'omlx::qwen3-coder-30b',
        providerId: 'omlx',
        apiModelId: 'qwen3-coder-30b',
        name: 'Qwen3 Coder 30B'
      })
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model])
      vi.mocked(providerService.getApiKeys).mockReturnValue([])
      const syncProviderConfigSpy = vi.spyOn(service, 'syncProviderConfig').mockResolvedValue({ success: true })

      const result = await service.syncConfig('omlx::qwen3-coder-30b')

      expect(result).toEqual({ success: true })
      expect(syncProviderConfigSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'omlx',
          apiKey: 'no-key-required',
          apiHost: 'http://127.0.0.1:8000'
        }),
        expect.objectContaining({ id: 'qwen3-coder-30b' })
      )
    })

    it('maps Anthropic endpoint models to Anthropic OpenClaw provider config', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(
        createProvider({
          id: 'new-api',
          name: 'New API',
          endpointConfigs: {
            [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://new-api.example.com/anthropic' }
          }
        })
      )
      const model = createModel({
        id: 'new-api::claude-sonnet-4',
        providerId: 'new-api',
        apiModelId: 'claude-sonnet-4',
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
      })
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model])
      vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-1', key: 'sk-test', isEnabled: true }])
      const syncProviderConfigSpy = vi.spyOn(service, 'syncProviderConfig').mockResolvedValue({ success: true })

      const result = await service.syncConfig('new-api::claude-sonnet-4')

      expect(result).toEqual({ success: true })
      expect(syncProviderConfigSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'anthropic',
          apiHost: 'https://new-api.example.com/anthropic',
          anthropicApiHost: 'https://new-api.example.com/anthropic'
        }),
        expect.objectContaining({ id: 'claude-sonnet-4', endpoint_type: 'anthropic' })
      )
    })

    it('maps OpenAI Responses endpoint models through provider and model config', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(
        createProvider({
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://api.openai.com' }
          },
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES
        })
      )
      const model = createModel({
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
      })
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model])
      vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-1', key: 'sk-test', isEnabled: true }])
      const syncProviderConfigSpy = vi.spyOn(service, 'syncProviderConfig').mockResolvedValue({ success: true })

      const result = await service.syncConfig('openai::gpt-4o')

      expect(result).toEqual({ success: true })
      expect(syncProviderConfigSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'openai-response',
          apiHost: 'https://api.openai.com'
        }),
        expect.objectContaining({ endpoint_type: 'openai-response' })
      )
    })

    it('determines OpenAI Responses API type from model endpoint type', () => {
      const apiType = (service as any).determineApiType(
        {
          id: 'openai',
          type: 'openai',
          apiHost: 'https://api.openai.com'
        },
        { id: 'gpt-4o', provider: 'openai', endpoint_type: 'openai-response' }
      )

      expect(apiType).toBe('openai-responses')
    })

    it('prefers an explicit Chat effective endpoint over an anthropic provider type', () => {
      const apiType = (service as any).determineApiType(
        {
          id: 'duplicated-anthropic',
          type: 'anthropic',
          apiHost: 'https://relay.example.com/v1'
        },
        { id: 'claude-sonnet-4-6', provider: 'duplicated-anthropic', endpoint_type: 'openai' },
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      )

      expect(apiType).toBe('openai-completions')
    })

    it('returns an error for providers OpenClaw sync cannot adapt yet', async () => {
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      vi.mocked(providerService.getByProviderId).mockReturnValue(
        createProvider({
          id: 'vertexai',
          presetProviderId: 'vertexai',
          name: 'Vertex AI',
          endpointConfigs: {
            [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://generativelanguage.googleapis.com' }
          },
          defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
        })
      )
      const model = createModel({
        id: 'vertexai::gemini-2.5-pro',
        providerId: 'vertexai',
        apiModelId: 'gemini-2.5-pro',
        endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]
      })
      vi.mocked(modelService.getByKey).mockReturnValue(model)
      vi.mocked(modelService.list).mockReturnValue([model])
      vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-1', key: 'sk-test', isEnabled: true }])

      const result = await service.syncConfig('vertexai::gemini-2.5-pro')

      expect(result).toEqual({ success: false, message: 'OpenClaw sync does not support Vertex AI providers yet' })
    })
  })

  // ─── syncProviderConfig existing-config handling ─────────────

  describe('syncProviderConfig existing-config handling', () => {
    let configDir: string

    // Minimal legacy-shaped provider/model — syncProviderConfig still takes the
    // migration legacyTypes shapes, not the Data* ones used by syncConfig.
    const legacyProvider = {
      id: 'openai',
      type: 'openai',
      name: 'OpenAI',
      apiKey: 'sk-test',
      apiHost: 'https://api.openai.com',
      models: [{ id: 'gpt-4o', name: 'GPT-4o' }]
    } as any
    const legacyModel = { id: 'gpt-4o', provider: 'openai', name: 'GPT-4o' } as any

    beforeEach(() => {
      configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-config-'))
      vi.mocked(application.getPath).mockReturnValue(configDir)
    })

    afterEach(() => {
      fs.rmSync(configDir, { recursive: true, force: true })
    })

    describe('API Gateway selection', () => {
      const formalPath = () => path.join(configDir, 'openclaw.json')
      const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'))
      type GatewayChild = ReturnType<typeof createSpawnChild> & { exitCode: number | null; signalCode: null }
      let spawned: Array<{ child: GatewayChild; configPath: string; env: Record<string, string> }>

      beforeEach(async () => {
        const { modelService } = await import('@data/services/ModelService')
        const { providerService } = await import('@data/services/ProviderService')
        vi.mocked(providerService.getByProviderId).mockReturnValue(createProvider())
        vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-1', key: 'upstream-key', isEnabled: true }])
        vi.mocked(modelService.getByKey).mockImplementation((providerId, modelId) =>
          createModel({ id: `${providerId}::${modelId}`, apiModelId: modelId })
        )
        vi.mocked(application.getPath).mockImplementation((key: string, file?: string) =>
          key === 'app.temp' ? path.join(configDir, file ?? '') : configDir
        )
        apiGatewayMock.liveKeys.clear()
        spawned = []
        checkPortOpenSpy.mockResolvedValue(false)
        startAndWaitSpy.mockRestore()
        vi.spyOn(service as any, 'checkGatewayHealthWithError').mockResolvedValue({
          status: 'healthy',
          gatewayPort: 18790
        })
        crossPlatformSpawnMock.mockImplementation((_path, args: string[], options: { env: Record<string, string> }) => {
          const child: GatewayChild = Object.assign(createSpawnChild(), { exitCode: null, signalCode: null })
          // Record the config each gateway was given; the service deletes it when that process exits.
          if (args[0] === 'gateway')
            spawned.push({ child, configPath: options.env.OPENCLAW_CONFIG_PATH, env: options.env })
          return child
        })
        terminateProcessTreeMock.mockImplementation(async (child) => {
          child.exitCode = 0
          child.emit('exit', 0, null)
        })
      })

      const privateConfigOf = (index: number) => readJson(spawned[index].configPath)
      // What OpenClaw's own config.patch does to the file it was started with.
      const editThroughOpenClaw = (index: number, edit: Record<string, unknown>) =>
        fs.writeFileSync(spawned[index].configPath, JSON.stringify({ ...privateConfigOf(index), ...edit }, null, 2))

      describe('port changes with a managed gateway', () => {
        const model = 'openai::gpt-4o'
        const a = 19123
        const b = 19234

        function prefer(port: number, language = 'en-US') {
          preferenceGetMock.mockImplementation((key) => (key === 'feature.openclaw.gateway_port' ? port : language))
          ;(service as any).onGatewayPortPreferenceChanged()
        }

        async function start(port = a) {
          prefer(port)
          await expect(service.syncConfig(model, port, true)).resolves.toEqual({ success: true })
          await expect(service.startGateway(port)).resolves.toEqual({ success: true })
          return spawned.at(-1)!.child
        }

        it('keeps WebUI on the original gateway until Stop and reuses it after restoring the preference', async () => {
          const child = await start()
          const edited = readJson(formalPath())
          edited.gateway.port = b
          fs.writeFileSync(formalPath(), JSON.stringify(edited))
          prefer(b)
          checkHealthSpy.mockResolvedValue({ status: 'healthy', gatewayPort: a })
          const spawn = vi.spyOn(processManager, 'spawn')
          const result = await service.startGateway(b)
          expect(result).toEqual({ success: false, message: expect.stringMatching(/stop.*19123.*19234/i) })
          expect(cacheSetSharedMock).toHaveBeenLastCalledWith('feature.openclaw.gateway_status', 'running')
          await expect(service.getStatus()).resolves.toEqual({ status: 'running', port: a })
          expect(child.exitCode).toBeNull()
          expect(spawn).not.toHaveBeenCalled()
          prefer(a)
          await expect(service.startGateway(a)).resolves.toEqual({ success: true })
          expect(spawned).toHaveLength(1)
          await expect(service.stopGateway()).resolves.toEqual({ success: true })
          expect(child.exitCode).toBe(0)
        })

        it('rejects conflicting sync without overwriting independent edits', async () => {
          await start()
          prefer(b, 'zh-CN')
          const edit = JSON.stringify({ ...readJson(formalPath()), hooks: { enabled: true } })
          fs.writeFileSync(formalPath(), edit)
          await expect(service.syncConfig(model, b, true)).resolves.toEqual({
            success: false,
            message: expect.stringMatching(/停止.*19123.*19234/)
          })
          expect(fs.readFileSync(formalPath(), 'utf8')).toBe(edit)
          expect(service.gatewayUrl).toBe(`ws://127.0.0.1:${a}/ws`)
        })

        it.each([
          [1, 65535],
          [65535, 1]
        ])('rejects switching from %i to %i and stops the original child', async (current, target) => {
          const child = await start(current)
          prefer(target)
          const result = await service.startGateway(target)
          const stopped = await service.stopGateway()
          expect(result).toEqual({ success: false, message: expect.stringMatching(/stop/i) })
          expect(stopped).toEqual({ success: true })
          expect(child.exitCode).toBe(0)
          expect(processManager.get('openclaw-gateway')).toBeUndefined()
        })

        it.each([false, true])(
          'stops only A even with an external listener on B (requirePortFree: %s)',
          async (requirePortFree) => {
            const child = await start()
            prefer(b)
            checkPortOpenSpy
              .mockClear()
              .mockImplementation(async (port: number) => port === b || child.exitCode === null)
            if (requirePortFree) {
              await expect(service.startGateway(b)).resolves.toMatchObject({
                success: false,
                message: expect.stringMatching(/stop/i)
              })
            }
            await expect(service.stopGateway({ requirePortFree })).resolves.toEqual({ success: true })
            expect(child.exitCode).toBe(0)
            expect(checkPortOpenSpy).toHaveBeenCalledWith(a)
            expect(checkPortOpenSpy).not.toHaveBeenCalledWith(b)
            expect(cacheSetSharedMock).toHaveBeenCalledWith('feature.openclaw.gateway_owned', false)
            expect(cacheSetSharedMock).toHaveBeenLastCalledWith('feature.openclaw.gateway_status', 'stopped')
            expect(readJson(formalPath()).gateway.port).toBe(a)
            expect(service.gatewayUrl).toBe(`ws://127.0.0.1:${b}/ws`)
          }
        )

        it('defers the latest preference after a failed health probe until the child exits', async () => {
          const child = await start()
          prefer(b)
          checkHealthSpy.mockResolvedValue({ status: 'unhealthy', gatewayPort: a })
          await expect(service.getStatus()).resolves.toEqual({ status: 'stopped', port: a })
          prefer(20001)
          expect(service.gatewayUrl).toBe(`ws://127.0.0.1:${a}/ws`)
          child.exitCode = 0
          child.emit('exit', 0, null)
          expect(service.gatewayUrl).toBe('ws://127.0.0.1:20001/ws')
        })

        it.each(['timeout', 'throw', 'occupied'])(
          'reports stop failure on %s and allows retry for a live child',
          async (failure) => {
            const child = await start()
            prefer(b)
            vi.useFakeTimers()
            if (failure === 'timeout') terminateProcessTreeMock.mockResolvedValueOnce(undefined)
            if (failure === 'throw') terminateProcessTreeMock.mockRejectedValueOnce(new Error('termination failed'))
            if (failure === 'occupied') checkPortOpenSpy.mockImplementation(async (port: number) => port === a)
            const stopped = service.stopGateway()
            await vi.runAllTimersAsync()
            await expect(stopped).resolves.toMatchObject({ success: false })
            expect(cacheSetSharedMock).toHaveBeenLastCalledWith('feature.openclaw.gateway_status', 'error')
            if (failure !== 'occupied') {
              expect(service.gatewayUrl).toBe(`ws://127.0.0.1:${a}/ws`)
              expect(processManager.get('openclaw-gateway')).toBeDefined()
              await expect(service.stopGateway()).resolves.toEqual({ success: true })
              expect(child.exitCode).toBe(0)
            }
          }
        )

        it('bounds Windows termination delivery when taskkill stalls and allows retry', async () => {
          platformMock.isWin = true
          const child = await start()
          prefer(b)
          await expect(service.startGateway(b)).resolves.toEqual({
            success: false,
            message: expect.stringMatching(/stop.*19123.*19234/i)
          })

          vi.useFakeTimers()
          const { promise: delivery, reject: rejectLate } = Promise.withResolvers<void>()
          terminateProcessTreeMock.mockImplementationOnce(() => delivery)
          const settled = vi.fn()
          const stopped = service.stopGateway()
          void stopped.then(settled)
          await vi.advanceTimersByTimeAsync(DEFAULT_KILL_TIMEOUT_MS - 1)
          expect(settled).not.toHaveBeenCalled()
          await vi.advanceTimersByTimeAsync(1)
          expect(settled).toHaveBeenCalledOnce()
          await expect(stopped).resolves.toEqual({ success: false, message: 'Failed to stop gateway' })
          expect(cacheSetSharedMock).toHaveBeenLastCalledWith('feature.openclaw.gateway_status', 'error')
          expect(service.gatewayUrl).toBe(`ws://127.0.0.1:${a}/ws`)
          expect(child.exitCode).toBeNull()
          expect(child.signalCode).toBeNull()
          expect(processManager.get('openclaw-gateway')).toBeDefined()

          await expect(service.stopGateway()).resolves.toEqual({ success: true })
          expect(child.exitCode).toBe(0)
          expect(processManager.get('openclaw-gateway')).toBeUndefined()
          expect(cacheSetSharedMock).toHaveBeenLastCalledWith('feature.openclaw.gateway_status', 'stopped')
          expect(service.gatewayUrl).toBe(`ws://127.0.0.1:${b}/ws`)

          rejectLate(new Error('late taskkill timeout'))
          await vi.advanceTimersByTimeAsync(0)
          expect(cacheSetSharedMock).toHaveBeenLastCalledWith('feature.openclaw.gateway_status', 'stopped')
          expect(service.gatewayUrl).toBe(`ws://127.0.0.1:${b}/ws`)
        })

        it('waits for delayed exit after TCP closure before immediately starting on B', async () => {
          prefer(a)
          await expect(service.startGateway(a)).resolves.toEqual({ success: true })
          const child = spawned[0].child
          prefer(b)
          vi.useFakeTimers()
          terminateProcessTreeMock.mockResolvedValueOnce(undefined)
          const done = vi.fn()
          const stopped = service.stopGateway().then(done)
          await vi.advanceTimersByTimeAsync(500)
          expect(done).not.toHaveBeenCalled()
          child.exitCode = 0
          child.emit('exit', 0, null)
          await stopped
          expect(done).toHaveBeenCalledWith({ success: true })
          expect(processManager.get('openclaw-gateway')).toBeUndefined()
          vi.useRealTimers()
          await start(b)
          expect(privateConfigOf(1).gateway.port).toBe(b)
        })
      })

      it('keeps the gateway provider and credential out of the user config', async () => {
        fs.writeFileSync(
          formalPath(),
          JSON.stringify({
            models: {
              providers: {
                'cherry-api-gateway': { baseUrl: 'http://127.0.0.1:23333/v1', apiKey: 'cs-sk-user-gateway-key' },
                'cherry-openai': { baseUrl: 'https://api.openai.com/v1', apiKey: 'upstream-key' },
                external: { baseUrl: 'https://external.example.com', apiKey: 'external-key' }
              }
            },
            agents: { defaults: { model: { primary: 'cherry-api-gateway/openai:gpt-4o' } } }
          })
        )

        await expect(service.syncConfig('openai::gpt-4o', undefined, true)).resolves.toEqual({ success: true })

        const raw = fs.readFileSync(formalPath(), 'utf8')
        const config = JSON.parse(raw)
        expect(Object.keys(config.models.providers)).toEqual(['external'])
        expect(config.agents.defaults.model).toBeUndefined()
        expect(config.gateway.auth.token).toEqual(expect.any(String))
        expect(raw).not.toContain('cs-sk-user-gateway-key')
        expect(raw).not.toContain('upstream-key')
      })

      it('runs the gateway on a private config whose credential lives as long as the process', async () => {
        await service.syncConfig('openai::gpt-4o', undefined, true)
        const userConfig = fs.readFileSync(formalPath(), 'utf8')

        await expect(service.startGateway()).resolves.toEqual({ success: true })

        expect(spawned).toHaveLength(1)
        expect(spawned[0].configPath).not.toBe(formalPath())
        expect(spawned[0].env.OPENCLAW_NO_RESPAWN).toBe('1')
        const config = privateConfigOf(0)
        const [apiKey] = apiGatewayMock.liveKeys
        expect(config.models.providers['cherry-api-gateway']).toMatchObject({
          baseUrl: 'http://127.0.0.1:44444/v1',
          apiKey,
          models: [{ id: 'openai:gpt-4o' }]
        })
        expect(config.agents.defaults.model.primary).toBe('cherry-api-gateway/openai:gpt-4o')
        expect(config.gateway.auth.token).toBe(JSON.parse(userConfig).gateway.auth.token)
        expect(fs.readFileSync(formalPath(), 'utf8')).toBe(userConfig)

        spawned[0].child.emit('exit', 1, null)

        await vi.waitFor(() => expect(fs.existsSync(spawned[0].configPath)).toBe(false))
        expect(apiGatewayMock.liveKeys.size).toBe(0)
      })

      it('restarts an owned gateway on a fresh credential when the gateway model changes', async () => {
        await service.syncConfig('openai::gpt-4o', undefined, true)
        await service.startGateway()
        const [firstKey] = apiGatewayMock.liveKeys

        await service.syncConfig('openai::gpt-4.1', undefined, true)
        editThroughOpenClaw(0, { channels: { telegram: { enabled: true } } })
        await expect(service.startGateway()).resolves.toEqual({ success: true })

        expect(spawned).toHaveLength(2)
        expect(spawned[0].child.exitCode).toBe(0)
        expect(privateConfigOf(1).channels).toEqual({ telegram: { enabled: true } })
        const provider = privateConfigOf(1).models.providers['cherry-api-gateway']
        expect(provider.models).toMatchObject([{ id: 'openai:gpt-4.1' }])
        await vi.waitFor(() => expect([...apiGatewayMock.liveKeys]).toEqual([provider.apiKey]))
        expect(provider.apiKey).not.toBe(firstKey)
      })

      it('reuses the running gateway while the gateway model is unchanged', async () => {
        await service.syncConfig('openai::gpt-4o', undefined, true)
        await service.startGateway()
        checkPortOpenSpy.mockResolvedValue(true)
        checkHealthSpy.mockResolvedValue({ status: 'healthy', gatewayPort: 18790 })

        await service.syncConfig('openai::gpt-4o', undefined, true)
        await expect(service.startGateway()).resolves.toEqual({ success: true })

        expect(spawned).toHaveLength(1)
        expect(spawned[0].child.exitCode).toBeNull()
        expect(apiGatewayMock.liveKeys.size).toBe(1)
      })

      it('carries config edits made through OpenClaw back to the user config without the Cherry provider', async () => {
        await service.syncConfig('openai::gpt-4o', undefined, true)
        await service.startGateway()
        const [apiKey] = apiGatewayMock.liveKeys
        editThroughOpenClaw(0, { channels: { telegram: { enabled: true } } })

        spawned[0].child.emit('exit', 0, null)

        await vi.waitFor(() => expect(readJson(formalPath()).channels).toEqual({ telegram: { enabled: true } }))
        const raw = fs.readFileSync(formalPath(), 'utf8')
        expect(raw).not.toContain('cherry-api-gateway')
        expect(raw).not.toContain(apiKey)
      })

      it('keeps the user config when it changed while the gateway ran', async () => {
        await service.syncConfig('openai::gpt-4o', undefined, true)
        await service.startGateway()
        editThroughOpenClaw(0, { channels: { telegram: { enabled: true } } })
        const userEdit = JSON.stringify({ ...readJson(formalPath()), hooks: { enabled: true } })
        fs.writeFileSync(formalPath(), userEdit)

        spawned[0].child.emit('exit', 0, null)

        await vi.waitFor(() => expect(fs.existsSync(spawned[0].configPath)).toBe(false))
        expect(fs.readFileSync(formalPath(), 'utf8')).toBe(userEdit)
      })

      it('drops only scoped gateway entries from the OpenClaw model cache once the gateway exits', async () => {
        const cache = (agent: string) => path.join(configDir, 'agents', agent, 'agent', 'models.json')
        const writeCache = (agent: string, providers: Record<string, unknown>) => {
          fs.mkdirSync(path.dirname(cache(agent)), { recursive: true })
          fs.writeFileSync(cache(agent), JSON.stringify({ providers }))
        }
        await service.syncConfig('openai::gpt-4o', undefined, true)
        await service.startGateway()
        const [apiKey] = apiGatewayMock.liveKeys
        writeCache('main', {
          'cherry-api-gateway': { apiKey },
          external: { apiKey: 'external-key' }
        })
        writeCache('legacy', { 'cherry-api-gateway': { apiKey: 'cs-sk-user-gateway-key' } })

        spawned[0].child.emit('exit', 0, null)

        await vi.waitFor(() =>
          expect(readJson(cache('main')).providers).toEqual({ external: { apiKey: 'external-key' } })
        )
        expect(readJson(cache('legacy')).providers).toEqual({
          'cherry-api-gateway': { apiKey: 'cs-sk-user-gateway-key' }
        })
      })
    })

    it('aborts the sync when the existing config is not valid JSON', async () => {
      const configPath = path.join(configDir, 'openclaw.json')
      fs.writeFileSync(configPath, '{ not json', 'utf-8')

      const result = await service.syncProviderConfig(legacyProvider, legacyModel)

      expect(result.success).toBe(false)
      expect('message' in result && result.message).toMatch(/not valid JSON/)
      // The unparseable file must survive so the user can repair it by hand.
      expect(fs.readFileSync(configPath, 'utf-8')).toBe('{ not json')
    })

    it('writes a fresh config when none exists yet', async () => {
      const result = await service.syncProviderConfig(legacyProvider, legacyModel)

      expect(result).toEqual({ success: true })
      const written = JSON.parse(fs.readFileSync(path.join(configDir, 'openclaw.json'), 'utf-8'))
      expect(written.models.providers['cherry-openai']).toMatchObject({ apiKey: 'sk-test' })
      expect(written.agents.defaults.model.primary).toBe('cherry-openai/gpt-4o')
    })

    it('serializes a Chat-elected anthropic-preset provider as openai-completions on the Chat host', async () => {
      // Duplicated Anthropic provider retargeted at a Chat relay: canonical
      // resolution elects Chat (endpoint_type 'openai', apiHost = Chat host)
      // while the provider type stays the anthropic preset identity. The
      // serialized config must pair the Chat host with openai-completions,
      // not anthropic-messages on the Chat host.
      const chatRelayProvider = {
        id: 'duplicated-anthropic',
        type: 'anthropic',
        name: 'Duplicated Anthropic',
        apiKey: 'sk-test',
        apiHost: 'https://relay.example.com/v1',
        models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }]
      } as any
      const chatModel = {
        id: 'claude-sonnet-4-6',
        provider: 'duplicated-anthropic',
        name: 'Claude Sonnet 4.6',
        endpoint_type: 'openai'
      } as any

      await service.syncProviderConfig(chatRelayProvider, chatModel)

      const written = JSON.parse(fs.readFileSync(path.join(configDir, 'openclaw.json'), 'utf-8'))
      expect(written.models.providers['cherry-duplicated-anthropic']).toMatchObject({
        api: 'openai-completions',
        baseUrl: 'https://relay.example.com/v1'
      })
    })

    it('serializes a Chat-elected anthropic-preset provider through the production syncConfig path', async () => {
      // Production path (not a hand-built sync provider): syncConfig →
      // resolveSyncConfig elects Chat for the duplicated Anthropic provider
      // retargeted at a relay, then syncProviderConfig serializes it.
      // Deleting the endpoint plumbing in any of resolveSyncConfig /
      // toOpenClawProviderType / applyCherryProvider must fail this test.
      const { modelService } = await import('@data/services/ModelService')
      const { providerService } = await import('@data/services/ProviderService')
      const duplicatedId = 'duplicated-anthropic'
      vi.mocked(providerService.getByProviderId).mockReturnValue(
        createProvider({
          id: duplicatedId,
          presetProviderId: 'anthropic',
          name: 'Duplicated Anthropic',
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example.com/v1' },
            [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.anthropic.com' }
          }
        })
      )
      const claude = createModel({
        id: `${duplicatedId}::claude-sonnet-4-6`,
        providerId: duplicatedId,
        apiModelId: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
      })
      vi.mocked(modelService.getByKey).mockReturnValue(claude)
      vi.mocked(modelService.list).mockReturnValue([claude])
      vi.mocked(providerService.getApiKeys).mockReturnValue([{ id: 'key-1', key: 'sk-test', isEnabled: true }])

      const result = await service.syncConfig(`${duplicatedId}::claude-sonnet-4-6` as UniqueModelId)

      expect(result).toEqual({ success: true })
      const written = JSON.parse(fs.readFileSync(path.join(configDir, 'openclaw.json'), 'utf-8'))
      expect(written.models.providers[`cherry-${duplicatedId}`]).toMatchObject({
        api: 'openai-completions',
        baseUrl: 'https://relay.example.com/v1',
        models: [{ id: 'claude-sonnet-4-6' }]
      })
      expect(written.agents.defaults.model.primary).toBe(`cherry-${duplicatedId}/claude-sonnet-4-6`)
    })

    it('disables the OpenClaw update hint so its banner cannot swap the managed binary', async () => {
      await service.syncProviderConfig(legacyProvider, legacyModel)

      const written = JSON.parse(fs.readFileSync(path.join(configDir, 'openclaw.json'), 'utf-8'))
      expect(written.update.checkOnStart).toBe(false)
    })

    it('keeps an explicit checkOnStart choice instead of forcing the update hint off', async () => {
      fs.writeFileSync(path.join(configDir, 'openclaw.json'), JSON.stringify({ update: { checkOnStart: true } }))

      await service.syncProviderConfig(legacyProvider, legacyModel)

      const written = JSON.parse(fs.readFileSync(path.join(configDir, 'openclaw.json'), 'utf-8'))
      expect(written.update.checkOnStart).toBe(true)
    })

    it('removes stale Cherry providers while preserving supported hand edits on the selected provider', async () => {
      fs.writeFileSync(
        path.join(configDir, 'openclaw.json'),
        JSON.stringify({
          models: {
            mode: 'merge',
            providers: {
              'cherry-openai': {
                baseUrl: 'https://manual.example.com',
                apiKey: 'manual-key',
                api: 'anthropic-messages',
                headers: { 'User-Agent': 'OpenClaw', 'X-Manual': 'keep' },
                models: [
                  {
                    id: 'gpt-4o',
                    name: 'Old',
                    contextWindow: 200000,
                    maxTokens: 32000,
                    customField: 'remove'
                  }
                ]
              },
              'cherry-minimax': {
                models: [{ id: 'MiniMax-M2', name: 'MiniMax M2', maxTokens: 4096 }]
              },
              external: {
                baseUrl: 'https://external.example.com',
                apiKey: 'external-key',
                api: 'openai-completions',
                models: [{ id: 'external-model', name: 'External Model' }]
              }
            }
          },
          tools: {
            web: {
              search: { enabled: true },
              fetch: { ssrfPolicy: { allowPrivateNetwork: false } }
            }
          }
        })
      )
      const provider = {
        ...legacyProvider,
        headers: { 'User-Agent': 'Cherry Studio', 'X-Synced': 'synced' },
        models: [
          {
            id: 'gpt-4o',
            name: 'GPT-4o',
            contextWindow: 128000,
            maxTokens: 16384,
            reasoning: true,
            input: ['text', 'image'],
            cost: { input: 2, output: 8 }
          }
        ]
      }

      await service.syncProviderConfig(provider, legacyModel)

      const written = JSON.parse(fs.readFileSync(path.join(configDir, 'openclaw.json'), 'utf-8'))
      expect(Object.keys(written.models.providers)).toEqual(['external', 'cherry-openai'])
      expect(written.models.providers.external).toEqual({
        baseUrl: 'https://external.example.com',
        apiKey: 'external-key',
        api: 'openai-completions',
        models: [{ id: 'external-model', name: 'External Model' }]
      })
      expect(written.models.providers['cherry-openai']).toEqual({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
        api: 'openai-completions',
        headers: { 'User-Agent': 'OpenClaw', 'X-Synced': 'synced', 'X-Manual': 'keep' },
        models: [
          {
            id: 'gpt-4o',
            name: 'GPT-4o',
            contextWindow: 200000,
            maxTokens: 32000,
            reasoning: true,
            input: ['text', 'image'],
            cost: { input: 2, output: 8 }
          }
        ]
      })
      expect(written.tools).toEqual({
        web: {
          search: { enabled: true },
          fetch: { ssrfPolicy: { allowPrivateNetwork: false } }
        }
      })
    })

    it('recursively removes unsupported nested managed fields while preserving schema-supported values', async () => {
      schemaCapabilitySpy.mockResolvedValueOnce({
        type: 'object',
        properties: {
          models: {
            type: 'object',
            properties: {
              providers: {
                type: 'object',
                additionalProperties: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    baseUrl: { type: 'string' },
                    apiKey: { type: 'string' },
                    api: { type: 'string' },
                    headers: { type: 'object', additionalProperties: true },
                    request: {
                      allOf: [
                        {},
                        {
                          type: 'object',
                          additionalProperties: false,
                          properties: {
                            allowPrivateNetwork: { type: 'boolean' },
                            auth: {
                              anyOf: [
                                {
                                  type: 'object',
                                  additionalProperties: false,
                                  properties: { mode: { const: 'provider-default' } }
                                },
                                {
                                  type: 'object',
                                  additionalProperties: false,
                                  properties: {
                                    mode: { const: 'authorization-bearer' },
                                    token: { type: 'string' }
                                  }
                                },
                                {
                                  type: 'object',
                                  additionalProperties: false,
                                  properties: {
                                    mode: { const: 'header' },
                                    headerName: { type: 'string' },
                                    value: { type: 'string' }
                                  }
                                }
                              ]
                            }
                          }
                        }
                      ]
                    },
                    models: {
                      type: 'array',
                      items: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                          compat: {
                            type: 'object',
                            additionalProperties: false,
                            properties: { supportsStore: { type: 'boolean' } }
                          },
                          cost: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              input: { type: 'number' },
                              output: { type: 'number' },
                              tieredPricing: {
                                type: 'array',
                                items: {
                                  type: 'object',
                                  additionalProperties: false,
                                  properties: {
                                    input: { type: 'number' },
                                    output: { type: 'number' },
                                    range: {}
                                  }
                                }
                              }
                            }
                          },
                          params: { type: 'object', additionalProperties: true }
                        }
                      }
                    }
                  },
                  allOf: [
                    {},
                    {
                      type: 'object',
                      additionalProperties: false,
                      properties: { baseUrl: {}, apiKey: {}, api: {}, request: {}, models: {} }
                    }
                  ]
                }
              }
            }
          }
        }
      })
      fs.writeFileSync(
        path.join(configDir, 'openclaw.json'),
        JSON.stringify({
          models: {
            providers: {
              'cherry-openai': {
                request: {
                  allowPrivateNetwork: true,
                  removedField: 'drop',
                  auth: {
                    mode: 'header',
                    headerName: 'X-API-Key',
                    value: 'manual-secret',
                    token: 'drop-from-other-branch',
                    removedAuthField: 'drop'
                  }
                },
                models: [
                  {
                    id: 'gpt-4o',
                    name: 'GPT-4o',
                    compat: { supportsStore: true, removedFlag: true },
                    cost: {
                      input: 2,
                      output: 8,
                      removedCostField: 1,
                      tieredPricing: [{ input: 1, output: 4, range: [0, 1000], removedTierField: true }]
                    },
                    params: { customOption: { nested: 'keep' } }
                  }
                ]
              }
            }
          }
        })
      )

      const result = await service.syncProviderConfig(
        { ...legacyProvider, headers: { 'X-Synced': 'drop-because-allOf-forbids-it' } },
        legacyModel
      )

      expect(result).toEqual({ success: true })
      const written = JSON.parse(fs.readFileSync(path.join(configDir, 'openclaw.json'), 'utf-8'))
      const managedProvider = written.models.providers['cherry-openai']
      expect(managedProvider.headers).toBeUndefined()
      expect(managedProvider.request).toEqual({
        allowPrivateNetwork: true,
        auth: { mode: 'header', headerName: 'X-API-Key', value: 'manual-secret' }
      })
      expect(managedProvider.models[0]).toEqual({
        id: 'gpt-4o',
        name: 'GPT-4o',
        compat: { supportsStore: true },
        cost: {
          input: 2,
          output: 8,
          tieredPricing: [{ input: 1, output: 4, range: [0, 1000] }]
        },
        params: { customOption: { nested: 'keep' } }
      })
    })

    it('emits only optional provider and model fields supported by the resolved OpenClaw schema', async () => {
      schemaCapabilitySpy.mockResolvedValueOnce(createRuntimeConfigSchema(['contextWindow', 'reasoning', 'input'], []))
      fs.writeFileSync(
        path.join(configDir, 'openclaw.json'),
        JSON.stringify({ tools: { web: { fetch: { ssrfPolicy: { allowPrivateNetwork: false } } } } })
      )
      const provider = {
        ...legacyProvider,
        headers: { 'X-Synced': 'synced' },
        models: [
          {
            id: 'gpt-4o',
            name: 'GPT-4o',
            contextWindow: 128000,
            maxTokens: 16384,
            reasoning: true,
            input: ['text', 'image'],
            cost: { input: 2, output: 8 }
          }
        ]
      }

      const result = await service.syncProviderConfig(provider, legacyModel)

      expect(result).toEqual({ success: true })
      const written = JSON.parse(fs.readFileSync(path.join(configDir, 'openclaw.json'), 'utf-8'))
      expect(written.models.providers['cherry-openai']).toEqual({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
        api: 'openai-completions',
        models: [
          {
            id: 'gpt-4o',
            name: 'GPT-4o',
            contextWindow: 128000,
            reasoning: true,
            input: ['text', 'image']
          }
        ]
      })
      expect(written.tools).toEqual({
        web: { fetch: { ssrfPolicy: { allowPrivateNetwork: false } } }
      })
    })

    it('keeps the formal config unchanged when validation reports a different path', async () => {
      const configPath = path.join(configDir, 'openclaw.json')
      const original = '{"tools":{"web":{"search":{"enabled":true}}}}'
      fs.writeFileSync(configPath, original, 'utf-8')
      validateConfigSpy.mockRestore()
      runOpenClawCommandSpy.mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({ valid: true, path: resolvePath('/mock/default/openclaw.json'), warnings: [] }),
        stderr: '',
        outputTruncated: false
      })

      const result = await service.syncProviderConfig(legacyProvider, legacyModel)

      expect(result.success).toBe(false)
      expect('message' in result && result.message).toContain('incompatible with the generated configuration')
      expect(fs.readFileSync(configPath, 'utf-8')).toBe(original)
      expect(fs.readdirSync(configDir).some((entry) => entry.includes('cherry-candidate'))).toBe(false)
    })

    it.each([
      { state: 'empty', initialToken: '' },
      { state: 'existing', initialToken: 'existing-memory-token' }
    ])(
      'keeps the formal config and $state in-memory token unchanged when external config is invalid',
      async ({ initialToken }) => {
        const configPath = path.join(configDir, 'openclaw.json')
        const original =
          '{"gateway":{"auth":{"token":"formal-token"}},"tools":{"web":{"fetch":{"ssrfPolicy":{"allowPrivateNetwork":false}}}}}'
        fs.writeFileSync(configPath, original, 'utf-8')
        ;(service as any).gatewayAuthToken = initialToken
        validateConfigSpy.mockResolvedValueOnce({
          valid: false,
          path: resolvePath('/ignored/by-test'),
          issues: [{ path: 'tools.web.fetch.ssrfPolicy', message: 'Unsupported field' }],
          warnings: []
        })

        const result = await service.syncProviderConfig(legacyProvider, legacyModel)

        expect(result.success).toBe(false)
        expect('message' in result && result.message).toContain("outside Cherry Studio's managed provider section")
        expect((service as any).gatewayAuthToken).toBe(initialToken)
        expect(fs.readFileSync(configPath, 'utf-8')).toBe(original)
        const candidatePath = validateConfigSpy.mock.calls[0][1] as string
        expect(path.dirname(candidatePath)).toBe(configDir)

        expect(fs.existsSync(candidatePath)).toBe(false)
      }
    )

    it('publishes a generated token only after candidate validation and a successful formal write', async () => {
      let tokenDuringValidation = ''
      let candidateToken = ''
      validateConfigSpy.mockImplementationOnce(async (_runtime, candidatePath) => {
        const configPath = candidatePath as string
        tokenDuringValidation = (service as any).gatewayAuthToken
        candidateToken = JSON.parse(fs.readFileSync(configPath, 'utf-8')).gateway.auth.token
        return { valid: true, path: configPath, issues: [], warnings: [] }
      })

      const result = await service.syncProviderConfig(legacyProvider, legacyModel)
      const written = JSON.parse(fs.readFileSync(path.join(configDir, 'openclaw.json'), 'utf-8'))

      expect(result).toEqual({ success: true })
      expect(candidateToken).not.toBe('')
      expect(tokenDuringValidation).toBe('')
      expect(written.gateway.auth.token).toBe(candidateToken)
      expect((service as any).gatewayAuthToken).toBe(candidateToken)
    })

    it('preserves an existing formal gateway auth token and sibling auth fields when in-memory token is empty', async () => {
      const configPath = path.join(configDir, 'openclaw.json')
      fs.writeFileSync(
        configPath,
        JSON.stringify({ gateway: { auth: { mode: 'token', token: 'persisted-gateway-token' } } }),
        'utf-8'
      )
      ;(service as any).gatewayAuthToken = ''

      const result = await service.syncProviderConfig(legacyProvider, legacyModel)
      const written = JSON.parse(fs.readFileSync(configPath, 'utf-8'))

      expect(result).toEqual({ success: true })
      expect(written.gateway.auth).toEqual({ mode: 'token', token: 'persisted-gateway-token' })
      expect((service as any).gatewayAuthToken).toBe('persisted-gateway-token')
    })

    it('preserves the updated formal gateway auth token after writeConfigFiles clears the cached token', async () => {
      const configPath = path.join(configDir, 'openclaw.json')
      await service.syncProviderConfig(legacyProvider, legacyModel)

      await service.writeConfigFiles(async () => {
        fs.writeFileSync(configPath, JSON.stringify({ gateway: { auth: { token: 'user-edited-token' } } }), 'utf-8')
      })
      expect((service as any).gatewayAuthToken).toBe('')

      const result = await service.syncProviderConfig(legacyProvider, legacyModel)
      const written = JSON.parse(fs.readFileSync(configPath, 'utf-8'))

      expect(result).toEqual({ success: true })
      expect(written.gateway.auth.token).toBe('user-edited-token')
      expect((service as any).gatewayAuthToken).toBe('user-edited-token')
    })

    it('generates a fresh auth token when the formal config token is whitespace-only', async () => {
      const configPath = path.join(configDir, 'openclaw.json')
      fs.writeFileSync(configPath, JSON.stringify({ gateway: { auth: { token: '   ' } } }), 'utf-8')
      ;(service as any).gatewayAuthToken = ''

      const result = await service.syncProviderConfig(legacyProvider, legacyModel)
      const written = JSON.parse(fs.readFileSync(configPath, 'utf-8'))

      expect(result).toEqual({ success: true })
      expect(written.gateway.auth.token.trim().length).toBeGreaterThan(10)
      expect((service as any).gatewayAuthToken).toBe(written.gateway.auth.token)
    })

    it('preserves an implicit password-only gateway auth config without injecting or publishing a token', async () => {
      const configPath = path.join(configDir, 'openclaw.json')
      fs.writeFileSync(configPath, JSON.stringify({ gateway: { auth: { password: 'gateway-password' } } }), 'utf-8')
      ;(service as any).gatewayAuthToken = 'stale-cached-token'

      const result = await service.syncProviderConfig(legacyProvider, legacyModel)
      const written = JSON.parse(fs.readFileSync(configPath, 'utf-8'))

      expect(result).toEqual({ success: true })
      expect(written.gateway.auth).toEqual({ password: 'gateway-password' })
      expect('token' in written.gateway.auth).toBe(false)
      expect((service as any).gatewayAuthToken).toBe('')
      expect(service.getDashboardUrl()).toBe(`http://127.0.0.1:${(service as any).gatewayPort}`)
    })

    it('writes explicit token mode when both token and password exist without an explicit mode', async () => {
      const configPath = path.join(configDir, 'openclaw.json')
      fs.writeFileSync(
        configPath,
        JSON.stringify({ gateway: { auth: { token: 'persisted-token', password: 'gateway-password' } } }),
        'utf-8'
      )
      ;(service as any).gatewayAuthToken = ''

      const result = await service.syncProviderConfig(legacyProvider, legacyModel)
      const written = JSON.parse(fs.readFileSync(configPath, 'utf-8'))

      expect(result).toEqual({ success: true })
      expect(written.gateway.auth).toEqual({
        mode: 'token',
        token: 'persisted-token',
        password: 'gateway-password'
      })
      expect((service as any).gatewayAuthToken).toBe('persisted-token')
    })

    it.each([
      { label: 'explicit password mode', auth: { mode: 'password', password: 'explicit-password' } },
      { label: 'explicit none mode', auth: { mode: 'none' } },
      {
        label: 'implicit env SecretRef password',
        auth: { password: { source: 'env', provider: 'default', id: 'OPENCLAW_GATEWAY_PASSWORD' } }
      },
      {
        label: 'implicit store SecretRef password',
        auth: { password: { source: 'store', provider: 'default', id: 'GATEWAY_PASSWORD' } }
      },
      {
        label: 'env SecretRef token',
        auth: { token: { source: 'env', provider: 'default', id: 'OPENCLAW_GATEWAY_TOKEN' } }
      },
      {
        label: 'store SecretRef token',
        auth: { token: { source: 'store', provider: 'default', id: 'GATEWAY_TOKEN' } }
      },
      { label: 'braced env-template token', auth: { token: '${OPENCLAW_GATEWAY_TOKEN}' } },
      { label: 'custom braced env-template token', auth: { token: '${MY_TOKEN}' } },
      { label: 'shorthand env-template token', auth: { token: '$MY_TOKEN' } },
      { label: 'default-value env-template token', auth: { token: '${MY_TOKEN:-fallback}' } }
    ])('preserves $label gateway auth without injecting a plaintext token', async ({ auth }) => {
      const configPath = path.join(configDir, 'openclaw.json')
      fs.writeFileSync(configPath, JSON.stringify({ gateway: { auth } }), 'utf-8')
      ;(service as any).gatewayAuthToken = 'stale-cached-token'

      const result = await service.syncProviderConfig(legacyProvider, legacyModel)
      const written = JSON.parse(fs.readFileSync(configPath, 'utf-8'))

      expect(result).toEqual({ success: true })
      expect(written.gateway.auth).toEqual(auth)
      expect((service as any).gatewayAuthToken).toBe('')
      expect(service.getDashboardUrl()).toBe(`http://127.0.0.1:${(service as any).gatewayPort}`)
    })

    it.each([
      {
        label: 'implicit password-only auth',
        auth: { password: 'gateway-password' },
        expectedUrl: undefined,
        expectedToken: undefined
      },
      {
        label: 'store SecretRef password',
        auth: { password: { source: 'store', provider: 'default', id: 'GATEWAY_PASSWORD' } },
        expectedUrl: undefined,
        expectedToken: undefined
      },
      {
        label: 'file SecretRef token',
        auth: { token: { source: 'file', provider: 'default', id: '/gateway/token' } },
        expectedUrl: undefined,
        expectedToken: undefined
      },
      {
        label: 'env-template token',
        auth: { token: '${OPENCLAW_GATEWAY_TOKEN}' },
        expectedUrl: undefined,
        expectedToken: undefined
      },
      {
        label: 'literal token auth',
        auth: { token: 'persisted-gateway-token' },
        expectedUrl: 'ws://127.0.0.1:18790/ws',
        expectedToken: 'persisted-gateway-token'
      },
      {
        label: 'explicit none mode',
        auth: { mode: 'none' },
        expectedUrl: 'ws://127.0.0.1:18790/ws',
        expectedToken: undefined
      }
    ])(
      'configures ACP bridge launch env from acquired lease for $label',
      async ({ auth, expectedUrl, expectedToken }) => {
        const configPath = path.join(configDir, 'openclaw.json')
        fs.writeFileSync(configPath, JSON.stringify({ gateway: { auth } }), 'utf-8')
        await expect(service.syncProviderConfig(legacyProvider, legacyModel)).resolves.toEqual({ success: true })

        vi.spyOn(service, 'startGateway').mockResolvedValueOnce({ success: true })
        vi.spyOn(service, 'stopGateway').mockResolvedValueOnce({ success: true })
        const launch = {
          args: [] as string[],
          env: {
            OPENCLAW_STATE_DIR: configDir,
            OPENCLAW_CONFIG_PATH: configPath,
            OPENCLAW_GATEWAY_URL: 'ws://192.0.2.1:9999/ws'
          } as Record<string, string>
        }

        const lease = await attachOpenClawGateway({}, launch, () =>
          service.acquireGateway(new AbortController().signal)
        )
        expect(lease).toBeDefined()
        expect(launch.env.OPENCLAW_GATEWAY_URL).toBe(expectedUrl)
        expect(launch.env.OPENCLAW_GATEWAY_TOKEN).toBe(expectedToken)
        await lease!.dispose()
      }
    )

    it.each([
      { raw: '$${TOKEN}', runtime: '${TOKEN}' },
      { raw: 'prefix-$${TOKEN:-fallback}-end', runtime: 'prefix-${TOKEN:-fallback}-end' }
    ])(
      'preserves escaped env-template token $raw on disk while publishing unescaped runtime token',
      async ({ raw, runtime }) => {
        const configPath = path.join(configDir, 'openclaw.json')
        fs.writeFileSync(configPath, JSON.stringify({ gateway: { auth: { token: raw } } }), 'utf-8')
        ;(service as any).gatewayAuthToken = ''

        const result = await service.syncProviderConfig(legacyProvider, legacyModel)
        const written = JSON.parse(fs.readFileSync(configPath, 'utf-8'))

        expect(result).toEqual({ success: true })
        expect(written.gateway.auth.token).toBe(raw)
        expect((service as any).gatewayAuthToken).toBe(runtime)
        expect(service.getDashboardUrl()).toBe(
          `http://127.0.0.1:${(service as any).gatewayPort}#token=${encodeURIComponent(runtime)}`
        )

        vi.spyOn(service, 'startGateway').mockResolvedValueOnce({ success: true })
        vi.spyOn(service, 'stopGateway').mockResolvedValueOnce({ success: true })
        const launch = {
          args: [] as string[],
          env: { OPENCLAW_STATE_DIR: configDir, OPENCLAW_CONFIG_PATH: configPath } as Record<string, string>
        }

        const lease = await attachOpenClawGateway({}, launch, () =>
          service.acquireGateway(new AbortController().signal)
        )
        expect(lease).toBeDefined()
        expect(launch.env.OPENCLAW_GATEWAY_URL).toBe('ws://127.0.0.1:18790/ws')
        expect(launch.env.OPENCLAW_GATEWAY_TOKEN).toBe(runtime)
        await lease!.dispose()
      }
    )

    it('resolves lease and Dashboard auth from a retained private gateway config when formal auth changes', async () => {
      const formalConfigPath = path.join(configDir, 'openclaw.json')
      const privateConfigPath = path.join(configDir, 'private-openclaw.json')
      fs.writeFileSync(
        privateConfigPath,
        JSON.stringify({ gateway: { mode: 'local', port: 18790, auth: { token: 'oldtoken' } } }),
        'utf-8'
      )
      fs.writeFileSync(
        formalConfigPath,
        JSON.stringify({ gateway: { mode: 'local', port: 18790, auth: { password: 'new-password' } } }),
        'utf-8'
      )
      const child = Object.assign(createSpawnChild(), { exitCode: null, signalCode: null })
      ;(service as any).gatewayProcess = {
        child,
        port: 18790,
        retained: true,
        launch: {
          configPath: privateConfigPath,
          selection: 'openai:gpt-4o',
          dispose: vi.fn().mockResolvedValue(undefined)
        }
      }
      ;(service as any).gatewayAuthToken = ''

      const launch = {
        args: [] as string[],
        env: { OPENCLAW_STATE_DIR: configDir, OPENCLAW_CONFIG_PATH: formalConfigPath } as Record<string, string>
      }
      const lease = await attachOpenClawGateway({}, launch, () => service.acquireGateway(new AbortController().signal))

      expect(lease).toBeDefined()
      expect(launch.env.OPENCLAW_GATEWAY_URL).toBe('ws://127.0.0.1:18790/ws')
      expect(launch.env.OPENCLAW_GATEWAY_TOKEN).toBe('oldtoken')
      expect(launch.env.OPENCLAW_CONFIG_PATH).toBe(formalConfigPath)
      expect(service.getDashboardUrl()).toBe('http://127.0.0.1:18790#token=oldtoken')
      await lease!.dispose()

      // When the retained private gateway itself uses config-backed password auth, point ACP at that private file.
      fs.writeFileSync(
        privateConfigPath,
        JSON.stringify({ gateway: { mode: 'local', port: 18790, auth: { password: 'private-password' } } }),
        'utf-8'
      )
      fs.writeFileSync(
        formalConfigPath,
        JSON.stringify({ gateway: { mode: 'local', port: 18790, auth: { token: 'formal-token' } } }),
        'utf-8'
      )
      const passwordLaunch = {
        args: [] as string[],
        env: {
          OPENCLAW_STATE_DIR: configDir,
          OPENCLAW_CONFIG_PATH: formalConfigPath,
          OPENCLAW_GATEWAY_URL: 'ws://192.0.2.1:9999/ws'
        } as Record<string, string>
      }
      const passwordLease = await attachOpenClawGateway({}, passwordLaunch, () =>
        service.acquireGateway(new AbortController().signal)
      )

      expect(passwordLease).toBeDefined()
      expect(passwordLaunch.env.OPENCLAW_GATEWAY_URL).toBeUndefined()
      expect(passwordLaunch.env.OPENCLAW_GATEWAY_TOKEN).toBeUndefined()
      expect(passwordLaunch.env.OPENCLAW_CONFIG_PATH).toBe(privateConfigPath)
      await passwordLease!.dispose()
    })

    it('uses the retained private gateway auth for getDashboardUrl directly after formal sync caches a new token', async () => {
      const formalConfigPath = path.join(configDir, 'openclaw.json')
      const privateConfigPath = path.join(configDir, 'private-openclaw.json')
      fs.writeFileSync(
        privateConfigPath,
        JSON.stringify({ gateway: { mode: 'local', port: 18790, auth: { token: 'oldtoken' } } }),
        'utf-8'
      )
      fs.writeFileSync(
        formalConfigPath,
        JSON.stringify({ gateway: { mode: 'local', port: 18790, auth: { token: 'newtoken' } } }),
        'utf-8'
      )
      const child = Object.assign(createSpawnChild(), { exitCode: null, signalCode: null })
      ;(service as any).gatewayProcess = {
        child,
        port: 18790,
        retained: true,
        launch: {
          configPath: privateConfigPath,
          selection: 'openai:gpt-4o',
          dispose: vi.fn().mockResolvedValue(undefined)
        }
      }

      await expect(service.syncProviderConfig(legacyProvider, legacyModel)).resolves.toEqual({ success: true })
      expect((service as any).gatewayAuthToken).toBe('newtoken')

      // Direct Dashboard open (without acquireGateway) must still use the running private gateway's token.
      expect(service.getDashboardUrl()).toBe('http://127.0.0.1:18790#token=oldtoken')
      expect((service as any).gatewayAuthToken).toBe('newtoken')

      // If the retained private gateway uses password auth, do not append the synced formal token.
      fs.writeFileSync(
        privateConfigPath,
        JSON.stringify({ gateway: { mode: 'local', port: 18790, auth: { password: 'private-password' } } }),
        'utf-8'
      )
      expect(service.getDashboardUrl()).toBe('http://127.0.0.1:18790')
    })

    it('redacts and limits external validation issues returned in the operation result', async () => {
      const firstSecret = 'sk-first-sensitive'
      const secondSecret = 'bearer-second-sensitive'
      validateConfigSpy.mockResolvedValueOnce({
        valid: false,
        issues: [
          { path: 'tools.web.fetch.apiKey', message: firstSecret },
          { path: 'tools.web.search.authorization', message: `Bearer ${secondSecret}` },
          { path: 'tools.web.fetch.third', message: 'third problem' },
          { path: 'tools.web.fetch.fourth', message: 'fourth problem' },
          { path: 'tools.web.fetch.fifth', message: 'fifth problem' }
        ],
        warnings: []
      })

      const result = await service.syncProviderConfig(legacyProvider, legacyModel)
      const message = 'message' in result ? result.message : ''

      expect(result.success).toBe(false)
      expect(message).not.toContain(firstSecret)
      expect(message).not.toContain(secondSecret)
      expect(message).toContain('tools.web.fetch.apiKey')
      expect(message).toContain('tools.web.search.authorization')
    })

    it('classifies rejected Cherry-generated fields as binary incompatibility without changing the formal file', async () => {
      const configPath = path.join(configDir, 'openclaw.json')
      const original = '{"tools":{"web":{"search":{"enabled":true}}}}'
      fs.writeFileSync(configPath, original, 'utf-8')
      validateConfigSpy.mockResolvedValueOnce({
        valid: false,
        issues: [{ path: 'models.providers.cherry-openai.models.0.contextWindow', message: 'Unknown field' }],
        warnings: []
      })

      const result = await service.syncProviderConfig(legacyProvider, legacyModel)

      expect(result.success).toBe(false)
      expect('message' in result && result.message).toContain('incompatible with the generated configuration')
      expect(fs.readFileSync(configPath, 'utf-8')).toBe(original)
      expect(fs.readdirSync(configDir).some((entry) => entry.includes('cherry-candidate'))).toBe(false)
    })

    it('validates a same-directory candidate, removes it, and atomically writes the formal config as 0600', async () => {
      const result = await service.syncProviderConfig(legacyProvider, legacyModel)

      expect(result).toEqual({ success: true })
      const configPath = path.join(configDir, 'openclaw.json')
      const candidatePath = validateConfigSpy.mock.calls[0][1] as string
      expect(path.dirname(candidatePath)).toBe(path.dirname(configPath))

      expect(fs.existsSync(candidatePath)).toBe(false)
      if (process.platform !== 'win32') expect(fs.statSync(configPath).mode & 0o777).toBe(0o600)
    })

    it('returns a sanitized preflight failure and leaves the formal file unchanged for malformed validation output', async () => {
      const configPath = path.join(configDir, 'openclaw.json')
      const original = '{"tools":{"web":{"search":{"enabled":true}}}}'
      const stdoutSecret = 'sk-stdout-sensitive'
      const stderrSecret = 'stderr-bearer-sensitive'
      fs.writeFileSync(configPath, original, 'utf-8')
      validateConfigSpy.mockRestore()
      runOpenClawCommandSpy.mockResolvedValueOnce({
        exitCode: 0,
        stdout: `not JSON apiKey: ${stdoutSecret}`,
        stderr: `Bearer ${stderrSecret}`,
        outputTruncated: false
      })

      const result = await service.syncProviderConfig(legacyProvider, legacyModel)
      const message = 'message' in result ? result.message : ''

      expect(result.success).toBe(false)
      expect(message).toContain('could not validate the OpenClaw configuration')
      expect(message).not.toContain(stdoutSecret)
      expect(message).not.toContain(stderrSecret)
      expect(message).not.toContain('not JSON')
      expect(fs.readFileSync(configPath, 'utf-8')).toBe(original)
      const validateCall = runOpenClawCommandSpy.mock.calls.find((call) => (call[1] as string[])[1] === 'validate')
      const candidatePath = (validateCall?.[2] as Record<string, string> | undefined)?.OPENCLAW_CONFIG_PATH
      expect(path.dirname(candidatePath as string)).toBe(configDir)
      expect(fs.existsSync(candidatePath as string)).toBe(false)
    })
  })

  // ─── Full state transition scenarios ─────────────────────────

  describe('full lifecycle transitions', () => {
    it('stopped → starting → running → (crash) → stopped', async () => {
      expect((service as any).gatewayStatus).toBe('stopped')

      // Start
      checkPortOpenSpy.mockResolvedValue(false)
      findBinarySpy.mockResolvedValue({ source: 'mise', path: resolvePath('/mock/bin/openclaw'), version: '1.0.0' })
      startAndWaitSpy.mockResolvedValue(undefined)
      await service.startGateway()
      expect((service as any).gatewayStatus).toBe('running')

      // Gateway crashes externally — getStatus detects it
      checkHealthSpy.mockResolvedValue({ status: 'unhealthy', gatewayPort: 18790 })
      const status = await service.getStatus()
      expect(status.status).toBe('stopped')
    })

    it('stopped → starting → error → (external recovery) → running', async () => {
      // Start fails
      checkPortOpenSpy.mockResolvedValue(false)
      findBinarySpy.mockResolvedValue({ source: 'mise', path: resolvePath('/mock/bin/openclaw'), version: '1.0.0' })
      startAndWaitSpy.mockRejectedValue(new Error('timeout'))
      await service.startGateway()
      expect((service as any).gatewayStatus).toBe('error')

      // External recovery — someone starts gateway manually
      checkHealthSpy.mockResolvedValue({ status: 'healthy', gatewayPort: 18790 })
      const status = await service.getStatus()
      expect(status.status).toBe('running')
    })

    it('running → getStatus unhealthy → stopped → getStatus healthy → running', async () => {
      ;(service as any).gatewayStatus = 'running'

      // getStatus detects crash
      checkHealthSpy.mockResolvedValue({ status: 'unhealthy', gatewayPort: 18790 })
      const crashed = await service.getStatus()
      expect(crashed.status).toBe('stopped')

      // getStatus detects recovery
      checkHealthSpy.mockResolvedValue({ status: 'healthy', gatewayPort: 18790 })
      const recovered = await service.getStatus()
      expect(recovered.status).toBe('running')
    })
  })
})
