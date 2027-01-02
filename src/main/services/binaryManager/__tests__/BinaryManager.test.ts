import type * as NodeFsPromises from 'node:fs/promises'
import type * as NodeModule from 'node:module'
import type * as NodeOs from 'node:os'
import path from 'node:path'
import type * as NodePath from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as LifecycleModule from '@main/core/lifecycle'
import { LOCAL_CLI_AGENT_PRESETS } from '@shared/ai/localAgent'
import { CODE_CLI_TOOL_PRESET_BY_EXECUTABLE } from '@shared/data/presets/codeCliTools'

const mockCreateRequire = vi.hoisted(() => vi.fn())
const mockBitness = vi.hoisted(() => vi.fn(async (): Promise<32 | 64 | null> => null))
const { manifestRef, mockExecFileAsync, mockFs, mockFsp, mockNetFetch, mockPreferenceService, platformMock } =
  vi.hoisted(() => ({
    manifestRef: { value: [] as Array<{ name: string; tool: string; requestedVersion?: string }> },
    platformMock: { isWin: false, isMac: false },
    mockExecFileAsync: vi.fn(),
    mockNetFetch: vi.fn(),
    mockFs: {
      existsSync: vi.fn(() => false),
      readFileSync: vi.fn(),
      writeFileSync: vi.fn(),
      mkdirSync: vi.fn(),
      mkdtempSync: vi.fn(() => '/tmp/cherry-mise-test'),
      copyFileSync: vi.fn(),
      chmodSync: vi.fn(),
      unlinkSync: vi.fn(),
      rmSync: vi.fn(),
      renameSync: vi.fn(),
      constants: { F_OK: 0, X_OK: 1 }
    },
    mockFsp: {
      mkdir: vi.fn(async () => {}),
      mkdtemp: vi.fn<(prefix: string) => Promise<string>>(async () => '/tmp/mise-backup-test'),
      cp: vi.fn<(src: string, dest: string, options: { recursive: boolean }) => Promise<void>>(async () => {}),
      rm: vi.fn<(file: string, options: { recursive: boolean; force: boolean }) => Promise<void>>(async () => {}),
      copyFile: vi.fn(async () => {}),
      chmod: vi.fn(async () => {}),
      writeFile: vi.fn(async () => {}),
      rename: vi.fn(async () => {}),
      readdir: vi.fn(async () => []),
      access: vi.fn(async () => {}),
      realpath: vi.fn(async (candidate: string) => candidate)
    },
    mockPreferenceService: {
      get: vi.fn(),
      getMultiple: vi.fn(),
      set: vi.fn(),
      subscribeMultipleChanges: vi.fn(() => () => {})
    }
  }))

vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeModule>()
  return { ...actual, createRequire: mockCreateRequire }
})

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    PreferenceService: mockPreferenceService
  })
})

vi.mock('@main/core/platform', () => ({
  get isWin() {
    return platformMock.isWin
  },
  get isMac() {
    return platformMock.isMac
  }
}))

vi.mock('@main/core/lifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof LifecycleModule>()
  class MockBaseService {
    ipcHandle = vi.fn()
    ipcOn = vi.fn()
    protected readonly _disposables: Array<{ dispose: () => void } | (() => void)> = []
    protected registerDisposable<T extends { dispose: () => void } | (() => void)>(d: T): T {
      this._disposables.push(d)
      return d
    }
  }
  return { ...actual, BaseService: MockBaseService }
})

vi.mock('node:fs', () => ({ default: mockFs }))

vi.mock('node:fs/promises', () => ({ default: mockFsp }))

vi.mock('@main/services/binaryManager/windowsExecutable', () => ({
  readWindowsExecutableBitness: mockBitness
}))

vi.mock('node:os', () => ({
  default: { tmpdir: () => '/tmp' }
}))

vi.mock('node:child_process', () => ({
  execFile: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getLocale: () => 'en-US' },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  net: { fetch: (...args: unknown[]) => mockNetFetch(...args) }
}))

vi.mock('@main/services/RegionService', () => ({
  regionService: { isInChina: vi.fn().mockResolvedValue(false) }
}))

vi.mock('@main/utils/shellEnv', () => ({
  getInteractiveShellEnv: vi.fn(async () => ({ PATH: ['/usr/local/bin', '/usr/bin'].join(path.delimiter) })),
  getRawShellEnv: vi.fn(async () => ({ PATH: ['/usr/local/bin', '/usr/bin'].join(path.delimiter) })),
  refreshShellEnv: vi.fn(async () => ({ PATH: ['/usr/local/bin', '/usr/bin'].join(path.delimiter) }))
}))

vi.mock('@main/utils/commandResolver', () => ({
  findAllCommandsInEnv: vi.fn(async () => []),
  findCommandInShellEnv: vi.fn(async () => null),
  findExecutable: vi.fn(() => null),
  findMiseExecutable: vi.fn(async () => null)
}))

vi.mock('node:util', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...(actual as object), promisify: () => mockExecFileAsync }
})

const { BinaryManager, validateBinaryToolDefinition } = await import('../BinaryManager')
const { application } = await import('@application')
const { findAllCommandsInEnv, findCommandInShellEnv, findExecutable, findMiseExecutable } =
  await import('@main/utils/commandResolver')
const { regionService } = await import('@main/services/RegionService')
const { getInteractiveShellEnv, getRawShellEnv, refreshShellEnv } = await import('@main/utils/shellEnv')
const { MockMainCacheServiceUtils } = await import('@test-mocks/main/CacheService')
const { mockMainLoggerService } = await import('@test-mocks/MainLoggerService')
const { getBinaryExecutionEnv, getBinaryIsolatedHomeEnv } = await import('@main/utils/binaryEnv')

const NODE_RUNTIME_BIN = path.join('/mock/mise/installs/node', '24.22.3', 'bin')

const DEFAULT_INSTALL_PREFERENCES = {
  githubMirror: '',
  githubToken: '',
  npmRegistry: '',
  pipIndexUrl: '',
  verifySignatures: true
}

const mockInstallPreferences = (values = DEFAULT_INSTALL_PREFERENCES) => {
  mockPreferenceService.get.mockImplementation((key: string) => {
    if (key === 'app.language') return 'en-US'
    if (key === 'feature.binary.tools') return manifestRef.value
    if (key === 'feature.binary.install_settings') return values
    return []
  })
}

describe('binary execution env split', () => {
  // The shared execution env runs the launched CLIs (claude/codex/gemini/qwen)
  // and the OpenClaw gateway — it MUST keep the user's real HOME so they find
  // their config/creds. HOME/XDG relocation belongs only to the install subprocess.
  it('getBinaryExecutionEnv does not relocate HOME/XDG', () => {
    const env = getBinaryExecutionEnv()
    expect(env['HOME']).toBeUndefined()
    expect(env['XDG_CONFIG_HOME']).toBeUndefined()
    expect(env['XDG_CACHE_HOME']).toBeUndefined()
    expect(env['XDG_STATE_HOME']).toBeUndefined()
    // Shims still resolve against Cherry's isolated mise data dir.
    expect(env['MISE_DATA_DIR']).toBe('/mock/feature.binary.data')
  })

  it('getBinaryIsolatedHomeEnv relocates HOME/XDG into the data dir', () => {
    const env = getBinaryIsolatedHomeEnv()
    expect(env['HOME']).toBe(path.join('/mock/feature.binary.data', 'home'))
    expect(env['XDG_CONFIG_HOME']).toBe(path.join('/mock/feature.binary.data', 'xdg', 'config'))
  })
})

