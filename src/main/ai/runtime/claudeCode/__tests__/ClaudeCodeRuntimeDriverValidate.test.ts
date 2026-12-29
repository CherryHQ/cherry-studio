import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type * as ClaudeRuntimeModule from '@cherrystudio/agent-runtime-claude-code'
import { createClaudeCodeRuntime } from '@cherrystudio/agent-runtime-claude-code'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'

import { ClaudeCodeRuntimeUnavailableError } from '../ClaudeCodeBinaryService'
import { ClaudeCodeRuntimeDriver } from '../ClaudeCodeRuntimeDriver'
import { ClaudeSdkConnection } from '../ClaudeSdkConnection'
import {
  createClaudeCodeProcessDiagnostics,
  recordClaudeCodeSpawnError,
  type ClaudeCodeProcessDiagnostics
} from '../processExitDiagnostics'

vi.mock('@application', () => ({
  application: { get: vi.fn() }
}))

vi.mock('../settingsBuilder', () => ({
  prepareClaudeCodeWorkspaceDirectory: vi.fn()
}))

vi.mock('@main/i18n', () => ({
  t: (key: string) => key
}))

vi.mock('@cherrystudio/agent-runtime-claude-code', async (load) => ({
  ...(await load<typeof ClaudeRuntimeModule>()),
  createClaudeCodeRuntime: vi.fn()
}))

/** Minimal concrete connection so the cold-start test exercises `ClaudeSdkConnection.startSdk` itself. */
class ColdStartConnection extends ClaudeSdkConnection {
  constructor() {
    super({ sessionId: 'session-1' } as never)
  }

  async reconcile(): Promise<'current'> {
    return 'current'
  }

  protected disposeSettings(): void {}

  setProcessDiagnostics(diagnostics: ClaudeCodeProcessDiagnostics): void {
    this.processDiagnostics = diagnostics
  }

  startCold(options: never, context: never): Promise<this> {
    return this.startSdk(options, context)
  }
}

