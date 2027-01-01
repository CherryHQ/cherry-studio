import type * as ChildProcess from 'node:child_process'
import fs from 'node:fs'
import type * as Os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CommandResolverModule from '@main/utils/commandResolver'
import { CODE_CLI_TOOL_PRESETS } from '@shared/data/presets/codeCliTools'
import type { CodeCliRunInput } from '@shared/ipc/schemas/codeCli'
import type { BinaryRemoveRequest, BinaryRemoveResult } from '@shared/types/binary'
import { CodeCli, TerminalApp } from '@shared/types/codeCli'

const binaryManagerMock = vi.hoisted(() => ({
  installByName: vi.fn(() => Promise.resolve()),
  removeTool: vi.fn<(_request: BinaryRemoveRequest) => Promise<BinaryRemoveResult>>(),
  getToolSnapshots: vi.fn()
}))
const installerMock = vi.hoisted(() => ({
  installCli: vi.fn(),
  uninstallCli: vi.fn()
}))
const claudeBinaryMock = vi.hoisted(() => ({
  getInstalledExecutable: vi.fn<() => string | undefined>(),
  getStatus: vi.fn<() => { version?: string } | undefined>()
}))
const deepSeekHarnessMock = vi.hoisted(() => ({ writeConfigFiles: vi.fn() }))
const hermesDashboardMock = vi.hoisted(() => ({ writeConfigFiles: vi.fn() }))
const antigravityLaunchMock = vi.hoisted(() => vi.fn())
const findAllCommandsInEnvMock = vi.hoisted(() => vi.fn<(name: string) => Promise<string[]>>())
const skillServiceMock = vi.hoisted(() => ({
  syncBuiltinSkill: vi.fn<(folder: string, ...args: unknown[]) => Promise<boolean>>(() => Promise.resolve(false)),
  uninstallBuiltinSkill: vi.fn<(folder: string, ...args: unknown[]) => Promise<boolean>>(() => Promise.resolve(false))
}))

vi.mock('@main/ai/skills/SkillService', () => ({ skillService: skillServiceMock }))

vi.mock('electron', () => ({
  app: {
    getLocale: vi.fn(() => 'en-US'),
    getVersion: vi.fn(() => '2.0.9'),
    getAppPath: vi.fn(() => '/mock/app'),
    isPackaged: false
  }
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const services = {
    BinaryManager: binaryManagerMock,
    LocalAgentInstallService: installerMock,
    ClaudeCodeBinaryService: claudeBinaryMock,
    DeepSeekHarnessService: deepSeekHarnessMock,
    HermesDashboardService: hermesDashboardMock
  }
  const mock = mockApplicationFactory(services)
  mock.application.getPath.mockImplementation((_key, filename) =>
    filename ? path.join('/mock/binary-data', filename) : '/mock/binary-data'
  )
  return mock
})

vi.mock('@main/services/localRuntime', () => ({
  prepareAntigravityLaunch: antigravityLaunchMock
}))

const loggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
}))
const platformMock = vi.hoisted(() => ({
  isMac: true,
  isWin: false
}))
const shellEnvMock = vi.hoisted(() => ({
  getShellEnv: vi.fn(),
  getRawShellEnv: vi.fn()
}))
// Default null = no bundled MinGit, matching a build/host without the Windows bundle.
const bundledGitMock = vi.hoisted(() => ({
  getBundledGitPath: vi.fn(),
  getBundledGitDir: vi.fn()
}))
const childProcessMock = vi.hoisted(() => ({
  exec: vi.fn(),
  execFile: vi.fn(),
  execAsync: vi.fn().mockResolvedValue({ stdout: '' }),
  execFileAsync: vi.fn().mockResolvedValue({ stdout: '' })
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => loggerMock
  }
}))

vi.mock('@main/core/platform', () => ({
  get isMac() {
    return platformMock.isMac
  },
  get isWin() {
    return platformMock.isWin
  }
}))

vi.mock('@main/utils/processRunner', () => ({
  removeEnvProxy: vi.fn()
}))

vi.mock('@main/utils/shellEnv', () => ({
  getShellEnv: shellEnvMock.getShellEnv,
  getRawShellEnv: shellEnvMock.getRawShellEnv
}))

vi.mock('@main/utils/bundledGit', () => ({
  getBundledGitPath: bundledGitMock.getBundledGitPath,
  getBundledGitDir: bundledGitMock.getBundledGitDir
}))

vi.mock('@main/services/RegionService', () => ({
  regionService: { isInChina: vi.fn().mockResolvedValue(false) }
}))

vi.mock('@main/utils/commandResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof CommandResolverModule>()),
  findAllCommandsInEnv: findAllCommandsInEnvMock
}))

vi.mock('child_process', () => ({
  // run() awaits the child's spawn/error race before reporting success, so the
  // fake child must emit 'spawn' to its listener.
  spawn: vi.fn(() => ({
    once: (event: string, cb: () => void) => {
      if (event === 'spawn') cb()
    },
    on: () => {}
  })),
  exec: childProcessMock.exec,
  execFile: childProcessMock.execFile
}))

vi.mock('util', () => ({
  promisify: vi.fn((fn) =>
    fn === childProcessMock.execFile ? childProcessMock.execFileAsync : childProcessMock.execAsync
  )
}))

vi.mock('semver', () => ({
  default: { coerce: vi.fn(), gte: vi.fn().mockReturnValue(false) }
}))

vi.mock('node:fs', () => ({
  default: {
    promises: { access: vi.fn().mockResolvedValue(undefined) },
    existsSync: vi.fn().mockReturnValue(false),
    statSync: vi.fn(),
    readFileSync: vi.fn().mockReturnValue(''),
    writeFileSync: vi.fn(),
    unlinkSync: vi.fn(),
    mkdirSync: vi.fn(),
    chmodSync: vi.fn()
  },
  existsSync: vi.fn().mockReturnValue(false),
  readFileSync: vi.fn().mockReturnValue(''),
  writeFileSync: vi.fn(),
  unlinkSync: vi.fn(),
  mkdirSync: vi.fn(),
  chmodSync: vi.fn()
}))

async function loadModules() {
  const { BaseService } = await import('@main/core/lifecycle')
  const { CodeCliService } = await import('../CodeCliService')
  const codeCliService = new CodeCliService()
  return { BaseService, CodeCliService, codeCliService }
}

