import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

import { ClaudeCodeRuntimeUnavailableError } from '../ClaudeCodeBinaryService'
import { ClaudeCodeRuntimeDriver } from '../ClaudeCodeRuntimeDriver'

vi.mock('@application', () => ({
  application: { get: vi.fn() }
}))

vi.mock('../settingsBuilder', () => ({
  prepareClaudeCodeWorkspaceDirectory: vi.fn()
}))

vi.mock('@main/i18n', () => ({
  t: (key: string) => key
}))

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

  it('agent-default admission joins the in-flight download instead of failing the accepted delivery', async () => {
    const requireExecutable = vi.fn(() => '/runtime/claude')
    const ensureExecutable = vi.fn(async () => '/runtime/claude')
    const refreshStatus = vi.fn()
    mockBinaryService({ requireExecutable, ensureExecutable, ensure: vi.fn(), refreshStatus })
    const { prepareClaudeCodeWorkspaceDirectory } = await import('../settingsBuilder')
    const workspace = vi.mocked(prepareClaudeCodeWorkspaceDirectory)
    workspace.mockResolvedValue(undefined)

    const driver = new ClaudeCodeRuntimeDriver()
    await expect(
      driver.validateSession({ id: 'session-1', workspace: { path: '/work' } } as never, {
        useAgentDefaultModel: true
      })
    ).resolves.toBeUndefined()

    expect(ensureExecutable).toHaveBeenCalledTimes(1)
    expect(requireExecutable).not.toHaveBeenCalled()
    expect(refreshStatus).not.toHaveBeenCalled()
    expect(workspace).toHaveBeenCalledTimes(1)
  })

  it('headless delivery with session model joins the in-flight download instead of failing', async () => {
    // Accepted cross-session deliveries resume with headless: true but
    // useAgentDefaultModel: false (durable deliveries retain the target session's
    // model). Provisioning must still be awaited — otherwise the accepted
    // delivery permanently fails even if installation later succeeds.
    const requireExecutable = vi.fn(() => '/runtime/claude')
    const ensureExecutable = vi.fn(async () => '/runtime/claude')
    const refreshStatus = vi.fn()
    mockBinaryService({ requireExecutable, ensureExecutable, ensure: vi.fn(), refreshStatus })
    const { prepareClaudeCodeWorkspaceDirectory } = await import('../settingsBuilder')
    const workspace = vi.mocked(prepareClaudeCodeWorkspaceDirectory)
    workspace.mockResolvedValue(undefined)

    const driver = new ClaudeCodeRuntimeDriver()
    await expect(
      driver.validateSession({ id: 'session-1', workspace: { path: '/work' } } as never, {
        headless: true,
        useAgentDefaultModel: false
      })
    ).resolves.toBeUndefined()

    expect(ensureExecutable).toHaveBeenCalledTimes(1)
    expect(requireExecutable).not.toHaveBeenCalled()
    expect(refreshStatus).not.toHaveBeenCalled()
    expect(workspace).toHaveBeenCalledTimes(1)
  })

  it('maps a recorded cold-spawn failure to the structured exit error with recovery copy', async () => {
    const { createClaudeCodeProcessDiagnostics, recordClaudeCodeSpawnError, createClaudeCodeProcessExitError } =
      await import('../processExitDiagnostics')
    const diagnostics = createClaudeCodeProcessDiagnostics('cold-start-ref')
    diagnostics.executable = '/runtime/claude'
    recordClaudeCodeSpawnError(diagnostics, Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))

    const { serializeError } = await import('../../../utils/serializeError')
    const serialized = serializeError(createClaudeCodeProcessExitError(new Error('native-start-failed'), diagnostics))

    expect(serialized).toMatchObject({
      name: 'ClaudeCodeProcessExitError',
      i18nKey: 'claude_code_spawn_failed',
      detailI18nKey: 'claude_code_spawn_failed_detail',
      diagnosticReference: 'cold-start-ref'
    })
  })
})