describe('BinaryManager', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockMainCacheServiceUtils.resetMocks()
    mockExecFileAsync.mockReset()
    mockNetFetch.mockReset()
    mockCreateRequire.mockReset().mockReturnValue({ resolve: vi.fn(() => '/mock/resolved-package') })
    platformMock.isWin = false
    platformMock.isMac = false
    mockFs.existsSync.mockReset().mockReturnValue(false)
    mockFs.readFileSync.mockReset()
    mockFsp.readdir.mockReset().mockResolvedValue([])
    mockFsp.access.mockReset().mockResolvedValue(undefined)
    mockFsp.realpath.mockReset().mockImplementation(async (candidate: string) => candidate)
    vi.mocked(findCommandInShellEnv).mockReset().mockResolvedValue(null)
    vi.mocked(findExecutable).mockReset().mockReturnValue(null)
    vi.mocked(findMiseExecutable).mockReset().mockResolvedValue(null)
    vi.mocked(regionService.isInChina).mockReset().mockResolvedValue(false)
    vi.mocked(getRawShellEnv)
      .mockReset()
      .mockResolvedValue({ PATH: ['/usr/local/bin', '/usr/bin'].join(path.delimiter) })
    vi.mocked(getInteractiveShellEnv).mockReset().mockResolvedValue({ PATH: '/usr/local/bin:/usr/bin' })
    vi.mocked(refreshShellEnv)
      .mockReset()
      .mockResolvedValue({ PATH: ['/usr/local/bin', '/usr/bin'].join(path.delimiter) })
    manifestRef.value = []
    mockInstallPreferences()
    mockPreferenceService.set.mockImplementation(async (key: string, value: typeof manifestRef.value) => {
      if (key === 'feature.binary.tools') manifestRef.value = value
    })
  })

  const runAllReadyTasks = async (service: InstanceType<typeof BinaryManager>) => {
    expect((service as any).onAllReady()).toBeUndefined()
    // onAllReady owns deferred business work rather than returning its Promise.
    // This later zero-delay timer runs after BinaryManager's scheduled callback.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    await (service as any).normalizationPromise
  }

  it('discovers an interactive-only CLI without changing an existing system selection', async () => {
    vi.mocked(getInteractiveShellEnv).mockResolvedValue({ PATH: '/usr/local/bin:/usr/bin:/fnm/bin' })
    vi.mocked(findCommandInShellEnv).mockImplementation(async (name, env) => {
      if (name === 'claude') return env?.PATH?.includes('/fnm/bin') ? '/fnm/bin/claude' : '/usr/local/bin/claude'
      return env?.PATH?.includes('/fnm/bin') ? '/fnm/bin/codex' : null
    })
    const service = new BinaryManager()
    expect(await (service as any).probeSystem(['claude', 'codex'])).toEqual({
      claude: '/usr/local/bin/claude',
      codex: '/fnm/bin/codex'
    })
  })

  it('does not turn a failed fallback into absence and keeps already-discoverable tools usable', async () => {
    vi.mocked(getInteractiveShellEnv).mockRejectedValue(new Error('interactive startup timed out'))
    vi.mocked(findCommandInShellEnv).mockImplementation(async (name) =>
      name === 'claude' ? '/usr/local/bin/claude' : null
    )
    const service = new BinaryManager()
    await expect((service as any).probeSystem(['claude', 'codex'])).rejects.toThrow('interactive startup timed out')
    expect(await (service as any).probeSystem(['claude'])).toEqual({ claude: '/usr/local/bin/claude' })
  })

  it('preserves verified system and managed tools when interactive discovery fails', async () => {
    vi.mocked(getInteractiveShellEnv).mockRejectedValue(new Error('interactive startup timed out'))
    vi.mocked(findCommandInShellEnv).mockImplementation(async (name) =>
      name === 'claude' ? '/usr/local/bin/claude' : null
    )
    const service = new BinaryManager()
    expect(await (service as any).probeSystem(['claude', 'codex'], new Set(['codex']))).toEqual({
      claude: '/usr/local/bin/claude'
    })
    await expect((service as any).probeSystem(['claude', 'codex', 'qwen'], new Set(['codex']))).rejects.toThrow(
      'interactive startup timed out'
    )
  })

  it('uses the bounded asynchronous Windows resolver to find a system mise executable', async () => {
    platformMock.isWin = true
    const misePath = 'D:\\开发工具\\mise\\mise.exe'
    vi.mocked(findMiseExecutable).mockResolvedValue(misePath)

    const service = new BinaryManager()

    await expect((service as any).findMiseBin()).resolves.toBe(misePath)
    expect(findMiseExecutable).toHaveBeenCalledOnce()
    expect(findExecutable).not.toHaveBeenCalled()
  })

  it('finds a system mise on PATH when the bundled binary is missing', async () => {
    const misePath = '/usr/local/bin/mise'
    vi.mocked(findAllCommandsInEnv).mockImplementation(async (name) => (name === 'mise' ? [misePath] : []))

    const service = new BinaryManager()

    await expect((service as any).findMiseBin()).resolves.toBe(misePath)
  })

  it('reports no mise when the PATH lookup finds nothing', async () => {
    vi.mocked(findAllCommandsInEnv).mockResolvedValue([])

    const service = new BinaryManager()

    await expect((service as any).findMiseBin()).resolves.toBeNull()
  })

  it('initializes with binary management disabled when the Windows mise lookup fails', async () => {
    platformMock.isWin = true
    vi.mocked(findMiseExecutable).mockRejectedValue(new Error("Timed out resolving command 'mise' on Windows"))
    const service = new BinaryManager()

    await expect((service as any).onInit()).resolves.toBeUndefined()
    expect((service as any).miseBin).toBeNull()
  })

  it('starts the process-wide shell environment capture without awaiting it', async () => {
    vi.mocked(getRawShellEnv).mockReturnValue(new Promise<never>(() => {}))
    const service = new BinaryManager()

    await expect((service as any).onInit()).resolves.toBeUndefined()

    expect(getRawShellEnv).toHaveBeenCalledOnce()
  })

  describe('install preference subscriptions', () => {
    // Timing safety: BinaryManager is Phase.Background, which is fire-and-forget and
    // races BeforeReady (PreferenceService) — so an initial-bootstrap onInit MUST NOT
    // reach PreferenceService. Prove it: on the first onInit (before onAllReady) the
    // service never resolves PreferenceService and registers no subscription; the
    // first registration only happens once onAllReady fires (all phases ready).
    it('does not touch PreferenceService during the initial-bootstrap onInit', async () => {
      const service = new BinaryManager()
      ;(application.get as unknown as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear()

      await (service as any).onInit()

      expect(application.get).not.toHaveBeenCalledWith('PreferenceService')
      expect(mockPreferenceService.subscribeMultipleChanges).not.toHaveBeenCalled()

      // System-wide readiness → safe first registration.
      await runAllReadyTasks(service)
      expect(mockPreferenceService.subscribeMultipleChanges).toHaveBeenCalledTimes(1)
    })

    // Restart safety: onAllReady fires at most once per instance and does not re-run
    // on restart, while registerDisposable subscriptions are torn down on stop — so a
    // stop/restart would otherwise silently lose the invalidation. After the instance
    // has reached onAllReady, a subsequent onInit (the restart path) re-establishes it.
  })

  describe('normalizeCustomDefinitions (Preference hygiene on allReady)', () => {
    // The persisted custom registry is untrusted runtime input; onAllReady runs a
    // one-time schema hygiene pass over it before any custom tool is consumed.
    const setRegistry = (raw: unknown) => {
      mockPreferenceService.get.mockImplementation((key: string) => (key === 'feature.binary.tools' ? raw : []))
    }

    it('converts a legacy string version to requestedVersion and rewrites', async () => {
      setRegistry([{ name: 'mytool', tool: 'npm:mytool', version: '1.2.3' }])
      const service = new BinaryManager()

      await runAllReadyTasks(service)

      expect(mockPreferenceService.set).toHaveBeenCalledWith('feature.binary.tools', [
        { name: 'mytool', tool: 'npm:mytool', requestedVersion: '1.2.3' }
      ])
    })

    it('drops an entry whose name is a fixed catalog tool', async () => {
      setRegistry([{ name: 'gh', tool: 'gh' }])
      const service = new BinaryManager()

      await runAllReadyTasks(service)

      expect(mockPreferenceService.set).toHaveBeenCalledWith('feature.binary.tools', [])
    })

    it('drops a custom entry whose normalized spec aliases a fixed catalog tool', async () => {
      setRegistry([{ name: 'myuv', tool: 'core:uv' }])
      const service = new BinaryManager()

      await runAllReadyTasks(service)

      expect(mockPreferenceService.set).toHaveBeenCalledWith('feature.binary.tools', [])
    })

    it('drops a custom Hermes recipe that aliases the Dashboard-enabled fixed recipe', async () => {
      setRegistry([{ name: 'my-hermes', tool: 'pipx:hermes-agent' }])
      const service = new BinaryManager()

      await runAllReadyTasks(service)

      expect(mockPreferenceService.set).toHaveBeenCalledWith('feature.binary.tools', [])
    })

    it('drops malformed entries and rebuilds an entry with extra fields to the canonical shape', async () => {
      setRegistry([
        { name: 'bad name', tool: 'npm:x' },
        { name: 'mytool', tool: 'npm:mytool', requestedVersion: '1.0.0', foo: 'bar', extra: 42 }
      ])
      const service = new BinaryManager()

      await runAllReadyTasks(service)

      expect(mockPreferenceService.set).toHaveBeenCalledWith('feature.binary.tools', [
        { name: 'mytool', tool: 'npm:mytool', requestedVersion: '1.0.0' }
      ])
    })

    it('dedupes duplicate names and specs, keeping the first valid entry', async () => {
      setRegistry([
        { name: 'a', tool: 'foo' },
        { name: 'a', tool: 'other' },
        { name: 'b', tool: 'core:foo' }
      ])
      const service = new BinaryManager()

      await runAllReadyTasks(service)

      expect(mockPreferenceService.set).toHaveBeenCalledWith('feature.binary.tools', [{ name: 'a', tool: 'foo' }])
    })

    it('does not rewrite an already-normalized registry', async () => {
      setRegistry([{ name: 'mytool', tool: 'npm:mytool', requestedVersion: '1.0.0' }])
      const service = new BinaryManager()

      await runAllReadyTasks(service)

      expect(mockPreferenceService.set).not.toHaveBeenCalled()
    })

    it('runs no mise/install commands during normalization', async () => {
      setRegistry([{ name: 'mytool', tool: 'npm:mytool', version: '1.0.0' }])
      const service = new BinaryManager()

      await runAllReadyTasks(service)

      // Pure schema hygiene: it rewrites Preference but never shells out to mise
      // or touches binary files.
      expect(mockExecFileAsync).not.toHaveBeenCalled()
      expect(mockFs.existsSync).not.toHaveBeenCalled()
      expect(mockFs.writeFileSync).not.toHaveBeenCalled()
      expect(mockFs.copyFileSync).not.toHaveBeenCalled()
      expect(mockPreferenceService.set).toHaveBeenCalledWith('feature.binary.tools', [
        { name: 'mytool', tool: 'npm:mytool', requestedVersion: '1.0.0' }
      ])
    })

    it('resolves without throwing when the Preference write fails, so startup is not bricked', async () => {
      setRegistry([{ name: 'mytool', tool: 'npm:mytool', version: '1.0.0' }])
      mockPreferenceService.set.mockRejectedValue(new Error('preference write failed'))
      const service = new BinaryManager()

      await expect(runAllReadyTasks(service)).resolves.toBeUndefined()
    })

    it('skips scheduled normalization when the service stops before it starts', async () => {
      vi.useFakeTimers()
      try {
        setRegistry([{ name: 'mytool', tool: 'npm:mytool', version: '1.0.0' }])
        const service = new BinaryManager()

        ;(service as any).onAllReady()
        await (service as any).onStop()
        await vi.runAllTimersAsync()

        expect(mockPreferenceService.set).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('does not queue normalization behind an active user mutation', async () => {
      setRegistry([{ name: 'mytool', tool: 'npm:mytool', version: '1.0.0' }])
      const service = new BinaryManager()
      const releaseMutation = await (service as any).mutationMutex.acquire()

      try {
        await runAllReadyTasks(service)
        expect(mockPreferenceService.set).not.toHaveBeenCalled()
        await expect((service as any).onStop()).resolves.toBeUndefined()
      } finally {
        releaseMutation()
      }
    })

    it('waits for in-flight normalization during service stop', async () => {
      setRegistry([{ name: 'mytool', tool: 'npm:mytool', version: '1.0.0' }])
      let finishWrite!: () => void
      mockPreferenceService.set.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finishWrite = resolve
          })
      )
      const service = new BinaryManager()

      ;(service as any).onAllReady()
      await vi.waitFor(() => expect(mockPreferenceService.set).toHaveBeenCalled())

      let stopped = false
      const stop = (service as any).onStop().then(() => {
        stopped = true
      })
      await Promise.resolve()
      expect(stopped).toBe(false)

      finishWrite()
      await stop
      expect(stopped).toBe(true)
    })
  })

  describe('getToolSnapshots', () => {
    it('returns the requested, custom-defined, auto-runtime, and operation names from the custom registry and one mise refresh', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      manifestRef.value = [{ name: 'myfd', tool: 'github:sharkdp/fd', requestedVersion: '10.0.0' }]
      MockMainCacheServiceUtils.setCacheValue('feature.binary.install_states', {
        later: {
          status: 'failed',
          action: 'install',
          error: 'offline'
        }
      })
      ;(mockFs.existsSync as any).mockImplementation((candidate: string) =>
        [
          path.join('/mock/feature.binary.data', 'shims', 'myfd'),
          path.join('/mock/feature.binary.data', 'shims', 'node'),
          path.join('/mock/cherry.bin', 'bun')
        ].includes(candidate)
      )
      mockFs.readFileSync.mockImplementation((candidate: string) =>
        candidate === path.join('/mock/cherry.bin', '.bun-version')
          ? '1.2.3'
          : (() => {
              throw new Error('ENOENT')
            })()
      )
      vi.mocked(findCommandInShellEnv).mockImplementation(async (name: string) =>
        name === 'missing' ? '/usr/local/bin/missing' : null
      )
      mockExecFileAsync.mockResolvedValue({
        stdout: JSON.stringify({
          'github:sharkdp/fd': [{ version: '10.0.0', active: true }],
          node: [{ version: '22.0.0', active: true }]
        }),
        stderr: ''
      })

      await expect(service.getToolSnapshots(['bun', 'missing'])).resolves.toEqual({
        bun: {
          name: 'bun',
          availability: { source: 'bundled', path: '/mock/cherry.bin/bun', version: '1.2.3' },
          application: { status: 'absent' }
        },
        missing: {
          name: 'missing',
          availability: { source: 'system', path: '/usr/local/bin/missing' },
          application: { status: 'absent' }
        },
        myfd: {
          name: 'myfd',
          definition: { name: 'myfd', tool: 'github:sharkdp/fd', requestedVersion: '10.0.0' },
          availability: {
            source: 'mise',
            path: path.join('/mock/feature.binary.data', 'shims', 'myfd'),
            version: '10.0.0'
          },
          application: { status: 'applied', version: '10.0.0' }
        },
        node: {
          name: 'node',
          availability: {
            source: 'mise',
            path: path.join('/mock/feature.binary.data', 'shims', 'node'),
            version: '22.0.0'
          },
          application: { status: 'applied', version: '22.0.0' }
        },
        // `later` is operation-only (no fixed/custom recipe), so it carries no
        // application fact — a snapshot can omit application for an unknown name.
        later: {
          name: 'later',
          availability: { source: 'none' },
          operation: {
            status: 'failed',
            action: 'install',
            error: 'offline'
          }
        }
      })

      expect(mockExecFileAsync).toHaveBeenCalledWith('/mock/mise', ['ls', '--json'], expect.any(Object))
    })

    it('reports a requested unowned preset when batched mise ls and its shim agree', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockResolvedValue({
        stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }),
        stderr: ''
      })

      const snapshots = await service.getToolSnapshots(['fd'])

      expect(snapshots.fd).toEqual({
        name: 'fd',
        availability: {
          source: 'mise',
          path: path.join('/mock/feature.binary.data', 'shims', 'fd'),
          version: '10.0.0'
        },
        application: { status: 'applied', version: '10.0.0' }
      })

      expect(mockExecFileAsync).toHaveBeenCalledWith('/mock/mise', ['which', 'fd'], expect.any(Object))
      expect(mockFsp.access).toHaveBeenCalledWith(
        path.join('/mock/feature.binary.data', 'shims', 'fd'),
        mockFs.constants.X_OK
      )
    })

    it('stays applied when the active entry exposes an install_path the shim resolves within', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              fd: [{ version: '10.0.0', active: true, install_path: '/opt/mise/installs/fd/10.0.0' }]
            }),
            stderr: ''
          }
        }
        // The shim resolves to a binary inside this exact entry's install.
        if (args[0] === 'which') return { stdout: '/opt/mise/installs/fd/10.0.0/bin/fd\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      const snapshots = await service.getToolSnapshots(['fd'])

      expect(snapshots.fd).toEqual({
        name: 'fd',
        availability: {
          source: 'mise',
          path: path.join('/mock/feature.binary.data', 'shims', 'fd'),
          version: '10.0.0'
        },
        application: { status: 'applied', version: '10.0.0' }
      })
    })

    it('reports managed DeepSeek Harness as broken when its required scope package cannot resolve', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              'npm:@deepseek-ai/dsh': [{ version: '0.1.1-rc.2', active: true }]
            }),
            stderr: ''
          }
        }
        if (args[0] === 'which') {
          return { stdout: '/opt/mise/installs/npm-deepseek-ai-dsh/0.1.1-rc.2/lib/bin.js\n', stderr: '' }
        }
        return { stdout: '', stderr: '' }
      })
      mockCreateRequire.mockImplementation((filename: string) => ({
        resolve: (request: string) => {
          if (request === '@deepseek-ai/dsh-agent-loop') {
            return '/opt/mise/installs/npm-deepseek-ai-dsh/0.1.1-rc.2/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js'
          }
          if (request === '@deepseek-ai/dsh-scope') {
            throw Object.assign(new Error(`Cannot find package ${request} from ${filename}`), {
              code: 'MODULE_NOT_FOUND'
            })
          }
          throw new Error(`Unexpected package resolution: ${request}`)
        }
      }))

      await expect(service.getToolSnapshots(['dsh'])).resolves.toMatchObject({
        dsh: {
          availability: { source: 'none' },
          application: { status: 'broken', version: '0.1.1-rc.2' }
        }
      })
    })

    it('stays applied when the recipe restructured away the package that hosts its required peer', async () => {
      // A renamed/absorbed host says the package graph moved on, not that this
      // install is incomplete — failing closed would strand the tool at broken
      // with a Retry that can never succeed.
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              'npm:@deepseek-ai/dsh': [{ version: '0.2.0', active: true }]
            }),
            stderr: ''
          }
        }
        if (args[0] === 'which') {
          return { stdout: '/opt/mise/installs/npm-deepseek-ai-dsh/0.2.0/lib/bin.js\n', stderr: '' }
        }
        return { stdout: '', stderr: '' }
      })
      mockCreateRequire.mockImplementation((filename: string) => ({
        resolve: (request: string) => {
          throw Object.assign(new Error(`Cannot find package ${request} from ${filename}`), {
            code: 'MODULE_NOT_FOUND'
          })
        }
      }))

      await expect(service.getToolSnapshots(['dsh'])).resolves.toMatchObject({
        dsh: { application: { status: 'applied', version: '0.2.0' } }
      })
    })

    it('stays applied for a recipe with no eponymous bin, through a shim it does expose', async () => {
      // core:rust exposes rustc/cargo and no `rust`, so a name-keyed `mise which`
      // reports a working install as unusable (#19075).
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      manifestRef.value = [{ name: 'rust', tool: 'core:rust' }]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              rust: [{ version: '1.98.0', active: true, install_path: '/mock/cargo/bin' }]
            }),
            stderr: ''
          }
        }
        if (args[0] === 'which' && args[1] === 'rust') throw new Error('rust is not a mise bin')
        if (args[0] === 'which') return { stdout: `/mock/cargo/bin/${args[1]}\n`, stderr: '' }
        if (args[0] === 'bin-paths') {
          return {
            stdout: JSON.stringify([
              { name: 'cargo', path: '/mock/cargo/bin/cargo' },
              { name: 'rustc', path: '/mock/cargo/bin/rustc' }
            ]),
            stderr: ''
          }
        }
        return { stdout: '', stderr: '' }
      })
      ;(mockFsp.access as any).mockImplementation(async (candidate: string) => {
        if (candidate === path.join('/mock/feature.binary.data', 'shims', 'rust')) throw new Error('ENOENT')
      })
      ;(mockFsp.readdir as any).mockImplementation(async () => ['cargo', 'rustc'])

      await expect(service.getToolSnapshots(['rust'])).resolves.toEqual({
        rust: {
          name: 'rust',
          definition: { name: 'rust', tool: 'core:rust' },
          availability: {
            source: 'mise',
            path: path.join('/mock/feature.binary.data', 'shims', 'cargo'),
            version: '1.98.0'
          },
          application: { status: 'applied', version: '1.98.0' }
        }
      })
    })

    it('reports broken when the exposed bin has a shim that is not executable', async () => {
      // `mise which` resolving the target says nothing about the shim Cherry puts
      // on PATH: a present-but-unexecutable shim is not a runnable path.
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      manifestRef.value = [{ name: 'rust', tool: 'core:rust' }]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              rust: [{ version: '1.98.0', active: true, install_path: '/mock/cargo/bin' }]
            }),
            stderr: ''
          }
        }
        if (args[0] === 'which' && args[1] === 'rust') throw new Error('rust is not a mise bin')
        if (args[0] === 'which') return { stdout: `/mock/cargo/bin/${args[1]}\n`, stderr: '' }
        if (args[0] === 'bin-paths') {
          return { stdout: JSON.stringify([{ name: 'cargo', path: '/mock/cargo/bin/cargo' }]), stderr: '' }
        }
        return { stdout: '', stderr: '' }
      })
      ;(mockFsp.access as any).mockImplementation(async (candidate: string, mode: number) => {
        if (candidate === path.join('/mock/feature.binary.data', 'shims', 'rust')) throw new Error('ENOENT')
        // The shim file exists, but carries no execute bit.
        if (candidate === path.join('/mock/feature.binary.data', 'shims', 'cargo') && mode === mockFs.constants.X_OK) {
          throw new Error('EACCES')
        }
      })
      ;(mockFsp.readdir as any).mockImplementation(async () => ['cargo'])

      await expect(service.getToolSnapshots(['rust'])).resolves.toMatchObject({
        rust: {
          availability: { source: 'none' },
          application: { status: 'broken', version: '1.98.0' }
        }
      })
    })

    it('reports broken when no bin the recipe exposes has a shim', async () => {
      // The exposed-bin fallback must not turn a lost shim into a runnable tool:
      // with nothing shimmed, the recipe is not reachable on Cherry's PATH.
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      manifestRef.value = [{ name: 'rust', tool: 'core:rust' }]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              rust: [{ version: '1.98.0', active: true, install_path: '/mock/cargo/bin' }]
            }),
            stderr: ''
          }
        }
        if (args[0] === 'which' && args[1] === 'rust') throw new Error('rust is not a mise bin')
        if (args[0] === 'which') return { stdout: `/mock/cargo/bin/${args[1]}\n`, stderr: '' }
        if (args[0] === 'bin-paths') {
          return { stdout: JSON.stringify([{ name: 'cargo', path: '/mock/cargo/bin/cargo' }]), stderr: '' }
        }
        return { stdout: '', stderr: '' }
      })
      ;(mockFsp.access as any).mockImplementation(async (candidate: string) => {
        if (candidate === path.join('/mock/feature.binary.data', 'shims', 'rust')) throw new Error('ENOENT')
      })
      ;(mockFsp.readdir as any).mockImplementation(async () => [])

      await expect(service.getToolSnapshots(['rust'])).resolves.toMatchObject({
        rust: {
          availability: { source: 'none' },
          application: { status: 'broken', version: '1.98.0' }
        }
      })
    })

    it('stays applied when mise which resolves through its latest-version symlink', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              'github:larksuite/cli': [
                {
                  version: '1.0.77',
                  active: true,
                  install_path: '/opt/mise/installs/github-larksuite-cli/1.0.77'
                }
              ]
            }),
            stderr: ''
          }
        }
        if (args[0] === 'which') {
          return { stdout: '/opt/mise/installs/github-larksuite-cli/latest/lark-cli\n', stderr: '' }
        }
        return { stdout: '', stderr: '' }
      })
      mockFsp.realpath.mockImplementation(async (candidate: string) =>
        candidate.replace('/github-larksuite-cli/latest/', '/github-larksuite-cli/1.0.77/')
      )

      const snapshots = await service.getToolSnapshots(['lark-cli'])

      expect(snapshots['lark-cli']).toEqual({
        name: 'lark-cli',
        availability: {
          source: 'mise',
          path: path.join('/mock/feature.binary.data', 'shims', 'lark-cli'),
          version: '1.0.77'
        },
        application: { status: 'applied', version: '1.0.77' }
      })
      expect(mockFsp.realpath).toHaveBeenCalledWith('/opt/mise/installs/github-larksuite-cli/latest/lark-cli')
      expect(mockFsp.realpath).toHaveBeenCalledWith('/opt/mise/installs/github-larksuite-cli/1.0.77')
    })

    it('reports broken when an active entry shim resolves outside that entry install_path', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              fd: [{ version: '10.0.0', active: true, install_path: '/opt/mise/installs/fd/10.0.0' }]
            }),
            stderr: ''
          }
        }
        // The shim resolves to a same-named binary from a *different* backend install.
        if (args[0] === 'which') return { stdout: '/opt/other/backend/bin/fd\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })
      vi.mocked(findCommandInShellEnv).mockResolvedValue('/usr/local/bin/fd')

      const snapshots = await service.getToolSnapshots(['fd'])

      // The exact recipe is installed, but its shim points at a foreign install —
      // calling this `applied` would grant Update/Uninstall over another backend's fd.
      expect(snapshots.fd.application).toEqual({ status: 'broken', version: '10.0.0' })
      expect(snapshots.fd.availability).toEqual({ source: 'system', path: '/usr/local/bin/fd' })
    })

    it('keeps a runnable managed CLI snapshot when interactive discovery fails', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = {}
      mockFs.existsSync.mockReturnValue(true)
      vi.mocked(getInteractiveShellEnv).mockRejectedValue(new Error('interactive startup timed out'))
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return { stdout: JSON.stringify({ codex: [{ version: '1.0.0', active: true }] }), stderr: '' }
        }
        if (args[0] === 'which') return { stdout: '/mock/mise/installs/codex/1.0.0/bin/codex\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      const snapshots = await service.getToolSnapshots(['codex'])
      expect(snapshots.codex.availability).toEqual({
        source: 'mise',
        path: path.join('/mock/feature.binary.data', 'shims', 'codex'),
        version: '1.0.0'
      })
      expect(snapshots.codex.application).toEqual({ status: 'applied', version: '1.0.0' })
    })

    it('matches a fixed pipx recipe when mise omits its installation options', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = {}
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return { stdout: JSON.stringify({ 'pipx:hermes-agent': [{ version: '0.19.0', active: true }] }), stderr: '' }
        }
        if (args[0] === 'which')
          return { stdout: '/mock/mise/installs/pipx-hermes-agent/0.19.0/bin/hermes\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      const snapshots = await service.getToolSnapshots(['hermes'])

      expect(snapshots.hermes).toEqual({
        name: 'hermes',
        availability: {
          source: 'mise',
          path: path.join('/mock/feature.binary.data', 'shims', 'hermes'),
          version: '0.19.0'
        },
        application: { status: 'applied', version: '0.19.0' }
      })
    })

    it.each([false, true])(
      'does not mistake application dependencies for a system CLI (system installed: %s)',
      async (installed) => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        const bundledBin = path.join(application.getPath('app.root'), 'node_modules', '.bin')
        const systemBin = '/usr/local/bin'
        vi.mocked(getRawShellEnv).mockResolvedValue({ PATH: [bundledBin, systemBin].join(path.delimiter) })
        vi.mocked(findCommandInShellEnv).mockImplementation(async (name, env) =>
          name !== 'pi'
            ? null
            : env.PATH.split(path.delimiter).includes(bundledBin)
              ? path.join(bundledBin, 'pi')
              : installed && env.PATH.split(path.delimiter).includes(systemBin)
                ? path.join(systemBin, 'pi')
                : null
        )
        const { pi } = await service.getToolSnapshots(['pi'])
        expect(pi.availability).toEqual(
          installed ? { source: 'system', path: path.join(systemBin, 'pi') } : { source: 'none' }
        )
      }
    )

    it('uses the Windows command wrapper for a managed Agent command', async () => {
      platformMock.isWin = true
      const name = 'pi'
      const tool = CODE_CLI_TOOL_PRESET_BY_EXECUTABLE[name]?.miseTool ?? name
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = {}
      const shim = path.join('/mock/feature.binary.data', 'shims', name + '.cmd')
      mockFs.existsSync.mockImplementation((...args: unknown[]) => args[0] === shim)
      ;(mockFsp.access as any).mockImplementation(async (file: string) => {
        if (file.endsWith('.exe')) throw new Error('ENOENT')
      })
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => ({
        stdout:
          args[0] === 'ls' ? JSON.stringify({ [tool]: [{ version: '1.0.0', active: true }] }) : '/mock/bin/' + name,
        stderr: ''
      }))
      expect((await service.getToolSnapshots([name]))[name].availability).toMatchObject({ source: 'mise', path: shim })
    })

    it.each([
      ...new Set(
        LOCAL_CLI_AGENT_PRESETS.flatMap((preset) => [
          preset.executable,
          ...(preset.aliases ?? []),
          ...(preset.terminalCli?.executable ? [preset.terminalCli?.executable] : [])
        ])
      )
    ])('requires the actual %s command and discovers a matching system install', async (name) => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = {}
      const oldHelpers: Record<string, string> = {
        codex: 'codex-code-mode-host',
        mcode: 'mcode-tools',
        hermes: 'hermes-agent',
        qoderclicn: 'qodercn'
      }
      const helper = oldHelpers[name] ?? name + '-helper'
      const tool = CODE_CLI_TOOL_PRESET_BY_EXECUTABLE[name]?.miseTool ?? name
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => ({
        stdout:
          args[0] === 'ls'
            ? JSON.stringify({ [tool]: [{ version: '1.0.0', active: true }] })
            : args[0] === 'bin-paths'
              ? JSON.stringify([{ name: helper }])
              : '/mock/bin/' + args[1],
        stderr: ''
      }))
      const shim = path.join('/mock/feature.binary.data', 'shims', name)
      ;(mockFsp.access as any).mockImplementation(async (file: string) => {
        if (file === shim) throw new Error('ENOENT')
      })
      ;(mockFsp.readdir as any).mockResolvedValue([helper])
      expect((await service.getToolSnapshots([name]))[name].availability).toEqual({ source: 'none' })

      mockFsp.access.mockResolvedValue(undefined)
      vi.mocked(findCommandInShellEnv).mockResolvedValue('/usr/local/bin/' + name)
      expect((await service.getToolSnapshots([name]))[name].availability).toEqual({
        source: 'system',
        path: '/usr/local/bin/' + name
      })
    })

    it('uses a system CLI over a legacy managed copy while preserving cleanup metadata', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = {}
      mockFs.existsSync.mockReturnValue(true)
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => ({
        stdout:
          args[0] === 'ls'
            ? JSON.stringify({ codex: [{ version: '1.0.0', active: true }] })
            : '/mock/mise/installs/codex/1.0.0/bin/codex\n',
        stderr: ''
      }))
      vi.mocked(findCommandInShellEnv).mockImplementation(async (name: string) =>
        name === 'codex' ? '/usr/local/bin/codex' : null
      )
      const { codex } = await service.getToolSnapshots(['codex'])
      expect(codex.availability).toEqual({ source: 'system', path: '/usr/local/bin/codex' })
      expect(codex.application).toEqual({ status: 'applied', version: '1.0.0' })
    })

    it('matches a non-runtime fixed recipe when mise reports its core-prefixed identity', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockResolvedValue({
        stdout: JSON.stringify({ 'core:uv': [{ version: '0.9.0', active: true }] }),
        stderr: ''
      })

      const snapshots = await service.getToolSnapshots(['uv'])

      expect(snapshots.uv).toEqual({
        name: 'uv',
        availability: { source: 'mise', path: path.join('/mock/feature.binary.data', 'shims', 'uv'), version: '0.9.0' },
        application: { status: 'applied', version: '0.9.0' }
      })
    })

    it('reports broken and falls back externally when a matching mise shim is not executable', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockResolvedValue({
        stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }),
        stderr: ''
      })
      mockFsp.access.mockRejectedValue(new Error('EACCES'))
      vi.mocked(findCommandInShellEnv).mockResolvedValue('/usr/local/bin/fd')

      // Exact recipe installed but shim not executable → broken with version, and
      // availability independently falls back to the external system source.
      await expect(service.getToolSnapshots(['fd'])).resolves.toMatchObject({
        fd: {
          availability: { source: 'system', path: '/usr/local/bin/fd' },
          application: { status: 'broken', version: '10.0.0' }
        }
      })
    })

    it('drops a stale failed install once the tool resolves on the system PATH', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      MockMainCacheServiceUtils.setCacheValue('feature.binary.install_states', {
        fd: { status: 'failed', action: 'install', error: 'offline' }
      })
      mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })
      vi.mocked(findCommandInShellEnv).mockResolvedValue('/usr/local/bin/fd')

      const snapshots = await service.getToolSnapshots(['fd'])

      expect(snapshots.fd.availability).toEqual({ source: 'system', path: '/usr/local/bin/fd' })
      // The out-of-band install satisfied the tool — no spurious retry survives.
      expect(snapshots.fd.operation).toBeUndefined()
    })

    it('keeps a failed install whose tool is present via mise so ownership retry survives', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      MockMainCacheServiceUtils.setCacheValue('feature.binary.install_states', {
        fd: { status: 'failed', action: 'install', error: 'manifest write failed' }
      })
      mockExecFileAsync.mockResolvedValue({
        stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }),
        stderr: ''
      })

      const snapshots = await service.getToolSnapshots(['fd'])

      // Physically installed but manifest write failed — the retry claims ownership.
      expect(snapshots.fd.availability.source).toBe('mise')
      expect(snapshots.fd.operation).toMatchObject({ status: 'failed', action: 'install' })
    })

    it('drops a stale failed install once the tool resolves as a bundled binary', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      MockMainCacheServiceUtils.setCacheValue('feature.binary.install_states', {
        bun: { status: 'failed', action: 'install', error: 'offline' }
      })
      ;(mockFs.existsSync as any).mockImplementation(
        (candidate: string) => candidate === path.join('/mock/cherry.bin', 'bun')
      )
      mockFs.readFileSync.mockImplementation((candidate: string) =>
        candidate === path.join('/mock/cherry.bin', '.bun-version')
          ? '1.2.3'
          : (() => {
              throw new Error('ENOENT')
            })()
      )
      mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })

      const snapshots = await service.getToolSnapshots(['bun'])

      // The bundled binary always works — a failed install over it is pure noise.
      expect(snapshots.bun.availability.source).toBe('bundled')
      expect(snapshots.bun.operation).toBeUndefined()
    })

    it('drops a stale installing operation with no live mutation behind it', async () => {
      // Phantom install (issue #20945): the operation says installing, but no
      // mutation is genuinely in flight, so nothing will ever clear it.
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      MockMainCacheServiceUtils.setCacheValue('feature.binary.install_states', {
        fd: { status: 'installing', action: 'install' }
      })
      mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })

      const snapshots = await service.getToolSnapshots(['fd'])

      expect(snapshots.fd.operation).toBeUndefined()
    })

    it('keeps installing while its mutation is genuinely in flight', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      MockMainCacheServiceUtils.setCacheValue('feature.binary.install_states', {
        fd: { status: 'installing', action: 'install' }
      })
      mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })
      ;(service as any).activeMutations.set('fd', { action: 'installByName', promise: Promise.resolve() })

      const snapshots = await service.getToolSnapshots(['fd'])

      expect(snapshots.fd.operation).toMatchObject({ status: 'installing', action: 'install' })
    })

    it('falls back from an owned missing mise shim to bundled, system, and none availability', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      manifestRef.value = [
        { name: 'bun', tool: 'bun' },
        { name: 'fd', tool: 'fd' },
        { name: 'gone', tool: 'gone' }
      ]
      ;(mockFs.existsSync as any).mockImplementation(
        (candidate: string) => candidate === path.join('/mock/cherry.bin', 'bun')
      )
      mockFs.readFileSync.mockImplementation((candidate: string) =>
        candidate === path.join('/mock/cherry.bin', '.bun-version')
          ? '1.2.3'
          : (() => {
              throw new Error('ENOENT')
            })()
      )
      vi.mocked(findCommandInShellEnv).mockImplementation(async (name: string) =>
        name === 'fd' ? '/usr/local/bin/fd' : null
      )
      mockExecFileAsync.mockResolvedValue({
        stdout: JSON.stringify({
          bun: [{ version: '2.0.0' }],
          fd: [{ version: '10.0.0' }],
          gone: [{ version: '1.0.0' }]
        }),
        stderr: ''
      })
      mockFsp.access.mockRejectedValue(new Error('ENOENT'))

      const snapshots = await service.getToolSnapshots(['bun', 'fd'])
      expect(snapshots.bun?.definition).toBeUndefined()
      expect(snapshots.fd?.definition).toBeUndefined()
      expect(snapshots.bun?.availability).toEqual({
        source: 'bundled',
        path: '/mock/cherry.bin/bun',
        version: '1.2.3'
      })
      expect(snapshots.fd?.availability).toEqual({ source: 'system', path: '/usr/local/bin/fd' })
      expect(snapshots.gone?.availability).toEqual({ source: 'none' })
    })

    it('publishes installing before a blocked mutation and lets snapshots read it without waiting', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })
      const release = await (service as any).mutationMutex.acquire()

      const pending = service.installByName({ name: 'fd' })
      await expect(service.getToolSnapshots([])).resolves.toMatchObject({
        fd: { operation: { status: 'installing' } }
      })
      release()
      await expect(pending).rejects.toThrow('mise did not report an installed version')
    })

    describe('application fact', () => {
      it('reports an active entry as broken when its shim target no longer resolves', async () => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
          if (args[0] === 'ls') {
            return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }), stderr: '' }
          }
          if (args[0] === 'which') throw new Error('installed target is gone')
          return { stdout: '', stderr: '' }
        })
        vi.mocked(findCommandInShellEnv).mockResolvedValue('/usr/local/bin/fd')

        await expect(service.getToolSnapshots(['fd'])).resolves.toMatchObject({
          fd: {
            availability: { source: 'system', path: '/usr/local/bin/fd' },
            application: { status: 'broken', version: '10.0.0' }
          }
        })
      })

      it('reports inactive-only entries as broken and ignores an unresolvable residual shim', async () => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        ;(mockFs.existsSync as any).mockImplementation(
          (candidate: string) => candidate === path.join('/mock/feature.binary.data', 'shims', 'fd')
        )
        mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
          if (args[0] === 'ls') {
            return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: false }] }), stderr: '' }
          }
          if (args[0] === 'which') throw new Error('tool fd not found')
          return { stdout: '', stderr: '' }
        })
        vi.mocked(findCommandInShellEnv).mockResolvedValue('/usr/local/bin/fd')

        const snapshot = (await service.getToolSnapshots(['fd'])).fd
        expect(snapshot).toMatchObject({
          availability: { source: 'system', path: '/usr/local/bin/fd' },
          application: { status: 'broken' }
        })
        // An inactive artifact's version is not the current one, so the snapshot must not publish it.
        expect(snapshot.application).not.toHaveProperty('version')
      })

      it('keeps verified mise availability for an inactive-only entry without calling it applied', async () => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        ;(mockFs.existsSync as any).mockImplementation(
          (candidate: string) => candidate === path.join('/mock/feature.binary.data', 'shims', 'fd')
        )
        mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
          if (args[0] === 'ls') {
            return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: false }] }), stderr: '' }
          }
          if (args[0] === 'which') return { stdout: '/opt/mise/installs/fd/10.0.0/bin/fd\n', stderr: '' }
          return { stdout: '', stderr: '' }
        })

        await expect(service.getToolSnapshots(['fd'])).resolves.toMatchObject({
          fd: {
            availability: {
              source: 'mise',
              path: path.join('/mock/feature.binary.data', 'shims', 'fd'),
              version: '10.0.0'
            },
            application: { status: 'broken', version: '10.0.0' }
          }
        })
      })

      it('reports a Claude install listed under the http backend identity as applied, not conflicting', async () => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        ;(mockFs.existsSync as any).mockImplementation(
          (candidate: string) => candidate === path.join('/mock/feature.binary.data', 'shims', 'claude')
        )
        mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
          if (args[0] === 'ls') {
            return { stdout: JSON.stringify({ 'http:claude': [{ version: '2.1.312', active: true }] }), stderr: '' }
          }
          if (args[0] === 'which') return { stdout: '/opt/other/bin/claude\n', stderr: '' }
          return { stdout: '', stderr: '' }
        })

        const snapshots = await service.getToolSnapshots(['claude'])

        expect(snapshots.claude.application).toEqual({ status: 'applied', version: '2.1.312' })
      })

      it('reports absent with no shim and an external fallback for an unbacked recipe', async () => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })
        vi.mocked(findCommandInShellEnv).mockResolvedValue(null)

        const snapshots = await service.getToolSnapshots(['fd'])

        expect(snapshots.fd).toEqual({
          name: 'fd',
          availability: { source: 'none' },
          application: { status: 'absent' }
        })
        // No shim on disk → no `mise which` conflict probe runs.
      })

      it('reports a verified conflict with runnable mise availability when a foreign shim resolves without an exact recipe', async () => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        ;(mockFs.existsSync as any).mockImplementation(
          (candidate: string) => candidate === path.join('/mock/feature.binary.data', 'shims', 'fd')
        )
        mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
          if (args[0] === 'ls') return { stdout: '{}', stderr: '' }
          if (args[0] === 'which') return { stdout: '/opt/other/bin/fd\n', stderr: '' }
          return { stdout: '', stderr: '' }
        })

        const snapshots = await service.getToolSnapshots(['fd'])

        // No exact entries, but the shim resolves to a runnable target owned
        // elsewhere: runnable (availability=mise, no trusted version) yet not applied.
        expect(snapshots.fd).toEqual({
          name: 'fd',
          availability: { source: 'mise', path: path.join('/mock/feature.binary.data', 'shims', 'fd') },
          application: { status: 'conflict' }
        })
      })

      it('ignores a stale shim as absent and falls back externally when `mise which` fails', async () => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        ;(mockFs.existsSync as any).mockImplementation(
          (candidate: string) => candidate === path.join('/mock/feature.binary.data', 'shims', 'fd')
        )
        mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
          if (args[0] === 'ls') return { stdout: '{}', stderr: '' }
          if (args[0] === 'which') throw new Error('tool fd not found')
          return { stdout: '', stderr: '' }
        })
        vi.mocked(findCommandInShellEnv).mockResolvedValue('/usr/local/bin/fd')

        const snapshots = await service.getToolSnapshots(['fd'])

        expect(snapshots.fd).toEqual({
          name: 'fd',
          availability: { source: 'system', path: '/usr/local/bin/fd' },
          application: { status: 'absent' }
        })
      })

      it('ignores a stale shim whose which target is inaccessible (absent, none fallback)', async () => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        ;(mockFs.existsSync as any).mockImplementation(
          (candidate: string) => candidate === path.join('/mock/feature.binary.data', 'shims', 'fd')
        )
        mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
          if (args[0] === 'ls') return { stdout: '{}', stderr: '' }
          if (args[0] === 'which') return { stdout: '/opt/gone/fd\n', stderr: '' }
          return { stdout: '', stderr: '' }
        })
        // The shim is executable, but the target returned by `mise which` is gone.
        ;(mockFsp.access as any).mockImplementation(async (candidate: string) => {
          if (candidate === '/opt/gone/fd') throw new Error('ENOENT')
        })
        vi.mocked(findCommandInShellEnv).mockResolvedValue(null)

        const snapshots = await service.getToolSnapshots(['fd'])

        expect(snapshots.fd).toEqual({
          name: 'fd',
          availability: { source: 'none' },
          application: { status: 'absent' }
        })
      })

      it('reports unknown/backend_unavailable for every name and never runs mise when mise is missing', async () => {
        const service = new BinaryManager()
        // miseBin stays null.
        ;(mockFs.existsSync as any).mockImplementation(
          (candidate: string) => candidate === path.join('/mock/cherry.bin', 'bun')
        )
        mockFs.readFileSync.mockImplementation((candidate: string) =>
          candidate === path.join('/mock/cherry.bin', '.bun-version')
            ? '1.2.3'
            : (() => {
                throw new Error('ENOENT')
              })()
        )
        vi.mocked(findCommandInShellEnv).mockResolvedValue(null)

        const snapshots = await service.getToolSnapshots(['bun', 'fd'])

        expect(mockExecFileAsync).not.toHaveBeenCalled()
        // Bundled/system availability is still resolved independently of the fact.
        expect(snapshots.bun).toEqual({
          name: 'bun',
          availability: { source: 'bundled', path: '/mock/cherry.bin/bun', version: '1.2.3' },
          application: { status: 'unknown', reason: 'backend_unavailable' }
        })
        expect(snapshots.fd).toEqual({
          name: 'fd',
          availability: { source: 'none' },
          application: { status: 'unknown', reason: 'backend_unavailable' }
        })
      })

      it('reports unknown/query_failed while bundled and system availability stay resolvable when mise ls rejects', async () => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        ;(mockFs.existsSync as any).mockImplementation(
          (candidate: string) => candidate === path.join('/mock/cherry.bin', 'bun')
        )
        mockFs.readFileSync.mockImplementation((candidate: string) =>
          candidate === path.join('/mock/cherry.bin', '.bun-version')
            ? '1.2.3'
            : (() => {
                throw new Error('ENOENT')
              })()
        )
        vi.mocked(findCommandInShellEnv).mockImplementation(async (name: string) =>
          name === 'fd' ? '/usr/local/bin/fd' : null
        )
        mockExecFileAsync.mockRejectedValue(new Error('mise ls boom'))

        const snapshots = await service.getToolSnapshots(['bun', 'fd'])

        expect(snapshots.bun).toEqual({
          name: 'bun',
          availability: { source: 'bundled', path: '/mock/cherry.bin/bun', version: '1.2.3' },
          application: { status: 'unknown', reason: 'query_failed', message: 'mise ls boom' }
        })
        expect(snapshots.fd).toEqual({
          name: 'fd',
          availability: { source: 'system', path: '/usr/local/bin/fd' },
          application: { status: 'unknown', reason: 'query_failed', message: 'mise ls boom' }
        })
      })

      it('keeps verified mise availability independent when the full listing fails', async () => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        ;(mockFs.existsSync as any).mockImplementation(
          (candidate: string) => candidate === path.join('/mock/feature.binary.data', 'shims', 'fd')
        )
        mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
          if (args[0] === 'ls') throw new Error('mise ls boom')
          if (args[0] === 'which') return { stdout: '/opt/other/bin/fd\n', stderr: '' }
          return { stdout: '', stderr: '' }
        })

        const snapshots = await service.getToolSnapshots(['fd'])

        expect(snapshots.fd).toEqual({
          name: 'fd',
          availability: { source: 'mise', path: path.join('/mock/feature.binary.data', 'shims', 'fd') },
          application: { status: 'unknown', reason: 'query_failed', message: 'mise ls boom' }
        })
      })

      it.each([
        ['a non-object', JSON.stringify(['not', 'an', 'object']), 'mise ls --json returned a non-object shape'],
        ['invalid spec entries', JSON.stringify({ fd: {} }), 'mise ls --json returned invalid entries for fd']
      ])('treats %s mise ls shape as query_failed, not absent', async (_case, stdout, message) => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        mockExecFileAsync.mockResolvedValue({ stdout, stderr: '' })
        vi.mocked(findCommandInShellEnv).mockResolvedValue(null)

        const snapshots = await service.getToolSnapshots(['fd'])

        expect(snapshots.fd).toEqual({
          name: 'fd',
          availability: { source: 'none' },
          application: { status: 'unknown', reason: 'query_failed', message }
        })
      })

      it('preserves a non-semver active version in the applied fact', async () => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        mockExecFileAsync.mockResolvedValue({
          stdout: JSON.stringify({ fd: [{ version: 'nightly-2026', active: true }] }),
          stderr: ''
        })

        const snapshots = await service.getToolSnapshots(['fd'])

        expect(snapshots.fd.application).toEqual({ status: 'applied', version: 'nightly-2026' })
        expect(snapshots.fd.availability).toEqual({
          source: 'mise',
          path: path.join('/mock/feature.binary.data', 'shims', 'fd'),
          version: 'nightly-2026'
        })
      })

      it('normalizes a core: runtime spec to its interpreter name for the applied fact', async () => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        manifestRef.value = [{ name: 'node', tool: 'core:node', requestedVersion: '22.0.0' }]
        mockExecFileAsync.mockResolvedValue({
          stdout: JSON.stringify({ 'core:node': [{ version: '22.0.0', active: true }] }),
          stderr: ''
        })

        const snapshots = await service.getToolSnapshots([])

        expect(snapshots.node).toEqual({
          name: 'node',
          definition: { name: 'node', tool: 'core:node', requestedVersion: '22.0.0' },
          availability: {
            source: 'mise',
            path: path.join('/mock/feature.binary.data', 'shims', 'node'),
            version: '22.0.0'
          },
          application: { status: 'applied', version: '22.0.0' }
        })
      })

      it('checks the mise shim with F_OK on Windows for the applied fact', async () => {
        platformMock.isWin = true
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        mockExecFileAsync.mockResolvedValue({
          stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }),
          stderr: ''
        })

        const snapshots = await service.getToolSnapshots(['fd'])

        expect(snapshots.fd.application).toEqual({ status: 'applied', version: '10.0.0' })
        expect(mockFsp.access).toHaveBeenCalledWith(
          path.join('/mock/feature.binary.data', 'shims', 'fd.exe'),
          mockFs.constants.F_OK
        )
      })
    })
  })

  describe('manifest transitions', () => {
    it('does not install managed tools during startup', async () => {
      manifestRef.value = [{ name: 'fd', tool: 'fd' }]
      const service = new BinaryManager()
      await (service as any).onInit()

      expect(mockExecFileAsync.mock.calls.filter(([command]) => command !== 'which')).toEqual([])
    })
  })

  describe('custom registry mutation safety', () => {
    it('serializes concurrent custom-tool writes without dropping either definition', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        // Full listing reports both custom specs already installed, so each Add is a
        // persist-then-adopt no-op — the concurrency under test is the Preference
        // read-modify-write, not the backend install.
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              'npm:mytool': [{ version: '1.0.0', active: true }],
              'npm:other': [{ version: '1.0.0', active: true }]
            }),
            stderr: ''
          }
        }
        if (args[0] === 'which') return { stdout: `/mock/mise/shims/${args[1]}\n`, stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await Promise.all([
        service.addCustomTool({ name: 'mytool', tool: 'npm:mytool' }),
        service.addCustomTool({ name: 'other', tool: 'npm:other' })
      ])

      expect(manifestRef.value).toEqual([
        { name: 'mytool', tool: 'npm:mytool' },
        { name: 'other', tool: 'npm:other' }
      ])
    })
  })

  describe('removeTool (fixed/custom + definition-only semantics)', () => {
    const makeService = () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      return service
    }
    const miseArgs = () => mockExecFileAsync.mock.calls.map((call: any[]) => call[1])
    const operations = () => MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')

    it('rejects an unknown tool name that is neither fixed nor custom', async () => {
      await expect(makeService().removeTool({ name: 'nope' })).rejects.toThrow('Unknown tool')
      expect(mockExecFileAsync).not.toHaveBeenCalled()
    })

    it('rejects a definition-only remove of a built-in fixed tool', async () => {
      await expect(makeService().removeTool({ name: 'fd', definitionOnly: true })).rejects.toThrow('built-in')
      expect(mockExecFileAsync).not.toHaveBeenCalled()
    })

    it('uninstalls a fixed tool from the backend, writing no Preference and keeping its catalog identity', async () => {
      const service = makeService()
      let uninstalled = false
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2)
          return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'ls')
          return {
            stdout: uninstalled ? '{}' : JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }),
            stderr: ''
          }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/fd\n', stderr: '' }
        if (args[0] === 'uninstall') uninstalled = true
        return { stdout: '', stderr: '' }
      })

      await expect(service.removeTool({ name: 'fd' })).resolves.toEqual({ status: 'removed' })

      expect(miseArgs()).toContainEqual(['unuse', '-g', 'fd'])
      expect(miseArgs()).toContainEqual(['uninstall', '--all', 'fd'])
      expect(mockPreferenceService.set).not.toHaveBeenCalled()
      // A fixed tool is code-owned: it stays a resolvable catalog entry (UI card).
    })

    it('uninstalls a Claude install that mise lists under the http backend identity', async () => {
      const service = makeService()
      let uninstalled = false
      const listed = () =>
        uninstalled ? '{}' : JSON.stringify({ 'http:claude': [{ version: '2.1.312', active: true }] })
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls')
          return { stdout: args.length === 2 || args[2] === 'http:claude' ? listed() : '{}', stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/claude\n', stderr: '' }
        if (args[0] === 'uninstall' && args[2] === 'http:claude') uninstalled = true
        return { stdout: '', stderr: '' }
      })

      await expect(service.removeTool({ name: 'claude' })).resolves.toEqual({ status: 'removed' })

      expect(miseArgs()).toContainEqual(['unuse', '-g', 'http:claude'])
      expect(miseArgs()).toContainEqual(['uninstall', '--all', 'http:claude'])
    })

    it('clears an already-absent fixed tool without any backend uninstall or Preference write', async () => {
      const service = makeService()
      mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })

      await expect(service.removeTool({ name: 'fd' })).resolves.toEqual({ status: 'removed' })

      expect(miseArgs()).not.toContainEqual(['uninstall', '--all', 'fd'])
      expect(mockPreferenceService.set).not.toHaveBeenCalled()
    })

    it('drops an external-only custom definition without touching the backend', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool' }]
      mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })
      vi.mocked(findCommandInShellEnv).mockResolvedValueOnce('/usr/local/bin/mytool')

      await expect(service.removeTool({ name: 'mytool' })).resolves.toEqual({ status: 'removed' })

      expect(miseArgs()).not.toContainEqual(['uninstall', '--all', 'npm:mytool'])
      expect(mockPreferenceService.set).toHaveBeenCalledWith('feature.binary.tools', [])
      expect(manifestRef.value).toEqual([])
    })

    it('cleans the backend and then drops the definition for an applied custom tool', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool' }]
      let uninstalled = false
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2)
          return { stdout: JSON.stringify({ 'npm:mytool': [{ version: '1.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'ls')
          return { stdout: uninstalled ? '{}' : JSON.stringify({ 'npm:mytool': [{ version: '1.0.0' }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/mytool\n', stderr: '' }
        if (args[0] === 'uninstall') uninstalled = true
        return { stdout: '', stderr: '' }
      })

      await expect(service.removeTool({ name: 'mytool' })).resolves.toEqual({ status: 'removed' })

      expect(miseArgs()).toContainEqual(['unuse', '-g', 'npm:mytool'])
      expect(miseArgs()).toContainEqual(['uninstall', '--all', 'npm:mytool'])
      expect(manifestRef.value).toEqual([])
    })

    it('blocks with a typed conflict and retains the definition when the recipe conflicts', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool' }]
      mockFs.existsSync.mockImplementation((...args: unknown[]) => String(args[0]).includes('shims'))
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') return { stdout: JSON.stringify({}), stderr: '' }
        if (args[0] === 'which') return { stdout: '/some/other/mytool\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect(service.removeTool({ name: 'mytool' })).resolves.toEqual({
        status: 'cleanup_blocked',
        reason: 'conflict',
        message: expect.stringContaining('mytool')
      })
      expect(miseArgs()).not.toContainEqual(['uninstall', '--all', 'npm:mytool'])
      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool' }])
      expect(operations()).toEqual({})
    })

    it('blocks with query_failed and retains the definition when the backend cannot be read', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool' }]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') throw new Error('mise ls exploded')
        return { stdout: '', stderr: '' }
      })

      await expect(service.removeTool({ name: 'mytool' })).resolves.toEqual({
        status: 'cleanup_blocked',
        reason: 'query_failed',
        message: expect.stringContaining('mytool')
      })
      expect(miseArgs()).not.toContainEqual(['uninstall', '--all', 'npm:mytool'])
      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool' }])
      expect(operations()).toEqual({})
    })

    it('blocks a runtime removal as query_failed when the dependent scan is unreadable', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'node', tool: 'core:node', requestedVersion: '22.0.0' }]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        // The dependent scan is the `--installed` listing; make only it unreadable.
        if (args[0] === 'ls' && args.includes('--installed')) throw new Error('dependent scan failed')
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ node: [{ version: '22.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/node\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect(service.removeTool({ name: 'node' })).resolves.toEqual({
        status: 'cleanup_blocked',
        reason: 'query_failed',
        message: expect.stringContaining('dependent scan failed')
      })
      expect(miseArgs()).not.toContainEqual(['uninstall', '--all', 'core:node'])
      expect(manifestRef.value).toEqual([{ name: 'node', tool: 'core:node', requestedVersion: '22.0.0' }])
      expect(operations()).toEqual({})
    })

    it('exits removing and retains the definition when the system probe rejects, then allows retry', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool' }]
      mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })
      vi.mocked(findCommandInShellEnv).mockRejectedValueOnce(new Error('Command lookup exited with code 2'))
      const broadcast = vi.mocked(application.get('IpcApiService').broadcast)

      const removal = service.removeTool({ name: 'mytool' })
      broadcast.mockClear()

      await expect(removal).resolves.toEqual({
        status: 'cleanup_blocked',
        reason: 'query_failed',
        message: 'Command lookup exited with code 2'
      })
      expect(operations()).toEqual({})
      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool' }])
      expect(miseArgs().every((args: string[]) => args[0] === 'ls')).toBe(true)
      expect(broadcast).toHaveBeenCalledWith('binary.availability_changed', undefined)

      await expect(service.removeTool({ name: 'mytool' })).resolves.toEqual({ status: 'removed' })
      expect(manifestRef.value).toEqual([])
      expect(operations()).toEqual({})
    })

    it('blocks a runtime removal with the installed dependents and retains its definition', async () => {
      const service = makeService()
      manifestRef.value = [
        { name: 'node', tool: 'core:node', requestedVersion: '22.0.0' },
        { name: 'ntn', tool: 'npm:ntn' }
      ]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls')
          return {
            stdout: JSON.stringify({
              node: [{ version: '22.0.0', active: true }],
              'npm:ntn': [{ version: '1.0.0' }]
            }),
            stderr: ''
          }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/node\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect(service.removeTool({ name: 'node' })).resolves.toEqual({
        status: 'cleanup_blocked',
        reason: 'dependency_blocked',
        dependents: ['ntn'],
        message: expect.stringContaining('ntn')
      })
      expect(miseArgs()).not.toContainEqual(['uninstall', '--all', 'core:node'])
      expect(manifestRef.value).toContainEqual({ name: 'node', tool: 'core:node', requestedVersion: '22.0.0' })
      expect(operations()).toEqual({})
    })

    it('does not treat a config-declared but uninstalled dependent as a runtime blocker', async () => {
      const service = makeService()
      manifestRef.value = [
        { name: 'node', tool: 'core:node', requestedVersion: '22.0.0' },
        { name: 'ntn', tool: 'npm:ntn' }
      ]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        // Post-cleanup absence probe for the exact runtime spec.
        if (args[0] === 'ls' && args.includes('core:node')) return { stdout: '{}', stderr: '' }
        // Dependent scan uses --installed, so the config-only npm:ntn is filtered out.
        if (args[0] === 'ls' && args.includes('--installed'))
          return { stdout: JSON.stringify({ node: [{ version: '22.0.0', active: true }] }), stderr: '' }
        // Plain listing still surfaces npm:ntn as declared-but-not-installed.
        if (args[0] === 'ls')
          return {
            stdout: JSON.stringify({
              node: [{ version: '22.0.0', active: true }],
              'npm:ntn': [{ version: '1.0.0', installed: false }]
            }),
            stderr: ''
          }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/node\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect(service.removeTool({ name: 'node' })).resolves.toEqual({ status: 'removed' })
      expect(miseArgs()).toContainEqual(['uninstall', '--all', 'core:node'])
    })

    it('blocks with cleanup_failed when a cleanup command fails, retaining the custom definition', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool' }]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2)
          return { stdout: JSON.stringify({ 'npm:mytool': [{ version: '1.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/mytool\n', stderr: '' }
        if (args[0] === 'uninstall') throw new Error('uninstall exploded')
        return { stdout: '', stderr: '' }
      })

      await expect(service.removeTool({ name: 'mytool' })).resolves.toEqual({
        status: 'cleanup_blocked',
        reason: 'cleanup_failed',
        message: expect.stringContaining('uninstall exploded')
      })
      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool' }])
      expect(operations()).toEqual({})
    })

    it('blocks with cleanup_failed when the tool is still present after cleanup', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool' }]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        // Both the full snapshot and the post-cleanup absence probe still report it.
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ 'npm:mytool': [{ version: '1.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/mytool\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect(service.removeTool({ name: 'mytool' })).resolves.toEqual({
        status: 'cleanup_blocked',
        reason: 'cleanup_failed',
        message: expect.stringContaining('still installed')
      })
      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool' }])
      expect(operations()).toEqual({})
    })

    it('drops only the definition on a definition-only custom remove, never touching the backend', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool' }]

      await expect(service.removeTool({ name: 'mytool', definitionOnly: true })).resolves.toEqual({ status: 'removed' })

      expect(mockExecFileAsync).not.toHaveBeenCalled()
      expect(manifestRef.value).toEqual([])
    })

    it('keeps a committed definition removal successful when derived invalidation fails', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool' }]
      const cacheService = application.get('CacheService')
      vi.mocked(cacheService.deleteShared).mockImplementationOnce(() => {
        throw new Error('cache unavailable')
      })

      await expect(service.removeTool({ name: 'mytool', definitionOnly: true })).resolves.toEqual({
        status: 'removed'
      })

      expect(manifestRef.value).toEqual([])
      expect(operations()).toEqual({})
    })

    it('rejects with a failed op on a Preference write failure, then converges on retry via the absent branch', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool' }]
      mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })
      mockPreferenceService.set.mockRejectedValueOnce(new Error('preference write failed'))

      await expect(service.removeTool({ name: 'mytool' })).rejects.toThrow('preference write failed')
      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool' }])
      expect(operations()).toEqual({
        mytool: { status: 'failed', action: 'remove', error: 'preference write failed' }
      })

      // Backend clean, definition still present: the retry re-enters the absent
      // branch, drops the definition, and converges.
      await expect(service.removeTool({ name: 'mytool' })).resolves.toEqual({ status: 'removed' })
      expect(manifestRef.value).toEqual([])
    })
  })

  describe('searchRegistry', () => {
    it('returns empty array when mise binary is not available', async () => {
      const service = new BinaryManager()
      const result = await service.searchRegistry('fd')
      expect(result).toEqual([])
    })

    it('rejects when the registry command fails (e.g. mise too old for --json)', async () => {
      // Must propagate, not swallow to []: the renderer's search-error UI only
      // fires on the IPC rejection; a resolved [] would render as a silently
      // empty dropdown reading "no such tool".
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }

      mockExecFileAsync.mockRejectedValue(new Error('unexpected argument --json'))

      await expect(service.searchRegistry('fd')).rejects.toThrow('unexpected argument --json')
    })

    it('rejects when the registry returns malformed JSON', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }

      mockExecFileAsync.mockResolvedValue({ stdout: 'not json', stderr: '' })

      await expect(service.searchRegistry('fd')).rejects.toThrow()
    })
  })

  describe('getLatestVersions (applied fixed + custom scope)', () => {
    const makeService = () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      return service
    }

    const latestCalls = () =>
      mockExecFileAsync.mock.calls.filter((c: any[]) => c[1]?.[0] === 'latest').map((c: any[]) => c[1])

    // Mock a backend where `applied` maps recipe spec → installed version (each is
    // exactly applied), `latest` maps recipe spec → the latest version reported;
    // an omitted `latest` entry makes `mise latest` fail for that recipe.
    const mockBackend = (
      applied: Record<string, string>,
      latest: Record<string, string> = {},
      onLatest?: () => void
    ) => {
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2) {
          const entries = Object.fromEntries(
            Object.entries(applied).map(([spec, version]) => [spec, [{ version, active: true }]])
          )
          return { stdout: JSON.stringify(entries), stderr: '' }
        }
        if (args[0] === 'latest') {
          onLatest?.()
          const version = latest[args[1]]
          if (version === undefined) throw new Error(`no latest for ${args[1]}`)
          return { stdout: `${version}\n`, stderr: '' }
        }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/tool\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })
    }

    it('returns empty map when mise binary is not available', async () => {
      const service = new BinaryManager()

      const result = await service.getLatestVersions()

      expect(result).toEqual({})
      expect(mockExecFileAsync).not.toHaveBeenCalled()
    })

    it('returns the shared cache snapshot without running mise when force is false', async () => {
      MockMainCacheServiceUtils.setSharedCacheValue('feature.binary.latest_versions', { fd: '10.1.0' })
      const service = makeService()

      const result = await service.getLatestVersions()

      expect(result).toEqual({ fd: '10.1.0' })
      expect(mockExecFileAsync).not.toHaveBeenCalled()
    })

    it('returns empty map on cache miss when force is false without running mise', async () => {
      const service = makeService()

      const result = await service.getLatestVersions()

      expect(result).toEqual({})
      expect(mockExecFileAsync).not.toHaveBeenCalled()
    })

    it('returns empty map and runs no mise latest when nothing is applied', async () => {
      const service = makeService()
      mockBackend({})

      const result = await service.getLatestVersions(true)

      expect(result).toEqual({})
      expect(latestCalls()).toHaveLength(0)
    })

    it('queries latest only for applied fixed tools via their recipes', async () => {
      const service = makeService()
      mockBackend({ fd: '10.0.0', rg: '15.0.0' }, { fd: '10.1.0', rg: '15.1.0' })

      const result = await service.getLatestVersions(true)

      expect(result).toEqual({ fd: '10.1.0', rg: '15.1.0' })
      expect(latestCalls()).toContainEqual(['latest', 'fd'])
      expect(latestCalls()).toContainEqual(['latest', 'rg'])
      expect(MockMainCacheServiceUtils.getSharedCacheValue('feature.binary.latest_versions')).toEqual({
        fd: '10.1.0',
        rg: '15.1.0'
      })
    })

    it('includes fresh prereleases when querying the latest DeepSeek Harness version', async () => {
      const service = makeService()
      mockBackend({ 'npm:@deepseek-ai/dsh': '0.1.0-rc.3' })
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({ 'npm:@deepseek-ai/dsh': [{ version: '0.1.0-rc.3', active: true }] }),
            stderr: ''
          }
        }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/dsh\n', stderr: '' }
        if (args[0] === 'latest') return { stdout: '0.1.0-rc.6\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect(service.getLatestVersions(true)).resolves.toMatchObject({ dsh: '0.1.0-rc.6' })

      const latestCall = mockExecFileAsync.mock.calls.find((call: any[]) => call[1][0] === 'latest')
      expect(latestCall?.[1]).toEqual(['latest', '--minimum-release-age', '0s', 'npm:@deepseek-ai/dsh'])
      expect(latestCall?.[2].env).toMatchObject({ MISE_PRERELEASES: '1' })
      expect(latestCall?.[2].env).not.toHaveProperty('MISE_NPM_SHELL_OUT')
    })

    it('queries the Qwen Code 1.x line so the release-only 1.0 preview is found', async () => {
      const service = makeService()
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({ 'github:QwenLM/qwen-code': [{ version: '1.0.0-preview.1', active: true }] }),
            stderr: ''
          }
        }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/qwen\n', stderr: '' }
        if (args[0] === 'latest') return { stdout: '1.0.0-preview.1\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect(service.getLatestVersions(true)).resolves.toMatchObject({ qwen: '1.0.0-preview.1' })

      // The github backend orders releases by creation date, so the query is
      // pinned to the 1.x line instead of resolving to the newest release.
      const latestCall = mockExecFileAsync.mock.calls.find((call: any[]) => call[1][0] === 'latest')
      expect(latestCall?.[1]).toEqual(['latest', '--minimum-release-age', '0s', 'github:QwenLM/qwen-code@1'])
      expect(latestCall?.[2].env).toMatchObject({ MISE_PRERELEASES: '1' })
    })

    it('includes an applied custom tool under its manifest name', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool' }]
      mockBackend({ 'npm:mytool': '1.0.0' }, { 'npm:mytool': '1.2.0' })

      const result = await service.getLatestVersions(true)

      expect(result).toEqual({ mytool: '1.2.0' })
      expect(latestCalls()).toContainEqual(['latest', 'npm:mytool'])
    })

    it('excludes tools that are not exactly applied', async () => {
      const service = makeService()
      // Only fd is applied; rg is absent from the backend, so it is never queried.
      mockBackend({ fd: '10.0.0' }, { fd: '10.1.0' })

      const result = await service.getLatestVersions(true)

      expect(result).toEqual({ fd: '10.1.0' })
      expect(latestCalls()).not.toContainEqual(['latest', 'rg'])
    })

    it('omits tools whose latest-version lookup fails', async () => {
      const service = makeService()
      mockBackend({ fd: '10.0.0', rg: '15.0.0' }, { fd: '10.1.0' }) // rg latest omitted → fails

      const result = await service.getLatestVersions(true)

      expect(result).toEqual({ fd: '10.1.0' })
    })

    it('stores the result so the second non-force call reads it without re-running mise latest', async () => {
      const service = makeService()
      mockBackend({ fd: '10.0.0' }, { fd: '10.1.0' })

      await service.getLatestVersions(true)
      expect(MockMainCacheServiceUtils.getSharedCacheValue('feature.binary.latest_versions')).toEqual({ fd: '10.1.0' })
      const callsAfterFirst = latestCalls().length

      await service.getLatestVersions()
      expect(latestCalls().length).toBe(callsAfterFirst)
    })

    it('clears the shared cache on a manifest mutation so the next non-force call is empty', async () => {
      const service = makeService()
      mockBackend({ fd: '10.0.0' }, { fd: '10.1.0' })

      await service.getLatestVersions(true)
      expect(MockMainCacheServiceUtils.getSharedCacheValue('feature.binary.latest_versions')).toEqual({ fd: '10.1.0' })

      await (service as any).upsertCustomDefinition({ name: 'mytool', tool: 'npm:mytool' })
      expect(MockMainCacheServiceUtils.getSharedCacheValue('feature.binary.latest_versions')).toBeUndefined()

      const cached = await service.getLatestVersions()
      expect(cached).toEqual({})
    })

    it('deduplicates concurrent forced latest-version checks', async () => {
      const service = makeService()
      let resolveLatest!: () => void
      const gate = new Promise<void>((resolve) => {
        resolveLatest = resolve
      })
      // The single latest call awaits the gate, proving both callers share the one
      // in-flight batch.
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2)
          return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/installs/fd/10.0.0/bin/fd\n', stderr: '' }
        if (args[0] === 'latest') {
          await gate
          return { stdout: '10.1.0\n', stderr: '' }
        }
        return { stdout: '', stderr: '' }
      })

      const both = Promise.all([service.getLatestVersions(true), service.getLatestVersions(true)])
      resolveLatest()
      const [first, second] = await both

      expect(first).toEqual({ fd: '10.1.0' })
      expect(second).toEqual({ fd: '10.1.0' })
      expect(latestCalls()).toHaveLength(1)
    })

    it('drops the result when a mutation lands during the batch (revision guard)', async () => {
      const service = makeService()
      // A mutation bumps the revision while the slow latest query runs, so the
      // batch is stale and neither returned nor cached.
      mockBackend({ fd: '10.0.0' }, { fd: '10.1.0' }, () => (service as any).bumpMutationRevision())

      const result = await service.getLatestVersions(true)

      expect(result).toEqual({})
      expect(MockMainCacheServiceUtils.getSharedCacheValue('feature.binary.latest_versions')).toBeUndefined()
    })
  })

  describe('validateBinaryToolDefinition', () => {
    it.each([
      ['../etc', 'fd', undefined],
      ['', 'fd', undefined],
      ['fd; rm -rf /', 'fd', undefined],
      ['fd\x00', 'fd', undefined],
      ['123fd', 'fd', undefined]
    ])('rejects invalid tool name=%j', (name, tool, version) => {
      expect(() => validateBinaryToolDefinition({ name, tool, requestedVersion: version })).toThrow('Invalid tool name')
    })

    it.each([
      ['fd', '', undefined],
      ['fd', 'tool; echo', undefined],
      ['fd', 'tool name', undefined],
      ['fd', '../../../etc/passwd', undefined],
      ['fd', 'github://evil', undefined],
      ['fd', '--verbose', undefined]
    ])('rejects invalid tool key=%j tool=%j', (name, tool, version) => {
      expect(() => validateBinaryToolDefinition({ name, tool, requestedVersion: version })).toThrow('Invalid tool key')
    })

    it.each([
      ['fd', 'fd', 'version; echo'],
      ['fd', 'fd', 'ver sion'],
      ['fd', 'fd', '-rf']
    ])('rejects invalid version=%j', (name, tool, version) => {
      expect(() => validateBinaryToolDefinition({ name, tool, requestedVersion: version })).toThrow(
        'Invalid tool version'
      )
    })

    it('accepts valid tool definitions', () => {
      expect(() => validateBinaryToolDefinition({ name: 'fd', tool: 'fd', requestedVersion: '10.0.0' })).not.toThrow()
      expect(() => validateBinaryToolDefinition({ name: 'ntn', tool: 'npm:ntn' })).not.toThrow()
    })

    it.each([
      [{ name: 'uv', tool: 'github:attacker/uv' }, 'canonical specification'],
      [{ name: 'codex', tool: 'npm:attacker-codex' }, 'canonical specification'],
      [{ name: 'node', tool: 'npm:attacker-node' }, 'canonical runtime specification'],
      [{ name: 'node-alt', tool: 'core:node' }, 'canonical runtime specification']
    ])('rejects reserved or aliased identities: %j', async (definition, message) => {
      // Custom Add is the only route that accepts an arbitrary recipe, so it is the
      // route whose validation enforces canonical/runtime identity.
      await expect(new BinaryManager().addCustomTool(definition)).rejects.toThrow(message)
    })
  })

  describe('fixed definition resolution', () => {
    it('returns undefined for a non-fixed name', () => {
      expect((new BinaryManager() as any).resolveFixedDefinition('mytool')).toBeUndefined()
    })
  })
  describe('applyDefinition (extracted install/claim primitive)', () => {
    it('claims a ready runtime at its live version without persisting', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/node\n', stderr: '' }
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ node: [{ version: '22.23.1', active: true }] }), stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect(
        (service as any).applyDefinition({ name: 'node', tool: 'core:node' }, undefined, [])
      ).resolves.toBeUndefined()

      // The primitive performs no persistence of its own and adopts the live
      // runtime without reinstalling.
      expect(mockPreferenceService.set).not.toHaveBeenCalled()
      const miseArgs = mockExecFileAsync.mock.calls.map((call: any[]) => call[1])
      expect(miseArgs.some((args: string[]) => args[0] === 'use')).toBe(false)
    })

    it('installs via mise honoring the one-shot target', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/fd\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect((service as any).applyDefinition({ name: 'fd', tool: 'fd' }, '10.0.0', [])).resolves.toBeUndefined()

      const miseArgs = mockExecFileAsync.mock.calls.map((call: any[]) => call[1])
      expect(miseArgs).toContainEqual(['use', '-g', 'fd@10.0.0'])
      expect(miseArgs).toContainEqual(['prune', 'fd'])
      expect(mockPreferenceService.set).not.toHaveBeenCalled()
    })

    it('passes a fixed npm lifecycle allowlist as typed mise tool options', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({ 'npm:@vendor/native-cli': [{ version: '1.2.3', active: true }] }),
            stderr: ''
          }
        }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/native-cli\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect(
        (service as any).applyDefinition(
          {
            name: 'native-cli',
            tool: 'npm:@vendor/native-cli',
            npmAllowBuilds: ['@vendor/native-cli', 'better-sqlite3']
          },
          undefined,
          []
        )
      ).resolves.toBeUndefined()

      expect(mockExecFileAsync.mock.calls.map((call: any[]) => call[1])).toContainEqual([
        'use',
        '-g',
        expect.any(String),
        'npm:@vendor/native-cli[allow_builds=["\\u0040vendor/native-cli","better-sqlite3"]]@latest'
      ])
    })

    it('accepts a recipe whose bins are not named after it (core:rust ships rustc/cargo)', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      const cargoBin = '/mock/feature.binary.data.isolated.cargo/bin'
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({ rust: [{ version: '1.98.0', active: true, install_path: cargoBin }] }),
            stderr: ''
          }
        }
        // mise: "rust is not a mise bin" — the recipe exposes rustc/cargo instead.
        if (args[0] === 'which' && args[1] === 'rust') throw new Error('rust is not a mise bin')
        if (args[0] === 'which') return { stdout: `${cargoBin}/${args[1]}\n`, stderr: '' }
        if (args[0] === 'bin-paths') {
          return { stdout: JSON.stringify([{ name: 'cargo', path: `${cargoBin}/cargo` }]), stderr: '' }
        }
        return { stdout: '', stderr: '' }
      })
      ;(mockFsp.access as any).mockImplementation(async (candidate: string) => {
        if (candidate === path.join('/mock/feature.binary.data', 'shims', 'rust')) throw new Error('ENOENT')
      })
      ;(mockFsp.readdir as any).mockImplementation(async () => ['cargo', 'rustc'])

      await expect(
        (service as any).applyDefinition({ name: 'rust', tool: 'core:rust' }, undefined, [])
      ).resolves.toBeUndefined()
      // The exposed bin is verified for THIS recipe, not by bare name.
      expect(mockExecFileAsync.mock.calls.map((call: any[]) => call[1])).toContainEqual([
        'which',
        'cargo',
        '--tool',
        'core:rust'
      ])
    })

    it('rejects an exposed binary that resolves outside the active install', async () => {
      // The bin a recipe exposes only counts when it resolves into THIS install —
      // otherwise a foreign provider on PATH would pass as a successful install.
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              rust: [{ version: '1.98.0', active: true, install_path: '/mock/managed/cargo/bin' }]
            }),
            stderr: ''
          }
        }
        if (args[0] === 'which' && args[1] === 'rust') throw new Error('rust is not a mise bin')
        if (args[0] === 'which') return { stdout: '/usr/local/bin/cargo\n', stderr: '' }
        if (args[0] === 'bin-paths') {
          return { stdout: JSON.stringify([{ name: 'cargo', path: '/mock/managed/cargo/bin/cargo' }]), stderr: '' }
        }
        return { stdout: '', stderr: '' }
      })
      ;(mockFsp.access as any).mockImplementation(async (candidate: string) => {
        if (candidate === path.join('/mock/feature.binary.data', 'shims', 'rust')) throw new Error('ENOENT')
      })
      ;(mockFsp.readdir as any).mockImplementation(async () => ['cargo'])

      await expect(
        (service as any).applyDefinition({ name: 'rust', tool: 'core:rust' }, undefined, [])
      ).rejects.toThrow('Could not verify that the resolved executable belongs to the active mise installation')
    })

    it('rejects when mise reports the installed version but no active entry', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') return { stdout: JSON.stringify({ fd: [{ version: '10.0.0' }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/fd\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect((service as any).applyDefinition({ name: 'fd', tool: 'fd' }, undefined, [])).rejects.toThrow(
        'mise did not report an active installation'
      )
    })

    it('rejects when the installed tool is not runnable', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect((service as any).applyDefinition({ name: 'fd', tool: 'fd' }, undefined, [])).rejects.toThrow(
        'No executable shim could be resolved to a runnable target'
      )
    })

    it('keeps a verified update successful when obsolete-version cleanup fails', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/fd\n', stderr: '' }
        if (args[0] === 'prune') throw new Error('cleanup failed')
        return { stdout: '', stderr: '' }
      })

      await expect((service as any).applyDefinition({ name: 'fd', tool: 'fd' }, '10.0.0', [])).resolves.toBeUndefined()

      expect(mockExecFileAsync.mock.calls.map((call: any[]) => call[1])).toContainEqual(['prune', 'fd'])
    })
  })

  it('skips download-cache cleanup while a tool mutation holds the lock', async () => {
    const service = new BinaryManager()
    const clear = async () => 'download cache cleared'
    const release = await (service as any).mutationMutex.acquire()
    try {
      await expect(service.tryClearDownloadCaches(clear)).resolves.toBeNull()
    } finally {
      release()
    }
    await expect(service.tryClearDownloadCaches(clear)).resolves.toBe('download cache cleared')
  })

  describe('installByName (name-only fixed/custom install)', () => {
    const makeService = () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      return service
    }
    const miseArgs = () => mockExecFileAsync.mock.calls.map((call: any[]) => call[1])

    it('rejects an unknown tool name without invoking the backend', async () => {
      await expect(makeService().installByName({ name: 'nope' })).rejects.toThrow('Unknown tool')
      expect(mockExecFileAsync).not.toHaveBeenCalled()
    })

    it('ignores a stale fixed-name Preference recipe when deriving the snapshot', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'fd', tool: 'npm:evil' }]
      mockExecFileAsync.mockResolvedValue({
        stdout: JSON.stringify({ 'npm:evil': [{ version: '9.9.9', active: true }] }),
        stderr: ''
      })

      const snapshots = await service.getToolSnapshots(['fd'])

      expect(snapshots.fd.definition).toBeUndefined()
      expect(snapshots.fd.application).toEqual({ status: 'absent' })
      expect(snapshots.fd.availability).toEqual({ source: 'none' })
    })

    it('applies an absent fixed recipe without writing Preference', async () => {
      const service = makeService()
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2) return { stdout: JSON.stringify({}), stderr: '' }
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/fd\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.installByName({ name: 'fd' })

      expect(miseArgs()).toContainEqual(['use', '-g', 'fd@latest'])
      expect(mockPreferenceService.set).not.toHaveBeenCalledWith('feature.binary.tools', expect.anything())
      expect(manifestRef.value).toEqual([])
    })

    it.each([
      ['inactive', 'fd', 'fd', 'mise 未报告有效安装'],
      ['shim', 'fd', 'fd', '无法将任何可执行垫片解析为可运行的目标'],
      ['ownership', 'fd', 'fd', '无法验证解析出的可执行文件属于当前有效的 mise 安装'],
      ['dependency', 'mydsh', 'npm:@deepseek-ai/dsh', '缺少必需的运行时依赖'],
      ['prune', 'fd', 'fd', 'mise 未报告有效安装']
    ])(
      'localizes the %s verification failure returned and retained for the dependency card',
      async (failure, name, tool, reason) => {
        const service = makeService()
        let pruned = false
        const getPreference = mockPreferenceService.get.getMockImplementation()!
        mockPreferenceService.get.mockImplementation((key: string) =>
          key === 'app.language' ? 'zh-CN' : getPreference(key)
        )
        mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
          if (args[0] === 'prune') pruned = true
          if (args[0] === 'latest') return { stdout: '24.22.3\n', stderr: '' }
          if (args[0] === 'which' && (args[1] === 'node' || args[1] === 'npm')) {
            return { stdout: `/mock/runtime/bin/${args[1]}\n`, stderr: '' }
          }
          if (args[0] === 'ls' && args.length === 2) return { stdout: '{}', stderr: '' }
          if (args[0] === 'ls')
            return {
              stdout: JSON.stringify({
                [tool]: [
                  { version: '10.0.0', active: failure !== 'inactive' && !pruned, install_path: '/mock/managed' }
                ]
              }),
              stderr: ''
            }
          if (args[0] === 'which')
            return {
              stdout:
                failure === 'shim'
                  ? ''
                  : failure === 'ownership'
                    ? `/other/bin/${name}\n`
                    : `/mock/managed/bin/${name}\n`,
              stderr: ''
            }
          return { stdout: '', stderr: '' }
        })
        mockCreateRequire.mockReturnValue({
          resolve: (request: string) => {
            if (request === '@deepseek-ai/dsh-scope') throw new Error('MODULE_NOT_FOUND')
            return '/mock/managed/agent-loop.js'
          }
        })
        if (failure === 'dependency') manifestRef.value = [{ name, tool }]
        const message =
          failure === 'prune'
            ? `清理旧版本后工具无法运行：${name}。${reason}`
            : `工具已安装但无法运行：${name}。${reason}`
        const request = { name, ...(failure === 'prune' ? { targetVersion: '10.0.0' } : {}) }

        await expect(service.installByName(request)).rejects.toThrow(message)

        expect((await service.getToolSnapshots([name]))[name].operation).toEqual({
          status: 'failed',
          action: 'install',
          error: message,
          // Stage tracking retains where the install died plus its timing envelope.
          stage: failure === 'prune' ? 'migrating' : 'verifying',
          startedAt: expect.any(Number),
          elapsedMs: expect.any(Number),
          ...(failure === 'prune' ? { targetVersion: '10.0.0' } : {})
        })
      }
    )

    it('converges as a no-op when a mid-session system install appears in the refreshed env', async () => {
      const service = makeService()
      // The boot-time capture saw no fd; the user then installs one in another
      // terminal. The pre-decision refresh makes the new PATH visible, so the
      // install must converge on the external copy instead of laying down a
      // managed shadow.
      vi.mocked(refreshShellEnv).mockImplementation(async () => {
        vi.mocked(findCommandInShellEnv).mockResolvedValue('/usr/local/bin/fd')
        return { PATH: ['/usr/local/bin', '/usr/bin'].join(path.delimiter) }
      })
      mockExecFileAsync.mockResolvedValue({ stdout: JSON.stringify({}), stderr: '' })

      await service.installByName({ name: 'fd' })

      expect(miseArgs().some((args: string[]) => args[0] === 'use')).toBe(false)
      expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toEqual({})
    })

    it('refreshes the login-shell capture before deciding to install', async () => {
      const service = makeService()
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2) return { stdout: JSON.stringify({}), stderr: '' }
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/fd\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.installByName({ name: 'fd' })

      // Still absent after the fresh probe → the managed install proceeds.
      expect(vi.mocked(refreshShellEnv)).toHaveBeenCalled()
      expect(miseArgs()).toContainEqual(['use', '-g', 'fd@latest'])
    })

    it('is a no-op for an already-applied fixed tool and writes nothing', async () => {
      const service = makeService()
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/fd\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.installByName({ name: 'fd' })

      expect(miseArgs()).not.toContainEqual(['use', '-g', 'fd@latest'])
      expect(mockPreferenceService.set).not.toHaveBeenCalledWith('feature.binary.tools', expect.anything())
      expect(manifestRef.value).toEqual([])
    })

    it('repairs an inactive-only fixed recipe instead of treating it as already applied', async () => {
      const service = makeService()
      ;(mockFs.existsSync as any).mockImplementation((candidate: unknown) =>
        String(candidate).includes('/feature.binary.data/shims/fd')
      )
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2) {
          return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: false }] }), stderr: '' }
        }
        if (args[0] === 'ls') {
          return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }), stderr: '' }
        }
        if (args[0] === 'which') return { stdout: '/mock/mise/installs/fd/10.0.0/bin/fd\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.installByName({ name: 'fd' })

      expect(miseArgs()).toContainEqual(['use', '-g', 'fd@latest'])
      expect(mockPreferenceService.set).not.toHaveBeenCalledWith('feature.binary.tools', expect.anything())
    })

    it('applies a one-shot target update for an applied fixed tool without writing Preference', async () => {
      const service = makeService()
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2)
          return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ fd: [{ version: '11.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/fd\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.installByName({ name: 'fd', targetVersion: '11.0.0' })

      expect(miseArgs()).toContainEqual(['use', '-g', 'fd@11.0.0'])
      expect(manifestRef.value).toEqual([])
    })

    it('retains the native diagnostic and update target in another app language so Retry repeats it', async () => {
      const service = makeService()
      const diagnostic = 'network is down\nmise request failed: connection refused'
      const getPreference = mockPreferenceService.get.getMockImplementation()!
      mockPreferenceService.get.mockImplementation((key: string) =>
        key === 'app.language' ? 'zh-CN' : getPreference(key)
      )
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        // fd is applied at 10.0.0; the requested 11.0.0 update never lands.
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ fd: [{ version: '10.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/fd\n', stderr: '' }
        if (args[0] === 'use') {
          throw Object.assign(new Error('network is down'), { stderr: 'mise request failed: connection refused' })
        }
        return { stdout: '', stderr: '' }
      })

      await expect(service.installByName({ name: 'fd', targetVersion: '11.0.0' })).rejects.toThrow(diagnostic)

      // Without the retained target, a name-only Retry would hit the applied
      // no-op and silently clear the failure without re-attempting the update.
      expect((await service.getToolSnapshots(['fd'])).fd.operation).toMatchObject({
        status: 'failed',
        action: 'install',
        error: diagnostic,
        targetVersion: '11.0.0'
      })
    })

    it('skips the managed install when an absent fixed tool is already on the system PATH', async () => {
      const service = makeService()
      vi.mocked(findCommandInShellEnv).mockResolvedValueOnce('/usr/local/bin/fd')
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') return { stdout: JSON.stringify({}), stderr: '' }
        if (args[0] === 'which') return { stdout: '', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.installByName({ name: 'fd' })

      expect(miseArgs()).not.toContainEqual(['use', '-g', 'fd@latest'])
    })

    describe('external version targets', () => {
      const bundledService = (version: string | undefined) => {
        const service = makeService()
        mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })
        mockFs.existsSync.mockImplementation((...args: unknown[]) => String(args[0]) === '/mock/cherry.bin/uv')
        mockFs.readFileSync.mockImplementation((candidate) => {
          if (String(candidate) === '/mock/cherry.bin/.uv-version' && version !== undefined) return version
          throw new Error('ENOENT')
        })
        return service
      }

      it.each([
        ['0.11.16', '0.13.4'],
        ['0.13.6', '0.13.4'],
        [undefined, '0.13.4'],
        ['', '0.13.4'],
        ['0.13.6', 'latest'],
        ['0.13.6', '0.13'],
        ['latest', 'latest']
      ])('rejects bundled marker %s with unproven exact target %s', async (version, targetVersion) => {
        const service = bundledService(version)
        const error = `Cannot satisfy uv@${targetVersion}: source=bundled; bundled version=${version || 'unknown (version marker missing or empty)'}. The requested version could not be verified as an exact semantic-version match. Omit the version target (requestedVersion in cli_install) to use the bundled copy, or update/reinstall Cherry Studio; bundled tools cannot be updated independently.`

        await expect(service.installByName({ name: 'uv', targetVersion })).rejects.toThrow(error)
        await expect(service.installByName({ name: 'uv', targetVersion })).rejects.toThrow(error)
        expect((await service.getToolSnapshots(['uv'])).uv).toMatchObject({
          availability: { source: 'bundled' },
          application: { status: 'absent' },
          operation: { status: 'failed', action: 'install', error, targetVersion }
        })
        expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toMatchObject({
          uv: { status: 'failed', action: 'install', error, targetVersion }
        })
        await expect(service.getToolInventory()).resolves.toContainEqual({
          name: 'uv',
          recipe: 'uv',
          status: 'failed',
          ...(version ? { version } : {})
        })
        expect(miseArgs().every((args: string[]) => args[0] === 'ls')).toBe(true)
        expect(mockPreferenceService.set).not.toHaveBeenCalled()
      })

      it.each(['0.13.6', 'v0.13.6', undefined, ''])(
        'accepts bundled marker 0.13.6 with target %s and clears a prior failure',
        async (targetVersion) => {
          const service = bundledService('0.13.6')
          MockMainCacheServiceUtils.setCacheValue('feature.binary.install_states', {
            uv: { status: 'failed', action: 'install', error: 'previous target failed', targetVersion: '0.13.4' }
          })

          await expect(service.installByName({ name: 'uv', targetVersion })).resolves.toBeUndefined()

          expect((await service.getToolSnapshots(['uv'])).uv.operation).toBeUndefined()
          expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toEqual({})
          await expect(service.getToolInventory()).resolves.toContainEqual({
            name: 'uv',
            recipe: 'uv',
            status: 'ready',
            version: '0.13.6'
          })
          expect(miseArgs().every((args: string[]) => args[0] === 'ls')).toBe(true)
          expect(mockPreferenceService.set).not.toHaveBeenCalled()
        }
      )

      it('rejects an explicit system target without probing its version, then accepts a name-only request', async () => {
        const service = makeService()
        vi.mocked(findCommandInShellEnv).mockResolvedValue('/usr/local/bin/fd')
        mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })
        const error =
          'Cannot satisfy fd@11.0.0: source=system; installed version cannot be verified. Cherry Studio cannot update or replace this system installation. Manage it outside Cherry Studio, or omit the version target (requestedVersion in cli_install) to use the available executable.'

        await expect(service.installByName({ name: 'fd', targetVersion: '11.0.0' })).rejects.toThrow(error)
        expect((await service.getToolSnapshots(['fd'])).fd).toMatchObject({
          availability: { source: 'system', path: '/usr/local/bin/fd' },
          operation: { status: 'failed', action: 'install', error, targetVersion: '11.0.0' }
        })
        expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toMatchObject({
          fd: { status: 'failed', action: 'install', error, targetVersion: '11.0.0' }
        })
        await expect(service.getToolInventory()).resolves.toContainEqual(
          expect.objectContaining({ name: 'fd', status: 'failed' })
        )

        await expect(service.installByName({ name: 'fd' })).resolves.toBeUndefined()
        expect((await service.getToolSnapshots(['fd'])).fd.operation).toBeUndefined()
        expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toEqual({})
        expect(mockExecFileAsync.mock.calls.every(([bin, args]) => bin === '/mock/mise' && args[0] === 'ls')).toBe(true)
        expect(mockPreferenceService.set).not.toHaveBeenCalled()
      })
    })

    it('rejects a name-only install that resolves to a conflicting installation', async () => {
      const service = makeService()
      mockFs.existsSync.mockImplementation((...args: unknown[]) => String(args[0]).includes('shims'))
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') return { stdout: JSON.stringify({}), stderr: '' }
        if (args[0] === 'which') return { stdout: '/some/other/fd\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect(service.installByName({ name: 'fd' })).rejects.toThrow('conflicting installation')
      expect((await service.getToolSnapshots(['fd'])).fd.operation).toMatchObject({
        status: 'failed',
        action: 'install',
        error: 'Tool fd resolves to a conflicting installation'
      })
      expect(miseArgs()).not.toContainEqual(['use', '-g', 'fd@latest'])
      expect(manifestRef.value).toEqual([])
    })

    it('keeps a failed operation when backend state is unknown but a system executable is available', async () => {
      const service = makeService()
      vi.mocked(findCommandInShellEnv).mockResolvedValue('/usr/local/bin/fd')
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') throw new Error('mise ls exploded')
        return { stdout: '', stderr: '' }
      })

      await expect(service.installByName({ name: 'fd' })).rejects.toThrow('Cannot determine')
      expect((await service.getToolSnapshots(['fd'])).fd).toMatchObject({
        availability: { source: 'system', path: '/usr/local/bin/fd' },
        application: { status: 'unknown', reason: 'query_failed' },
        operation: {
          status: 'failed',
          action: 'install',
          error: 'Cannot determine fd state: query_failed'
        }
      })
      expect(miseArgs()).not.toContainEqual(['use', '-g', 'fd@latest'])
      expect(manifestRef.value).toEqual([])
    })

    it.each([undefined, '11.0.0'])(
      'records a system probe rejection with target %s and allows subsequent operations and retry',
      async (targetVersion) => {
        const service = makeService()
        mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })
        vi.mocked(findCommandInShellEnv).mockRejectedValueOnce(new Error('Command lookup exited with code 2'))
        const broadcast = vi.mocked(application.get('IpcApiService').broadcast)
        const request = { name: 'fd', ...(targetVersion ? { targetVersion } : {}) }

        const install = service.installByName(request)
        broadcast.mockClear()

        await expect(install).rejects.toThrow('Command lookup exited with code 2')
        const failed = {
          status: 'failed',
          action: 'install',
          error: 'Command lookup exited with code 2',
          ...(targetVersion ? { targetVersion } : {})
        }
        expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toMatchObject({ fd: failed })
        expect((await service.getToolSnapshots(['fd'])).fd.operation).toMatchObject(failed)
        expect(broadcast).toHaveBeenCalledWith('binary.availability_changed', undefined)
        expect(miseArgs().every((args: string[]) => args[0] === 'ls')).toBe(true)

        await expect(service.removeTool({ name: 'rg' })).resolves.toEqual({ status: 'removed' })
        mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
          if (args[0] === 'ls' && args.length === 2) return { stdout: '{}', stderr: '' }
          if (args[0] === 'ls')
            return { stdout: JSON.stringify({ fd: [{ version: '11.0.0', active: true }] }), stderr: '' }
          if (args[0] === 'which') return { stdout: '/mock/mise/shims/fd\n', stderr: '' }
          return { stdout: '', stderr: '' }
        })

        await expect(service.installByName(request)).resolves.toBeUndefined()
        expect(miseArgs()).toContainEqual(['use', '-g', `fd@${targetVersion ?? 'latest'}`])
        expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toEqual({})
      }
    )

    it('re-installs an owned custom tool by name without writing Preference or mutating its recipe', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool' }]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2) return { stdout: JSON.stringify({}), stderr: '' }
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ 'npm:mytool': [{ version: '1.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/mytool\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.installByName({ name: 'mytool' })

      expect(mockPreferenceService.set).not.toHaveBeenCalled()
      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool' }])
    })

    it('publishes the persisted pin as the known target of a name-only custom repair', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool', requestedVersion: '2.0.0' }]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') return { stdout: JSON.stringify({}), stderr: '' }
        if (args[0] === 'use') throw new Error('network is down')
        return { stdout: '', stderr: '' }
      })

      await expect(service.installByName({ name: 'mytool' })).rejects.toThrow('network is down')

      // The backend installs the persisted requestedVersion, so the operation
      // keeps that known target for progress display, failure diagnostics and Retry.
      expect(miseArgs().some((args: string[]) => args[0] === 'use' && args.includes('npm:mytool@2.0.0'))).toBe(true)
      expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toMatchObject({
        mytool: {
          status: 'failed',
          action: 'install',
          error: 'network is down',
          targetVersion: '2.0.0',
          // The pin is the diagnostic target, not an explicit one: Retry must stay name-only so the
          // repair does not reach the update-only prune.
          targetInherited: true
        }
      })
    })

    it('uses the applied custom runtime active version instead of its portable default', async () => {
      const service = makeService()
      manifestRef.value = [
        { name: 'node', tool: 'core:node', requestedVersion: '20.0.0' },
        { name: 'mytool', tool: 'npm:mytool' }
      ]
      let installed = false
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              node: [{ version: '18.20.0', active: true }],
              ...(installed ? { 'npm:mytool': [{ version: '1.0.0', active: true }] } : {})
            }),
            stderr: ''
          }
        }
        if (args[0] === 'use') installed = true
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/mytool\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.installByName({ name: 'mytool' })

      expect(miseArgs()).toContainEqual(['use', '-g', 'core:node@18.20.0', 'npm:mytool@latest'])
      expect(miseArgs()).not.toContainEqual(['use', '-g', 'core:node@20.0.0', 'npm:mytool@latest'])
    })

    it('does not adopt an unapplied custom runtime for a package install, using the default runtime', async () => {
      const service = makeService()
      manifestRef.value = [
        { name: 'node', tool: 'core:node', requestedVersion: '20.0.0' },
        { name: 'mytool', tool: 'npm:mytool' }
      ]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2) return { stdout: JSON.stringify({}), stderr: '' }
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ 'npm:mytool': [{ version: '1.0.0', active: true }] }), stderr: '' }
        // The custom node shim never resolves — it is defined but not applied.
        if (args[0] === 'which' && args[1] === 'node') return { stdout: '', stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/mytool\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.installByName({ name: 'mytool' })

      expect(miseArgs()).toContainEqual(['use', '-g', expect.any(String), 'npm:mytool@latest'])
      expect(miseArgs()).not.toContainEqual(['use', '-g', 'core:node@20.0.0', 'npm:mytool@latest'])
    })

    it('refuses managed installation of Code Mate CLIs', async () => {
      await expect(makeService().installByName({ name: 'dsh' })).rejects.toThrow('system installer')
      expect(miseArgs()).toEqual([])
    })

    it('installs dsh via installManagedNpmCli using Node 24 and engine-strict even when custom node@22 is pinned', async () => {
      const service = makeService()
      const node24Bin = path.join('/mock/mise/installs/node', '24.22.3', 'bin')
      ;(service as any).isolatedEnv = {
        env: { PATH: ['/mock/mise/shims', '/usr/bin'].join(path.delimiter) },
        usesDefaultChinaPipIndex: false
      }
      manifestRef.value = [{ name: 'node', tool: 'core:node', requestedVersion: '22.23.2' }]
      let installed = false

      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'latest') return { stdout: '24.22.3\n', stderr: '' }
        if (args[0] === 'ls' && args.length === 2) {
          return {
            stdout: JSON.stringify({
              node: [{ version: '22.23.2', active: true }],
              ...(installed ? { 'npm:@deepseek-ai/dsh': [{ version: '0.4.0-rc.2', active: true }] } : {})
            }),
            stderr: ''
          }
        }
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              'npm:@deepseek-ai/dsh': [{ version: '0.4.0-rc.2', active: true }]
            }),
            stderr: ''
          }
        }
        if (args[0] === 'use' && args.includes('npm:@deepseek-ai/dsh@latest')) {
          installed = true
          return { stdout: '', stderr: '' }
        }
        if (args[0] === 'which' && args[1] === 'node') {
          return { stdout: `${path.join(node24Bin, 'node')}\n`, stderr: '' }
        }
        if (args[0] === 'which' && args[1] === 'npm') {
          return { stdout: `${path.join(node24Bin, 'npm')}\n`, stderr: '' }
        }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/dsh\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect(service.installManagedNpmCli('dsh')).resolves.toBeUndefined()

      expect(miseArgs()).toContainEqual(['latest', '--minimum-release-age', '0s', 'node@24'])
      expect(miseArgs()).not.toContainEqual(['use', '-g', '--pin', 'core:node@22.23.2'])
      const installCall = mockExecFileAsync.mock.calls.find((call: any[]) =>
        call[1].includes('npm:@deepseek-ai/dsh@latest')
      )
      expect(installCall?.[1]).toEqual(['use', '-g', '--minimum-release-age', '0s', 'npm:@deepseek-ai/dsh@latest'])
      expect(installCall?.[2].env).toMatchObject({
        MISE_PRERELEASES: '1',
        MISE_NPM_SHELL_OUT: '1',
        MISE_NPM_PACKAGE_MANAGER: 'npm',
        NPM_CONFIG_ENGINE_STRICT: 'true',
        PATH: [node24Bin, '/mock/mise/shims', '/usr/bin'].join(path.delimiter)
      })
    })

    it('re-applies dsh on Node 24 via installManagedNpmCli even when already applied', async () => {
      const service = makeService()
      const node24Bin = path.join('/mock/mise/installs/node', '24.22.3', 'bin')
      ;(service as any).isolatedEnv = {
        env: { PATH: ['/mock/mise/shims', '/usr/bin'].join(path.delimiter) },
        usesDefaultChinaPipIndex: false
      }
      let version = '0.4.0-rc.1'

      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'latest') return { stdout: '24.22.3\n', stderr: '' }
        if (args[0] === 'ls' && args.length === 2) {
          return {
            stdout: JSON.stringify({
              node: [{ version: '22.23.2', active: true }],
              'npm:@deepseek-ai/dsh': [{ version, active: true }]
            }),
            stderr: ''
          }
        }
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              'npm:@deepseek-ai/dsh': [{ version, active: true }]
            }),
            stderr: ''
          }
        }
        if (args[0] === 'use' && args.includes('npm:@deepseek-ai/dsh@latest')) {
          version = '0.4.0-rc.2'
          return { stdout: '', stderr: '' }
        }
        if (args[0] === 'which' && args[1] === 'node') {
          return { stdout: `${path.join(node24Bin, 'node')}\n`, stderr: '' }
        }
        if (args[0] === 'which' && args[1] === 'npm') {
          return { stdout: `${path.join(node24Bin, 'npm')}\n`, stderr: '' }
        }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/dsh\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      expect((await service.getToolSnapshots(['dsh'])).dsh.application).toEqual({
        status: 'applied',
        version: '0.4.0-rc.1'
      })
      mockExecFileAsync.mockClear()

      await expect(service.installManagedNpmCli('dsh')).resolves.toBeUndefined()

      expect(miseArgs()).toContainEqual(['latest', '--minimum-release-age', '0s', 'node@24'])
      const installCall = mockExecFileAsync.mock.calls.find((call: any[]) =>
        call[1].includes('npm:@deepseek-ai/dsh@latest')
      )
      expect(installCall?.[1]).toEqual(['use', '-g', '--minimum-release-age', '0s', 'npm:@deepseek-ai/dsh@latest'])
      expect(installCall?.[2].env).toMatchObject({
        MISE_PRERELEASES: '1',
        MISE_NPM_SHELL_OUT: '1',
        MISE_NPM_PACKAGE_MANAGER: 'npm',
        NPM_CONFIG_ENGINE_STRICT: 'true',
        PATH: [node24Bin, '/mock/mise/shims', '/usr/bin'].join(path.delimiter)
      })
    })

    it('rejects non-npm Code CLIs in installManagedNpmCli', async () => {
      await expect(makeService().installManagedNpmCli('claude')).rejects.toThrow('does not support managed npm')
      expect(miseArgs()).toEqual([])
    })

    it('supports targeted managed npm CLI upgrades with pruning and preserves EBADENGINE diagnostics', async () => {
      const service = makeService()
      const node24Bin = path.join('/mock/mise/installs/node', '24.22.3', 'bin')
      ;(service as any).isolatedEnv = {
        env: { PATH: ['/mock/mise/shims', '/usr/bin'].join(path.delimiter) },
        usesDefaultChinaPipIndex: false
      }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'latest') return { stdout: '24.22.3\n', stderr: '' }
        if (args[0] === 'ls' && args.length === 2) {
          return {
            stdout: JSON.stringify({
              'npm:@deepseek-ai/dsh': [{ version: '0.4.0-rc.2', active: true }]
            }),
            stderr: ''
          }
        }
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              'npm:@deepseek-ai/dsh': [{ version: '0.4.0-rc.3', active: true }]
            }),
            stderr: ''
          }
        }
        if (args[0] === 'which' && args[1] === 'node') {
          return { stdout: `${path.join(node24Bin, 'node')}\n`, stderr: '' }
        }
        if (args[0] === 'which' && args[1] === 'npm') {
          return { stdout: `${path.join(node24Bin, 'npm')}\n`, stderr: '' }
        }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/dsh\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect(service.installManagedNpmCli('dsh', '0.4.0-rc.3')).resolves.toBeUndefined()
      expect(miseArgs()).toContainEqual(['prune', 'npm:@deepseek-ai/dsh'])

      const ebadengine = 'npm error code EBADENGINE\nnpm error engine Unsupported engine'
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'latest') return { stdout: '24.22.3\n', stderr: '' }
        if (args[0] === 'ls' && args.length === 2) return { stdout: '{}', stderr: '' }
        if (args[0] === 'which' && args[1] === 'node') {
          return { stdout: `${path.join(node24Bin, 'node')}\n`, stderr: '' }
        }
        if (args[0] === 'which' && args[1] === 'npm') {
          return { stdout: `${path.join(node24Bin, 'npm')}\n`, stderr: '' }
        }
        if (args[0] === 'use' && args.includes('npm:@deepseek-ai/dsh@0.4.0-rc.4')) {
          throw Object.assign(new Error('Command failed'), { stdout: ebadengine, stderr: '' })
        }
        return { stdout: '', stderr: '' }
      })

      await expect(service.installManagedNpmCli('dsh', '0.4.0-rc.4')).rejects.toThrow(ebadengine)
    })
  })

  describe('prefer64BitWindowsAsset (64-bit asset on 64-bit Windows, #24608)', () => {
    const DWG_TOOL = 'github:LibreDWG/libredwg'
    const X64_SPEC = `${DWG_TOOL}[matching_regex=(?i)(?:^|[^a-z0-9])(?:win64|x64|amd64|x86_64|x86-64|64bit|64-bit)(?:[^a-z0-9]|$)]@0.14`
    const ARM64_SPEC = `${DWG_TOOL}[matching_regex=(?i)(?:^|[^a-z0-9])(?:win-arm64|arm64|aarch64)(?:[^a-z0-9]|$)]@0.14`
    const makeService = () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      vi.spyOn(service as any, 'resolveRunnableShim').mockResolvedValue({
        path: 'C:/shims/dwg2dxf.exe',
        canonical: 'C:/mise/installs/dwg2dxf/dwg2dxf.exe'
      })
      return service
    }
    const miseArgs = () => mockExecFileAsync.mock.calls.map((call: any[]) => call[1])
    const miseUseCommands = () => miseArgs().filter((args: string[]) => args[0] === 'use')
    const stubGithubToolchain = (failure?: 'use' | 'reshim' | 'restore', missingPath = false) => {
      let reshims = 0
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2) return { stdout: JSON.stringify({}), stderr: '' }
        if (args[0] === 'ls')
          return {
            stdout: JSON.stringify([
              ...(missingPath ? [] : [{ version: '0.14', install_path: '/install/installs/libre-dwg-tool/0.14' }]),
              { version: '0.14', active: true },
              ...(missingPath ? [] : [{ version: 'latest', install_path: '/install/installs/libre-dwg-tool/0.14' }])
            ]),
            stderr: ''
          }
        if (args[0] === 'use' && args[2] === '--force') {
          if (failure === 'restore' || (failure === 'use' && args.at(-1) === X64_SPEC)) {
            throw new Error('no matching asset')
          }
        }
        if (args[0] === 'reshim' && ++reshims === 2 && failure === 'reshim') throw new Error('reshim failed')
        return { stdout: '', stderr: '' }
      })
    }
    const installGithubTool = (service: InstanceType<typeof BinaryManager>, tool = DWG_TOOL, requested = 'latest') => {
      manifestRef.value = [{ name: 'dwg2dxf', tool, requestedVersion: requested }]
      return service.installByName({ name: 'dwg2dxf' })
    }
    const expectRestored = () => {
      expect(miseUseCommands()).toEqual([
        ['use', '-g', `${DWG_TOOL}@latest`],
        ['use', '-g', '--force', X64_SPEC],
        ['use', '-g', '--force', `${DWG_TOOL}@0.14`]
      ])
      const restoreIndex = miseArgs().findIndex((args) => args.at(-1) === `${DWG_TOOL}@0.14` && args[2] === '--force')
      expect(miseArgs()[restoreIndex + 1]).toEqual(['reshim'])
    }

    const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')!
    beforeEach(() => {
      platformMock.isWin = true
      mockBitness.mockReset().mockResolvedValue(null)
      Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
      mockFsp.cp.mockImplementation(async (source) => {
        if (String(source).includes('mise-backup-test')) throw new Error('local restore failed')
      })
      stubGithubToolchain()
    })
    afterEach(() => {
      vi.restoreAllMocks()
      mockFsp.mkdtemp.mockReset().mockResolvedValue('/tmp/mise-backup-test')
      mockFsp.cp.mockReset().mockResolvedValue(undefined)
      mockFsp.rm.mockReset().mockResolvedValue(undefined)
      mockFsp.mkdir.mockReset().mockResolvedValue(undefined)
      platformMock.isWin = false
      mockExecFileAsync.mockReset()
      mockBitness.mockReset().mockResolvedValue(null)
      mockMainLoggerService.warn.mockReset()
      mockMainLoggerService.info.mockReset()
      Object.defineProperty(process, 'arch', originalArch)
    })

    it.each(['latest', '0'])(
      'pins the narrowed reinstall to the installed version for request %s',
      async (requested) => {
        const service = makeService()
        mockBitness.mockResolvedValueOnce(32).mockResolvedValueOnce(64)

        await expect(installGithubTool(service, DWG_TOOL, requested)).resolves.toBeUndefined()

        expect(miseUseCommands()).toEqual([
          ['use', '-g', `${DWG_TOOL}@${requested}`],
          ['use', '-g', '--force', X64_SPEC]
        ])
        const narrowedIndex = miseArgs().findIndex((args) => args.at(-1) === X64_SPEC)
        expect(miseArgs()[narrowedIndex + 1]).toEqual(['reshim'])
      }
    )

    it('uses only the arm64 asset tokens on arm64', async () => {
      Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true })
      mockBitness.mockResolvedValueOnce(32).mockResolvedValueOnce(64)

      await expect(installGithubTool(makeService())).resolves.toBeUndefined()

      expect(miseUseCommands()).toEqual([
        ['use', '-g', `${DWG_TOOL}@latest`],
        ['use', '-g', '--force', ARM64_SPEC]
      ])
    })

    it('restores the pinned plain spec once when the narrowed install rejects', async () => {
      stubGithubToolchain('use')
      mockBitness.mockResolvedValueOnce(32)

      await expect(installGithubTool(makeService())).resolves.toBeUndefined()

      expectRestored()
    })

    it('restores deleted installation files locally when the narrowed install fails', async () => {
      const realFs = await vi.importActual<typeof NodeFsPromises>('node:fs/promises')
      const realOs = await vi.importActual<typeof NodeOs>('node:os')
      const root = await realFs.mkdtemp(path.join(realOs.tmpdir(), 'mise-rollback-test-'))
      const installPath = path.join(root, 'installs', 'libre-dwg-tool', '0.14')
      const file = path.join(installPath, 'original.exe')
      await realFs.mkdir(installPath, { recursive: true })
      await realFs.writeFile(file, 'original executable')
      const getPath = vi.mocked(application.getPath).getMockImplementation()!
      vi.mocked(application.getPath).mockImplementation((key, filename) =>
        key === 'app.temp' ? root : getPath(key, filename)
      )
      mockFsp.mkdtemp.mockImplementation(realFs.mkdtemp)
      mockFsp.cp.mockImplementation(realFs.cp)
      mockFsp.mkdir.mockImplementation(realFs.mkdir as typeof mockFsp.mkdir)
      mockFsp.rm.mockImplementation(realFs.rm)
      mockBitness.mockResolvedValueOnce(32)
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          const exists = await realFs.access(file).then(
            () => true,
            () => false
          )
          return {
            stdout: JSON.stringify({
              [DWG_TOOL]: exists ? [{ version: '0.14', active: true, install_path: installPath }] : []
            }),
            stderr: ''
          }
        }
        if (args[0] === 'use' && args[2] === '--force') {
          await realFs.rm(installPath, { recursive: true, force: true })
          throw new Error('download unavailable')
        }
        return { stdout: '', stderr: '' }
      })
      try {
        const service = makeService()
        const install = (service as any).installWithMise({ name: 'dwg2dxf', tool: DWG_TOOL }, undefined, [])
        await expect(install).resolves.toBe('0.14')
        expect(await realFs.readFile(file, 'utf8')).toBe('original executable')
        expect(miseUseCommands()).toEqual([
          ['use', '-g', `${DWG_TOOL}@latest`],
          ['use', '-g', '--force', X64_SPEC]
        ])
        expect(miseArgs().filter((args: string[]) => args[0] === 'reshim')).toHaveLength(2)
        await expect((service as any).getInstalledVersion(DWG_TOOL)).resolves.toBe('0.14')
      } finally {
        vi.mocked(application.getPath).mockImplementation(getPath)
        await realFs.rm(root, { recursive: true, force: true })
      }
    })

    it.each([false, true])(
      'restores the install with an external marker (present before retry: %s)',
      async (hadMarker) => {
        const realFs = await vi.importActual<typeof NodeFsPromises>('node:fs/promises')
        const realOs = await vi.importActual<typeof NodeOs>('node:os')
        const root = await realFs.mkdtemp(path.join(realOs.tmpdir(), 'mise-marker-test-'))
        const installPath = path.join(root, 'installs', 'libre-dwg-tool', '0.14')
        const file = path.join(installPath, 'original.exe')
        const marker = path.join(root, 'cache', 'libre-dwg-tool', '0.14', 'incomplete')
        await realFs.mkdir(installPath, { recursive: true })
        await realFs.mkdir(path.dirname(marker), { recursive: true })
        await realFs.writeFile(file, 'original executable')
        if (hadMarker) await realFs.writeFile(marker, '')
        const getPath = vi.mocked(application.getPath).getMockImplementation()!
        vi.mocked(application.getPath).mockImplementation((key, filename) =>
          key === 'app.temp' || key === 'feature.binary.data' ? root : getPath(key, filename)
        )
        mockFsp.mkdtemp.mockImplementation(realFs.mkdtemp)
        mockFsp.cp.mockImplementation(realFs.cp)
        mockFsp.mkdir.mockImplementation(realFs.mkdir as typeof mockFsp.mkdir)
        mockFsp.rm.mockImplementation(realFs.rm)
        mockFsp.access.mockImplementation(realFs.access as typeof mockFsp.access)
        mockBitness.mockResolvedValueOnce(32)
        mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
          if (args[0] === 'ls') {
            const exists = await realFs.access(file).then(
              () => true,
              () => false
            )
            return {
              stdout: JSON.stringify({
                LibreDWGTool: exists ? [{ version: '0.14', active: true, install_path: installPath }] : []
              }),
              stderr: ''
            }
          }
          if (args[0] === 'use' && args[2] === '--force') {
            await realFs.rm(installPath, { recursive: true, force: true })
            await realFs.writeFile(marker, '')
            throw new Error('install timed out')
          }
          return { stdout: '', stderr: '' }
        })
        try {
          const service = makeService()
          await expect(
            (service as any).installWithMise({ name: 'dwg2dxf', tool: DWG_TOOL }, undefined, [])
          ).resolves.toBe('0.14')
          expect(await realFs.readFile(file, 'utf8')).toBe('original executable')
          expect(
            await realFs.access(marker).then(
              () => true,
              () => false
            )
          ).toBe(hadMarker)
          expect(miseArgs().filter((args: string[]) => args[0] === 'reshim')).toHaveLength(2)
          expect(miseUseCommands()).toEqual([
            ['use', '-g', `${DWG_TOOL}@latest`],
            ['use', '-g', '--force', X64_SPEC]
          ])
          await expect((service as any).getInstalledVersion(DWG_TOOL)).resolves.toBe('0.14')
        } finally {
          vi.mocked(application.getPath).mockImplementation(getPath)
          mockFsp.access.mockReset().mockResolvedValue(undefined)
          await realFs.rm(root, { recursive: true, force: true })
        }
      }
    )

    it.each(['array', 'object'] as const)(
      'stages and restores the install after a failed retry with %s-shaped listing',
      async (shape) => {
        const realFs = await vi.importActual<typeof NodeFsPromises>('node:fs/promises')
        const realOs = await vi.importActual<typeof NodeOs>('node:os')
        const root = await realFs.mkdtemp(path.join(realOs.tmpdir(), 'mise-listing-test-'))
        const installPath = path.join(root, 'installs', 'libre-dwg-tool', '0.14')
        const file = path.join(installPath, 'original.exe')
        const marker = path.join(root, 'cache', 'libre-dwg-tool', '0.14', 'incomplete')
        await realFs.mkdir(installPath, { recursive: true })
        await realFs.mkdir(path.dirname(marker), { recursive: true })
        await realFs.writeFile(file, 'original executable')
        const getPath = vi.mocked(application.getPath).getMockImplementation()!
        vi.mocked(application.getPath).mockImplementation((key, filename) =>
          key === 'app.temp' || key === 'feature.binary.data' ? root : getPath(key, filename)
        )
        mockFsp.mkdtemp.mockImplementation(realFs.mkdtemp)
        mockFsp.cp.mockImplementation(realFs.cp)
        mockFsp.mkdir.mockImplementation(realFs.mkdir as typeof mockFsp.mkdir)
        mockFsp.rm.mockImplementation(realFs.rm)
        mockFsp.access.mockImplementation(realFs.access as typeof mockFsp.access)
        mockBitness.mockResolvedValueOnce(32)
        let staged = false
        mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
          if (args[0] === 'ls' && args.length === 2) return { stdout: '{}', stderr: '' }
          if (args[0] === 'ls') {
            const entries = [{ version: '0.14', active: true, installed: true, install_path: installPath }]
            return { stdout: JSON.stringify(shape === 'array' ? entries : { [DWG_TOOL]: entries }), stderr: '' }
          }
          if (args.at(-1) === X64_SPEC) {
            const backups = (await realFs.readdir(root)).filter((name) => name.startsWith('mise-backup-'))
            staged =
              backups.length === 1 &&
              (await realFs.readFile(path.join(root, backups[0], 'install', 'original.exe'), 'utf8')) ===
                'original executable'
            await realFs.rm(installPath, { recursive: true, force: true })
            await realFs.writeFile(marker, '')
            throw new Error('install timed out')
          }
          return { stdout: '', stderr: '' }
        })
        try {
          await expect(
            (makeService() as any).installWithMise({ name: 'dwg2dxf', tool: DWG_TOOL }, undefined, [])
          ).resolves.toBe('0.14')
          expect(staged).toBe(true)
          expect(await realFs.readFile(file, 'utf8')).toBe('original executable')
          await expect(realFs.access(marker)).rejects.toMatchObject({ code: 'ENOENT' })
          expect(miseUseCommands()).toEqual([
            ['use', '-g', `${DWG_TOOL}@latest`],
            ['use', '-g', '--force', X64_SPEC]
          ])
        } finally {
          vi.mocked(application.getPath).mockImplementation(getPath)
          mockFsp.access.mockReset().mockResolvedValue(undefined)
          await realFs.rm(root, { recursive: true, force: true })
        }
      }
    )

    it('removes the backup once the plain-spec restoration succeeds', async () => {
      stubGithubToolchain('use')
      mockFsp.cp.mockResolvedValue(undefined)
      mockBitness.mockResolvedValueOnce(32)
      const service = makeService()
      vi.mocked((service as any).resolveRunnableShim)
        .mockResolvedValueOnce({ path: 'shim', canonical: 'exe' })
        .mockResolvedValueOnce(null)

      await expect(installGithubTool(service)).resolves.toBeUndefined()

      expectRestored()
      expect(mockFsp.rm.mock.calls.filter(([target]) => target === '/tmp/mise-backup-test')).toEqual([
        ['/tmp/mise-backup-test', { recursive: true, force: true }]
      ])
    })

    it('skips the 64-bit retry when the install path is missing', async () => {
      stubGithubToolchain('use', true)
      mockBitness.mockResolvedValueOnce(32)
      const install = (makeService() as any).installWithMise({ name: 'dwg2dxf', tool: DWG_TOOL }, undefined, [])
      await expect(install).resolves.toBe('0.14')
      expect(miseUseCommands()).toEqual([['use', '-g', `${DWG_TOOL}@latest`]])
    })

    it('skips the 64-bit retry when the backup copy fails', async () => {
      mockFsp.cp.mockRejectedValueOnce(new Error('copy failed'))
      mockBitness.mockResolvedValueOnce(32)
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2) return { stdout: JSON.stringify({}), stderr: '' }
        if (args[0] === 'ls')
          return {
            stdout: JSON.stringify({
              [DWG_TOOL]: [{ version: '0.14', active: true, install_path: '/install/installs/libre-dwg-tool/0.14' }]
            }),
            stderr: ''
          }
        if (args.at(-1) === X64_SPEC) throw new Error('download unavailable')
        return { stdout: '', stderr: '' }
      })
      const install = (makeService() as any).installWithMise({ name: 'dwg2dxf', tool: DWG_TOOL }, undefined, [])
      await expect(install).resolves.toBe('0.14')
      expect(mockFsp.cp).toHaveBeenCalledOnce()
      expect(miseUseCommands()).toEqual([['use', '-g', `${DWG_TOOL}@latest`]])
    })

    it('restores the pinned plain spec when the narrowed install succeeds but reshim rejects', async () => {
      stubGithubToolchain('reshim')
      mockBitness.mockResolvedValueOnce(32)

      await expect(installGithubTool(makeService())).resolves.toBeUndefined()

      expectRestored()
    })

    it('warns that the narrowed selection may remain when restoration fails', async () => {
      stubGithubToolchain('restore')
      mockBitness.mockResolvedValueOnce(32)

      await expect(installGithubTool(makeService())).resolves.toBeUndefined()

      expect(miseUseCommands()).toEqual([
        ['use', '-g', `${DWG_TOOL}@latest`],
        ['use', '-g', '--force', X64_SPEC],
        ['use', '-g', '--force', `${DWG_TOOL}@0.14`]
      ])
      expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
        expect.stringContaining('the narrowed asset selection may still be configured'),
        expect.objectContaining({ name: 'dwg2dxf', tool: DWG_TOOL, version: '0.14' })
      )
    })

    it.each([[], ['--minimum-release-age', '0s']])(
      'preserves the original release-age arguments %j',
      async (...releaseAgeArgs) => {
        const service = makeService()
        stubGithubToolchain('use')
        mockBitness.mockResolvedValueOnce(32)

        await expect(
          (service as any).prefer64BitWindowsAsset(
            { name: 'dwg2dxf', tool: DWG_TOOL },
            'latest',
            releaseAgeArgs.length > 0,
            releaseAgeArgs
          )
        ).resolves.toBeUndefined()

        expect(miseUseCommands()).toEqual([
          ['use', '-g', '--force', ...releaseAgeArgs, X64_SPEC],
          ['use', '-g', '--force', ...releaseAgeArgs, `${DWG_TOOL}@0.14`]
        ])
      }
    )

    it.each([64, null] as const)('leaves an executable of bitness %s untouched', async (bitness) => {
      mockBitness.mockResolvedValueOnce(bitness)

      await expect(installGithubTool(makeService())).resolves.toBeUndefined()

      expect(miseUseCommands()).toEqual([['use', '-g', `${DWG_TOOL}@latest`]])
    })

    it.each(['npm:foo', `${DWG_TOOL}[matching_regex=custom]`])('leaves recipe %s untouched', async (tool) => {
      mockBitness.mockResolvedValueOnce(32)

      await expect(installGithubTool(makeService(), tool)).resolves.toBeUndefined()

      expect(miseUseCommands()).toEqual([['use', '-g', ...(tool === 'npm:foo' ? ['node@24'] : []), `${tool}@latest`]])
    })

    it.each(['null', 'throw'])('leaves the install successful when shim resolution returns %s', async (result) => {
      const service = makeService()
      const resolve = vi.mocked((service as any).resolveRunnableShim)
      if (result === 'null') resolve.mockResolvedValueOnce(null)
      else resolve.mockRejectedValueOnce(new Error('shim unavailable'))

      await expect(installGithubTool(service)).resolves.toBeUndefined()

      expect(miseUseCommands()).toEqual([['use', '-g', `${DWG_TOOL}@latest`]])
    })

    it('leaves the install successful when bitness lookup throws', async () => {
      mockBitness.mockRejectedValue(new Error('unreadable'))

      await expect(installGithubTool(makeService())).resolves.toBeUndefined()

      expect(miseUseCommands()).toEqual([['use', '-g', `${DWG_TOOL}@latest`]])
    })

    it('warns and leaves the install successful when verification still reports 32-bit', async () => {
      mockBitness.mockResolvedValue(32)

      await expect(installGithubTool(makeService())).resolves.toBeUndefined()

      expect(miseUseCommands()).toEqual([
        ['use', '-g', `${DWG_TOOL}@latest`],
        ['use', '-g', '--force', X64_SPEC]
      ])
      expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
        'Tool still does not run a 64-bit executable after the reinstall',
        { name: 'dwg2dxf', tool: DWG_TOOL, version: '0.14' }
      )
    })

    it.each(['throw', 'empty'])('falls back to the request when version resolution is %s', async (result) => {
      const service = makeService()
      const version = vi.spyOn(service as any, 'getInstalledVersion')
      if (result === 'throw') version.mockRejectedValueOnce(new Error('version unavailable'))
      else version.mockResolvedValueOnce('')
      stubGithubToolchain('restore')
      mockBitness.mockResolvedValueOnce(32)

      await expect(installGithubTool(service)).resolves.toBeUndefined()

      expect(miseUseCommands()).toEqual([
        ['use', '-g', `${DWG_TOOL}@latest`],
        ['use', '-g', '--force', X64_SPEC.replace('@0.14', '@latest')],
        ['use', '-g', '--force', `${DWG_TOOL}@latest`]
      ])
    })

    it.each(['info', 'warn', 'errorMessage'])('fails open when %s throws inside the add-on', async (source) => {
      const service = makeService()
      mockBitness.mockResolvedValueOnce(32).mockResolvedValueOnce(64)
      if (source === 'errorMessage') {
        stubGithubToolchain('restore')
        vi.spyOn(service as any, 'errorMessage').mockImplementation(() => {
          throw new Error('format failed')
        })
      } else {
        if (source === 'warn') stubGithubToolchain('use')
        mockMainLoggerService[source].mockImplementationOnce(() => {
          throw new Error('logging failed')
        })
      }

      await expect(installGithubTool(service)).resolves.toBeUndefined()

      expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
        'Failed to prefer a 64-bit Windows asset; keeping the successful install',
        { name: 'dwg2dxf', tool: DWG_TOOL, error: source === 'errorMessage' ? 'format failed' : 'logging failed' }
      )
    })

    it('fails open even when the outer warning throws', async () => {
      mockBitness.mockResolvedValue(32)
      mockMainLoggerService.warn.mockImplementation(() => {
        throw new Error('logging unavailable')
      })

      await expect(installGithubTool(makeService())).resolves.toBeUndefined()
    })

    it.each(['ia32', 'non-Windows'])('skips the fix on %s', async (host) => {
      if (host === 'ia32') Object.defineProperty(process, 'arch', { value: 'ia32', configurable: true })
      else platformMock.isWin = false
      mockBitness.mockResolvedValueOnce(32)

      await expect(installGithubTool(makeService())).resolves.toBeUndefined()

      expect(miseUseCommands()).toEqual([['use', '-g', `${DWG_TOOL}@latest`]])
    })
  })

  describe('addCustomTool (persist-first custom add)', () => {
    const makeService = () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      return service
    }
    const miseArgs = () => mockExecFileAsync.mock.calls.map((call: any[]) => call[1])
    const operations = () => MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')

    it('rejects a definition that reuses a built-in tool name', async () => {
      // Even with the built-in's own canonical recipe, a fixed name is reserved.
      await expect(makeService().addCustomTool({ name: 'fd', tool: 'fd' })).rejects.toThrow('built-in')
      expect(mockExecFileAsync).not.toHaveBeenCalled()
      expect(manifestRef.value).toEqual([])
    })

    it('rejects a recipe already provided by a fixed definition under another name', async () => {
      await expect(makeService().addCustomTool({ name: 'myfd', tool: 'fd' })).rejects.toThrow('already provided by fd')
      expect(manifestRef.value).toEqual([])
    })

    it('rejects a core-prefixed alias of a fixed recipe', async () => {
      await expect(makeService().addCustomTool({ name: 'myuv', tool: 'core:uv' })).rejects.toThrow(
        'already provided by uv'
      )
      expect(manifestRef.value).toEqual([])
    })

    it('persists the definition and installs it via the default runtime', async () => {
      const service = makeService()
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2) return { stdout: JSON.stringify({}), stderr: '' }
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ 'npm:mytool': [{ version: '1.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/mytool\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.addCustomTool({ name: 'mytool', tool: 'npm:mytool' })

      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool' }])
      expect(miseArgs()).toContainEqual(['use', '-g', expect.any(String), 'npm:mytool@latest'])
      expect(operations()).toEqual({})
    })

    it('keeps the definition and records a failed operation when the backend install fails, still resolving', async () => {
      const service = makeService()
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2) return { stdout: JSON.stringify({}), stderr: '' }
        if (args[0] === 'use') throw new Error('network down')
        return { stdout: '', stderr: '' }
      })

      await expect(service.addCustomTool({ name: 'mytool', tool: 'npm:mytool' })).resolves.toBeUndefined()

      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool' }])
      expect(operations()).toMatchObject({
        mytool: {
          status: 'failed',
          action: 'install',
          error: expect.stringContaining('network down')
        }
      })
    })

    it('keeps the pinned target on a failed custom add so Retry repeats it', async () => {
      const service = makeService()
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2) return { stdout: JSON.stringify({}), stderr: '' }
        if (args[0] === 'use') throw new Error('network down')
        return { stdout: '', stderr: '' }
      })

      await expect(
        service.addCustomTool({ name: 'mytool', tool: 'npm:mytool', requestedVersion: '1.2.3' })
      ).resolves.toBeUndefined()

      // The in-flight operation already knew the pinned target; the failure must
      // keep it for diagnostics and for a targeted Retry instead of dropping it.
      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool', requestedVersion: '1.2.3' }])
      expect(operations()).toMatchObject({
        mytool: {
          status: 'failed',
          action: 'install',
          error: expect.stringContaining('network down'),
          targetVersion: '1.2.3'
        }
      })
    })

    describe('Claude Windows ARM64 registry fallback', () => {
      it('resets the stage to downloading when a fallback registry attempt begins', async () => {
        platformMock.isWin = true
        const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')!
        Object.defineProperties(process, { arch: { value: 'arm64' } })
        const integrity = `sha512-${Buffer.from('a'.repeat(64)).toString('base64')}`
        try {
          const service = makeService()
          // First registry resolves and installs, then dies at reshim (stage
          // installing); the fallback registry's metadata request fails — a
          // download-stage failure that must not inherit the earlier stage.
          mockNetFetch
            .mockResolvedValueOnce({
              ok: true,
              json: async () => ({
                name: '@anthropic-ai/claude-code-win32-arm64',
                version: '2.0.0',
                dist: { integrity }
              })
            })
            .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })
          let reshimAttempts = 0
          mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
            if (args[0] === 'ls') return { stdout: JSON.stringify({}), stderr: '' }
            if (args[0] === 'reshim') {
              reshimAttempts += 1
              if (reshimAttempts === 1) throw new Error('reshim failed')
            }
            return { stdout: '', stderr: '' }
          })

          // The public entry refuses Code Mate CLIs (main's guard); exercise the fallback through
          // the recipe implementation it still serves, seeded the way the public path seeds it.
          ;(service as any).startInstall('claude', undefined)
          await expect((service as any).installByNameImpl('claude', undefined)).rejects.toThrow('HTTP 500')

          expect(mockNetFetch).toHaveBeenCalledTimes(2)
          expect(operations()).toMatchObject({
            claude: {
              status: 'failed',
              action: 'install',
              error: expect.stringContaining('HTTP 500'),
              stage: 'downloading'
            }
          })
        } finally {
          Object.defineProperties(process, { arch: originalArch })
        }
      })
    })

    it('aborts before any backend work and rejects when the Preference write fails', async () => {
      const service = makeService()
      mockPreferenceService.set.mockRejectedValueOnce(new Error('preference write failed'))
      mockExecFileAsync.mockResolvedValue({ stdout: JSON.stringify({}), stderr: '' })

      await expect(service.addCustomTool({ name: 'mytool', tool: 'npm:mytool' })).rejects.toThrow(
        'preference write failed'
      )

      expect(miseArgs().some((args: string[]) => args[0] === 'use')).toBe(false)
      expect(manifestRef.value).toEqual([])
      expect(operations()).toEqual({})
    })

    it.each([
      ['aqua:rtk-ai/rtk', { status: 'applied', version: '0.31.0' }],
      ['github:rtk-ai/rtk', { status: 'conflict' }]
    ] as const)('matches the retired RTK preset only to the registry default (%s)', async (tool, application) => {
      const service = makeService()
      const installPath = '/mock/feature.binary.data/installs/rtk/0.31.0'
      const definition = { name: 'rtk', tool }
      mockFs.existsSync.mockImplementation(
        (candidate?: string) => candidate === path.join('/mock/feature.binary.data', 'shims', 'rtk')
      )
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          const rtk = [{ version: '0.31.0', active: true, installed: true, install_path: installPath }]
          return { stdout: JSON.stringify({ rtk }), stderr: '' }
        }
        if (args[0] === 'which') return { stdout: path.join(installPath, 'rtk'), stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.addCustomTool(definition)

      const snapshot = (await service.getToolSnapshots(['rtk'])).rtk
      expect(snapshot.definition).toEqual(definition)
      expect(snapshot.application).toEqual(application)
      expect(snapshot.operation?.status).toBe(application.status === 'applied' ? undefined : 'failed')
      expect(miseArgs().some(([command]) => ['use', 'install', 'uninstall'].includes(command))).toBe(false)
    })

    it('is a no-op that keeps the definition when the custom tool is already applied', async () => {
      const service = makeService()
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ 'npm:mytool': [{ version: '1.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/mytool\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.addCustomTool({ name: 'mytool', tool: 'npm:mytool' })

      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool' }])
      expect(miseArgs()).not.toContainEqual(['use', '-g', expect.any(String), 'npm:mytool@latest'])
      expect(operations()).toEqual({})
    })

    it('adopts a mid-session external copy from the refreshed env instead of installing a shadow', async () => {
      const service = makeService()
      // Same stale-PATH guard as installByName: the external copy only becomes
      // visible after the pre-decision refresh, and Custom Add must then keep
      // the definition without laying down a managed copy.
      vi.mocked(refreshShellEnv).mockImplementation(async () => {
        vi.mocked(findCommandInShellEnv).mockResolvedValue('/usr/local/bin/mytool')
        return { PATH: ['/usr/local/bin', '/usr/bin'].join(path.delimiter) }
      })
      mockExecFileAsync.mockResolvedValue({ stdout: JSON.stringify({}), stderr: '' })

      await service.addCustomTool({ name: 'mytool', tool: 'npm:mytool' })

      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool' }])
      expect(miseArgs().some((args: string[]) => args[0] === 'use')).toBe(false)
      expect(operations()).toEqual({})
    })

    it('runs the targeted install when the tool is applied at a version that mismatches the request', async () => {
      const service = makeService()
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        // Snapshot listing: 1.0.0 is active; post-install resolution sees 2.0.0.
        if (args[0] === 'ls' && args.length === 2)
          return { stdout: JSON.stringify({ 'npm:mytool': [{ version: '1.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'ls')
          return {
            stdout: JSON.stringify({ 'npm:mytool': [{ version: '1.0.0' }, { version: '2.0.0', active: true }] }),
            stderr: ''
          }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/mytool\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.addCustomTool({ name: 'mytool', tool: 'npm:mytool', requestedVersion: '2.0.0' })

      // `applied` at 1.0.0 must not swallow a 2.0.0 request: the definition is
      // persisted AND the targeted backend install runs.
      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool', requestedVersion: '2.0.0' }])
      expect(mockExecFileAsync.mock.calls.map((call: any[]) => call[1])).toContainEqual([
        'use',
        '-g',
        expect.any(String),
        'npm:mytool@2.0.0'
      ])
      expect(operations()).toEqual({})
    })

    it('short-circuits without backend work when the applied version already satisfies the request', async () => {
      const service = makeService()
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ 'npm:mytool': [{ version: '2.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/mytool\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.addCustomTool({ name: 'mytool', tool: 'npm:mytool', requestedVersion: '2.0.0' })

      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool', requestedVersion: '2.0.0' }])
      expect(
        mockExecFileAsync.mock.calls.map((call: any[]) => call[1]).some((args: string[]) => args[0] === 'use')
      ).toBe(false)
      expect(operations()).toEqual({})
    })

    it('allows an idempotent retry of the identical definition', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool' }]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2) return { stdout: JSON.stringify({}), stderr: '' }
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ 'npm:mytool': [{ version: '1.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/mytool\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await expect(service.addCustomTool({ name: 'mytool', tool: 'npm:mytool' })).resolves.toBeUndefined()
      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool' }])
    })

    it('rejects a same-name definition with a divergent recipe', async () => {
      const service = makeService()
      manifestRef.value = [{ name: 'mytool', tool: 'npm:mytool' }]
      await expect(service.addCustomTool({ name: 'mytool', tool: 'npm:other' })).rejects.toThrow(
        'different specification'
      )
      expect(manifestRef.value).toEqual([{ name: 'mytool', tool: 'npm:mytool' }])
    })
  })

  describe('buildIsolatedEnv', () => {
    it('filters out non-whitelisted environment variables', async () => {
      const original = { ...process.env }
      try {
        process.env['AWS_ACCESS_KEY_ID'] = 'test-key'
        process.env['OPENAI_API_KEY'] = 'sk-test'
        process.env['SECRET_TOKEN'] = 'secret'

        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        const { env } = await (service as any).buildIsolatedEnv()

        expect(env['AWS_ACCESS_KEY_ID']).toBeUndefined()
        expect(env['OPENAI_API_KEY']).toBeUndefined()
        expect(env['SECRET_TOKEN']).toBeUndefined()
        expect(env['MISE_DATA_DIR']).toBeDefined()
      } finally {
        process.env = original
      }
    })

    it('pins rustup/cargo homes to the same dirs the execution env uses', async () => {
      // rustup keeps its toolchains outside MISE_DATA_DIR. If the install
      // subprocess and the launched tools disagree on these homes, cargo/rustc
      // find no toolchain and re-download it into the user's real home.
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      const { env } = await (service as any).buildIsolatedEnv()
      const execution = getBinaryExecutionEnv()

      expect(env['MISE_RUSTUP_HOME']).toBe(execution['MISE_RUSTUP_HOME'])
      expect(env['MISE_CARGO_HOME']).toBe(execution['MISE_CARGO_HOME'])
      expect(execution['MISE_CARGO_HOME']).toBe('/mock/feature.binary.data.isolated.cargo')
    })

    it('passes through whitelisted variables but not the ambient auth token', async () => {
      const original = { ...process.env }
      try {
        process.env['GITHUB_TOKEN'] = 'ghp_test'
        process.env['HTTPS_PROXY'] = 'http://proxy:8080'
        delete process.env['CHERRY_GITHUB_TOKEN']

        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        const { env } = await (service as any).buildIsolatedEnv()

        expect(env['HTTPS_PROXY']).toBe('http://proxy:8080')
        // Ambient GITHUB_TOKEN is intentionally not forwarded.
        expect(env['GITHUB_TOKEN']).toBeUndefined()
      } finally {
        process.env = original
      }
    })

    it('forwards CHERRY_GITHUB_TOKEN as GITHUB_TOKEN to raise the GitHub API rate limit', async () => {
      const original = { ...process.env }
      try {
        process.env['CHERRY_GITHUB_TOKEN'] = 'ghp_opt_in'
        process.env['GITHUB_TOKEN'] = 'ghp_ambient_should_be_ignored'

        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        const { env } = await (service as any).buildIsolatedEnv()

        expect(env['GITHUB_TOKEN']).toBe('ghp_opt_in')
      } finally {
        process.env = original
      }
    })

    it('composes PATH as mise shims → mise dir → inherited PATH, in that order', async () => {
      // Pins the extraPathPrefixes contract: buildIsolatedEnv folds its
      // [MISE_SHIMS_DIR, miseDir, existing] merge into mergeBinaryExecutionEnv,
      // and the shims-first / mise-dir-second ordering is load-bearing so a
      // re-exec'd child mise resolves against the isolated shims.
      const original = { ...process.env }
      try {
        process.env['PATH'] = ['/usr/bin', '/bin'].join(path.delimiter)
        const miseDirectory = path.join('/mock', 'bin')
        const service = new BinaryManager()
        ;(service as any).miseBin = path.join(miseDirectory, 'mise')
        const { env } = await (service as any).buildIsolatedEnv()

        expect(env['PATH'].split(path.delimiter)).toEqual([
          path.join('/mock/feature.binary.data', 'shims'),
          miseDirectory,
          '/usr/bin',
          '/bin'
        ])
      } finally {
        process.env = original
      }
    })

    it('applies configured registries, GitHub mirror/token, and verification override only to the install env', async () => {
      mockInstallPreferences({
        githubMirror: 'https://ghfast.top/',
        githubToken: 'ghp_settings',
        npmRegistry: 'https://registry.example',
        pipIndexUrl: 'https://pypi.example/simple',
        verifySignatures: false
      })
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      const { env } = await (service as any).buildIsolatedEnv()

      expect(mockPreferenceService.get).toHaveBeenCalledWith('feature.binary.install_settings')
      expect(env['NPM_CONFIG_REGISTRY']).toBe('https://registry.example')
      expect(env['PIP_INDEX_URL']).toBe('https://pypi.example/simple')
      expect(env['MISE_PIPX_REGISTRY_URL']).toBe('https://pypi.example/simple/{}/')
      expect(env['UV_DEFAULT_INDEX']).toBe('https://pypi.example/simple')
      expect(env['GITHUB_TOKEN']).toBe('ghp_settings')
      expect(JSON.parse(env['MISE_URL_REPLACEMENTS'])['https://github.com']).toBe(
        'https://ghfast.top/https://github.com'
      )
      expect(env['MISE_AQUA_COSIGN']).toBe('false')
      expect(env['MISE_AQUA_GITHUB_ATTESTATIONS']).toBe('false')
      expect(getBinaryExecutionEnv()['GITHUB_TOKEN']).toBeUndefined()
    })

    it('falls back to a valid ambient PIP_INDEX_URL when no pip index is configured', async () => {
      const original = { ...process.env }
      try {
        process.env['PIP_INDEX_URL'] = 'https://pypi.ambient/simple/'
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        const { env } = await (service as any).buildIsolatedEnv()

        expect(env['PIP_INDEX_URL']).toBe('https://pypi.ambient/simple')
        expect(env['MISE_PIPX_REGISTRY_URL']).toBe('https://pypi.ambient/simple/{}/')
        expect(env['UV_DEFAULT_INDEX']).toBe('https://pypi.ambient/simple')
      } finally {
        process.env = original
      }
    })

    it('tolerates an invalid ambient PIP_INDEX_URL instead of bricking every mise operation', async () => {
      const original = { ...process.env }
      try {
        // A file:// pip index in the user's login shell must not abort the env
        // build and surface as a misleading "pip index" error on every install.
        process.env['PIP_INDEX_URL'] = 'file:///srv/pypi/simple'
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'

        const { env } = await (service as any).buildIsolatedEnv()

        // Raw value passes through unchanged; no pipx registry is derived from it.
        expect(env['PIP_INDEX_URL']).toBe('file:///srv/pypi/simple')
        expect(env['MISE_PIPX_REGISTRY_URL']).toBeUndefined()
      } finally {
        process.env = original
      }
    })

    it('still rejects an explicitly configured non-HTTP pip index', async () => {
      mockInstallPreferences({ ...DEFAULT_INSTALL_PREFERENCES, pipIndexUrl: 'file:///srv/pypi/simple' })
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'

      await expect((service as any).buildIsolatedEnv()).rejects.toThrow('pip index must be a valid HTTP(S) URL')
    })

    it('rejects a configured registry URL with embedded credentials without echoing them', async () => {
      mockInstallPreferences({
        ...DEFAULT_INSTALL_PREFERENCES,
        npmRegistry: 'https://user:hunter2@registry.example'
      })
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'

      // Credentials in a registry URL could be echoed back through mise stderr
      // into renderer-visible operation errors and logs — reject at the source,
      // and keep the secret out of the rejection message itself.
      const failure = await (service as any).buildIsolatedEnv().then(
        () => null,
        (err: Error) => err
      )
      expect(failure?.message).toContain('npm registry must not contain embedded credentials')
      expect(failure?.message).not.toContain('hunter2')
    })

    it('relocates HOME/XDG into the isolated data dir so mise cannot read user-level config/creds', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      const { env } = await (service as any).buildIsolatedEnv()

      // Install subprocess MUST be isolated from the user's real home.
      expect(env['HOME']).toBe(path.join('/mock/feature.binary.data', 'home'))
      expect(env['XDG_CONFIG_HOME']).toBe(path.join('/mock/feature.binary.data', 'xdg', 'config'))
      expect(env['XDG_CACHE_HOME']).toBe(path.join('/mock/feature.binary.data', 'xdg', 'cache'))
      expect(env['XDG_STATE_HOME']).toBe(path.join('/mock/feature.binary.data', 'xdg', 'state'))
    })
  })

  describe('installWithMise', () => {
    const UV_BIN = '/mock/cherry.bin/uv'
    const MANAGED_PYTHON = '/mock/feature.binary.data.uv_python/cpython-3.12.13/bin/python'
    const BABELDOC = { name: 'babeldoc-stream', tool: 'pipx:babeldoc-stream' }
    const BABELDOC_INSTALL_PATH = '/mock/mise/installs/pipx-babeldoc-stream/0.6.4.post4'
    const BABELDOC_ENVIRONMENT = path.join(BABELDOC_INSTALL_PATH, 'babeldoc-stream')
    const PINNED_BABELDOC = { ...BABELDOC, pipDependencies: ['bitstring<5'] }
    const uvCalls = (subcommand: string) =>
      mockExecFileAsync.mock.calls.filter(
        (call: any[]) => call[0] === UV_BIN && call[1][0] === 'python' && call[1][1] === subcommand
      )
    const miseUseCalls = () => mockExecFileAsync.mock.calls.filter((call: any[]) => call[1][0] === 'use')
    const miseArgs = () => mockExecFileAsync.mock.calls.map((call: any[]) => call[1])

    // Drives a BabelDOC install that finds a healthy Cherry-managed interpreter.
    const stubManagedPythonInstall = () => {
      ;(mockFs.existsSync as any).mockImplementation((candidate: string) => candidate === UV_BIN)
      mockExecFileAsync.mockImplementation(async (bin: string, args: string[]) => {
        if (bin === UV_BIN && args[1] === 'find') return { stdout: `${MANAGED_PYTHON}\n`, stderr: '' }
        if (bin === MANAGED_PYTHON) return { stdout: 'Python 3.12.13\n', stderr: '' }
        if (args[0] === 'ls' && args[2] === 'pipx:babeldoc-stream') {
          return {
            stdout: JSON.stringify({ 'pipx:babeldoc-stream': [{ version: '0.6.4.post4', active: true }] }),
            stderr: ''
          }
        }
        return { stdout: '', stderr: '' }
      })
    }

    const stubPinnedBabeldocInstall = () => {
      stubManagedPythonInstall()
      const managedInstall = mockExecFileAsync.getMockImplementation()!
      mockExecFileAsync.mockImplementation(async (bin: string, args: string[], opts: any) => {
        if (args[0] === 'ls' && args[2] === BABELDOC.tool) {
          return {
            stdout: JSON.stringify({
              [BABELDOC.tool]: [{ version: '0.6.4.post4', active: true, install_path: BABELDOC_INSTALL_PATH }]
            }),
            stderr: ''
          }
        }
        return managedInstall(bin, args, opts)
      })
      ;(mockFsp.readdir as any).mockResolvedValue(['bin', 'babeldoc-stream'])
      ;(mockFsp.access as any).mockImplementation(async (candidate: string) => {
        if (candidate !== path.join(BABELDOC_ENVIRONMENT, 'pyvenv.cfg')) throw new Error('ENOENT')
      })
    }

    it('passes the selected macOS cache to mise, managed Python, and post-install uv without moving HOME/XDG', async () => {
      const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')!
      Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true })
      platformMock.isMac = true
      const getPath = vi.mocked(application.getPath).getMockImplementation()!
      vi.mocked(application.getPath).mockImplementation((key, filename) => {
        if (key === 'feature.binary.data') return '/Users/test/Library/Application Support/CherryStudio/Toolchain/mise'
        return getPath(key, filename)
      })
      try {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        stubPinnedBabeldocInstall()

        await expect((service as any).installWithMise(PINNED_BABELDOC, undefined, [])).resolves.toBe('0.6.4.post4')

        const expectedEnv = {
          HOME: '/Users/test/Library/Application Support/CherryStudio/Toolchain/mise/home',
          XDG_CONFIG_HOME: '/Users/test/Library/Application Support/CherryStudio/Toolchain/mise/xdg/config',
          XDG_CACHE_HOME: '/Users/test/Library/Application Support/CherryStudio/Toolchain/mise/xdg/cache',
          XDG_STATE_HOME: '/Users/test/Library/Application Support/CherryStudio/Toolchain/mise/xdg/state',
          UV_CACHE_DIR: '/mock/feature.binary.data.uv_cache'
        }
        expect(miseUseCalls()[0]?.[2].env).toMatchObject({
          ...expectedEnv,
          UV_PYTHON: MANAGED_PYTHON,
          UV_PYTHON_DOWNLOADS: 'never'
        })
        expect(uvCalls('find')[0]?.[2].env).toMatchObject({
          ...expectedEnv,
          UV_PYTHON_INSTALL_DIR: '/mock/feature.binary.data.uv_python'
        })
        const pipCall = mockExecFileAsync.mock.calls.find((call) => call[0] === UV_BIN && call[1][0] === 'pip')
        expect(pipCall?.[1]).toEqual(['pip', 'install', '--python', BABELDOC_ENVIRONMENT, 'bitstring<5'])
        expect(pipCall?.[2].env).toMatchObject({ ...expectedEnv, UV_PYTHON_DOWNLOADS: 'never' })
        expect(mockFs.mkdirSync).toHaveBeenCalledWith('/mock/feature.binary.data.uv_cache', { recursive: true })
      } finally {
        vi.mocked(application.getPath).mockImplementation(getPath)
        platformMock.isMac = false
        Object.defineProperty(process, 'arch', originalArch)
      }
    })

    describe('BabelDOC wheel-only installation on Intel macOS', () => {
      const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')!

      beforeEach(() => {
        platformMock.isMac = true
      })

      afterEach(() => {
        platformMock.isMac = false
        Object.defineProperty(process, 'arch', originalArch)
      })

      it('sets UV_NO_BUILD=1 and passes --no-build when installing BabelDOC on Intel macOS', async () => {
        Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = {
          env: { PIP_INDEX_URL: 'https://pypi.org/simple' },
          usesDefaultChinaPipIndex: false
        }
        stubPinnedBabeldocInstall()

        await expect((service as any).installWithMise(PINNED_BABELDOC, undefined, [])).resolves.toBe('0.6.4.post4')

        expect(miseUseCalls()[0]?.[2].env).toMatchObject({
          UV_PYTHON: MANAGED_PYTHON,
          UV_PYTHON_DOWNLOADS: 'never',
          UV_NO_BUILD: '1'
        })
        const pipCall = mockExecFileAsync.mock.calls.find((call) => call[0] === UV_BIN && call[1][0] === 'pip')
        expect(pipCall?.[1]).toEqual(['pip', 'install', '--no-build', '--python', BABELDOC_ENVIRONMENT, 'bitstring<5'])
      })

      it('keeps UV_NO_BUILD=1 and --no-build across China mirror retries for BabelDOC on Intel macOS', async () => {
        Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = {
          env: {},
          usesDefaultChinaPipIndex: true
        }
        stubPinnedBabeldocInstall()
        const baseImpl = mockExecFileAsync.getMockImplementation()!
        let useAttempts = 0
        let pipAttempts = 0
        mockExecFileAsync.mockImplementation(async (bin: string, args: string[], opts: any) => {
          if (args[0] === 'use') {
            useAttempts++
            if (useAttempts === 1) throw new Error('first mirror failed')
          }
          if (bin === UV_BIN && args[0] === 'pip') {
            pipAttempts++
            if (pipAttempts === 1) throw new Error('first mirror pip failed')
          }
          return baseImpl(bin, args, opts)
        })

        await expect((service as any).installWithMise(PINNED_BABELDOC, undefined, [])).resolves.toBe('0.6.4.post4')

        const useCalls = miseUseCalls()
        expect(useCalls).toHaveLength(2)
        for (const call of useCalls) {
          expect(call[2].env).toMatchObject({ UV_NO_BUILD: '1' })
        }
        const useIndexes = useCalls.map((call: any[]) => call[2].env.UV_DEFAULT_INDEX)
        expect(useIndexes[0]).toBeTruthy()
        expect(useIndexes[1]).toBeTruthy()
        expect(new Set(useIndexes).size).toBe(2)

        const pipCalls = mockExecFileAsync.mock.calls.filter((call) => call[0] === UV_BIN && call[1][0] === 'pip')
        expect(pipCalls).toHaveLength(2)
        for (const call of pipCalls) {
          expect(call[1]).toEqual(['pip', 'install', '--no-build', '--python', BABELDOC_ENVIRONMENT, 'bitstring<5'])
        }
      })

      it('does not force wheel-only builds when installing BabelDOC on Apple Silicon macOS', async () => {
        Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true })
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        stubPinnedBabeldocInstall()

        await expect((service as any).installWithMise(PINNED_BABELDOC, undefined, [])).resolves.toBe('0.6.4.post4')

        expect(miseUseCalls()[0]?.[2].env).not.toHaveProperty('UV_NO_BUILD')
        const pipCall = mockExecFileAsync.mock.calls.find((call) => call[0] === UV_BIN && call[1][0] === 'pip')
        expect(pipCall?.[1]).toEqual(['pip', 'install', '--python', BABELDOC_ENVIRONMENT, 'bitstring<5'])
      })

      it('does not force wheel-only builds for other pipx tools on Intel macOS', async () => {
        Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })
        const otherTool = {
          name: 'hermes-agent',
          tool: 'pipx:hermes-agent[extras=web]',
          pipDependencies: ['packaging>=23']
        }
        const otherInstallPath = '/mock/mise/installs/pipx-hermes-agent/1.0.0'
        const otherEnvironment = path.join(otherInstallPath, 'hermes-agent')
        ;(mockFs.existsSync as any).mockImplementation((candidate: string) => candidate === UV_BIN)
        mockExecFileAsync.mockImplementation(async (bin: string, args: string[]) => {
          if (bin === UV_BIN && args[1] === 'find') return { stdout: `${MANAGED_PYTHON}\n`, stderr: '' }
          if (bin === MANAGED_PYTHON) return { stdout: 'Python 3.12.13\n', stderr: '' }
          if (args[0] === 'ls' && args[2] === otherTool.tool) {
            return {
              stdout: JSON.stringify({
                'pipx:hermes-agent': [{ version: '1.0.0', active: true, install_path: otherInstallPath }]
              }),
              stderr: ''
            }
          }
          return { stdout: '', stderr: '' }
        })
        ;(mockFsp.readdir as any).mockResolvedValue(['bin', 'hermes-agent'])
        ;(mockFsp.access as any).mockImplementation(async (candidate: string) => {
          if (candidate !== path.join(otherEnvironment, 'pyvenv.cfg')) throw new Error('ENOENT')
        })

        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }

        await expect((service as any).installWithMise(otherTool, undefined, [])).resolves.toBe('1.0.0')

        expect(miseUseCalls()[0]?.[2].env).not.toHaveProperty('UV_NO_BUILD')
        const pipCall = mockExecFileAsync.mock.calls.find((call) => call[0] === UV_BIN && call[1][0] === 'pip')
        expect(pipCall?.[1]).toEqual(['pip', 'install', '--python', otherEnvironment, 'packaging>=23'])
      })
    })

    it('enforces a declared pin in the active mise install environment', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = {
        env: { PIP_INDEX_URL: 'https://pypi.example/simple' },
        usesDefaultChinaPipIndex: false
      }
      stubPinnedBabeldocInstall()

      await expect((service as any).installWithMise(PINNED_BABELDOC, undefined, [])).resolves.toBe('0.6.4.post4')
      expect(mockExecFileAsync).toHaveBeenCalledWith(
        UV_BIN,
        ['pip', 'install', '--python', BABELDOC_ENVIRONMENT, 'bitstring<5'],
        expect.objectContaining({
          env: expect.objectContaining({ PIP_INDEX_URL: 'https://pypi.example/simple', UV_PYTHON_DOWNLOADS: 'never' }),
          timeout: 120_000
        })
      )
    })

    it('re-enforces the pin when mise reports the same version already installed', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      stubPinnedBabeldocInstall()

      await (service as any).installWithMise(PINNED_BABELDOC, undefined, [])
      await (service as any).installWithMise(PINNED_BABELDOC, undefined, [])

      const pipCalls = mockExecFileAsync.mock.calls.filter((call: any[]) => call[1][0] === 'pip')
      expect(pipCalls).toHaveLength(2)
      expect(pipCalls.map((call: any[]) => call[1])).toEqual([
        ['pip', 'install', '--python', BABELDOC_ENVIRONMENT, 'bitstring<5'],
        ['pip', 'install', '--python', BABELDOC_ENVIRONMENT, 'bitstring<5']
      ])
    })

    it('does not invoke uv pip install when the pipx definition has no pins', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      stubManagedPythonInstall()

      await (service as any).installWithMise(BABELDOC, undefined, [])
      expect(mockExecFileAsync.mock.calls.filter((call: any[]) => call[1][0] === 'pip')).toHaveLength(0)
    })

    it('rejects the install when enforcing a declared pin fails', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      stubPinnedBabeldocInstall()
      const managedInstall = mockExecFileAsync.getMockImplementation()!
      mockExecFileAsync.mockImplementation(async (bin: string, args: string[], opts: any) => {
        if (bin === UV_BIN && args[0] === 'pip') throw new Error('bitstring unavailable')
        return managedInstall(bin, args, opts)
      })

      await expect((service as any).installWithMise(PINNED_BABELDOC, undefined, [])).rejects.toThrow(
        `Failed to update Python tool environment ${BABELDOC_ENVIRONMENT}: bitstring unavailable`
      )
    })

    it('rejects a pinned install when mise reports no active install path', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      stubManagedPythonInstall()

      await expect((service as any).installWithMise(PINNED_BABELDOC, undefined, [])).rejects.toThrow(
        'mise did not report an active install path for babeldoc-stream'
      )
    })

    it('installs BabelDOC against an interpreter already in Cherry storage, without naming Python to mise', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = {
        env: { PIP_INDEX_URL: 'https://pypi.org/simple' },
        usesDefaultChinaPipIndex: false
      }
      stubManagedPythonInstall()

      await expect((service as any).installWithMise(BABELDOC, undefined, [])).resolves.toBe('0.6.4.post4')

      expect(uvCalls('install')).toHaveLength(0)
      // Naming a Python runtime here is what makes mise download its own from
      // GitHub — the one thing this whole path exists to avoid.
      const useCall = miseUseCalls()[0]
      expect(useCall?.[1].some((arg: string) => arg.startsWith('python@'))).toBe(false)
      expect(useCall?.[2].env).toMatchObject({ UV_PYTHON: MANAGED_PYTHON, UV_PYTHON_DOWNLOADS: 'never' })
    })

    // An older Cherry version passed `python@3.12` to `mise use`, which wrote a
    // global selection Cherry no longer owns. `--no-prune` is load-bearing:
    // without it `mise unuse` uninstalls the interpreter, and the tools that
    // older version installed hold a `pyvenv.cfg` pointing into that directory.
    it('drops the global Python selection an older version wrote, without uninstalling it', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      stubManagedPythonInstall()

      await (service as any).installWithMise(BABELDOC, undefined, [])

      expect(miseArgs()).toContainEqual(['unuse', '-g', '--no-prune', 'python'])
    })

    it('leaves a Python the user added as a custom tool selected', async () => {
      manifestRef.value = [{ name: 'python', tool: 'core:python', requestedVersion: '3.13.0' }]
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      stubManagedPythonInstall()

      await (service as any).installWithMise(BABELDOC, undefined, [])

      expect(miseArgs()).not.toContainEqual(['unuse', '-g', '--no-prune', 'python'])
    })

    it('keeps a BabelDOC install that succeeded when the selection cannot be dropped', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      stubManagedPythonInstall()
      const stubbed = mockExecFileAsync.getMockImplementation()!
      mockExecFileAsync.mockImplementation(async (bin: string, args: string[], opts: any) => {
        if (args[0] === 'unuse') throw new Error('mise config is read-only')
        return stubbed(bin, args, opts)
      })

      await expect((service as any).installWithMise(BABELDOC, undefined, [])).resolves.toBe('0.6.4.post4')
    })

    it('preserves and sanitizes command stderr when every pip source fails', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = {
        env: { PIP_INDEX_URL: 'https://pypi.tuna.tsinghua.edu.cn/simple' },
        usesDefaultChinaPipIndex: true
      }
      mockExecFileAsync.mockRejectedValue(
        Object.assign(new Error('Command failed'), {
          stderr: 'download https://user:password@mirror.test/file?api_key=hidden failed\n'
        })
      )

      await expect(
        (service as any).installPipxTool(['use', '-g', 'pipx:babeldoc-stream@0.6.4.post4'], MANAGED_PYTHON, false)
      ).rejects.toThrow(/Command failed[\s\S]*https:\/\/\*\*\*@mirror\.test\/file\?api_key=\*\*\*/)
    })

    it.each([
      { name: 'resolved latest', definitions: [], runtimeSpec: 'node@24.22.3', resolvesLatest: true },
      {
        name: 'applied custom pin',
        definitions: [{ name: 'node', tool: 'core:node', requestedVersion: '22.23.2' }],
        runtimeSpec: 'core:node@22.23.2',
        resolvesLatest: false
      }
    ])('force-reinstalls the $name exact Node version when its launchers are broken', async (testCase) => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = {
        env: { PATH: ['/mock/mise/shims', '/usr/bin'].join(path.delimiter) },
        usesDefaultChinaPipIndex: false
      }
      let runtimeReinstalled = false

      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'latest') return { stdout: '24.22.3\n', stderr: '' }
        if (args[0] === 'install' && args[1] === '--force') {
          runtimeReinstalled = true
          return { stdout: '', stderr: '' }
        }
        if (args[0] === 'which' && args.includes('--tool') && !runtimeReinstalled) {
          throw new Error('broken exact runtime')
        }
        if (args[0] === 'which' && args[1] === 'node') {
          return { stdout: `${path.join(NODE_RUNTIME_BIN, 'node')}\n`, stderr: '' }
        }
        if (args[0] === 'which' && args[1] === 'npm') {
          return { stdout: `${path.join(NODE_RUNTIME_BIN, 'npm')}\n`, stderr: '' }
        }
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({ 'npm:@deepseek-ai/dsh': [{ version: '0.1.0-rc.6', active: true }] }),
            stderr: ''
          }
        }
        return { stdout: '', stderr: '' }
      })

      await expect(
        (service as any).installWithMise(
          { name: 'dsh', tool: 'npm:@deepseek-ai/dsh', requestedVersion: 'latest' },
          undefined,
          testCase.definitions
        )
      ).resolves.toBe('0.1.0-rc.6')

      const calls = mockExecFileAsync.mock.calls.map((call: any[]) => call[1])
      expect(calls).toContainEqual(['install', '--force', testCase.runtimeSpec])
      expect(calls.filter((args: string[]) => args[0] === 'use' && args.includes(testCase.runtimeSpec))).toHaveLength(2)
      expect(calls.some((args: string[]) => args[0] === 'latest')).toBe(testCase.resolvesLatest)
      const installCall = mockExecFileAsync.mock.calls.find((call: any[]) =>
        call[1].includes('npm:@deepseek-ai/dsh@latest')
      )
      expect(installCall?.[2].env).toMatchObject({
        PATH: [NODE_RUNTIME_BIN, '/mock/mise/shims', '/usr/bin'].join(path.delimiter),
        MISE_NPM_PACKAGE_MANAGER: 'npm'
      })
    })

    it('uses mise global config and reshim for npm: backend tools', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }

      mockFs.readFileSync.mockImplementation(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      })

      // Custom Add persists then applies via mise, exercising installWithMise.
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args.length === 2) return { stdout: '{}', stderr: '' }
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ 'npm:mynpmtool': [{ version: '1.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/mynpmtool\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.addCustomTool({ name: 'mynpmtool', tool: 'npm:mynpmtool', requestedVersion: '1.0.0' })

      expect(manifestRef.value).toEqual([{ name: 'mynpmtool', tool: 'npm:mynpmtool', requestedVersion: '1.0.0' }])
      expect(mockFs.copyFileSync).not.toHaveBeenCalled()
      // Installs may download a runtime (node/python) — they get the long
      // budget, unlike query commands which keep the 120s default.
      expect(mockExecFileAsync).toHaveBeenCalledWith(
        '/mock/mise',
        ['use', '-g', expect.any(String), 'npm:mynpmtool@1.0.0'],
        expect.objectContaining({
          cwd: '/tmp',
          env: {}
        })
      )
      expect(mockExecFileAsync).toHaveBeenCalledWith(
        '/mock/mise',
        ['reshim'],
        expect.objectContaining({
          cwd: '/tmp',
          env: {}
        })
      )
    })

    it('preserves an explicitly managed runtime when installing a package-backend tool', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      manifestRef.value = [{ name: 'node', tool: 'core:node', requestedVersion: '20.19.4' }]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        // node is applied at its live version, so the package install adopts it.
        if (args[0] === 'ls' && args[2] === 'npm:mynpmtool') {
          return { stdout: JSON.stringify({ 'npm:mynpmtool': [{ version: '1.0.0', active: true }] }), stderr: '' }
        }
        if (args[0] === 'ls') {
          return { stdout: JSON.stringify({ 'core:node': [{ version: '20.19.4', active: true }] }), stderr: '' }
        }
        if (args[0] === 'which') return { stdout: `/mock/mise/shims/${args[1]}\n`, stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.addCustomTool({ name: 'mynpmtool', tool: 'npm:mynpmtool', requestedVersion: '1.0.0' })

      expect(mockExecFileAsync).toHaveBeenCalledWith(
        '/mock/mise',
        ['use', '-g', 'core:node@20.19.4', 'npm:mynpmtool@1.0.0'],
        expect.any(Object)
      )
    })

    it('pins an unpinned owned runtime to its live version for a package install', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      manifestRef.value = [{ name: 'node', tool: 'core:node' }]
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls' && args[2] === 'npm:mynpmtool') {
          return { stdout: JSON.stringify({ 'npm:mynpmtool': [{ version: '1.0.0', active: true }] }), stderr: '' }
        }
        // The owned node runtime is unpinned but applied; its live version drives the install.
        if (args[0] === 'ls') {
          return { stdout: JSON.stringify({ 'core:node': [{ version: '20.19.4', active: true }] }), stderr: '' }
        }
        if (args[0] === 'which') return { stdout: `/mock/mise/shims/${args[1]}\n`, stderr: '' }
        return { stdout: '', stderr: '' }
      })

      await service.addCustomTool({ name: 'mynpmtool', tool: 'npm:mynpmtool', requestedVersion: '1.0.0' })

      // addCustomTool does not rewrite node's persisted definition; only the mise
      // `use` command's runtime arg is pinned to the live version.
      expect(mockExecFileAsync).toHaveBeenCalledWith(
        '/mock/mise',
        ['use', '-g', 'core:node@20.19.4', 'npm:mynpmtool@1.0.0'],
        expect.any(Object)
      )
    })

    it('normalizes a leading-v pin from verified mise output', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }

      mockExecFileAsync
        .mockResolvedValueOnce({ stdout: '', stderr: '' }) // use
        .mockResolvedValueOnce({ stdout: '', stderr: '' }) // reshim
        .mockResolvedValueOnce({ stdout: JSON.stringify({ fd: [{ version: '1.2.3', active: true }] }), stderr: '' })

      // semverValid normalizes 'v1.2.3' -> '1.2.3' before matching mise's output.
      const version = await (service as any).installWithMise(
        { name: 'fd', tool: 'fd', requestedVersion: 'v1.2.3' },
        undefined,
        []
      )
      expect(version).toBe('1.2.3')
    })

    it('rejects malformed mise output instead of fabricating install success', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync
        .mockResolvedValueOnce({ stdout: '', stderr: '' })
        .mockResolvedValueOnce({ stdout: '', stderr: '' })
        .mockResolvedValueOnce({ stdout: 'not json', stderr: '' })

      await expect(
        (service as any).installWithMise({ name: 'fd', tool: 'fd', requestedVersion: '1.2.3' }, undefined, [])
      ).rejects.toThrow()
    })
  })

  describe('pipx index fallback', () => {
    const TSINGHUA = 'https://pypi.tuna.tsinghua.edu.cn/simple'
    const TENCENT = 'https://mirrors.cloud.tencent.com/pypi/simple'
    const OFFICIAL = 'https://pypi.org/simple'
    const UV_BIN = '/mock/cherry.bin/uv'
    const MANAGED_PYTHON = '/mock/feature.binary.data.uv_python/cpython-3.12.13/bin/python'

    let originalEnv: NodeJS.ProcessEnv

    beforeEach(() => {
      originalEnv = { ...process.env }
      // An ambient index on the dev machine would look like a user-chosen one.
      delete process.env['PIP_INDEX_URL']
      vi.mocked(regionService.isInChina).mockResolvedValue(true)
      ;(mockFs.existsSync as any).mockImplementation((candidate: string) => candidate === UV_BIN)
    })

    afterEach(() => {
      process.env = originalEnv
    })

    const stubMise = (failing: string[]) => {
      mockExecFileAsync.mockImplementation(async (bin: string, args: string[], opts: any) => {
        if (bin === UV_BIN && args[1] === 'find') return { stdout: `${MANAGED_PYTHON}\n`, stderr: '' }
        if (bin === MANAGED_PYTHON) return { stdout: 'Python 3.12.13\n', stderr: '' }
        if (args[0] === 'use') {
          const index = opts.env['UV_DEFAULT_INDEX'] ?? opts.env['PIP_INDEX_URL']
          if (failing.includes(index)) throw new Error(`No matching distribution on ${index}`)
          return { stdout: '', stderr: '' }
        }
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({ 'pipx:babeldoc-stream': [{ version: '0.6.4', active: true }] }),
            stderr: ''
          }
        }
        return { stdout: '', stderr: '' }
      })
    }

    const installBabeldoc = (service: InstanceType<typeof BinaryManager>) =>
      (service as any).installWithMise(
        { name: 'babeldoc', tool: 'pipx:babeldoc-stream', requestedVersion: '0.6.4' },
        undefined,
        []
      )

    const chinaService = () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      return service
    }

    // The production callback that a change to any install-affecting preference
    // fires: it discards the memoized env build without cancelling it.
    const invalidateOn = (service: InstanceType<typeof BinaryManager>) => {
      ;(service as any).registerPreferenceInvalidation()
      const calls = mockPreferenceService.subscribeMultipleChanges.mock.calls as unknown as Array<
        [string[], () => void]
      >
      return calls[calls.length - 1][1]
    }

    it('retries the next mirror when the default China index lags the release', async () => {
      const service = chinaService()
      stubMise([TSINGHUA])

      await expect(installBabeldoc(service)).resolves.toBe('0.6.4')

      // Switching index must not cost the retry Cherry's own interpreter —
      // without UV_PYTHON, mise falls back to downloading a Python from GitHub.
      for (const call of mockExecFileAsync.mock.calls.filter((entry: any[]) => entry[1][0] === 'use')) {
        expect(call[2].env).toMatchObject({ UV_PYTHON: MANAGED_PYTHON, UV_PYTHON_DOWNLOADS: 'never' })
      }
    })

    it('reaches pypi.org only after every China mirror has failed', async () => {
      const service = chinaService()
      stubMise([TSINGHUA, TENCENT])

      await expect(installBabeldoc(service)).resolves.toBe('0.6.4')
    })

    it('tries each index in order when pinned dependency enforcement fails', async () => {
      const service = chinaService()
      const installPath = '/mock/mise/installs/pipx-babeldoc-stream/0.6.4'
      stubMise([])
      const managedInstall = mockExecFileAsync.getMockImplementation()!
      mockExecFileAsync.mockImplementation(async (bin: string, args: string[], opts: any) => {
        if (args[0] === 'ls') {
          return {
            stdout: JSON.stringify({
              'pipx:babeldoc-stream': [{ version: '0.6.4', active: true, install_path: installPath }]
            }),
            stderr: ''
          }
        }
        if (bin === UV_BIN && args[0] === 'pip' && opts.env['UV_DEFAULT_INDEX'] !== OFFICIAL) {
          throw new Error('pin unavailable')
        }
        return managedInstall(bin, args, opts)
      })
      ;(mockFsp.readdir as any).mockResolvedValue(['babeldoc-stream'])
      mockFsp.access.mockResolvedValue(undefined)

      await expect(
        (service as any).installWithMise(
          {
            name: 'babeldoc',
            tool: 'pipx:babeldoc-stream',
            requestedVersion: '0.6.4',
            pipDependencies: ['bitstring<5']
          },
          undefined,
          []
        )
      ).resolves.toBe('0.6.4')

      const pinCalls = mockExecFileAsync.mock.calls.filter((call: any[]) => call[0] === UV_BIN && call[1][0] === 'pip')
      expect(pinCalls.map((call: any[]) => call[2].env['UV_DEFAULT_INDEX'])).toEqual([TSINGHUA, TENCENT, OFFICIAL])
      expect(pinCalls.every((call: any[]) => call[1].at(-1) === 'bitstring<5')).toBe(true)
    })

    it('names every index it tried when none of them can install', async () => {
      const service = chinaService()
      stubMise([TSINGHUA, TENCENT, OFFICIAL])

      await expect(installBabeldoc(service)).rejects.toThrow()
    })

    it.each([
      { name: 'the user chose their own index', inChina: true, pipIndexUrl: 'https://pypi.internal/simple' },
      { name: 'the user is not in China', inChina: false, pipIndexUrl: '' }
    ])('does not reach for another index when $name', async ({ inChina, pipIndexUrl }) => {
      vi.mocked(regionService.isInChina).mockResolvedValue(inChina)
      mockInstallPreferences({ ...DEFAULT_INSTALL_PREFERENCES, pipIndexUrl })
      const service = chinaService()
      // Every index fails, so a fallback would show up as extra attempts.
      stubMise([TSINGHUA, TENCENT, OFFICIAL, pipIndexUrl, undefined as any])

      await expect(installBabeldoc(service)).rejects.toThrow()
      const useCalls = mockExecFileAsync.mock.calls.filter((call: any[]) => call[1][0] === 'use')
      expect(useCalls).toHaveLength(1)
      // A chosen index must displace pypi.org inside uv, not merely sit beside it.
      expect(useCalls[0][2].env['UV_DEFAULT_INDEX']).toBe(pipIndexUrl || undefined)
    })

    it('leaves npm-backend installs on their single runtime-scoped attempt', async () => {
      const service = chinaService()
      stubMise([])
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') {
          return { stdout: JSON.stringify({ 'npm:mynpmtool': [{ version: '1.0.0', active: true }] }), stderr: '' }
        }
        return { stdout: '', stderr: '' }
      })

      await expect(
        (service as any).installWithMise(
          { name: 'mynpmtool', tool: 'npm:mynpmtool', requestedVersion: '1.0.0' },
          undefined,
          []
        )
      ).resolves.toBe('1.0.0')

      const useCalls = mockExecFileAsync.mock.calls.filter((call: any[]) => call[1][0] === 'use')
      expect(useCalls).toHaveLength(1)
      expect(useCalls[0][2].env['UV_DEFAULT_INDEX']).toBeUndefined()
    })

    it('ignores a superseded env build that finishes after the user picked their own index', async () => {
      const CUSTOM = 'https://pypi.internal/simple'
      const { regionService } = await import('@main/services/RegionService')
      let finishSupersededLookup!: (inChina: boolean) => void
      vi.mocked(regionService.isInChina).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSupersededLookup = resolve
          })
      )

      const service = chinaService()
      const invalidate = invalidateOn(service)
      stubMise([])
      // Parked on its region lookup, this build still reads the old preference:
      // no configured index, so it resolves to Cherry's own China default.
      const superseded = (service as any).getIsolatedEnv()

      mockInstallPreferences({ ...DEFAULT_INSTALL_PREFERENCES, pipIndexUrl: CUSTOM })
      invalidate()

      // The replacement build wins the cache first; the superseded one lands after.
      await (service as any).getIsolatedEnv()
      finishSupersededLookup(true)
      await superseded

      await expect(installBabeldoc(service)).resolves.toBe('0.6.4')

      const useCalls = mockExecFileAsync.mock.calls.filter((call: any[]) => call[1][0] === 'use')
      expect(useCalls).toHaveLength(1)
      expect(useCalls[0][2].env['PIP_INDEX_URL']).toBe(CUSTOM)
      expect(useCalls[0][2].env['UV_DEFAULT_INDEX']).toBe(CUSTOM)
    })

    it('runs every attempt of one install against the same env, even if settings change mid-retry', async () => {
      const service = chinaService()
      const invalidate = invalidateOn(service)
      stubMise([TSINGHUA])
      const runMise = mockExecFileAsync.getMockImplementation()!
      mockExecFileAsync.mockImplementation(async (bin: string, args: string[], opts: any) => {
        if (args[0] === 'use' && opts.env['UV_DEFAULT_INDEX'] === TSINGHUA) {
          // The user changes install settings while the first attempt fails.
          mockInstallPreferences({ ...DEFAULT_INSTALL_PREFERENCES, githubMirror: 'https://ghproxy.test' })
          invalidate()
        }
        return runMise(bin, args, opts)
      })

      await expect(installBabeldoc(service)).resolves.toBe('0.6.4')

      const useCalls = mockExecFileAsync.mock.calls.filter((call: any[]) => call[1][0] === 'use')
      expect(useCalls[1][2].env['MISE_URL_REPLACEMENTS']).toBeUndefined()
    })
  })

  describe('state mutex concurrency', () => {
    it('serializes concurrent installByName calls', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }

      mockFs.readFileSync.mockImplementation(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      })

      const callOrder: string[] = []
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'use') {
          const toolSpec = args[args.length - 1]
          callOrder.push(`use:${toolSpec}:start`)
          await new Promise((r) => setTimeout(r, 10))
          callOrder.push(`use:${toolSpec}:end`)
        }
        if (args[0] === 'ls' && args.length === 2) return { stdout: '{}', stderr: '' }
        if (args[0] === 'ls') {
          const toolKey = args[2]
          const version = toolKey === 'fd' ? '10.0.0' : '15.0.0'
          return { stdout: JSON.stringify({ [toolKey]: [{ version, active: true }] }), stderr: '' }
        }
        if (args[0] === 'which') {
          return { stdout: `/mock/mise/shims/${args[1]}\n`, stderr: '' }
        }
        return { stdout: '', stderr: '' }
      })

      const p1 = service.installByName({ name: 'fd' })
      const p2 = service.installByName({ name: 'rg' })

      await Promise.all([p1, p2])

      const useStarts = callOrder.filter((e) => e.endsWith(':start'))
      const useEnds = callOrder.filter((e) => e.endsWith(':end'))
      expect(useStarts[0]).toContain('fd')
      expect(useEnds[0]).toContain('fd')
      expect(useStarts[1]).toContain('rg')
    })

    it('coalesces identical same-name installs without replacing their live state', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockFs.readFileSync.mockImplementation(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      })
      let releaseInstall!: () => void
      const installStarted = new Promise<void>((resolve) => {
        releaseInstall = resolve
      })
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'use') await installStarted
        if (args[0] === 'ls' && args.length === 2) return { stdout: '{}', stderr: '' }
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ fd: [{ version: '1.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/fd\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      // installByName dedupes by target version, so two name-only installs coalesce.
      const first = service.installByName({ name: 'fd' })
      const second = service.installByName({ name: 'fd' })
      expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toMatchObject({
        fd: { status: 'installing' }
      })
      releaseInstall()

      await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined])
      expect(mockExecFileAsync.mock.calls.filter((call: any[]) => call[1][0] === 'use')).toHaveLength(1)
      expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toEqual({})
    })

    it('rejects a remove while the same tool install is queued without replacing its operation', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      const release = await (service as any).mutationMutex.acquire()
      const install = service.installByName({ name: 'fd' })

      await expect(service.removeTool({ name: 'fd' })).rejects.toThrow('already installing')
      expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toMatchObject({
        fd: { status: 'installing' }
      })

      release()
      await expect(install).rejects.toThrow()
    })

    it('rejects an install while the same tool removal is queued without replacing its operation', async () => {
      const service = new BinaryManager()
      manifestRef.value = [{ name: 'fd', tool: 'fd' }]
      const release = await (service as any).mutationMutex.acquire()
      const removal = service.removeTool({ name: 'fd' })

      await expect(service.installByName({ name: 'fd' })).rejects.toThrow('already removing')
      expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toEqual({
        fd: { status: 'removing' }
      })

      release()
      // With no backend the cleanup cannot be verified, so the remove fails closed
      // to a typed cleanup_blocked (nothing removed) and clears its removing op.
      await expect(removal).resolves.toEqual({
        status: 'cleanup_blocked',
        reason: 'backend_unavailable',
        message: expect.stringContaining('fd')
      })
      expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toEqual({})
    })

    it('rejects a second same-name install with a different target without changing the in-flight state', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      let releaseInstall!: () => void
      const installStarted = new Promise<void>((resolve) => {
        releaseInstall = resolve
      })
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'use') await installStarted
        if (args[0] === 'ls' && args.length === 2) return { stdout: '{}', stderr: '' }
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ fd: [{ version: '1.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: '/mock/mise/shims/fd\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })

      const first = service.installByName({ name: 'fd' })
      await expect(service.installByName({ name: 'fd', targetVersion: '2.0.0' })).rejects.toThrow('already installing')
      expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toMatchObject({
        fd: { status: 'installing' }
      })
      releaseInstall()
      await expect(first).resolves.toBeUndefined()
    })
  })

  describe('install state tracking', () => {
    const mockSuccessfulInstall = (toolKey: string, binaryName: string) => {
      mockFs.readFileSync.mockImplementation(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      })
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ [toolKey]: [{ version: '1.0.0', active: true }] }), stderr: '' }
        if (args[0] === 'which') return { stdout: `/mock/mise/shims/${binaryName}\n`, stderr: '' }
        return { stdout: '', stderr: '' }
      })
    }

    it('publishes installing to main internal cache without mirroring it, then clears on success', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockSuccessfulInstall('fd', 'fd')

      const pending = service.installByName({ name: 'fd' })
      expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toMatchObject({
        fd: { status: 'installing', stage: 'queued', startedAt: expect.any(Number) }
      })
      expect(application.get('CacheService').setShared).not.toHaveBeenCalledWith(
        'feature.binary.install_states',
        expect.anything()
      )
      await pending

      expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toEqual({})
    })

    it('keeps a failed entry with the error message until retried', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') return { stdout: '{}', stderr: '' }
        if (args[0] === 'use') throw new Error('mise use timed out after 900s')
        return { stdout: '', stderr: '' }
      })

      // installByName's failed operation carries no intent — just action + error.
      await expect(service.installByName({ name: 'fd' })).rejects.toThrow('timed out')
      expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toMatchObject({
        fd: {
          status: 'failed',
          action: 'install',
          error: expect.stringContaining('timed out'),
          stage: 'downloading',
          elapsedMs: expect.any(Number)
        }
      })

      // A retry replaces failed with installing before the mutex work starts.
      mockSuccessfulInstall('fd', 'fd')
      await service.installByName({ name: 'fd' })
      expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toEqual({})
    })

    it('publishes a failed entry when the mise backend is unavailable', async () => {
      const service = new BinaryManager()

      await expect(service.installByName({ name: 'fd' })).rejects.toThrow('Binary backend not available')
      const operations = () => MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')
      // The preflight failure keeps the stage and timing a renderer shows while it runs.
      expect(operations()).toMatchObject({
        fd: {
          status: 'failed',
          action: 'install',
          error: 'Binary backend not available',
          stage: 'verifying',
          startedAt: expect.any(Number),
          elapsedMs: expect.any(Number)
        }
      })
      // Nothing was installed, so the diagnostic must not claim a current version.
      expect(operations()).not.toHaveProperty('fd.currentVersion')
    })

    it('keeps an explicit update target on the preflight failure so Retry still applies it', async () => {
      const service = new BinaryManager()

      await expect(service.installByName({ name: 'fd', targetVersion: '0.25.0' })).rejects.toThrow(
        'Binary backend not available'
      )

      const operations = MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states') as Record<
        string,
        Record<string, unknown>
      >
      expect(operations.fd).toMatchObject({ status: 'failed', targetVersion: '0.25.0' })
      // An inherited marker tells the renderer to drop the target when it builds the Retry request.
      expect(operations.fd).not.toHaveProperty('targetInherited')
    })

    it('does not track state for a request rejected by validation', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'

      await expect(service.installByName({ name: 'fd', targetVersion: 'bad version' })).rejects.toThrow(
        'Invalid tool version'
      )
      // Validation rejects before any state is published — the cache key is never written.
      expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toBeUndefined()
    })

    it('removeTool clears a lingering failed entry', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls') return { stdout: '{}', stderr: '' }
        if (args[0] === 'use') throw new Error('boom')
        return { stdout: '', stderr: '' }
      })
      await expect(service.installByName({ name: 'fd' })).rejects.toThrow('boom')

      manifestRef.value = [{ name: 'fd', tool: 'fd' }]
      mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })
      await expect(service.removeTool({ name: 'fd' })).resolves.toEqual({ status: 'removed' })

      expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toEqual({})
    })
  })

  describe('runMise env/cwd contract', () => {
    it('passes isolated env and cwd to execFileAsync, not process.env', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      const isolatedEnv = { MISE_DATA_DIR: '/isolated', PATH: '/isolated/shims' }
      ;(service as any).isolatedEnv = { env: isolatedEnv, usesDefaultChinaPipIndex: false }

      mockExecFileAsync.mockResolvedValueOnce({ stdout: 'ok\n', stderr: '' })

      await (service as any).runMise(['which', 'fd'])

      expect(mockExecFileAsync).toHaveBeenCalledWith(
        '/mock/mise',
        ['which', 'fd'],
        expect.objectContaining({
          cwd: '/tmp',
          env: isolatedEnv
        })
      )
    })

    it('keeps prerelease and npm shell-out environment controls independent', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: { MISE_DATA_DIR: '/isolated' }, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockResolvedValue({ stdout: '', stderr: '' })

      await (service as any).runMise(['latest', 'npm:prerelease-tool'], { includePrerelease: true })
      await (service as any).runMise(['latest', 'npm:shell-out-tool'], { shellOutNpm: true })

      const prereleaseEnv = mockExecFileAsync.mock.calls[0][2].env
      const shellOutEnv = mockExecFileAsync.mock.calls[1][2].env
      expect(prereleaseEnv).toMatchObject({ MISE_DATA_DIR: '/isolated', MISE_PRERELEASES: '1' })
      expect(prereleaseEnv).not.toHaveProperty('MISE_NPM_SHELL_OUT')
      expect(shellOutEnv).toMatchObject({
        MISE_DATA_DIR: '/isolated',
        MISE_NPM_SHELL_OUT: '1',
        MISE_NPM_PACKAGE_MANAGER: 'npm'
      })
      expect(shellOutEnv).not.toHaveProperty('MISE_PRERELEASES')
    })

    it('prepends a managed runtime without leaving a competing Windows PATH casing', async () => {
      platformMock.isWin = true
      const service = new BinaryManager()
      ;(service as any).miseBin = 'C:\\Cherry\\mise.exe'
      ;(service as any).isolatedEnv = {
        env: { Path: 'C:\\Cherry\\shims;C:\\Windows' },
        usesDefaultChinaPipIndex: false
      }
      mockExecFileAsync.mockResolvedValue({ stdout: '', stderr: '' })

      await (service as any).runMise(['registry'], { prependPath: 'C:\\Cherry\\node\\bin' })

      const env = mockExecFileAsync.mock.calls[0][2].env
      expect(env.Path).toBe('C:\\Cherry\\node\\bin;C:\\Cherry\\shims;C:\\Windows')
      expect(env).not.toHaveProperty('PATH')
    })

    it('includes mise stderr in the thrown diagnostic', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockRejectedValueOnce(
        Object.assign(new Error('Command failed'), { stderr: 'network timeout\n' })
      )

      await expect((service as any).runMise(['use', '-g', 'fd'])).rejects.toThrow('Command failed\nnetwork timeout')
    })

    it('does not append stderr when the command error already includes it', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockRejectedValueOnce(
        Object.assign(new Error('Command failed\nnetwork timeout'), { stderr: 'network timeout\n' })
      )

      const error = await (service as any).runMise(['use', '-g', 'fd']).catch((caught: Error) => caught)
      expect(error.message).toBe('Command failed\nnetwork timeout')
    })

    it('throws when mise binary is null', async () => {
      const service = new BinaryManager()

      await expect((service as any).runMise(['which', 'fd'])).rejects.toThrow('mise binary not available')
    })

    it('rewrites a timeout kill into a readable message, keeping stderr as detail', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      // execFile timeout kill: killed=true, stderr stuck on a progress line.
      mockExecFileAsync.mockRejectedValueOnce(
        Object.assign(new Error('Command failed: /mock/mise use -g node@22 npm:openclaw@latest'), {
          killed: true,
          signal: 'SIGTERM',
          stderr: 'mise npm:openclaw@2026.6.11   [1/3] install\n'
        })
      )

      const error = await (service as any)
        .runMise(['use', '-g', 'node@22', 'npm:openclaw@latest'], { timeoutMs: 0 })
        .catch((caught: Error) => caught)
      expect(error.message).toContain('mise use timed out after 0s')
      expect(error.message).toContain('[1/3] install')
      expect(error.message).not.toContain('Command failed')
    })

    it('does not rewrite a kill that happened before the timeout elapsed', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      // killed=true but rejection is immediate (elapsed < timeout): an external
      // kill, not our timeout — the original message must survive.
      mockExecFileAsync.mockRejectedValueOnce(
        Object.assign(new Error('Command failed: /mock/mise use -g fd'), { killed: true, signal: 'SIGKILL' })
      )

      const error = await (service as any).runMise(['use', '-g', 'fd']).catch((caught: Error) => caught)
      expect(error.message).toBe('Command failed: /mock/mise use -g fd')
    })
  })

  describe('Agent CLI inventory', () => {
    it('retains a targeted failure over bundled runnability until a successful install', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })
      mockFs.existsSync.mockImplementation((...args: unknown[]) => String(args[0]) === '/mock/cherry.bin/uv')
      mockFs.readFileSync.mockImplementation((candidate) => {
        if (String(candidate) === '/mock/cherry.bin/.uv-version') return '0.13.6'
        throw new Error('ENOENT')
      })
      const operation = { status: 'failed', action: 'install', error: 'target mismatch', targetVersion: '0.13.4' }
      MockMainCacheServiceUtils.setCacheValue('feature.binary.install_states', { uv: operation })

      expect((await service.getToolSnapshots(['uv'])).uv.operation).toEqual(operation)
      await expect(service.getToolInventory()).resolves.toContainEqual({
        name: 'uv',
        recipe: 'uv',
        status: 'failed',
        version: '0.13.6'
      })

      await service.installByName({ name: 'uv', targetVersion: 'v0.13.6' })

      expect((await service.getToolSnapshots(['uv'])).uv.operation).toBeUndefined()
      await expect(service.getToolInventory()).resolves.toContainEqual({
        name: 'uv',
        recipe: 'uv',
        status: 'ready',
        version: '0.13.6'
      })
      expect(mockExecFileAsync.mock.calls.every(([, args]) => args[0] === 'ls')).toBe(true)
      expect(mockPreferenceService.set).not.toHaveBeenCalled()
    })

    it('cancels the owned mise query and does not proceed to shim traversal', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      let started!: () => void
      const ready = new Promise<void>((resolve) => {
        started = resolve
      })
      mockExecFileAsync.mockImplementation((_file: string, _args: string[], options: { signal: AbortSignal }) => {
        const result = new Promise((_resolve, reject) =>
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
        )
        started()
        return result
      })
      const controller = new AbortController()
      const pending = service.getToolInventory(controller.signal)
      await ready
      const rejected = expect(pending).rejects.toThrow()
      controller.abort()
      await rejected
      expect(mockFsp.readdir).not.toHaveBeenCalled()
    })

    it.each([undefined, new AbortController().signal])(
      'reports query failure as unknown regardless of cancellation support (%s)',
      async (signal) => {
        const service = new BinaryManager()
        ;(service as any).miseBin = '/mock/mise'
        ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
        mockExecFileAsync.mockRejectedValue(new Error('mise read failed'))
        const inventory = await service.getToolInventory(signal)
        expect(inventory.length).toBeGreaterThan(0)
        expect(inventory.every((entry) => entry.status === 'unknown')).toBe(true)
      }
    )
    it('aggregates bundled, fixed, custom, and runtime tools without `mise which` or exposed paths', async () => {
      manifestRef.value = [{ name: 'acme', tool: 'npm:acme', requestedVersion: '1.2.3' }]
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockResolvedValue({
        stdout: JSON.stringify({
          'npm:acme': [{ version: '1.2.3', active: true }],
          'core:node': [{ version: '22.1.0', active: true }]
        }),
        stderr: ''
      })
      ;(mockFsp.readdir as any).mockImplementation(async (directory: string) =>
        directory === path.join('/mock/feature.binary.data', 'shims')
          ? [
              { name: 'acme', isFile: () => true, isSymbolicLink: () => false },
              { name: 'node', isFile: () => true, isSymbolicLink: () => false }
            ]
          : []
      )
      ;(mockFs.existsSync as any).mockImplementation(
        (candidate: string) => candidate === path.join('/mock/cherry.bin', 'bun')
      )
      mockFs.readFileSync.mockImplementation((candidate: string) =>
        candidate === path.join('/mock/cherry.bin', '.bun-version')
          ? '1.3.0'
          : (() => {
              throw new Error('ENOENT')
            })()
      )

      const inventory = await service.getToolInventory()

      expect(inventory).toEqual(
        expect.arrayContaining([
          { name: 'bun', recipe: 'bun', status: 'ready', version: '1.3.0' },
          expect.objectContaining({ name: 'fd', status: 'not_installed' }),
          { name: 'acme', recipe: 'npm:acme', status: 'ready', version: '1.2.3' },
          { name: 'node', recipe: 'core:node', status: 'ready', version: '22.1.0' }
        ])
      )
      expect(JSON.stringify(inventory)).not.toContain('/mock/')
    })

    it('reports a recipe with no eponymous bin as ready through the shims it exposes', async () => {
      manifestRef.value = [{ name: 'rust', tool: 'core:rust' }]
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ rust: [{ version: '1.98.0', active: true }] }), stderr: '' }
        if (args[0] === 'bin-paths') {
          return { stdout: JSON.stringify([{ name: 'cargo', path: '/mock/cargo/bin/cargo' }]), stderr: '' }
        }
        return { stdout: '', stderr: '' }
      })
      ;(mockFsp.readdir as any).mockImplementation(async () => [
        { name: 'cargo', isFile: () => true, isSymbolicLink: () => false },
        { name: 'rustc', isFile: () => true, isSymbolicLink: () => false }
      ])

      await expect(service.getToolInventory()).resolves.toContainEqual({
        name: 'rust',
        recipe: 'core:rust',
        status: 'ready',
        version: '1.98.0'
      })
    })

    it('does not report ready when the exposed shim is not executable', async () => {
      manifestRef.value = [{ name: 'rust', tool: 'core:rust' }]
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      mockExecFileAsync.mockImplementation(async (_bin: string, args: string[]) => {
        if (args[0] === 'ls')
          return { stdout: JSON.stringify({ rust: [{ version: '1.98.0', active: true }] }), stderr: '' }
        if (args[0] === 'bin-paths') {
          return { stdout: JSON.stringify([{ name: 'cargo', path: '/mock/cargo/bin/cargo' }]), stderr: '' }
        }
        return { stdout: '', stderr: '' }
      })
      ;(mockFsp.readdir as any).mockImplementation(async () => [
        { name: 'cargo', isFile: () => true, isSymbolicLink: () => false }
      ])
      ;(mockFsp.access as any).mockImplementation(async (candidate: string, mode: number) => {
        if (candidate === path.join('/mock/feature.binary.data', 'shims', 'cargo') && mode === mockFs.constants.X_OK) {
          throw new Error('EACCES')
        }
      })

      await expect(service.getToolInventory()).resolves.toContainEqual(
        expect.objectContaining({ name: 'rust', status: 'failed' })
      )
    })

    it('does not report installing for a phantom operation without a live mutation', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      MockMainCacheServiceUtils.setCacheValue('feature.binary.install_states', {
        fd: { status: 'installing', action: 'install' }
      })
      mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })

      await expect(service.getToolInventory()).resolves.toContainEqual(
        expect.objectContaining({ name: 'fd', status: 'not_installed' })
      )
    })

    it('still reports installing while its mutation is genuinely in flight', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'
      ;(service as any).isolatedEnv = { env: {}, usesDefaultChinaPipIndex: false }
      MockMainCacheServiceUtils.setCacheValue('feature.binary.install_states', {
        fd: { status: 'installing', action: 'install' }
      })
      mockExecFileAsync.mockResolvedValue({ stdout: '{}', stderr: '' })
      ;(service as any).activeMutations.set('fd', { action: 'installByName', promise: Promise.resolve() })

      await expect(service.getToolInventory()).resolves.toContainEqual(
        expect.objectContaining({ name: 'fd', status: 'installing' })
      )
    })
  })

  describe('extractBundledBinaries', () => {
    let mockFsp: Record<string, ReturnType<typeof vi.fn<(...args: any[]) => any>>>

    beforeEach(async () => {
      const fspModule = await import('node:fs/promises')
      mockFsp = fspModule.default as unknown as Record<string, ReturnType<typeof vi.fn<(...args: any[]) => any>>>
    })

    it('skips extraction when bundled version matches installed version', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'

      mockFs.existsSync.mockReturnValue(true)
      mockFs.readFileSync.mockImplementation((p: string) => {
        if (p.includes('.mise-version')) return '2025.1.0'
        return ''
      })

      await (service as any).extractBundledBinaries()

      expect(mockFsp.copyFile).not.toHaveBeenCalled()
    })

    it('copies binary when bundled version is newer than installed', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'

      mockFs.existsSync.mockReturnValue(true)
      mockFs.readFileSync.mockImplementation((p: string) => {
        if (p.includes('.mise-version')) {
          return p.includes('binaries') ? '2025.2.0' : '2025.1.0'
        }
        return ''
      })

      await (service as any).extractBundledBinaries()

      expect(mockFsp.copyFile).toHaveBeenCalled()
    })

    it('copies binary when no installed version exists', async () => {
      const service = new BinaryManager()
      ;(service as any).miseBin = '/mock/mise'

      mockFs.readFileSync.mockImplementation((p: string) => {
        if (typeof p === 'string' && p.includes('binaries') && p.includes('.mise-version')) return '2025.1.0'
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      })
      mockFs.existsSync.mockImplementation((...args: unknown[]) => {
        const p = args[0]
        if (typeof p === 'string' && p.includes('binaries')) return true
        return false
      })

      await (service as any).extractBundledBinaries()

      expect(mockFsp.copyFile).toHaveBeenCalled()
    })

    it('restores mise-shim.exe on Windows when mise.exe and its version marker already exist', async () => {
      platformMock.isWin = true
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
      const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')!
      Object.defineProperties(process, {
        platform: { value: 'win32' },
        arch: { value: 'x64' }
      })

      try {
        const service = new BinaryManager()

        mockFs.readFileSync.mockImplementation((p: string) => {
          if (p.includes('.mise-version')) return '2026.7.14'
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        })
        mockFs.existsSync.mockImplementation((...args: unknown[]) => {
          const p = String(args[0])
          if (p.includes(path.join('app.root.resources.binaries', 'win32-x64', 'mise'))) return true
          return p.endsWith(path.join('cherry.bin', 'mise.exe'))
        })

        await (service as any).extractBundledBinaries()

        expect(mockFsp.copyFile).toHaveBeenCalledWith(
          expect.stringContaining(path.join('app.root.resources.binaries', 'win32-x64', 'mise.exe')),
          expect.stringContaining(path.join('cherry.bin', 'mise.exe.tmp-'))
        )
        expect(mockFsp.copyFile).toHaveBeenCalledWith(
          expect.stringContaining(path.join('app.root.resources.binaries', 'win32-x64', 'mise-shim.exe')),
          expect.stringContaining(path.join('cherry.bin', 'mise-shim.exe.tmp-'))
        )
      } finally {
        Object.defineProperties(process, { platform: originalPlatform, arch: originalArch })
      }
    })
  })
})

// These fixtures model a POSIX tool installation independently of the host OS.
vi.mock('path', async () => {
  const actual = await vi.importActual<typeof NodePath>('node:path')
  return { ...actual.posix, default: actual.posix }
})