describe('CodeCliService', () => {
  // Each resetModules reload re-registers launchScript's exit handler; track
  // the count so afterEach can drop only what this case added.
  let exitListenerBaseline = 0

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    exitListenerBaseline = process.listeners('exit').length
    platformMock.isMac = true
    platformMock.isWin = false
    shellEnvMock.getShellEnv.mockResolvedValue({})
    shellEnvMock.getRawShellEnv.mockResolvedValue({ PATH: '/usr/local/bin:/usr/bin' })
    bundledGitMock.getBundledGitPath.mockReturnValue(null)
    bundledGitMock.getBundledGitDir.mockReturnValue(null)
    binaryManagerMock.getToolSnapshots.mockImplementation(async (names: string[]) =>
      Object.fromEntries(
        names.map((name) => [
          name,
          {
            name,
            availability: { source: 'mise', path: `/mock/bin/${name}`, version: '1.0.0' }
          }
        ])
      )
    )
    installerMock.installCli.mockResolvedValue({ ok: true, reused: false, path: '/usr/local/bin/codex' })
    installerMock.uninstallCli.mockResolvedValue({ ok: true })
    claudeBinaryMock.getInstalledExecutable.mockReset()
    claudeBinaryMock.getStatus.mockReset()
    binaryManagerMock.removeTool.mockResolvedValue({ status: 'removed' })
    skillServiceMock.syncBuiltinSkill.mockReset().mockResolvedValue(false)
    skillServiceMock.uninstallBuiltinSkill.mockReset().mockResolvedValue(false)
    hermesDashboardMock.writeConfigFiles.mockResolvedValue(undefined)
    childProcessMock.execAsync.mockResolvedValue({ stdout: '' })
    childProcessMock.execFileAsync.mockResolvedValue({ stdout: '' })
    antigravityLaunchMock.mockResolvedValue({
      env: {
        GEMINI_API_KEY: 'antigravity-secret',
        GOOGLE_GEMINI_BASE_URL: 'https://gemini.example.test'
      },
      geminiDir: '/mock/antigravity data',
      model: 'gemini-2.5-pro'
    })
  })

  afterEach(() => {
    // Drop the exit handlers this case's fresh launchScript import registered.
    for (const handler of process.listeners('exit').slice(exitListenerBaseline)) {
      process.off('exit', handler)
    }
  })
  it('should have onInit that preloads terminals', async () => {
    const { codeCliService } = await loadModules()
    await expect(codeCliService._doInit()).resolves.toBeUndefined()
    expect(codeCliService.isReady).toBe(true)
  })

  it('reconciles available CLI skills only after every service is ready', async () => {
    const { codeCliService } = await loadModules()

    await codeCliService._doInit()
    expect(skillServiceMock.syncBuiltinSkill).not.toHaveBeenCalled()

    await codeCliService._doAllReady()
    expect(skillServiceMock.syncBuiltinSkill).toHaveBeenCalledTimes(
      CODE_CLI_TOOL_PRESETS.filter((preset) => preset.skillFolderName).length
    )
    expect(skillServiceMock.syncBuiltinSkill).toHaveBeenCalledWith(
      'code-mate-pi',
      path.join('/mock/binary-data', 'code-mate-pi'),
      '2.0.9',
      'code-cli:pi'
    )
  })

  it('should clean up timers on stop', async () => {
    const { codeCliService } = await loadModules()
    await codeCliService._doInit()
    await expect(codeCliService._doStop()).resolves.toBeUndefined()
    expect(codeCliService.isStopped).toBe(true)
  })

  it('should prevent double instantiation', async () => {
    const { CodeCliService } = await loadModules()
    // loadModules() already created one instance,
    // so creating another should throw
    expect(() => new CodeCliService()).toThrow(/already been instantiated/)
  })

  describe('CLI skill lifecycle', () => {
    it('retires old wrappers and never recreates them on reconciliation or CLI installation', async () => {
      const retired = new Set(['code-mate-claude-code', 'code-mate-codex', 'code-mate-opencode'])
      const installed = new Set(retired)
      skillServiceMock.syncBuiltinSkill.mockImplementation(async (folder: string) => {
        installed.add(folder)
        return true
      })
      skillServiceMock.uninstallBuiltinSkill.mockImplementation(async (folder: string) => installed.delete(folder))
      const { codeCliService } = await loadModules()
      const { reconcileCliSkills } = await import('@main/services/plugins/codeMateSkills')
      await reconcileCliSkills()
      await reconcileCliSkills()
      for (const name of ['claude', 'codex', 'opencode']) await codeCliService.installCli({ name })
      expect([...installed].filter((folder) => retired.has(folder))).toEqual([])
      expect(installed.has('code-mate-pi')).toBe(true)
    })

    it('does not install a skill when the CLI install fails', async () => {
      installerMock.installCli.mockResolvedValue({ ok: false, reason: 'failed', detail: 'install failed' })
      const { codeCliService } = await loadModules()

      await expect(codeCliService.installCli({ name: 'codex' })).rejects.toThrow('install failed')

      expect(skillServiceMock.syncBuiltinSkill).not.toHaveBeenCalled()
    })

    it('does not change the skill when binary removal is blocked', async () => {
      installerMock.uninstallCli.mockResolvedValue({ ok: false, reason: 'busy' })
      const { codeCliService } = await loadModules()

      await expect(codeCliService.removeCli({ name: 'codex' })).resolves.toEqual({
        status: 'cleanup_blocked',
        reason: 'cleanup_failed',
        message: 'busy'
      })

      expect(binaryManagerMock.removeTool).not.toHaveBeenCalled()
      expect(skillServiceMock.syncBuiltinSkill).not.toHaveBeenCalled()
      expect(skillServiceMock.uninstallBuiltinSkill).not.toHaveBeenCalled()
    })

    it('reports which CLI components were removed when uninstall is incomplete', async () => {
      installerMock.uninstallCli.mockResolvedValue({
        ok: false,
        reason: 'partial',
        removed: ['pi-acp'],
        remaining: ['pi']
      })
      const { codeCliService } = await loadModules()
      const result = await codeCliService.removeCli({ name: 'pi' })
      expect(result).toMatchObject({ status: 'cleanup_blocked', reason: 'cleanup_failed' })
      expect('message' in result && result.message).toContain('pi-acp')
      expect('message' in result && result.message).toMatch(/Not fully removed: pi/)
    })

    it('removes the owned skill when no CLI remains after removal', async () => {
      binaryManagerMock.getToolSnapshots.mockResolvedValue({
        pi: { name: 'pi', availability: { source: 'none' }, application: { status: 'absent' } }
      })
      const { codeCliService } = await loadModules()

      await expect(codeCliService.removeCli({ name: 'pi' })).resolves.toEqual({ status: 'removed' })

      expect(skillServiceMock.uninstallBuiltinSkill).toHaveBeenCalledWith('code-mate-pi', 'code-cli:pi')
    })

    it('keeps the skill when a system CLI remains after managed removal', async () => {
      binaryManagerMock.getToolSnapshots.mockResolvedValue({
        pi: { name: 'pi', availability: { source: 'system', path: '/usr/local/bin/pi' } }
      })
      const { codeCliService } = await loadModules()

      await codeCliService.removeCli({ name: 'pi' })

      expect(skillServiceMock.syncBuiltinSkill).toHaveBeenCalled()
      expect(skillServiceMock.uninstallBuiltinSkill).not.toHaveBeenCalled()
    })

    it('preserves the skill when CLI state is unknown', async () => {
      binaryManagerMock.getToolSnapshots.mockResolvedValue({
        pi: {
          name: 'pi',
          availability: { source: 'none' },
          application: { status: 'unknown', reason: 'backend_unavailable' }
        }
      })
      const { codeCliService } = await loadModules()

      await codeCliService._doInit()
      await codeCliService._doAllReady()

      expect(skillServiceMock.syncBuiltinSkill).not.toHaveBeenCalled()
      expect(skillServiceMock.uninstallBuiltinSkill).not.toHaveBeenCalledWith('code-mate-pi', 'code-cli:pi')
    })
  })

  describe('getAvailableTerminalsForPlatform (macOS)', () => {
    const terminal = expect.objectContaining({ id: TerminalApp.SYSTEM_DEFAULT })
    const ghostty = expect.objectContaining({ id: TerminalApp.GHOSTTY })

    const mockInstalledBundles = (...bundleIds: string[]) => {
      const installed = new Set(bundleIds)
      childProcessMock.execFileAsync.mockImplementation((_file: string, args: string[]) => {
        const bundleId = args.at(-1)
        return Promise.resolve({ stdout: bundleId && installed.has(bundleId) ? `/Applications/${bundleId}.app` : '' })
      })
    }

    it('uses LaunchServices instead of Spotlight to detect installed terminals', async () => {
      childProcessMock.execAsync.mockImplementation((command: string) =>
        Promise.resolve({ stdout: command.includes('com.apple.Terminal') ? '/System/Applications/Terminal.app' : '' })
      )
      mockInstalledBundles('com.mitchellh.ghostty')
      const { codeCliService } = await loadModules()

      await expect(codeCliService.getAvailableTerminalsForPlatform()).resolves.toEqual([terminal, ghostty])
      expect(childProcessMock.execAsync).not.toHaveBeenCalledWith(expect.stringContaining('mdfind'), expect.anything())
    })

    it('omits supported terminals that LaunchServices does not resolve', async () => {
      mockInstalledBundles()
      const { codeCliService } = await loadModules()

      await expect(codeCliService.getAvailableTerminalsForPlatform()).resolves.toEqual([terminal])
    })

    it('keeps the last complete cache when a later probe fails', async () => {
      vi.useFakeTimers()
      try {
        vi.setSystemTime(new Date('2026-07-14T00:00:00Z'))
        mockInstalledBundles('com.mitchellh.ghostty')
        const { codeCliService } = await loadModules()
        await expect(codeCliService.getAvailableTerminalsForPlatform()).resolves.toEqual([terminal, ghostty])

        vi.advanceTimersByTime(5 * 60 * 1000 + 1)
        childProcessMock.execFileAsync.mockRejectedValue(new Error('LaunchServices unavailable'))

        await expect(codeCliService.getAvailableTerminalsForPlatform()).resolves.toEqual([terminal, ghostty])
      } finally {
        vi.useRealTimers()
      }
    })

    it('retries after an incomplete uncached probe and recovers installed terminals', async () => {
      childProcessMock.execFileAsync.mockRejectedValue(new Error('LaunchServices unavailable'))
      const { codeCliService } = await loadModules()
      await expect(codeCliService.getAvailableTerminalsForPlatform()).resolves.toEqual([terminal])

      mockInstalledBundles('com.mitchellh.ghostty')

      await expect(codeCliService.getAvailableTerminalsForPlatform()).resolves.toEqual([terminal, ghostty])
    })
  })

  // macOS keeps the Claude Code login credential in the global Keychain; existence is probed via
  // `security find-generic-password` WITHOUT `-w` so we never read the secret or trip the ACL prompt.
  it('checkClaudeLogin returns true when the macOS keychain entry exists', async () => {
    const { codeCliService } = await loadModules()
    await expect(codeCliService.checkClaudeLogin()).resolves.toBe(true)
  })

  it('checkClaudeLogin returns false only when the keychain item is absent', async () => {
    const { codeCliService } = await loadModules()
    childProcessMock.execFileAsync.mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 44 }))
    await expect(codeCliService.checkClaudeLogin()).resolves.toBe(false)
  })

  // Linux/Windows: the credential lives in <CLAUDE_CONFIG_DIR>/.credentials.json. The probe must
  // resolve CLAUDE_CONFIG_DIR from the shell env (what the runtime uses), not raw process.env —
  // a GUI Electron process doesn't inherit rc-exported vars.
  it('checkClaudeLogin (non-mac) probes the shell CLAUDE_CONFIG_DIR', async () => {
    platformMock.isMac = false
    shellEnvMock.getShellEnv.mockResolvedValue({ CLAUDE_CONFIG_DIR: '/home/me/.claude' })
    const fs = (await import('node:fs')).default
    vi.mocked(fs.promises.access).mockResolvedValue(undefined)

    const { codeCliService } = await loadModules()

    const path = (await import('node:path')).default

    await expect(codeCliService.checkClaudeLogin()).resolves.toBe(true)
    expect(fs.promises.access).toHaveBeenCalledWith(path.join('/home/me/.claude', '.credentials.json'))
  })

  it('checkClaudeLogin distinguishes shell query failure from being signed out', async () => {
    platformMock.isMac = false
    shellEnvMock.getShellEnv.mockRejectedValue(new Error('broken rc file'))

    const { codeCliService } = await loadModules()

    await expect(codeCliService.checkClaudeLogin()).rejects.toThrow('broken rc file')
  })

  it('checkClaudeLogin distinguishes a locked keychain from a missing credential', async () => {
    const { codeCliService } = await loadModules()
    childProcessMock.execFileAsync.mockRejectedValueOnce(Object.assign(new Error('keychain locked'), { code: 36 }))
    await expect(codeCliService.checkClaudeLogin()).rejects.toThrow('keychain locked')
  })

  it('coalesces login queries without letting one canceled consumer abort another', async () => {
    const { codeCliService } = await loadModules()
    let finish!: () => void
    let probeSignal!: AbortSignal
    childProcessMock.execFileAsync.mockImplementation((_file, _args, options) => {
      probeSignal = options.signal
      return new Promise((resolve) => {
        finish = () => resolve({ stdout: '' })
      })
    })
    const controller = new AbortController()
    const first = codeCliService.checkClaudeLogin(controller.signal)
    const second = codeCliService.checkClaudeLogin()
    controller.abort()
    await expect(first).rejects.toThrow()
    expect(probeSignal.aborted).toBe(false)
    finish()
    await expect(second).resolves.toBe(true)
    expect(childProcessMock.execFileAsync).toHaveBeenCalledTimes(1)
  })

  it('aborts the owned login subprocess when its last consumer cancels', async () => {
    const { codeCliService } = await loadModules()
    let probeSignal!: AbortSignal
    childProcessMock.execFileAsync.mockImplementation((_file, _args, options) => {
      probeSignal = options.signal
      return new Promise((_resolve, reject) =>
        probeSignal.addEventListener('abort', () => reject(probeSignal.reason), { once: true })
      )
    })
    const controller = new AbortController()
    const pending = codeCliService.checkClaudeLogin(controller.signal)
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(probeSignal.aborted).toBe(true)
  })

  // OpenCode's model selection lives entirely in opencode.json (top-level `model` field
  // written by the config flow) — the launch command must NOT carry a `--model` flag.
  // Previously the flag was assembled from provider name + model id here, which could
  // drift from the provider key written into opencode.json (gateway mode) and made
  // OpenCode reject the model and fall back to its own last-used one.
  it('launches the downloaded Claude SDK CLI before trying to install Claude', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    vi.useFakeTimers()
    try {
      const { codeCliService } = await loadModules()
      const executable = '/mock/sdk install/claude'
      claudeBinaryMock.getInstalledExecutable.mockReturnValue(executable)
      vi.mocked(fs.existsSync).mockReturnValue(true)
      binaryManagerMock.getToolSnapshots.mockResolvedValue({ claude: { availability: { source: 'none' } } })

      await expect(
        codeCliService.run({
          mode: 'login-flow',
          cliTool: CodeCli.CLAUDE_CODE,
          directory: '/tmp/project'
        })
      ).resolves.toMatchObject({ success: true })
      expect(String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])).toContain(`'${executable}' /login`)
    } finally {
      vi.useRealTimers()
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })

  describe('run (OpenCode launch)', () => {
    const originalPlatform = process.platform

    beforeEach(async () => {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      const fs = (await import('node:fs')).default
      vi.mocked(fs.existsSync).mockReturnValue(true)
    })

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    })

    it('launches without --model and disables OpenCode auto-update via env', async () => {
      vi.useFakeTimers()
      try {
        const fs = (await import('node:fs')).default
        const { spawn } = await import('child_process')
        const { codeCliService } = await loadModules()

        const result = await codeCliService.run({
          mode: 'normal',
          cliTool: CodeCli.OPEN_CODE,
          model: 'deepseek:deepseek-chat',
          providerId: 'cherry-gateway',
          directory: '/tmp/project'
        })

        expect(result.success).toBe(true)
        const call = vi.mocked(spawn).mock.calls.at(-1)
        expect(call).toBeDefined()
        const script = String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])
        expect(script).not.toContain('--model')
        expect(script).toContain('OPENCODE_DISABLE_AUTOUPDATE=')
      } finally {
        vi.useRealTimers()
      }
    })

    it('preserves ambient mise settings for a system OpenCode while exporting its own env', async () => {
      binaryManagerMock.getToolSnapshots.mockResolvedValue({
        opencode: {
          name: 'opencode',
          availability: { source: 'system', path: '/home/me/.local/share/mise/shims/opencode' }
        }
      })
      vi.useFakeTimers()
      try {
        const fs = (await import('node:fs')).default
        const { spawn } = await import('child_process')
        const { codeCliService } = await loadModules()

        const result = await codeCliService.run({
          mode: 'normal',
          cliTool: CodeCli.OPEN_CODE,
          model: 'deepseek:deepseek-chat',
          providerId: 'cherry-gateway',
          directory: '/tmp/project'
        })

        expect(result.success).toBe(true)
        const call = vi.mocked(spawn).mock.calls.at(-1)
        expect(call).toBeDefined()
        const script = String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])
        expect(script).toContain('OPENCODE_DISABLE_AUTOUPDATE=')
        expect(script).not.toContain('_cherry_mise_key')
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('run (bundled Claude launch)', () => {
    const originalPlatform = process.platform

    beforeEach(async () => {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      const fs = (await import('node:fs')).default
      vi.mocked(fs.existsSync).mockReturnValue(true)
    })

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    })

    it('sets DISABLE_AUTOUPDATER=1 only when launching bundled Claude binary', async () => {
      vi.useFakeTimers()
      try {
        const fs = (await import('node:fs')).default
        const { codeCliService } = await loadModules()

        binaryManagerMock.getToolSnapshots.mockResolvedValueOnce({
          claude: { name: 'claude', availability: { source: 'none' } }
        })
        claudeBinaryMock.getInstalledExecutable.mockReturnValue('/mock/sdk/claude')
        claudeBinaryMock.getStatus.mockReturnValue({ version: '2.1.100' })

        const bundledResult = await codeCliService.run({
          mode: 'own-login',
          cliTool: CodeCli.CLAUDE_CODE,
          directory: '/tmp/project'
        })
        expect(bundledResult.success).toBe(true)
        const bundledScript = String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])
        expect(bundledScript).toContain("export DISABLE_AUTOUPDATER='1'")

        binaryManagerMock.getToolSnapshots.mockResolvedValueOnce({
          claude: { name: 'claude', availability: { source: 'system', path: '/usr/bin/claude' } }
        })
        const systemResult = await codeCliService.run({
          mode: 'own-login',
          cliTool: CodeCli.CLAUDE_CODE,
          directory: '/tmp/project'
        })
        expect(systemResult.success).toBe(true)
        const systemScript = String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])
        expect(systemScript).not.toContain('DISABLE_AUTOUPDATER')
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('run (Antigravity session configuration)', () => {
    const originalPlatform = process.platform

    beforeEach(async () => {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      const fs = (await import('node:fs')).default
      vi.mocked(fs.existsSync).mockReturnValue(true)
    })

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    })

    const launchScript = async (input: CodeCliRunInput) => {
      vi.useFakeTimers()
      try {
        const { codeCliService } = await loadModules()
        const result = await codeCliService.run(input)
        return { result, script: String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] ?? '') }
      } finally {
        vi.useRealTimers()
      }
    }

    it('quotes the isolated directory and model while injecting Cherry credentials for a normal launch', async () => {
      const { result, script } = await launchScript({
        mode: 'normal',
        cliTool: CodeCli.ANTIGRAVITY_CLI,
        providerId: 'gemini',
        model: 'gemini-2.5-pro',
        directory: '/tmp/project'
      })

      expect(result.success).toBe(true)
      expect(antigravityLaunchMock).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'gemini', model: 'gemini-2.5-pro' })
      )
      expect(script).toContain("'--gemini_dir=/mock/antigravity data'")
      expect(script).toContain("--model 'gemini-2.5-pro'")
      expect(script).toContain("GEMINI_API_KEY='antigravity-secret'")
    })

    it('leaves the user Google login and global Antigravity settings untouched in own-login mode', async () => {
      const { result, script } = await launchScript({
        mode: 'own-login',
        cliTool: CodeCli.ANTIGRAVITY_CLI,
        directory: '/tmp/project'
      })

      expect(result.success).toBe(true)
      expect(antigravityLaunchMock).not.toHaveBeenCalled()
      expect(script).not.toContain('--gemini_dir')
      expect(script).not.toContain('GEMINI_API_KEY')
      expect(script).not.toContain('--model')
    })

    it('rejects an unsafe resolved model before opening a terminal', async () => {
      antigravityLaunchMock.mockResolvedValueOnce({
        env: { GEMINI_API_KEY: 'antigravity-secret' },
        geminiDir: '/mock/antigravity',
        model: 'gemini; open /Applications/Calculator.app'
      })

      const { result, script } = await launchScript({
        mode: 'normal',
        cliTool: CodeCli.ANTIGRAVITY_CLI,
        providerId: 'gemini',
        model: 'gemini-2.5-pro',
        directory: '/tmp/project'
      })

      expect(result.success).toBe(false)
      if (result.success) throw new Error('Expected Antigravity launch to fail')
      expect(result.message).toContain('Unsupported model id')
      expect(script).toBe('')
    })

    it('redacts injected values from main-process logs', async () => {
      antigravityLaunchMock.mockResolvedValueOnce({
        env: {
          TEST_SHORT: '1',
          GEMINI_API_KEY: 'cs-sk-101-secret',
          GOOGLE_GEMINI_BASE_URL: 'https://gemini.example.test'
        },
        geminiDir: '/mock/antigravity data',
        model: 'gemini-2.5-pro'
      })
      const { result } = await launchScript({
        mode: 'normal',
        cliTool: CodeCli.ANTIGRAVITY_CLI,
        providerId: 'gemini',
        model: 'gemini-2.5-pro',
        directory: '/tmp/project'
      })

      expect(result.success).toBe(true)
      const logged = JSON.stringify([
        ...loggerMock.info.mock.calls,
        ...loggerMock.debug.mock.calls,
        ...loggerMock.warn.mock.calls,
        ...loggerMock.error.mock.calls
      ])
      expect(logged).not.toContain('cs-sk-')
      expect(logged).not.toContain('101-secret')
      expect(logged).not.toContain('https://gemini.example.test')
      expect(logged).toContain('GEMINI_API_KEY')
    })
  })

  // Reviewer A4: the launch directory is interpolated into a shell string (macOS: now the body of a
  // temp .sh script). It must be single-quoted so a path with spaces / $() / backticks can't inject.
  // Skipped on win32: `process.platform` is pinned to darwin below, but `node:path` still follows
  // the host, so the assembled command mixes `\` separators and `;` PATH delimiters into sh syntax.
  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture exercises POSIX shell quoting.
  describe.skipIf(process.platform === 'win32')('run (launch command shell-quotes the directory)', () => {
    const originalPlatform = process.platform

    beforeEach(async () => {
      // The command-assembly switch branches on the real `process.platform` (separately from the
      // `isMac`/`isWin` mock above, which only governs terminal *config* selection), so it must be
      // pinned to darwin here regardless of the OS actually running the test (e.g. Linux CI).
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      const fs = (await import('node:fs')).default
      vi.mocked(fs.existsSync).mockReturnValue(true)
    })

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    })

    it('hands long environments to macOS terminals through an owner-only script and keeps secrets out of the typed command', async () => {
      const { spawn } = await import('child_process')
      const { codeCliService } = await loadModules()
      const value = 'x'.repeat(8192)
      expect(
        await codeCliService.openTerminal({
          executable: '/usr/local/bin/agent',
          args: [],
          env: { PRIVATE_TOKEN: value },
          usesCherryExecutionEnv: false
        })
      ).toMatchObject({ success: true })
      const [file, body, options] = vi.mocked(fs.writeFileSync).mock.calls.at(-1)!
      expect(String(body)).toContain(value)
      expect(String(body)).toContain('/usr/local/bin/agent')
      expect(options).toMatchObject({ mode: 0o600 })
      const terminalCommand = String(vi.mocked(spawn).mock.calls.at(-1)?.[1])
      expect(terminalCommand.length).toBeLessThan(1024)
      expect(terminalCommand).not.toContain('PRIVATE_TOKEN')
      expect(terminalCommand).toContain(path.basename(String(file)))
    })

    it('uses the selected directory when opening a local agent terminal', async () => {
      const fs = (await import('node:fs')).default
      vi.mocked(fs.statSync).mockReturnValueOnce({ isDirectory: () => true } as never)
      const { codeCliService } = await loadModules()
      await expect(
        codeCliService.openTerminal({
          executable: '/usr/local/bin/agent',
          args: [],
          env: {},
          usesCherryExecutionEnv: false,
          directory: '/projects/中文 folder',
          terminal: TerminalApp.SYSTEM_DEFAULT
        })
      ).resolves.toMatchObject({ success: true })
      const script = String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])
      expect(script).toContain("cd '/projects/中文 folder'")
    })

    // oxlint-disable-next-line native-platform/explicit-tags -- The fixture exercises POSIX shell quoting.
    it.skipIf(process.platform === 'win32')(
      'passes terminal arguments verbatim without letting them run shell syntax',
      async () => {
        const fs = (await import('node:fs')).default
        const { codeCliService } = await loadModules()
        const args = ['--settings', '/tmp/a b/settings.json', '-c', "model='x'", '$(echo injected)', '`id`;|&']
        await expect(
          codeCliService.openTerminal({
            executable: '/usr/bin/printf',
            args: ['%s\\n', ...args],
            env: {},
            usesCherryExecutionEnv: false
          })
        ).resolves.toMatchObject({ success: true })
        const script = String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])
        const line = script.split('\n').find((entry) => entry.includes("'/usr/bin/printf'"))!
        const command = line.slice(line.indexOf("'/usr/bin/printf'"))
        const { execFileSync } = await vi.importActual<typeof ChildProcess>('node:child_process')
        expect(execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' })).toBe(`${args.join('\n')}\n`)
      }
    )

    it('refuses terminal arguments that would break the launch script', async () => {
      const { codeCliService } = await loadModules()
      await expect(
        codeCliService.openTerminal({
          executable: '/usr/local/bin/agent',
          args: ['--name', 'a\nrm -rf ~'],
          env: {},
          usesCherryExecutionEnv: false
        })
      ).rejects.toThrow('Unsupported terminal argument')
    })

    it.each(['BAD;rm -rf /', '1INVALID', 'A=B', 'BAD KEY'])('refuses invalid env variable key %s', async (badKey) => {
      const { codeCliService } = await loadModules()
      await expect(
        codeCliService.openTerminal({
          executable: '/usr/local/bin/agent',
          args: [],
          env: { [badKey]: 'value' },
          usesCherryExecutionEnv: false
        })
      ).rejects.toThrow('Unsupported terminal environment variable')
    })

    it('refuses a deleted working directory without opening a terminal', async () => {
      const fs = (await import('node:fs')).default
      vi.mocked(fs.statSync).mockReturnValueOnce(undefined)
      const { spawn } = await import('child_process')
      const { codeCliService } = await loadModules()
      await expect(
        codeCliService.openTerminal({
          executable: '/usr/local/bin/agent',
          args: [],
          env: {},
          usesCherryExecutionEnv: false,
          directory: '/missing/project'
        })
      ).resolves.toMatchObject({ success: false, message: expect.stringContaining('/missing/project') })
      expect(spawn).not.toHaveBeenCalled()
    })

    it.each<Record<string, string>>([{}, { NO_COLOR: '1' }])(
      'clears NO_COLOR immediately before launching a local terminal with env %j',
      async (env) => {
        const { codeCliService } = await loadModules()
        expect(
          await codeCliService.openTerminal({
            executable: '/usr/local/bin/agent',
            args: [],
            env,
            usesCherryExecutionEnv: false
          })
        ).toMatchObject({ success: true })
        const script = String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])
        expect(script).toContain('unset NO_COLOR && ')
        expect(script.indexOf('unset NO_COLOR')).toBeLessThan(script.indexOf('/usr/local/bin/agent'))
        if ('NO_COLOR' in env) expect(script.indexOf('export NO_COLOR=')).toBeLessThan(script.indexOf('unset NO_COLOR'))
      }
    )

    const darwinLaunch = async (input: CodeCliRunInput) => {
      const { spawn } = await import('child_process')
      const fs = (await import('node:fs')).default
      const { codeCliService } = await loadModules()
      const result = await codeCliService.run(input)
      const launchCall = vi.mocked(spawn).mock.calls.at(-1)
      const writeCall = vi.mocked(fs.writeFileSync).mock.calls.at(-1) as [string, string] | undefined
      return {
        result,
        launchArgs: (launchCall?.[1] ?? []).join(' '),
        scriptPath: String(writeCall?.[0] ?? ''),
        body: String(writeCall?.[1] ?? '')
      }
    }

    it('launches via a short sh command pointing at a 0600 temp script (#20338)', async () => {
      binaryManagerMock.getToolSnapshots.mockResolvedValue({
        claude: { name: 'claude', availability: { source: 'system', path: '/usr/local/bin/claude' } }
      })
      const fs = (await import('node:fs')).default
      const { result, launchArgs, scriptPath, body } = await darwinLaunch({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/tmp/project'
      })

      expect(result.success).toBe(true)
      expect(scriptPath).toMatch(/launch_claude-code_\d+_[0-9a-f]{8}\.sh$/)
      // The self-delete prologue runs before the caller's shebang (a comment under `sh`).
      expect(body).toMatch(/^rm -f -- "\$0"\n#!\/bin\/sh\n/)
      expect(vi.mocked(fs.chmodSync)).toHaveBeenCalledWith(scriptPath, 0o600)
      // The command typed into the terminal must stay far below the AppleEvent
      // text-injection truncation zone that swallowed the old 2KB inline command.
      const typed = launchArgs.match(/do script "([^"]+)/)?.[1] ?? ''
      expect(typed.startsWith("sh '\\''/mock/binary-data/launch_claude-code_")).toBe(true)
      expect(typed).toMatch(/\d+_[0-9a-f]{8}\.sh'\\''$/) // timestamped+random name, then the closing quote sequence
      expect(typed.length).toBeLessThan(200)
    })

    it('launches a system PATH binary without installing a managed copy', async () => {
      binaryManagerMock.getToolSnapshots.mockResolvedValue({
        claude: { name: 'claude', availability: { source: 'system', path: '/usr/local/bin/claude' } }
      })
      const { result, body } = await darwinLaunch({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/tmp/project'
      })

      expect(result.success).toBe(true)
      expect(installerMock.installCli).not.toHaveBeenCalled()
      expect(binaryManagerMock.getToolSnapshots).toHaveBeenCalledWith(['claude'])
      expect(body).toContain("'/usr/local/bin/claude'")
      expect(body).not.toContain('MISE_DATA_DIR')
    })

    it('single-quotes a system executable path containing shell metacharacters', async () => {
      binaryManagerMock.getToolSnapshots.mockResolvedValue({
        claude: {
          name: 'claude',
          availability: { source: 'system', path: '/tmp/$(touch pwned)/`whoami`/claude' }
        }
      })
      const { result, launchArgs, body } = await darwinLaunch({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/tmp/project'
      })

      expect(result.success).toBe(true)
      // posixQuote in the script body keeps the metacharacters inert data.
      expect(body).toContain("'/tmp/$(touch pwned)/`whoami`/claude'")
      expect(body).not.toContain('"/tmp/$(touch pwned)')
      // The Terminal.app adapter additionally rewrites those quotes for its osascript -e layer.
      expect(launchArgs).toContain('do script "sh')
    })

    it('lazily recovers a missing CLI by name only, writing no Preference', async () => {
      binaryManagerMock.getToolSnapshots
        .mockResolvedValueOnce({
          claude: { name: 'claude', availability: { source: 'none' } }
        })
        .mockResolvedValueOnce({
          claude: {
            name: 'claude',
            availability: { source: 'mise', path: '/mock/binary-data/shims/claude', version: '1.0.0' }
          }
        })
      const { result } = await darwinLaunch({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/tmp/project'
      })

      expect(result.success).toBe(true)
      // Name-only lazy install: main resolves the Code CLI's fixed recipe and
      // writes no Preference — the renderer/service never supplies a recipe.
      expect(installerMock.installCli).toHaveBeenCalledWith({ name: 'claude' })
    })

    it('launches a managed npm CLI with Cherry shims first and no ambient MISE settings', async () => {
      shellEnvMock.getRawShellEnv.mockResolvedValue({
        PATH: '/usr/local/$(touch /tmp/pwn):`whoami`:$HOME:/usr/bin',
        MISE_CONFIG_FILE: '/home/me/.config/mise/config.toml',
        PRIVATE_TOKEN: 'must-not-be-exported'
      })
      binaryManagerMock.getToolSnapshots.mockResolvedValue({
        claude: {
          name: 'claude',
          availability: { source: 'mise', path: '/mock/binary-data/shims/claude', version: '1.0.0' }
        }
      })
      const { result, launchArgs, body } = await darwinLaunch({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/tmp/project'
      })

      expect(result.success).toBe(true)
      expect(body).toContain(
        "PATH='/mock/binary-data/shims:/mock/binary-data:/usr/local/$(touch /tmp/pwn):`whoami`:$HOME:/usr/bin'"
      )
      expect(body).toContain("MISE_DATA_DIR='/mock/binary-data'")
      expect(body).toContain('for _cherry_mise_key in $(env | sed -n')
      expect(body).toContain('do unset')
      expect(body).toContain('$_cherry_mise_key')
      expect(body.indexOf('unset')).toBeLessThan(body.indexOf('export MISE_DATA_DIR'))
      expect(body).not.toContain('MISE_CONFIG_FILE')
      expect(body).not.toContain('PRIVATE_TOKEN')
      expect(body).not.toContain('must-not-be-exported')
      // The typed terminal command must not carry the env exports inline anymore.
      expect(launchArgs).not.toContain('MISE_DATA_DIR=')
      const launchEnv = vi.mocked((await import('child_process')).spawn).mock.calls.at(-1)![2]?.env as Record<
        string,
        string
      >
      expect(launchEnv.MISE_CONFIG_FILE).toBeUndefined()
      expect(launchEnv.MISE_DATA_DIR).toBe('/mock/binary-data')
      expect(launchEnv.PRIVATE_TOKEN).toBe('must-not-be-exported')
    })

    it('single-quotes a directory containing spaces and $() in the assembled command', async () => {
      // Fake timers swallow the terminal-availability probe's 5s race timeouts (nothing the launch
      // awaits depends on them — the mocked probe resolves via microtasks).
      vi.useFakeTimers()
      try {
        const { body } = await darwinLaunch({
          mode: 'login-flow',
          cliTool: CodeCli.CLAUDE_CODE,
          directory: '/tmp/$(reboot) proj'
        })

        // posixQuote wraps the directory in single quotes inside the temp script; $(reboot) sits
        // inside the quotes as inert data — never a substitution.
        expect(body).toContain("cd '/tmp/$(reboot) proj'")
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('run (bundled Claude launch)', () => {
    const originalPlatform = process.platform

    beforeEach(async () => {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      const fs = (await import('node:fs')).default
      vi.mocked(fs.existsSync).mockReturnValue(true)
    })

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    })

    it('sets DISABLE_AUTOUPDATER=1 only when launching bundled Claude binary', async () => {
      vi.useFakeTimers()
      try {
        const fs = (await import('node:fs')).default
        const { codeCliService } = await loadModules()

        binaryManagerMock.getToolSnapshots.mockResolvedValueOnce({
          claude: { name: 'claude', availability: { source: 'none' } }
        })
        claudeBinaryMock.getInstalledExecutable.mockReturnValue('/mock/sdk/claude')
        claudeBinaryMock.getStatus.mockReturnValue({ version: '2.1.100' })

        const bundledResult = await codeCliService.run({
          mode: 'own-login',
          cliTool: CodeCli.CLAUDE_CODE,
          directory: '/tmp/project'
        })
        expect(bundledResult.success).toBe(true)
        const bundledScript = String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])
        expect(bundledScript).toContain("export DISABLE_AUTOUPDATER='1'")

        binaryManagerMock.getToolSnapshots.mockResolvedValueOnce({
          claude: { name: 'claude', availability: { source: 'system', path: '/usr/bin/claude' } }
        })
        const systemResult = await codeCliService.run({
          mode: 'own-login',
          cliTool: CodeCli.CLAUDE_CODE,
          directory: '/tmp/project'
        })
        expect(systemResult.success).toBe(true)
        const systemScript = String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])
        expect(systemScript).not.toContain('DISABLE_AUTOUPDATER')
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('run (win32 launch assembles a temp .bat and hands it to the terminal)', () => {
    const originalPlatform = process.platform

    beforeEach(async () => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      platformMock.isMac = false
      platformMock.isWin = true
      const fs = (await import('node:fs')).default
      vi.mocked(fs.existsSync).mockReturnValue(true)
    })

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    })

    it('clears NO_COLOR inside the Windows launcher after injecting the environment', async () => {
      vi.useFakeTimers()
      try {
        const fs = (await import('node:fs')).default
        const { codeCliService } = await loadModules()
        expect(
          await codeCliService.openTerminal({
            executable: 'C:\\Tools\\agent.exe',
            args: [],
            env: { NO_COLOR: '1' },
            usesCherryExecutionEnv: false
          })
        ).toMatchObject({ success: true })
        const script = String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])
        expect(script).toContain('set "NO_COLOR=1" && set "NO_COLOR=" && "C:\\Tools\\agent.exe"')

        // Inside double-quoted set statements, &, |, ^, <, > stay literal while % is doubled; quotes use unquoted lines.
        expect(
          await codeCliService.openTerminal({
            executable: 'C:\\Tools\\agent.exe',
            args: [],
            env: { API_URL: 'https://example.invalid/?a=1&b=2^3|4%5', QUOTED: 'a" & whoami' },
            usesCherryExecutionEnv: false
          })
        ).toMatchObject({ success: true })
        const specialScript = String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])
        expect(specialScript).toContain('set "API_URL=https://example.invalid/?a=1&b=2^3|4%%5"')
        expect(specialScript).toContain('set QUOTED=a^" ^& whoami\r\n')
      } finally {
        vi.useRealTimers()
      }
    })

    it('quotes Windows terminal arguments so batch syntax and the C runtime keep them intact', async () => {
      vi.useFakeTimers()
      try {
        const fs = (await import('node:fs')).default
        const { codeCliService } = await loadModules()
        await codeCliService.openTerminal({
          executable: 'C:\\Tools\\agent.exe',
          args: ['--settings', 'C:\\Users\\a b\\settings.json', '-c', "model='x%y&z'", 'C:\\my dir\\'],
          env: {},
          usesCherryExecutionEnv: false
        })
        const script = String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])
        expect(script).toContain(
          `"C:\\Tools\\agent.exe" --settings "C:\\Users\\a b\\settings.json" -c "model='x%%y&z'" "C:\\my dir\\\\"`
        )
        await expect(
          codeCliService.openTerminal({
            executable: 'C:\\Tools\\agent.exe',
            args: ['a" & whoami'],
            env: {},
            usesCherryExecutionEnv: false
          })
        ).rejects.toThrow('Unsupported terminal argument')
      } finally {
        vi.useRealTimers()
      }
    })

    it('filters mixed-case ambient MISE variables from the Windows launch environment', async () => {
      shellEnvMock.getRawShellEnv.mockResolvedValue({
        Path: 'C:\\Windows\\System32',
        Mise_Global_Config_File: 'C:\\Users\\me\\mise.toml'
      })
      const { spawn } = await import('child_process')
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: 'C:\\Users\\me\\project'
      })

      expect(result.success).toBe(true)
      const launchEnv = vi.mocked(spawn).mock.calls.at(-1)?.[2]?.env as Record<string, string>
      expect(launchEnv.Mise_Global_Config_File).toBeUndefined()
      expect(launchEnv.MISE_DATA_DIR).toBe('/mock/binary-data')
    })

    it('writes a 0600 .bat with %-doubled paths and launches it via the default cmd /c', async () => {
      // Fake timers swallow the terminal-availability probe's 5s race timeouts
      // (the mocked probes resolve via microtasks).
      vi.useFakeTimers()
      try {
        const fs = (await import('node:fs')).default
        const { spawn } = await import('child_process')
        const { codeCliService } = await loadModules()

        binaryManagerMock.getToolSnapshots.mockResolvedValue({
          claude: {
            name: 'claude',
            availability: { source: 'mise', path: 'C:\\Tools\\100% cli\\claude.exe', version: '1.0.0' }
          }
        })

        const result = await codeCliService.run({
          mode: 'login-flow',
          cliTool: CodeCli.CLAUDE_CODE,
          directory: 'C:\\Users\\me\\100% proj&calc&rem demo'
        })

        expect(result.success).toBe(true)

        const writeCall = vi.mocked(fs.writeFileSync).mock.calls.at(-1)
        expect(writeCall).toBeDefined()
        const [batPath, batContent] = writeCall! as unknown as [string, string]
        expect(batPath).toMatch(/launch_claude-code_\d+_[0-9a-f]{8}\.bat$/)
        // CMD expands %…% even inside double quotes, so the bat writer must double them.
        expect(batContent).toContain('if not exist "C:\\Users\\me\\100%% proj&calc&rem demo" goto :dir_missing')
        expect(batContent).not.toMatch(/^echo .*&calc&/m)
        expect(batContent).toContain('pushd "C:\\Users\\me\\100%% proj&calc&rem demo"')
        // The executable path crosses the same boundary as the directory paths.
        expect(batContent).toContain('"C:\\Tools\\100%% cli\\claude.exe"')
        // The temp script can embed injected credentials via the env prefix; keep it owner-only.
        expect(vi.mocked(fs.chmodSync)).toHaveBeenCalledWith(batPath, 0o600)

        const launch = vi.mocked(spawn).mock.calls.at(-1)
        expect(launch).toBeDefined()
        expect(launch![0]).toBe('cmd')
        expect(launch![1]).toEqual(['/c', 'start', '""', 'cmd', '/c', batPath])
        expect(launch![2]).toMatchObject({ shell: false, detached: true })
      } finally {
        vi.useRealTimers()
      }
    })

    it('launches PowerShell through start with single-quoted bat path and shell: false', async () => {
      vi.useFakeTimers()
      try {
        const fs = (await import('node:fs')).default
        const { spawn } = await import('node:child_process')
        const { codeCliService } = await loadModules()

        vi.spyOn(codeCliService, 'getAvailableTerminals').mockResolvedValue([
          { id: TerminalApp.POWERSHELL, name: 'PowerShell' }
        ])

        const result = await codeCliService.openTerminal({
          executable: 'C:\\Tools\\claude.cmd',
          args: [],
          env: {},
          usesCherryExecutionEnv: false,
          terminal: TerminalApp.POWERSHELL
        })

        expect(result.success).toBe(true)
        const writeCall = vi.mocked(fs.writeFileSync).mock.calls.at(-1)
        const [batPath] = writeCall! as unknown as [string, string]
        const launch = vi.mocked(spawn).mock.calls.at(-1)
        expect(launch![0]).toBe('cmd')
        expect(launch![1]).toEqual([
          '/c',
          'start',
          '""',
          'powershell',
          '-NoExit',
          '-Command',
          `& '${batPath.replace(/'/g, "''")}'`
        ])
        expect(launch![2]).toMatchObject({ shell: false, detached: true })
      } finally {
        vi.useRealTimers()
      }
    })

    it('%-doubles the Antigravity isolated dir and carries a gateway model into the .bat verbatim', async () => {
      antigravityLaunchMock.mockResolvedValueOnce({
        env: { GEMINI_API_KEY: 'antigravity-secret' },
        geminiDir: 'C:\\Users\\me\\100% data\\Antigravity',
        model: 'gemini-api://618d8838/models/gemini-2.5-pro'
      })

      vi.useFakeTimers()
      try {
        const fs = (await import('node:fs')).default
        const { codeCliService } = await loadModules()

        const result = await codeCliService.run({
          mode: 'normal',
          cliTool: CodeCli.ANTIGRAVITY_CLI,
          providerId: 'cherry-api-gateway',
          model: 'gemini-2.5-pro',
          directory: 'C:\\Users\\me\\project'
        })

        expect(result.success).toBe(true)
        const [, batContent] = vi.mocked(fs.writeFileSync).mock.calls.at(-1)! as unknown as [string, string]
        // CMD expands %…% even inside double quotes, so the isolated dir must be %-doubled
        // or the CLI lands on a truncated --gemini_dir and rewrites the wrong settings.json.
        expect(batContent).toContain('"--gemini_dir=C:\\Users\\me\\100%% data\\Antigravity"')
        // The gateway address carries `://` and `/models/`; the route parses it back into
        // `providerId:apiModelId`, so quoting must not mangle or split it.
        expect(batContent).toContain('--model "gemini-api://618d8838/models/gemini-2.5-pro"')
      } finally {
        vi.useRealTimers()
      }
    })

    it('includes cherry.bin and appends the bundled MinGit dir to a managed launch PATH tail (#16402)', async () => {
      // Regression (PR #16402 review): the launch env must carry the bundled
      // git dir at the very tail so a terminal-launched CLI resolves a bare
      // `git` on a machine without system git, while any real git ahead wins.
      const gitDir = 'C:\\Cherry\\resources\\binaries\\win32-x64\\git\\cmd'
      bundledGitMock.getBundledGitDir.mockReturnValue(gitDir)
      shellEnvMock.getRawShellEnv.mockResolvedValue({ Path: 'C:\\Windows\\System32' })

      vi.useFakeTimers()
      try {
        const fs = (await import('node:fs')).default
        const { spawn } = await import('child_process')
        const { codeCliService } = await loadModules()

        const result = await codeCliService.run({
          mode: 'login-flow',
          cliTool: CodeCli.CLAUDE_CODE,
          directory: 'C:\\Users\\me\\proj'
        })

        expect(result.success).toBe(true)
        const spawnEnv = (vi.mocked(spawn).mock.calls.at(-1)![2] as { env: Record<string, string> }).env
        expect(spawnEnv.Path.split(';')).toContain('/mock/binary-data')
        expect(spawnEnv.Path.split(';').at(-1)).toBe(gitDir)
        expect(spawnEnv.Path).toContain('C:\\Windows\\System32')
        // The bat rewrites PATH inside the terminal, so the tail must be in the
        // env prefix too, not only in the spawn env.
        const batContent = vi.mocked(fs.writeFileSync).mock.calls.at(-1)![1] as string
        expect(batContent).toContain(gitDir)
      } finally {
        vi.useRealTimers()
      }
    })

    it('gives a system CLI only the git tail — no Cherry MISE_* redirection', async () => {
      const gitDir = 'C:\\Cherry\\resources\\binaries\\win32-x64\\git\\cmd'
      bundledGitMock.getBundledGitDir.mockReturnValue(gitDir)
      shellEnvMock.getRawShellEnv.mockResolvedValue({
        Path: 'C:\\Windows\\System32',
        MISE_DATA_DIR: 'C:\\Users\\me\\mise-data'
      })
      binaryManagerMock.getToolSnapshots.mockResolvedValue({
        claude: { name: 'claude', availability: { source: 'system', path: 'C:\\Tools\\claude.exe' } }
      })

      vi.useFakeTimers()
      try {
        const { spawn } = await import('child_process')
        const { codeCliService } = await loadModules()

        const result = await codeCliService.run({
          mode: 'login-flow',
          cliTool: CodeCli.CLAUDE_CODE,
          directory: 'C:\\Users\\me\\proj'
        })

        expect(result.success).toBe(true)
        const spawnEnv = (vi.mocked(spawn).mock.calls.at(-1)![2] as { env: Record<string, string> }).env
        expect(spawnEnv.Path.split(';').at(-1)).toBe(gitDir)
        // The user's own mise settings pass through untouched; Cherry's isolated
        // MISE_DATA_DIR must never redirect a system CLI's shims.
        expect(spawnEnv.MISE_DATA_DIR).toBe('C:\\Users\\me\\mise-data')
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('run (bundled Claude launch)', () => {
    const originalPlatform = process.platform

    beforeEach(async () => {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      const fs = (await import('node:fs')).default
      vi.mocked(fs.existsSync).mockReturnValue(true)
    })

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    })

    it('sets DISABLE_AUTOUPDATER=1 only when launching bundled Claude binary', async () => {
      vi.useFakeTimers()
      try {
        const fs = (await import('node:fs')).default
        const { codeCliService } = await loadModules()

        binaryManagerMock.getToolSnapshots.mockResolvedValueOnce({
          claude: { name: 'claude', availability: { source: 'none' } }
        })
        claudeBinaryMock.getInstalledExecutable.mockReturnValue('/mock/sdk/claude')
        claudeBinaryMock.getStatus.mockReturnValue({ version: '2.1.100' })

        const bundledResult = await codeCliService.run({
          mode: 'own-login',
          cliTool: CodeCli.CLAUDE_CODE,
          directory: '/tmp/project'
        })
        expect(bundledResult.success).toBe(true)
        const bundledScript = String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])
        expect(bundledScript).toContain("export DISABLE_AUTOUPDATER='1'")

        binaryManagerMock.getToolSnapshots.mockResolvedValueOnce({
          claude: { name: 'claude', availability: { source: 'system', path: '/usr/bin/claude' } }
        })
        const systemResult = await codeCliService.run({
          mode: 'own-login',
          cliTool: CodeCli.CLAUDE_CODE,
          directory: '/tmp/project'
        })
        expect(systemResult.success).toBe(true)
        const systemScript = String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1])
        expect(systemScript).not.toContain('DISABLE_AUTOUPDATER')
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('run (linux launch falls back to a detected terminal emulator)', () => {
    const originalPlatform = process.platform

    beforeEach(async () => {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
      findAllCommandsInEnvMock.mockResolvedValue([])
      platformMock.isMac = false
      platformMock.isWin = false
      const fs = (await import('node:fs')).default
      vi.mocked(fs.existsSync).mockReturnValue(true)
    })

    afterEach(async () => {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
      // Restore the module-level default spawn stub (the mock instance is shared across tests).
      const { spawn } = await import('child_process')
      vi.mocked(spawn).mockImplementation((() => ({
        once: (event: string, cb: () => void) => {
          if (event === 'spawn') cb()
        },
        on: () => {}
      })) as never)
    })

    /** Only `hits` are found on PATH; the launch spawn emits 'spawn'. */
    async function mockLinuxSpawn(hits: string[]) {
      findAllCommandsInEnvMock.mockImplementation(async (name) => (hits.includes(name) ? [`/usr/bin/${name}`] : []))
      const { spawn } = await import('child_process')
      return spawn
    }

    it('launches the first detected terminal (gnome-terminal)', async () => {
      const spawn = await mockLinuxSpawn(['gnome-terminal'])
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/home/me/proj'
      })

      expect(result.success).toBe(true)
      const launch = vi.mocked(spawn).mock.calls.at(-1)
      expect(launch).toBeDefined()
      expect(launch![0]).toBe('gnome-terminal')
      expect(launch![1]).toEqual([
        '--working-directory',
        '/home/me/proj',
        '--',
        'bash',
        '-c',
        expect.stringContaining('clear && ')
      ])
      expect(launch![2]).toMatchObject({ shell: false, detached: true })
    })

    it('uses xdg-terminal-exec to respect the configured default terminal', async () => {
      const spawn = await mockLinuxSpawn(['xdg-terminal-exec', 'gnome-terminal'])
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/home/me/my project'
      })

      expect(result.success).toBe(true)
      const launch = vi.mocked(spawn).mock.calls.at(-1)
      expect(launch?.[0]).toBe('xdg-terminal-exec')
      expect(launch?.[1]).toEqual([
        '--dir=/home/me/my project',
        '--',
        'bash',
        '-c',
        expect.stringContaining('clear && ')
      ])
    })

    it('prefers x-terminal-emulator over xterm', async () => {
      const spawn = await mockLinuxSpawn(['x-terminal-emulator', 'xterm'])
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/home/me/proj'
      })

      expect(result.success).toBe(true)
      const launch = vi.mocked(spawn).mock.calls.at(-1)
      expect(launch?.[0]).toBe('x-terminal-emulator')
      expect(launch?.[1]).toEqual(['-e', 'bash', '-c', expect.stringContaining("cd '/home/me/proj' && clear && ")])
    })

    it('reports a failed launch when the terminal process errors at spawn', async () => {
      const { spawn } = await import('child_process')
      vi.mocked(spawn).mockImplementation((() => {
        // The launch child fails asynchronously (ENOENT for the missing fallback
        // terminal); run() must lose the spawn/error race and report failure.
        return {
          once: (event: string, cb: (err?: Error) => void) => {
            if (event === 'error') cb(new Error('spawn xterm ENOENT'))
          },
          on: () => {}
        }
      }) as never)

      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/home/me/proj'
      })

      expect(result).toEqual({
        success: false,
        message: expect.stringContaining('Failed to launch terminal: spawn xterm ENOENT')
      })
    })

    it('defaults to xterm with a shell-quoted directory when no emulator is detected', async () => {
      const spawn = await mockLinuxSpawn([])
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/home/me/my proj'
      })

      expect(result.success).toBe(true)
      const launch = vi.mocked(spawn).mock.calls.at(-1)
      expect(launch).toBeDefined()
      expect(launch![0]).toBe('xterm')
      // posixQuote keeps the spaced directory a single shell token inside -e.
      expect((launch![1] as string[]).join(' ')).toContain("cd '/home/me/my proj' && clear")
    })

    // Regression: on Arch Linux + Hyprland (and other standalone setups) the
    // default terminals are kitty/foot and none of the DE wrappers or xterm is
    // installed. Detection must find them instead of falling through to the
    // missing `xterm` fallback (which failed with `spawn xterm ENOENT`).
    it('launches kitty when only kitty is installed (Arch + Hyprland)', async () => {
      const spawn = await mockLinuxSpawn(['kitty'])
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/home/me/proj'
      })

      expect(result.success).toBe(true)
      const launch = vi.mocked(spawn).mock.calls.at(-1)
      expect(launch?.[0]).toBe('kitty')
      expect(launch?.[1]).toEqual([
        '--working-directory',
        '/home/me/proj',
        'bash',
        '-c',
        expect.stringContaining('clear && ')
      ])
    })

    it('launches foot when only foot is installed (Arch + Hyprland)', async () => {
      const spawn = await mockLinuxSpawn(['foot'])
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/home/me/proj'
      })

      expect(result.success).toBe(true)
      const launch = vi.mocked(spawn).mock.calls.at(-1)
      expect(launch?.[0]).toBe('foot')
      expect(launch?.[1]).toEqual([
        '--working-directory',
        '/home/me/proj',
        'bash',
        '-c',
        expect.stringContaining('clear && ')
      ])
    })

    it('prefers a detected emulator over the xterm fallback when both exist', async () => {
      const spawn = await mockLinuxSpawn(['kitty', 'xterm'])
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/home/me/proj'
      })

      expect(result.success).toBe(true)
      const launch = vi.mocked(spawn).mock.calls.at(-1)
      // kitty must win over the last-resort xterm, not fall through to it.
      expect(launch?.[0]).toBe('kitty')
    })
  })

  describe('writeConfigFiles', () => {
    it.each(['••••••••', '\\u2022'.repeat(8), '\\U00002022'.repeat(8), '••••\\u2022\\u2022\\U00002022•'])(
      'rejects unresolved masks (%s)',
      async (value) => {
        const { codeCliService } = await loadModules()
        await expect(
          codeCliService.writeConfigFiles({
            cliTool: CodeCli.CLAUDE_CODE,
            files: [{ target: 'claude-settings', content: '{"env":{"ANTHROPIC_AUTH_TOKEN":"' + value + '"}}' }]
          })
        ).rejects.toThrow(/configuration has changed/)
      }
    )
    it('allows unrelated single bullet escapes in raw config content', async () => {
      const realFs = await vi.importActual<typeof fs>('node:fs')
      const realOs = await vi.importActual<typeof Os>('node:os')
      const dir = realFs.mkdtempSync(path.join(realOs.tmpdir(), 'code-cli-bullet-'))
      shellEnvMock.getRawShellEnv.mockResolvedValue({ CLAUDE_CONFIG_DIR: dir })
      try {
        const { codeCliService } = await loadModules()
        const content = '{"note":"item \\u2022 one"}'
        await expect(
          codeCliService.writeConfigFiles({
            cliTool: CodeCli.CLAUDE_CODE,
            files: [{ target: 'claude-settings', content }]
          })
        ).resolves.toBeUndefined()
        expect(realFs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).toBe(content)
      } finally {
        realFs.rmSync(dir, { recursive: true, force: true })
      }
    })
    it('restores untouched masked placeholders at matching paths on disk and rejects moved placeholders', async () => {
      const realFs = await vi.importActual<typeof fs>('node:fs')
      const realOs = await vi.importActual<typeof Os>('node:os')
      const dir = realFs.mkdtempSync(path.join(realOs.tmpdir(), 'code-cli-restore-'))
      shellEnvMock.getRawShellEnv.mockResolvedValue({ CLAUDE_CONFIG_DIR: dir })
      try {
        realFs.writeFileSync(
          path.join(dir, 'settings.json'),
          JSON.stringify({
            env: { ANTHROPIC_AUTH_TOKEN: 'sk-disk-real' },
            provider: { my_other: { options: { apiKey: 'sk-other-user-key' } } },
            model: 'old'
          })
        )
        const { codeCliService } = await loadModules()
        await expect(
          codeCliService.writeConfigFiles({
            cliTool: CodeCli.CLAUDE_CODE,
            files: [
              {
                target: 'claude-settings',
                content: JSON.stringify({
                  env: { ANTHROPIC_AUTH_TOKEN: '••••••••' },
                  provider: { my_other: { options: { apiKey: '••••••••' } } },
                  model: 'new'
                })
              }
            ]
          })
        ).resolves.toBeUndefined()
        expect(JSON.parse(realFs.readFileSync(path.join(dir, 'settings.json'), 'utf8'))).toEqual({
          env: { ANTHROPIC_AUTH_TOKEN: 'sk-disk-real' },
          provider: { my_other: { options: { apiKey: 'sk-other-user-key' } } },
          model: 'new'
        })
        await expect(
          codeCliService.writeConfigFiles({
            cliTool: CodeCli.CLAUDE_CODE,
            files: [
              {
                target: 'claude-settings',
                content: JSON.stringify({ env: { OTHER_KEY: '••••••••' }, model: 'new' })
              }
            ]
          })
        ).rejects.toThrow(/configuration has changed/)
      } finally {
        realFs.rmSync(dir, { recursive: true, force: true })
      }
    })
    it('restores YAML and TOML masked credentials by structured path rather than positional index', async () => {
      const realFs = await vi.importActual<typeof fs>('node:fs')
      const realOs = await vi.importActual<typeof Os>('node:os')
      const { application } = await import('@application')
      const dir = realFs.mkdtempSync(path.join(realOs.tmpdir(), 'code-cli-nonjson-restore-'))
      const origImpl = vi.mocked(application.getPath).getMockImplementation()
      vi.mocked(application.getPath).mockImplementation((_key, filename) => (filename ? path.join(dir, filename) : dir))
      try {
        realFs.mkdirSync(path.join(dir, '.minimax'), { recursive: true })
        realFs.writeFileSync(
          path.join(dir, '.minimax', 'config.yaml'),
          [
            '# keep comment',
            'custom_provider:',
            '  cherry-old:',
            '    options:',
            '      apiKey: sk-cherry-old',
            '  my-other:',
            '    options:',
            '      apiKey: sk-other-real',
            ''
          ].join('\n')
        )
        const { codeCliService } = await loadModules()
        await codeCliService.writeConfigFiles({
          cliTool: CodeCli.MINIMAX_CODE,
          files: [
            {
              target: 'minimax-config',
              content: [
                '# keep comment',
                'custom_provider:',
                '  my-other:',
                '    options:',
                '      apiKey: "••••••••"',
                '  cherry-new:',
                '    options:',
                '      apiKey: sk-cherry-new',
                ''
              ].join('\n')
            }
          ]
        })
        const writtenYaml = realFs.readFileSync(path.join(dir, '.minimax', 'config.yaml'), 'utf8')
        expect(writtenYaml).toContain('# keep comment')
        expect(writtenYaml).toContain('sk-other-real')
        expect(writtenYaml).toContain('sk-cherry-new')
        expect(writtenYaml).not.toContain('sk-cherry-old')
        expect(writtenYaml).not.toContain('••••••••')

        await expect(
          codeCliService.writeConfigFiles({
            cliTool: CodeCli.MINIMAX_CODE,
            files: [
              {
                target: 'minimax-config',
                content: 'custom_provider:\n  injected:\n    options:\n      apiKey: "••••••••"\n'
              }
            ]
          })
        ).rejects.toThrow(/configuration has changed/)

        realFs.mkdirSync(path.join(dir, '.kimi-code'), { recursive: true })
        realFs.writeFileSync(
          path.join(dir, '.kimi-code', 'config.toml'),
          '[providers.cherry-old]\napi_key = "sk-toml-old"\n\n[providers.my-other]\napi_key = "sk-toml-other"\n'
        )
        await codeCliService.writeConfigFiles({
          cliTool: CodeCli.KIMI_CODE,
          files: [
            {
              target: 'kimi-config',
              content: '[providers.my-other]\napi_key = "••••••••"\n\n[providers.cherry-new]\napi_key = "sk-toml-new"\n'
            }
          ]
        })
        const writtenToml = realFs.readFileSync(path.join(dir, '.kimi-code', 'config.toml'), 'utf8')
        expect(writtenToml).toContain('api_key = "sk-toml-other"')
        expect(writtenToml).toContain('api_key = "sk-toml-new"')
        expect(writtenToml).not.toContain('sk-toml-old')
      } finally {
        if (origImpl) vi.mocked(application.getPath).mockImplementation(origImpl)
        realFs.rmSync(dir, { recursive: true, force: true })
      }
    })
    it('restores Factory custom model keys only for unique unchanged targets', async ({ onTestFinished }) => {
      const realFs = await vi.importActual<typeof fs>('node:fs')
      const realOs = await vi.importActual<typeof Os>('node:os')
      const { application } = await import('@application')
      const dir = realFs.mkdtempSync(path.join(realOs.tmpdir(), 'code-cli-factory-'))
      const original = vi.mocked(application.getPath).getMockImplementation()
      onTestFinished(() => {
        if (original) vi.mocked(application.getPath).mockImplementation(original)
        realFs.rmSync(dir, { recursive: true, force: true })
      })
      vi.mocked(application.getPath).mockImplementation((_key, filename) => (filename ? path.join(dir, filename) : dir))
      const { codeCliService } = await loadModules()
      const { codeCliRequestSchemas } = await import('@shared/ipc/schemas/codeCli')
      const file = path.join(dir, '.factory', 'settings.json')
      realFs.mkdirSync(path.dirname(file))
      const first = { model: 'shared', baseUrl: 'https://a.invalid/v1', provider: 'openai', apiKey: 'fixture-a' }
      const second = { ...first, baseUrl: 'https://b.invalid/v1', apiKey: 'fixture-b' }
      const third = { ...first, provider: 'anthropic', apiKey: 'fixture-c' }
      const config = (customModels: unknown[]) => JSON.stringify({ customModels })
      const write = (content: string) =>
        codeCliService.writeConfigFiles({ cliTool: 'factory-droid', files: [{ target: 'factory-settings', content }] })
      const read = () => realFs.readFileSync(file, 'utf8')
      const disk = config([first, second, third])
      realFs.writeFileSync(file, disk)
      const { files } = await codeCliService.readConfig(
        codeCliRequestSchemas['code_cli.read_config'].input.parse({
          targets: ['factory-settings'],
          preview: { cliTool: 'factory-droid', providerId: 'fixture' }
        })
      )
      const [a, b, c] = JSON.parse(files[0].content!).customModels
      expect([a.apiKey, b.apiKey, c.apiKey]).toEqual(['••••••••', '••••••••', '••••••••'])
      await write(config([c, b, a]))
      expect(read()).toBe(config([third, second, first]))

      const named = [
        { ...first, displayName: 'Alpha' },
        { ...second, displayName: 'Beta' }
      ]
      realFs.writeFileSync(file, config(named))
      await write(config([{ ...b, displayName: 'Alpha' }]))
      expect(read()).toBe(config([{ ...second, displayName: 'Alpha' }]))

      for (const draft of [
        [{ ...a, baseUrl: 'https://other.invalid' }],
        [{ ...a, provider: 'different' }],
        [{ ...a, model: 'other' }],
        [a, { ...a, displayName: 'copy' }],
        [{ ...a, baseUrl: undefined }],
        [{ ...a, provider: undefined }]
      ]) {
        realFs.writeFileSync(file, config([first]))
        await expect(write(config(draft))).rejects.toThrow(/configuration has changed/)
        expect(read()).toBe(config([first]))
      }
      const duplicateTarget = config([a]).replace('"baseUrl":', '"baseUrl":"https://other.invalid","baseUrl":')
      await expect(write(duplicateTarget)).rejects.toThrow(/configuration has changed/)
      expect(read()).toBe(config([first]))
      const swapped = config([
        { ...a, id: 'two' },
        { ...b, id: 'one' }
      ])
      const identified = config([
        { ...first, id: 'one' },
        { ...second, id: 'two' }
      ])
      realFs.writeFileSync(file, identified)
      await expect(write(swapped)).rejects.toThrow(/configuration has changed/)
      expect(read()).toBe(identified)
      for (const ambiguous of [
        config([first, { ...first, id: '', apiKey: 'fixture-other' }]),
        config([first, { ...first, displayName: 'other', apiKey: 'fixture-other' }]),
        config([first, second]).replace(
          '"https://b.invalid/v1"',
          '"https://b.invalid/v1","baseUrl":"https://a.invalid/v1"'
        )
      ]) {
        realFs.writeFileSync(file, ambiguous)
        await expect(write(config([a]))).rejects.toThrow(/configuration has changed/)
        expect(read()).toBe(ambiguous)
      }
      const replacement = { ...a, baseUrl: 'https://new.invalid', apiKey: 'fixture-new' }
      await write(config([replacement]))
      expect(read()).toBe(config([replacement]))
    })

    it.each([CodeCli.HERMES, CodeCli.DEEPSEEK_HARNESS])(
      'enforces the %s service write guard before touching files',
      async (tool) => {
        const { codeCliService } = await loadModules()
        const guard = tool === CodeCli.HERMES ? hermesDashboardMock : deepSeekHarnessMock
        guard.writeConfigFiles.mockRejectedValueOnce(new Error('Stop service before editing configuration'))
        await expect(
          codeCliService.writeConfigFiles({
            cliTool: tool,
            files: [{ target: tool === CodeCli.HERMES ? 'hermes-config' : 'dsh-settings', content: 'custom: true\n' }]
          })
        ).rejects.toThrow('Stop service before editing configuration')
      }
    )
  })

  describe('run (provider/model validation is owned solely by the service)', () => {
    beforeEach(async () => {
      // Keep the directory guard failing so a launch that passes validation returns immediately
      // (asserting the exemption) instead of proceeding into the slow spawn path.
      const fs = (await import('node:fs')).default
      vi.mocked(fs.existsSync).mockReturnValue(false)
    })

    it('rejects a normal CLI launch when the provider id is empty', async () => {
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'normal',
        cliTool: CodeCli.CLAUDE_CODE,
        model: 'gpt-4',
        providerId: '',
        directory: '/tmp/project'
      })

      expect(result).toEqual({ success: false, message: 'Provider ID is required for claude-code' })
    })

    it('routes DeepSeek Harness launches through its managed IPC instead of a terminal', async () => {
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'normal',
        cliTool: CodeCli.DEEPSEEK_HARNESS,
        model: 'claude-sonnet',
        providerId: 'anthropic',
        directory: '/tmp/project'
      })

      expect(result).toEqual({
        success: false,
        message: 'DeepSeek Harness is managed through deepseek_harness.* IPC, not code_cli.run'
      })
    })

    it('routes Hermes Agent launches through its managed IPC instead of a terminal', async () => {
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'normal',
        cliTool: CodeCli.HERMES,
        model: 'hermes-3',
        providerId: 'deepseek',
        directory: '/tmp/project'
      })

      expect(result).toEqual({
        success: false,
        message: 'Hermes Agent is managed through hermes_dashboard.* IPC, not code_cli.run'
      })
      expect(binaryManagerMock.getToolSnapshots).not.toHaveBeenCalled()
    })

    it('rejects a normal CLI launch when the model is empty', async () => {
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'normal',
        cliTool: CodeCli.CLAUDE_CODE,
        model: '',
        providerId: 'openai',
        directory: '/tmp/project'
      })

      expect(result).toEqual({ success: false, message: 'Model is required for claude-code' })
    })

    it('requires a provider for a normal Pi launch', async () => {
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'normal',
        cliTool: CodeCli.PI,
        model: 'gpt-5',
        providerId: '',
        directory: '/tmp/project'
      })

      expect(result).toEqual({ success: false, message: 'Provider ID is required for pi' })
    })

    it('exempts the Claude login flow from the provider/model requirement', async () => {
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'login-flow',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/tmp/project'
      })

      // Validation is skipped for the login flow, so control flows past the provider/model guards to
      // the next check (the directory guard, forced to fail here) — not rejected on provider/model.
      expect(result).toEqual({ success: false, message: expect.stringContaining('Directory does not exist') })
    })

    it('exempts providerless CLIs (Qoder) from the provider/model requirement', async () => {
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'own-login',
        cliTool: CodeCli.QODER_CLI,
        directory: '/tmp/project'
      })

      // Providerless CLIs skip the provider/model guards, so control reaches the directory guard.
      expect(result).toEqual({ success: false, message: expect.stringContaining('Directory does not exist') })
    })

    it('exempts an own-login run of a login-capable tool from the provider/model requirement', async () => {
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'own-login',
        cliTool: CodeCli.CLAUDE_CODE,
        directory: '/tmp/project'
      })

      // The own-login mode skips the provider/model guards for login-capable tools, so control
      // reaches the directory guard.
      expect(result).toEqual({ success: false, message: expect.stringContaining('Directory does not exist') })
    })

    it('still requires a provider for a non-login-capable tool even in own-login mode', async () => {
      const { codeCliService } = await loadModules()

      const result = await codeCliService.run({
        mode: 'own-login',
        cliTool: CodeCli.OPEN_CODE,
        directory: '/tmp/project'
      })

      expect(result).toEqual({ success: false, message: 'Provider ID is required for opencode' })
    })
  })
})