describe('ClaudeCodeRuntimeDriver.validateSession fail-fast (#21898)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function mockBinaryService(overrides: Record<string, unknown>) {
    vi.mocked(application.get).mockImplementation(((name: string) => {
      if (name === 'ClaudeCodeBinaryService') return overrides
      throw new Error(`unexpected service: ${name}`)
    }) as never)
  }

  it('fails fast without starting or awaiting a replacement download', async () => {
    const missing = new ClaudeCodeRuntimeUnavailableError('/runtime/claude', 'missing')
    const requireExecutable = vi.fn(() => {
      throw missing
    })
    const ensureExecutable = vi.fn(async () => '/runtime/claude')
    const ensure = vi.fn()
    const refreshStatus = vi.fn()
    mockBinaryService({ requireExecutable, ensureExecutable, ensure, refreshStatus })
    const { prepareClaudeCodeWorkspaceDirectory } = await import('../settingsBuilder')
    const workspace = vi.mocked(prepareClaudeCodeWorkspaceDirectory)

    const driver = new ClaudeCodeRuntimeDriver()
    await expect(driver.validateSession({ id: 'session-1', workspace: { path: '/work' } } as never)).rejects.toBe(
      missing
    )

    expect(requireExecutable).toHaveBeenCalledTimes(1)
    expect(ensureExecutable).not.toHaveBeenCalled()
    expect(ensure).not.toHaveBeenCalled()
    expect(refreshStatus).toHaveBeenCalledTimes(1)
    expect(workspace).not.toHaveBeenCalled()
  })

  it('agent-default admission waits for the in-flight download instead of failing the accepted delivery', async () => {
    const provisioning = Promise.withResolvers<string>()
    const requireExecutable = vi.fn(() => '/runtime/claude')
    const ensureExecutable = vi.fn(() => provisioning.promise)
    const refreshStatus = vi.fn()
    mockBinaryService({ requireExecutable, ensureExecutable, ensure: vi.fn(), refreshStatus })
    const { prepareClaudeCodeWorkspaceDirectory } = await import('../settingsBuilder')
    const workspace = vi.mocked(prepareClaudeCodeWorkspaceDirectory)
    workspace.mockResolvedValue(undefined)

    const driver = new ClaudeCodeRuntimeDriver()
    const validation = driver.validateSession({ id: 'session-1', workspace: { path: '/work' } } as never, {
      useAgentDefaultModel: true
    })
    let settled = false
    void validation.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )

    // Admission stays pending while provisioning is unresolved: removing the
    // `await` in `validateSession` would settle validation and prepare the
    // workspace before the download finishes.
    expect(ensureExecutable).toHaveBeenCalledTimes(1)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    expect(workspace).not.toHaveBeenCalled()

    provisioning.resolve('/runtime/claude')
    await expect(validation).resolves.toBeUndefined()
    expect(requireExecutable).not.toHaveBeenCalled()
    expect(refreshStatus).not.toHaveBeenCalled()
    expect(workspace).toHaveBeenCalledTimes(1)
  })

  it('headless delivery with session model waits for the in-flight download instead of failing', async () => {
    // Accepted cross-session deliveries resume with headless: true but
    // useAgentDefaultModel: false (durable deliveries retain the target session's
    // model). Provisioning must still be awaited — otherwise the accepted
    // delivery permanently fails even if installation later succeeds.
    const provisioning = Promise.withResolvers<string>()
    const requireExecutable = vi.fn(() => '/runtime/claude')
    const ensureExecutable = vi.fn(() => provisioning.promise)
    const refreshStatus = vi.fn()
    mockBinaryService({ requireExecutable, ensureExecutable, ensure: vi.fn(), refreshStatus })
    const { prepareClaudeCodeWorkspaceDirectory } = await import('../settingsBuilder')
    const workspace = vi.mocked(prepareClaudeCodeWorkspaceDirectory)
    workspace.mockResolvedValue(undefined)

    const driver = new ClaudeCodeRuntimeDriver()
    const validation = driver.validateSession({ id: 'session-1', workspace: { path: '/work' } } as never, {
      headless: true,
      useAgentDefaultModel: false
    })
    let settled = false
    void validation.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )

    expect(ensureExecutable).toHaveBeenCalledTimes(1)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    expect(workspace).not.toHaveBeenCalled()

    provisioning.resolve('/runtime/claude')
    await expect(validation).resolves.toBeUndefined()
    expect(requireExecutable).not.toHaveBeenCalled()
    expect(refreshStatus).not.toHaveBeenCalled()
    expect(workspace).toHaveBeenCalledTimes(1)
  })

  it('rebuilds the structured spawn error when the SDK owner rejects a cold start with recorded spawn diagnostics', async () => {
    const diagnostics = createClaudeCodeProcessDiagnostics('cold-start-ref')
    diagnostics.executable = '/runtime/claude'
    recordClaudeCodeSpawnError(diagnostics, Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))

    const handle = {
      thread: { id: 'thread-1', backendId: 'backend-1' },
      claude: {
        sessionId: 'native-1',
        state: () => ({ active: false }),
        observe: vi.fn(async () => ({
          status: 'confirmed',
          value: { drain: async () => {}, stop: async () => {} }
        })),
        start: vi.fn(() => ({
          status: 'rejected',
          error: {
            operation: 'start',
            code: 'native-start-failed',
            message: 'Claude Code start: native-start-failed'
          }
        }))
      }
    }
    vi.mocked(createClaudeCodeRuntime).mockReturnValue({
      create: async () => ({ status: 'confirmed', value: handle }),
      open: async () => ({ status: 'confirmed', value: handle }),
      lookupInput: vi.fn(),
      settled: async () => {},
      shutdown: async () => ({ status: 'confirmed', value: undefined })
    } as never)
    const children = vi.spyOn(agentSessionContextService, 'children').mockReturnValue([])

    try {
      const connection = new ColdStartConnection()
      connection.setProcessDiagnostics(diagnostics)
      const started = connection.startCold(
        { cwd: '/work', env: { CLAUDE_CONFIG_DIR: '/config' } } as never,
        {
          id: 'context-1',
          runtimeKind: 'claude-code',
          durableStoreId: null,
          localProviderId: null,
          runtimeMeta: { configDir: '/config' }
        } as never
      )

      const error: unknown = await started.catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(Error)
      const { serializeError } = await import('../../../utils/serializeError')
      expect(serializeError(error as Error)).toMatchObject({
        name: 'ClaudeCodeProcessExitError',
        i18nKey: 'claude_code_spawn_failed',
        detailI18nKey: 'claude_code_spawn_failed_detail',
        diagnosticReference: 'cold-start-ref'
      })
    } finally {
      children.mockRestore()
    }
  })
})
