import { execFile, spawn } from 'child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'util'

import { applyEdits, type Node as JsonNode, type ParseError, parseTree, visit } from 'jsonc-parser'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import { isMap, isScalar, isSeq, parseDocument as parseYamlDocument } from 'yaml'

import { application } from '@application'
import { antigravityTerminalArgs } from '@cherrystudio/agent-runtime-antigravity-acp/terminal'
import { providerService } from '@data/services/ProviderService'
import { loggerService } from '@logger'
import { getClaudeSdkFallback } from '@main/ai/runtime/cli/installedCli'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { isMac, isWin } from '@main/core/platform'
import { t } from '@main/i18n'
import { prepareAntigravityLaunch } from '@main/services/localRuntime'
import { installCliSkill, reconcileCliSkill, reconcileCliSkills } from '@main/services/plugins/codeMateSkills'
import { appendBundledGitPathTail, mergeBinaryExecutionEnv } from '@main/utils/binaryEnv'
import { findAllCommandsInEnv } from '@main/utils/commandResolver'
import { removeEnvProxy } from '@main/utils/processRunner'
import { getRawShellEnv, getShellEnv } from '@main/utils/shellEnv'
import {
  CLI_CONFIG_FILE_SPECS,
  cliFallbackToken,
  createCliConfigDraftFiles,
  getAdapter,
  type CliConfigTarget
} from '@shared/cliConfig'
import {
  CODE_CLI_TOOL_PRESET_BY_EXECUTABLE,
  CODE_CLI_TOOL_PRESET_MAP,
  type CodeCliToolPreset
} from '@shared/data/presets/codeCliTools'
import type { CodeCliRunInput } from '@shared/ipc/schemas/codeCli'
import type { InputFor } from '@shared/ipc/types'
import type { BinaryInstallByNameRequest, BinaryRemoveRequest, BinaryRemoveResult } from '@shared/types/binary'
import {
  CodeCli,
  isApiGatewayProviderId,
  LOGIN_CAPABLE_CLI_TOOLS,
  TerminalApp,
  type TerminalConfig,
  type TerminalConfigWithCommand
} from '@shared/types/codeCli'
import type { OperationResult } from '@shared/types/codeTools'
import { REDACTED } from '@shared/utils/redaction'
import { MASKED_VAULT_SECRET } from '@shared/utils/vault'

import { type CliConfigReadFile, readCliConfigFiles, writeCliConfigFiles } from './configWriter'
import { writeLaunchScript } from './launchScript'
import { isShellSafeModelId, posixQuote } from './shellQuote'
import {
  MACOS_TERMINALS,
  MACOS_TERMINALS_WITH_COMMANDS,
  WINDOWS_TERMINALS,
  WINDOWS_TERMINALS_WITH_COMMANDS
} from './terminals'

const execAsync = promisify(require('child_process').exec)
const execFileAsync = promisify(execFile)
const logger = loggerService.withContext('CodeCliService')

const MACOS_APPLICATION_LOOKUP_SCRIPT = [
  'ObjC.import("AppKit")',
  'function run(argv) {',
  '  const url = $.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier(argv[0])',
  '  return url ? ObjC.unwrap(url.path) : ""',
  '}'
].join('\n')

@Injectable('CodeCliService')
@ServicePhase(Phase.Background)
@DependsOn(['BinaryManager', 'LocalAgentInstallService'])
export class CodeCliService extends BaseService {
  private terminalsCache: {
    terminals: TerminalConfig[]
    timestamp: number
  } | null = null
  private readonly TERMINALS_CACHE_DURATION = 1000 * 60 * 5 // 5 minutes cache for terminals
  private loginQuery: { controller: AbortController; promise: Promise<boolean>; users: number } | null = null

  protected async onInit(): Promise<void> {
    if (isMac || isWin) {
      void this.preloadTerminals()
    }
  }

  protected override async onAllReady(): Promise<void> {
    await reconcileCliSkills().catch((error) => {
      logger.error('Failed to reconcile Code CLI skills', error as Error)
    })
  }

  async installCli(request: BinaryInstallByNameRequest): Promise<void> {
    const preset = this.requirePreset(request.name)
    const result = await application.get('LocalAgentInstallService').installCli(request)
    if (!result.ok) throw new Error(result.detail ?? `${result.reason}${result.manager ? `: ${result.manager}` : ''}`)
    const snapshot = (await application.get('BinaryManager').getToolSnapshots([preset.executable]))[preset.executable]
    if (!snapshot || snapshot.availability.source === 'none') {
      throw new Error(`${preset.executable} is unavailable after installation`)
    }
    await installCliSkill(preset)
  }

  async removeCli(request: BinaryRemoveRequest): Promise<BinaryRemoveResult> {
    const preset = this.requirePreset(request.name)
    const manager = application.get('BinaryManager')
    const available = (await manager.getToolSnapshots([preset.executable]))[preset.executable]?.availability
    if (available?.source === 'system' || available?.source === 'mise') {
      const removed = await application.get('LocalAgentInstallService').uninstallCli(preset.executable, available.path)
      if (!removed.ok)
        return {
          status: 'cleanup_blocked',
          reason: 'cleanup_failed',
          message:
            removed.reason === 'partial'
              ? t('code_cli.uninstall_partial', {
                  removed: removed.removed?.join(', ') ?? '',
                  remaining: removed.remaining?.join(', ') ?? ''
                })
              : (removed.detail ?? removed.reason)
        }
    } else {
      const result = await manager.removeTool(request)
      if (result.status === 'cleanup_blocked') return result
    }

    const snapshot = (await application.get('BinaryManager').getToolSnapshots([preset.executable]))[preset.executable]
    if (snapshot) await reconcileCliSkill(preset, snapshot)
    return { status: 'removed' }
  }

  private requirePreset(executable: string): CodeCliToolPreset {
    const preset = CODE_CLI_TOOL_PRESET_BY_EXECUTABLE[executable]
    if (!preset) throw new Error(`Unknown Code CLI: ${executable}`)
    return preset
  }

  /**
   * Read-only probe of whether the user already has a Claude Code CLI
   * subscription login (Claude Pro/Max OAuth) usable by the Agent SDK. Never
   * reads or stores the credential value itself — only its presence.
   *
   * macOS: the OAuth token lives in the global login Keychain under the generic
   * password service `Claude Code-credentials` (independent of CLAUDE_CONFIG_DIR);
   * we query existence without `-w` so no secret is read and no ACL prompt fires.
   * Linux/Windows: it lives in `<CLAUDE_CONFIG_DIR>/.credentials.json` (default
   * `~/.claude`). A present token may still be expired — the SDK refreshes on use;
   * this is a best-effort "is the user signed in" hint for the settings UI.
   */
  public async checkClaudeLogin(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted()
    if (!this.loginQuery || this.loginQuery.controller.signal.aborted) {
      const controller = new AbortController()
      const query = { controller, users: 0, promise: this.probeClaudeLogin(controller.signal) }
      this.loginQuery = query
      void query.promise
        .finally(() => {
          if (this.loginQuery === query) this.loginQuery = null
        })
        .catch(() => undefined)
    }
    const query = this.loginQuery
    query.users += 1
    let onAbort: (() => void) | undefined
    try {
      return await new Promise<boolean>((resolve, reject) => {
        onAbort = () => reject(signal?.reason)
        signal?.addEventListener('abort', onAbort, { once: true })
        query.promise.then(resolve, reject)
      })
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort)
      query.users -= 1
      if (query.users === 0) query.controller.abort()
    }
  }

  private async probeClaudeLogin(signal: AbortSignal): Promise<boolean> {
    if (isMac) {
      try {
        await execFileAsync('security', ['find-generic-password', '-s', 'Claude Code-credentials'], {
          timeout: 3000,
          signal,
          killSignal: 'SIGKILL'
        })
        return true
      } catch (error) {
        signal.throwIfAborted()
        if ((error as { code?: unknown }).code === 44) return false
        throw error
      }
    }
    try {
      // Resolve from the same source the runtime uses (settingsBuilder reads the
      // shell CLAUDE_CONFIG_DIR), not raw process.env: a GUI-launched Electron
      // process does not inherit rc-exported vars, so probing process.env alone
      // falsely reports "not signed in".
      const shellEnv = await getShellEnv(signal)
      const configDir =
        shellEnv.CLAUDE_CONFIG_DIR ||
        process.env.CLAUDE_CONFIG_DIR ||
        path.join(application.getPath('sys.home'), '.claude')
      await fs.promises.access(path.join(configDir, '.credentials.json'))
      signal.throwIfAborted()
      return true
    } catch (error) {
      signal.throwIfAborted()
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  protected async onStop(): Promise<void> {
    this.loginQuery?.controller.abort()
    await this.configWriteQueue.catch(() => {})
    this.terminalsCache = null
  }

  /**
   * Preload available terminals in background
   */
  private async preloadTerminals(): Promise<void> {
    try {
      logger.info('Preloading available terminals...')
      await this.getAvailableTerminals()
      logger.info('Terminal preloading completed')
    } catch (error) {
      logger.warn('Terminal preloading failed:', error as Error)
    }
  }

  /**
   * Check if a single terminal is available
   */
  private async checkTerminalAvailability(terminal: TerminalConfig): Promise<TerminalConfig | null> {
    if (isMac && terminal.bundleId) {
      if (terminal.id === TerminalApp.SYSTEM_DEFAULT) {
        return terminal
      }

      const { stdout } = await execFileAsync(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', '-e', MACOS_APPLICATION_LOOKUP_SCRIPT, terminal.bundleId],
        { timeout: 3000 }
      )
      return stdout.trim() ? terminal : null
    }

    try {
      if (isWin) {
        // Windows: Check terminal availability
        return await this.checkWindowsTerminalAvailability(terminal)
      } else {
        // TODO: Check if terminal is available in linux
        await execAsync(`which ${terminal.id}`, { timeout: 2000 })
        return terminal
      }
    } catch (error) {
      logger.debug(`Terminal ${terminal.id} not available:`, error as Error)
    }
    return null
  }

  /**
   * Check Windows terminal availability.
   */
  private async checkWindowsTerminalAvailability(terminal: TerminalConfig): Promise<TerminalConfig | null> {
    try {
      switch (terminal.id) {
        case TerminalApp.CMD:
          // CMD is always available on Windows
          return terminal

        case TerminalApp.POWERSHELL:
          // Check for PowerShell in PATH
          try {
            await execAsync('powershell -Command "Get-Host"', {
              timeout: 3000
            })
            return terminal
          } catch {
            try {
              await execAsync('pwsh -Command "Get-Host"', { timeout: 3000 })
              return terminal
            } catch {
              return null
            }
          }

        case TerminalApp.WINDOWS_TERMINAL:
          // Check for Windows Terminal via where command (doesn't launch the terminal)
          try {
            await execAsync('where wt', { timeout: 3000 })
            return terminal
          } catch {
            return null
          }

        case TerminalApp.WSL:
          // Check for WSL
          try {
            await execAsync('wsl --status', { timeout: 3000 })
            return terminal
          } catch {
            return null
          }

        default:
          return await this.checkPathTerminalAvailability(terminal)
      }
    } catch (error) {
      logger.debug(`Windows terminal ${terminal.id} not available:`, error as Error)
      return null
    }
  }

  private async checkPathTerminalAvailability(terminal: TerminalConfig): Promise<TerminalConfig | null> {
    try {
      const command = terminal.id === TerminalApp.ALACRITTY ? 'alacritty' : 'wezterm'
      await execAsync(`${command} --version`, { timeout: 3000 })
      return terminal
    } catch {
      return null
    }
  }

  /**
   * Get available terminals (with caching and parallel checking)
   */
  private async getAvailableTerminals(): Promise<TerminalConfig[]> {
    const now = Date.now()

    // Check cache first
    if (this.terminalsCache && now - this.terminalsCache.timestamp < this.TERMINALS_CACHE_DURATION) {
      logger.info(`Using cached terminals list (${this.terminalsCache.terminals.length} terminals)`)
      return this.terminalsCache.terminals
    }

    logger.info('Checking available terminals in parallel...')
    const startTime = Date.now()

    // Get terminal list based on platform
    const terminalList = isWin ? WINDOWS_TERMINALS : MACOS_TERMINALS

    // Check all terminals in parallel
    const terminalPromises = terminalList.map((terminal) => this.checkTerminalAvailability(terminal))

    try {
      // Wait for all checks to complete with a global timeout
      const results = await Promise.allSettled(
        terminalPromises.map((p) =>
          Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000))])
        )
      )

      const availableTerminals: TerminalConfig[] = []
      let hasProbeFailure = false
      results.forEach((result, index) => {
        if (result.status === 'fulfilled' && result.value) {
          availableTerminals.push(result.value as TerminalConfig)
        } else if (result.status === 'rejected') {
          hasProbeFailure = true
          logger.debug(`Terminal check failed for ${terminalList[index].id}:`, result.reason)
        }
      })

      const endTime = Date.now()
      logger.info(
        `Terminal availability check completed in ${endTime - startTime}ms, found ${availableTerminals.length} terminals`
      )

      if (hasProbeFailure) {
        logger.warn('Terminal availability check was incomplete; preserving the previous cache if available')
        return this.terminalsCache?.terminals ?? availableTerminals
      }

      this.terminalsCache = {
        terminals: availableTerminals,
        timestamp: now
      }

      return availableTerminals
    } catch (error) {
      logger.error('Error checking terminal availability:', error as Error)
      // Return cached result if available, otherwise empty array
      return this.terminalsCache?.terminals || []
    }
  }

  /**
   * Get terminal config by ID, fallback to system default
   */
  private async getTerminalConfig(terminalId?: string): Promise<TerminalConfigWithCommand> {
    const availableTerminals = await this.getAvailableTerminals()
    const terminalCommands = isWin ? WINDOWS_TERMINALS_WITH_COMMANDS : MACOS_TERMINALS_WITH_COMMANDS
    const defaultTerminal = isWin ? TerminalApp.CMD : TerminalApp.SYSTEM_DEFAULT

    if (terminalId) {
      const requestedTerminal = terminalCommands.find(
        (t) => t.id === terminalId && availableTerminals.some((at) => at.id === t.id)
      )

      if (requestedTerminal) {
        return requestedTerminal
      } else {
        logger.warn(`Requested terminal ${terminalId} not available, falling back to system default`)
      }
    }

    // Fallback to system default Terminal
    const systemTerminal = terminalCommands.find(
      (t) => t.id === defaultTerminal && availableTerminals.some((at) => at.id === t.id)
    )
    if (systemTerminal) {
      return systemTerminal
    }

    // If even system Terminal is not found, return the first available
    const firstAvailable = terminalCommands.find((t) => availableTerminals.some((at) => at.id === t.id))
    if (firstAvailable) {
      return firstAvailable
    }

    // Last resort fallback
    return terminalCommands.find((t) => t.id === defaultTerminal)!
  }

  /**
   * Get available terminals for the current platform
   */
  public async getAvailableTerminalsForPlatform(): Promise<TerminalConfig[]> {
    if (isMac || isWin) {
      return this.getAvailableTerminals()
    }
    // For other platforms, return empty array for now
    return []
  }

  public async readConfig(input: InputFor<'code_cli.read_config'>) {
    const files = await this.readConfigFiles(input.targets)
    if (!input.preview) return { files }
    const { cliTool, providerId } = input.preview
    const token = getAdapter(cliTool)?.extractConnection(createCliConfigDraftFiles(files))?.apiKey
    if (!token) return { files: maskConfigFiles(files, token), preview: { credentialMatchesProvider: false } }
    let matches = false
    try {
      const keys = isApiGatewayProviderId(providerId)
        ? [application.get('PreferenceService').get('feature.api_gateway.api_key')]
        : providerService.getApiKeysForRuntime(providerId, { enabled: true }).map((entry) => entry.key)
      matches =
        keys.includes(token) ||
        (!keys.length && token === cliFallbackToken(providerService.getByProviderId(providerId), cliTool))
    } catch (error) {
      const { VaultLockedError } = await import('@data/vault/VaultService')
      if (!(error instanceof VaultLockedError)) throw error
    }
    return { files: maskConfigFiles(files, token), preview: { credentialMatchesProvider: matches } }
  }

  private configWriteQueue: Promise<void> = Promise.resolve()

  /** Reject stale CLI drafts inside the write queue. */
  public async writeConfigFiles({ cliTool, files, expectedFiles }: InputFor<'code_cli.write_config'>): Promise<void> {
    const operation = this.configWriteQueue
      .catch(() => {})
      .then(async () => {
        const apply = async () => {
          if (expectedFiles?.length) {
            const current = await readCliConfigFiles(expectedFiles.map((file) => file.target))
            if (
              expectedFiles.some(
                (file) => current.find((entry) => entry.target === file.target)?.content !== file.content
              )
            )
              throw new Error(t('code_cli.config_changed'))
          }
          const resolvedFiles = await restoreMaskedConfigFiles(files)
          if (
            resolvedFiles.some(
              (file) =>
                'content' in file &&
                file.content &&
                file.content.replace(/\\u2022|\\U00002022/gi, '•').includes(MASKED_VAULT_SECRET)
            )
          )
            throw new Error(t('code_cli.config_changed'))
          await writeCliConfigFiles(cliTool, resolvedFiles)
        }
        if (cliTool === CodeCli.HERMES) return application.get('HermesDashboardService').writeConfigFiles(apply)
        if (cliTool === CodeCli.OPENCLAW) return application.get('OpenClawService').writeConfigFiles(apply)
        if (cliTool === CodeCli.DEEPSEEK_HARNESS)
          return application.get('DeepSeekHarnessService').writeConfigFiles(apply)
        return apply()
      })
    this.configWriteQueue = operation
    await operation
  }

  /** Batch read of CLI config files (code_cli.read_config); content === null ⇔ file missing. */
  public async readConfigFiles(
    targets: readonly CliConfigTarget[],
    overrides?: Record<string, string>
  ): Promise<CliConfigReadFile[]> {
    return readCliConfigFiles(targets, overrides)
  }

  async run(input: CodeCliRunInput): Promise<OperationResult> {
    const { cliTool, directory } = input
    logger.info(`Starting CLI tool launch: ${cliTool} in directory: ${directory}`)
    logger.debug(`Launch mode: ${input.mode}`)
    if (cliTool === CodeCli.OPENCLAW) {
      const message = 'OpenClaw is managed through openclaw.* IPC, not code_cli.run'
      logger.error(message)
      return { success: false, message }
    }
    if (cliTool === CodeCli.DEEPSEEK_HARNESS) {
      const message = 'DeepSeek Harness is managed through deepseek_harness.* IPC, not code_cli.run'
      logger.error(message)
      return { success: false, message }
    }
    if (cliTool === CodeCli.HERMES) {
      const message = 'Hermes Agent is managed through hermes_dashboard.* IPC, not code_cli.run'
      logger.error(message)
      return { success: false, message }
    }

    const normal = input.mode === 'normal' ? input : null
    const isLoginFlow = input.mode === 'login-flow'
    const isProviderlessCli = cliTool === CodeCli.QODER_CLI || cliTool === CodeCli.GITHUB_COPILOT_CLI
    // "Own login" run: the CLI uses its own stored account login, so no Cherry
    // provider/model is injected (the renderer already cleared any prior config).
    // Gated to login-capable tools so a genuinely missing provider still errors.
    const isOwnLoginRun = input.mode === 'own-login' && LOGIN_CAPABLE_CLI_TOOLS.has(cliTool)
    // The IPC schema already enforces non-empty ids on the normal arm; these
    // guards keep the friendly messages for direct (test/service) callers.
    if (!isProviderlessCli && !isLoginFlow && !isOwnLoginRun && !normal?.providerId.trim()) {
      const message = `Provider ID is required for ${cliTool}`
      logger.error(message)
      return { success: false, message }
    }
    if (!isProviderlessCli && !isLoginFlow && !isOwnLoginRun && !normal?.model.trim()) {
      const message = `Model is required for ${cliTool}`
      logger.error(message)
      return { success: false, message }
    }

    if (!directory || !fs.existsSync(directory)) {
      const errorMessage = `Directory does not exist: ${directory}`
      logger.error(errorMessage)
      return {
        success: false,
        message: errorMessage
      }
    }

    const preset = CODE_CLI_TOOL_PRESET_MAP[cliTool]
    const executableName = preset.executable
    logger.debug(`Executable name: ${executableName}`)

    // Reuse existing installations; missing CLIs install into the user's system environment.
    const binaryManager = application.get('BinaryManager')
    let { availability } = (await binaryManager.getToolSnapshots([executableName]))[executableName]
    if (availability.source === 'none') availability = getClaudeSdkFallback(executableName) ?? availability

    if (availability.source === 'none') {
      logger.info(`${cliTool} not installed, installing globally...`)
      try {
        await this.installCli({ name: executableName })
        logger.info(`${cliTool} installed successfully`)
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        logger.error(`Failed to install ${cliTool}:`, error as Error)
        return { success: false, message: `Failed to install ${cliTool}: ${errorMessage}` }
      }

      availability = (await binaryManager.getToolSnapshots([executableName]))[executableName].availability
      if (availability.source === 'none') {
        const message = `${cliTool} is not available after install`
        logger.error(message)
        return { success: false, message }
      }
    } else {
      try {
        await installCliSkill(preset)
      } catch (error) {
        logger.warn('Failed to sync an available Code CLI skill before launch', {
          cliTool,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }

    const executablePath = availability.path
    const usesCherryExecutionEnv = availability.source !== 'system'

    // Cherry's MISE_* variables are needed for currently available mise shims
    // and bundled binaries. A system CLI receives no Cherry environment: adding
    // it could redirect a user mise shim to Cherry's isolated data directory.
    // The install request above is the only operation that declares ownership;
    // execution depends only on this live availability fact.
    const rawShellEnv = usesCherryExecutionEnv ? await getRawShellEnv() : undefined
    const rawPathEnv = Object.fromEntries(
      Object.entries(rawShellEnv ?? {}).filter(([key]) => key.toLowerCase() === 'path')
    )
    const env: Record<string, string> = usesCherryExecutionEnv
      ? mergeBinaryExecutionEnv(rawPathEnv, [application.getPath('cherry.bin')])
      : {}
    // For a managed Windows launch buildEnvPrefix rewrites PATH inside the
    // terminal from `env`, so the bundled-git tail must land here too, not only
    // in the spawn env assembled below.
    if (usesCherryExecutionEnv && isWin) appendBundledGitPathTail(env)
    logger.debug(`Environment variables:`, Object.keys(env))

    const platform = process.platform
    const needsBatchCall = platform === 'win32' && ['.cmd', '.bat'].includes(path.extname(executablePath).toLowerCase())
    // The win32 command is only ever embedded in the generated .bat below, where
    // cmd.exe expands %…% even inside double quotes — double it like the
    // directory paths, or a path such as "100% tools" corrupts the launch.
    let baseCommand =
      platform === 'win32'
        ? `${needsBatchCall ? 'call ' : ''}"${executablePath.replace(/%/g, '%%')}"`
        : posixQuote(executablePath)

    // OpenCode reads its provider AND default model from the opencode.json written by the
    // config flow (top-level `model: "<providerKey>/<modelId>"`), so the launch command
    // carries no model argument; we only disable its own auto-update.
    if (cliTool === CodeCli.OPEN_CODE) {
      env.OPENCODE_DISABLE_AUTOUPDATE = 'true'
    }
    if (cliTool === CodeCli.CLAUDE_CODE && availability.source === 'bundled') {
      env.DISABLE_AUTOUPDATER = '1'
    }

    if (cliTool === CodeCli.ANTIGRAVITY_CLI && normal) {
      let launchConfig
      try {
        launchConfig = await prepareAntigravityLaunch(normal)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logger.error('Failed to prepare Antigravity CLI launch', error as Error)
        return { success: false, message }
      }

      // `prepareAntigravityLaunch` already rejects unsafe ids (before it writes settings),
      // but this is the boundary where the model is concatenated into a shell string and a
      // .bat, so it re-checks rather than trust its caller.
      if (!isShellSafeModelId(launchConfig.model)) {
        const message = `Unsupported model id for ${cliTool}: ${launchConfig.model}`
        logger.error(message)
        return { success: false, message }
      }

      Object.assign(env, launchConfig.env)
      const [directory, selector, model] = antigravityTerminalArgs(launchConfig.geminiDir, launchConfig.model)
      const geminiDirArg = platform === 'win32' ? `"${directory.replace(/%/g, '%%')}"` : posixQuote(directory)
      const modelArg = platform === 'win32' ? `"${model}"` : posixQuote(model)
      baseCommand = `${baseCommand} ${geminiDirArg} ${selector} ${modelArg}`
    }

    // The Claude Code settings panel lands its terminal on the login flow rather
    // than a bare REPL. Modeled as a fixed boolean, NOT a free-form arg string:
    // this command is assembled into a shell string (and a Windows .bat), and
    // a renderer-supplied string would
    // be a shell-injection surface. A plain launch from the CLI page is unaffected.
    if (isLoginFlow) {
      baseCommand = `${baseCommand} /login`
    }

    return this.launchTerminal({
      cliTool,
      directory,
      terminal: input.terminal,
      baseCommand,
      env,
      usesCherryExecutionEnv,
      rawShellEnv
    })
  }

  async openTerminal(input: {
    executable: string
    args: readonly string[]
    env: Record<string, string>
    usesCherryExecutionEnv: boolean
    directory?: string
    terminal?: string
  }): Promise<OperationResult> {
    if (input.directory && !fs.statSync(input.directory, { throwIfNoEntry: false })?.isDirectory()) {
      return { success: false, message: t('agent.session.workspace_status.not_directory', { path: input.directory }) }
    }
    const platform = process.platform
    const needsBatchCall =
      platform === 'win32' && ['.cmd', '.bat'].includes(path.extname(input.executable).toLowerCase())
    if (Object.keys(input.env).some((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))) {
      throw new Error('Unsupported terminal environment variable')
    }
    // POSIX args are single-quoted into the launch script. Batch args are double-quoted with % doubled
    // and trailing backslashes doubled so the C runtime does not read `\"` as a literal quote.
    if (input.args.some((arg) => /[\0\r\n]/.test(arg) || (platform === 'win32' && arg.includes('"'))))
      throw new Error('Unsupported terminal argument')
    const quoteArg = (arg: string) =>
      platform !== 'win32'
        ? posixQuote(arg)
        : /^[A-Za-z0-9_./=:\\-]+$/.test(arg)
          ? arg
          : `"${arg.replace(/%/g, '%%').replace(/(\\+)$/, '$1$1')}"`
    const executable =
      platform === 'win32'
        ? `${needsBatchCall ? 'call ' : ''}"${input.executable.replace(/%/g, '%%')}"`
        : posixQuote(input.executable)
    return this.launchTerminal({
      cliTool: 'local-agent',
      directory: input.directory ?? application.getPath('sys.home'),
      terminal: input.terminal,
      baseCommand: [executable, ...input.args.map(quoteArg)].join(' '),
      env: input.env,
      usesCherryExecutionEnv: input.usesCherryExecutionEnv
    })
  }

  private async launchTerminal(input: {
    cliTool: string
    directory: string
    terminal?: string
    baseCommand: string
    env: Record<string, string>
    usesCherryExecutionEnv: boolean
    rawShellEnv?: Record<string, string>
  }): Promise<OperationResult> {
    const { cliTool, directory, baseCommand, env, usesCherryExecutionEnv, rawShellEnv } = input
    // Select different terminal based on operating system
    const platform = process.platform
    let terminalCommand: string
    let terminalArgs: string[]

    // Build environment variable prefix (based on platform)
    const buildEnvPrefix = (isWindows: boolean) => {
      if (Object.keys(env).length === 0) {
        logger.info('No environment variables to set')
        return ''
      }

      logger.info('Setting environment variables:', Object.keys(env))

      if (isWindows) {
        // Inside `set "KEY=VAL"`, cmd treats ^/&/|/< /> literally and only expands %; unquoted set handles values with ".
        const entries = Object.entries(env)
        const unquoted = entries.filter(([, value]) => value.includes('"'))
        const quoted = entries.filter(([, value]) => !value.includes('"'))
        const parts: string[] = []
        if (unquoted.length) {
          parts.push(unquoted.map(([key, value]) => `set ${key}=${escapeBatchUnquotedSetValue(value)}`).join('\r\n'))
        }
        if (quoted.length) {
          parts.push(
            quoted
              .map(([key, value]) => `set "${key}=${value.replace(/\r?\n/g, ' ').replace(/%/g, '%%')}"`)
              .join(' && ')
          )
        }
        return parts.join('\r\n')
      } else {
        // Unix-like systems use export command
        const validEntries = Object.entries(env).filter(([key, value]) => {
          if (!key || key.trim() === '') {
            return false
          }
          if (value === undefined || value === null) {
            return false
          }
          return true
        })

        const envCommands = validEntries
          .map(([key, value]) => {
            const exportCmd = `export ${key}=${posixQuote(String(value))}`
            logger.debug(`Setting env var: ${key}=${REDACTED}`)
            return exportCmd
          })
          .join(' && ')
        const clearAmbientMise = usesCherryExecutionEnv
          ? 'for _cherry_mise_key in $(env | sed -n \'s/^\\(MISE_[A-Za-z0-9_]*\\)=.*/\\1/p\'); do unset "$_cherry_mise_key"; done'
          : ''
        return [clearAmbientMise, envCommands].filter(Boolean).join(' && ')
      }
    }

    const envPrefix = buildEnvPrefix(platform === 'win32')
    const runLine = [platform === 'win32' ? 'set "NO_COLOR="' : 'unset NO_COLOR', baseCommand]
      .filter(Boolean)
      .join(' && ')
    const separateWindowsEnvLine = platform === 'win32' && Object.values(env).some((value) => value.includes('"'))
    const command = separateWindowsEnvLine
      ? `${envPrefix}\r\n${runLine}`
      : [envPrefix, runLine].filter(Boolean).join(' && ')

    switch (platform) {
      case 'darwin': {
        // macOS - Support multiple terminals

        // Combine directory change with the main command to ensure they execute in the same shell session.
        // Single-quote the directory so a path containing spaces / `$()` / backticks / `;` can't inject
        // (double-quoting it only blocks `"`, leaving command substitution live).
        const scriptBody = `#!/bin/sh\ncd ${posixQuote(directory)} && clear && ${command}`

        // Inline env exports made the typed command exceed 2KB and hit the AppleEvent
        // text-injection truncation on macOS terminals (#20338); a script file keeps it short.
        const scriptPath = writeLaunchScript(cliTool, scriptBody, '.sh')
        const fullCommand = `sh ${posixQuote(scriptPath)}`

        const terminalConfig = await this.getTerminalConfig(input.terminal)
        logger.info(`Using terminal: ${terminalConfig.name} (${terminalConfig.id})`)

        const { command: cmd, args } = terminalConfig.command(directory, fullCommand)
        terminalCommand = cmd
        terminalArgs = args
        break
      }
      case 'win32': {
        // Windows - Use temp bat file for debugging

        // Build bat file content, including debug information
        // Use labels and goto to handle errors properly (fixes CMD control-flow issue)
        const batContent = [
          '@echo off',
          'chcp 65001 >nul 2>&1', // Switch to UTF-8 code page for international path support
          `title ${cliTool} - Cherry Studio`,
          'echo ================================================',
          'echo Cherry Studio CLI Tool Launcher',
          `echo Tool: ${cliTool}`,
          `echo Time: ${new Date().toLocaleString()}`,
          'echo ================================================',
          '',
          ':: Verify directory exists',
          `if not exist "${directory.replace(/%/g, '%%')}" goto :dir_missing`,
          '',
          ':: Change to target directory',
          `pushd "${directory.replace(/%/g, '%%')}"`,
          'if errorlevel 1 goto :pushd_failed',
          '',
          ':: Clear screen before running CLI',
          'cls',
          '',
          ':: Execute command',
          command,
          '',
          'goto :end',
          '',
          ':: Error handlers (using labels to ensure entire branch is conditional)',
          ':dir_missing',
          'echo ERROR: Directory does not exist',
          'pause',
          'exit /b 1',
          '',
          ':pushd_failed',
          'echo ERROR: Failed to change directory',
          'pause',
          'exit /b 1',
          '',
          ':end',
          'pause'
        ].join('\r\n')

        // Write to bat file (naming, 0600, and cleanup live in writeLaunchScript)
        const batFilePath = writeLaunchScript(cliTool, batContent, '.bat')

        // Use selected terminal configuration
        const terminalConfig = await this.getTerminalConfig(input.terminal)
        logger.info(`Using terminal: ${terminalConfig.name} (${terminalConfig.id})`)

        // Get command and args from terminal configuration
        // Pass the bat file path as the command to execute
        const fullCommand = batFilePath
        const { command: cmd, args } = terminalConfig.command(directory, fullCommand)

        terminalCommand = cmd
        terminalArgs = args

        break
      }
      case 'linux': {
        // Linux - prefer the XDG-configured default terminal, then the
        // emulators a user is most likely to have installed.
        //
        // The candidate list used to be just [xdg-terminal-exec, gnome-terminal,
        // konsole, deepin-terminal, x-terminal-emulator, xterm]. On standalone
        // setups (e.g. Arch Linux + Hyprland, where the default terminals are
        // kitty/foot and none of the DE wrappers or xterm are installed) every
        // probe missed, so detection fell through to the hard-coded `xterm`
        // fallback and the launch failed with `spawn xterm ENOENT`. Widening the
        // list — and running `cd` inside the launched command so the working
        // directory is correct even without a per-emulator flag — fixes that.
        //
        // The previously-supported entries keep their original relative order
        // and positions (so a configured distro/DE default is still honoured);
        // the new standalone/Wayland emulators are inserted ahead of the `xterm`
        // last-resort only, so an installed real terminal beats xterm without
        // shadowing xdg-terminal-exec or x-terminal-emulator.
        // cd inside the launched command so the working directory is correct
        // on emulators that don't expose a --working-directory flag.
        const innerCommand = `cd ${posixQuote(directory)} && clear && ${command}; exec bash`

        // Ordered candidates → launch-args builder. The first binary found on
        // PATH wins. Each builder returns the argv for the terminal binary; the
        // terminal is spawned without a shell, so no extra quoting is needed here.
        const linuxTerminalCandidates: Array<[string, (directory: string) => string[]]> = [
          // XDG terminal-executor: honours the user's configured default.
          ['xdg-terminal-exec', (dir) => [`--dir=${dir}`, '--', 'bash', '-c', innerCommand]],
          // DE defaults.
          ['gnome-terminal', (dir) => ['--working-directory', dir, '--', 'bash', '-c', innerCommand]],
          ['konsole', (dir) => ['--workdir', dir, '-e', 'bash', '-c', innerCommand]],
          ['deepin-terminal', (dir) => ['-w', dir, '-e', innerCommand]],
          // Debian wrapper: honours the distro's update-alternatives default.
          ['x-terminal-emulator', () => ['-e', 'bash', '-c', innerCommand]],
          // Standalone / Wayland-popular emulators (Arch + Hyprland etc.).
          ['kitty', (dir) => ['--working-directory', dir, 'bash', '-c', innerCommand]],
          ['foot', (dir) => ['--working-directory', dir, 'bash', '-c', innerCommand]],
          ['alacritty', (dir) => ['--working-directory', dir, '-e', 'bash', '-c', innerCommand]],
          ['wezterm', () => ['bash', '-c', innerCommand]],
          ['terminator', (dir) => ['--working-directory', dir, '-e', innerCommand]],
          ['tilix', (dir) => ['--working-directory', dir, '-e', innerCommand]],
          ['st', () => ['bash', '-c', innerCommand]],
          // Last resort.
          ['xterm', () => ['-e', 'bash', '-c', innerCommand]]
        ]

        let foundTerminal: string | undefined
        for (const [terminal] of linuxTerminalCandidates) {
          if ((await findAllCommandsInEnv(terminal, process.env)).length > 0) {
            foundTerminal = terminal
            break
          }
        }

        // Build launch args from the detected candidate, defaulting to xterm
        // when nothing was found (the launch then surfaces a clear ENOENT error).
        const selected =
          linuxTerminalCandidates.find(([id]) => id === (foundTerminal ?? 'xterm')) ?? linuxTerminalCandidates.at(-1)!
        terminalCommand = selected[0]
        terminalArgs = selected[1](directory)
        break
      }
      default:
        throw new Error(`Unsupported operating system: ${platform}`)
    }

    const baseProcessEnv = rawShellEnv ?? (await getRawShellEnv())
    const processEnv = Object.fromEntries(
      Object.entries(baseProcessEnv).filter(
        ([key]) =>
          !usesCherryExecutionEnv ||
          !(platform === 'win32' ? key.toUpperCase().startsWith('MISE_') : key.startsWith('MISE_'))
      )
    )
    Object.assign(processEnv, env)
    // Bundled MinGit rides at the very tail of every Windows launch PATH so a
    // bare `git` resolves even with no system git, while any real git ahead
    // still wins (#16402). The tail is the only Cherry addition a system CLI
    // receives — it must not reintroduce MISE_* redirection into the user's env.
    if (platform === 'win32') appendBundledGitPathTail(processEnv)
    removeEnvProxy(processEnv)

    // Launch terminal process
    try {
      logger.info(`Launching terminal with command: ${terminalCommand}`)
      logger.debug(`Working directory: ${directory}`)
      logger.debug(`Process environment keys: ${Object.keys(processEnv)}`)

      const child = spawn(terminalCommand, terminalArgs, {
        detached: true,
        stdio: 'ignore',
        cwd: directory,
        env: processEnv,
        // All configured terminals are native executables; shell: true breaks spaces and & in PowerShell/WSL args.
        shell: false
      })
      // spawn() fails asynchronously (e.g. ENOENT when the fallback terminal is
      // missing); without a listener that becomes an uncaught exception after
      // run() already reported success. Wait for the spawn/error race so launch
      // failures surface as a failed result instead.
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve)
        child.once('error', reject)
      })
      child.on('error', (error) => logger.error('Terminal process error after launch', error))

      logger.info(`Launched ${cliTool} in new terminal window`)

      return { success: true }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      const failureMessage = `Failed to launch terminal: ${errorMessage}`
      logger.error(failureMessage, error as Error)
      return {
        success: false,
        message: failureMessage
      }
    }
  }
}

function escapeBatchUnquotedSetValue(text: string): string {
  return text
    .replace(/\r?\n/g, ' ')
    .replace(/\^/g, '^^')
    .replace(/%/g, '%%')
    .replace(/&/g, '^&')
    .replace(/\|/g, '^|')
    .replace(/>/g, '^>')
    .replace(/</g, '^<')
    .replace(/"/g, '^"')
}

/**
 * Escape text for safe use in Windows batch files
 * Handles ALL cmd.exe metacharacters to prevent command injection
 * Use this for arbitrary untrusted input that may contain any characters
 * @param text - Raw text that may contain user input or error messages
 * @returns Fully escaped text safe for batch files
 */
export function escapeBatchText(text: string): string {
  if (!text) return ''
  return text
    .replace(/\^/g, '^^') // Escape caret first (before other escapes)
    .replace(/%/g, '%%') // Escape % to avoid variable expansion
    .replace(/&/g, '^&') // Escape & command separator
    .replace(/\|/g, '^|') // Escape | pipe
    .replace(/>/g, '^>') // Escape > output redirect
    .replace(/</g, '^<') // Escape < input redirect
    .replace(/"/g, '""') // Escape double quotes to prevent echo injection
    .replace(/\r\n/g, ' ') // Windows newline to space
    .replace(/\n/g, ' ') // Unix newline to space
}

const CREDENTIAL_FIELD = /^(?:apiKey|(?:\w+_)?API_KEY|ANTHROPIC_AUTH_TOKEN)$/i
const NON_JSON_CREDENTIAL_LINE =
  /^([ \t]*(?:-[ \t]+)?["']?(?:apiKey|(?:\w+_)?API_KEY)["']?[ \t]*[:=][ \t]*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s#]+)/gim
const DOTENV_CREDENTIAL_LINE =
  /^([ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)[ \t]*=[ \t]*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s#]+)/gm

function maskConfigFiles(files: CliConfigReadFile[], token?: string) {
  return files.map((file) => {
    if (!file.content) return file
    const edits: { offset: number; length: number; content: string }[] = []
    // Keep comments and non-credential fields intact, even when a local model and token share a name.
    if (CLI_CONFIG_FILE_SPECS[file.target].language !== 'json') {
      const content = file.content.replace(
        NON_JSON_CREDENTIAL_LINE,
        (_, prefix) => prefix + JSON.stringify(MASKED_VAULT_SECRET)
      )
      return { ...file, content }
    }
    visit(file.content, {
      onLiteralValue(value, offset, length, _line, _col, path) {
        const keys = path()
        const field = String(keys.at(-1))
        if (typeof value !== 'string' || !value) return
        if (CREDENTIAL_FIELD.test(field) || (value === token && keys.at(-2) === 'env')) {
          edits.push({ offset, length, content: JSON.stringify(MASKED_VAULT_SECRET) })
        }
      }
    })
    return { ...file, content: applyEdits(file.content, edits) }
  })
}

const ARRAY_ITEM_ID_FIELDS = ['id', 'name', 'model', 'displayName'] as const

function uniqueItemCandidateKeys<T>(
  items: readonly T[],
  readField: (item: T, field: (typeof ARRAY_ITEM_ID_FIELDS)[number]) => string | undefined
): string[][] {
  const candidatesPerItem = items.map((item) => {
    const keys: string[] = []
    for (const field of ARRAY_ITEM_ID_FIELDS) {
      const value = readField(item, field)
      if (value) keys.push(`${field}:${value}`)
    }
    const model = readField(item, 'model')
    const displayName = readField(item, 'displayName')
    if (model && displayName) keys.push(`model:${model}|displayName:${displayName}`)
    return keys
  })
  return uniqueCandidates(candidatesPerItem)
}

function uniqueCandidates(candidatesPerItem: string[][]): string[][] {
  const counts = new Map<string, number>()
  for (const keys of candidatesPerItem) {
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return candidatesPerItem.map((keys) => keys.filter((key) => counts.get(key) === 1))
}

function resolveUniqueOriginal(originals: Map<string, string | null>, paths: readonly string[]): string | undefined {
  let matched: string | undefined
  for (const key of paths) {
    if (!originals.has(key)) continue
    const candidate = originals.get(key)
    if (candidate === null) return undefined
    if (matched !== undefined && matched !== candidate) return undefined
    matched = candidate
  }
  return matched
}

function setUniqueOriginal(originals: Map<string, string | null>, key: string, value: string): void {
  originals.set(key, originals.has(key) ? null : value)
}

function isCredentialPath(path: readonly string[]): boolean {
  const field = path.at(-1)
  return Boolean(field && (CREDENTIAL_FIELD.test(field) || path.at(-2) === 'env'))
}

// A display label can move to another model. Bind the credential to the exact target on both sides.
function factoryModelKeys(items: JsonNode[]): string[][] | undefined {
  const candidates: string[][] = []
  for (const item of items) {
    if (item.type !== 'object' || !item.children) return undefined
    const fields = new Map(item.children.map((prop) => [prop.children?.[0]?.value, prop.children?.[1]?.value]))
    // Dropping an ambiguous sibling could make another entry look unique.
    if (fields.size !== item.children.length) return undefined
    const id = fields.get('id')
    if (fields.has('id') && (typeof id !== 'string' || !id.trim())) return undefined
    const model = fields.get('model')
    const baseUrl = fields.get('baseUrl')
    const provider = fields.get('provider')
    const valid =
      [model, baseUrl, provider].every((value) => typeof value === 'string' && value.trim()) && URL.canParse(baseUrl)
    candidates.push(valid ? [JSON.stringify([model, baseUrl, provider, id])] : [])
  }
  return uniqueCandidates(candidates)
}

function restoreJsonMaskedContent(diskContent: string, draftContent: string, factory: boolean): string {
  const diskErrors: ParseError[] = []
  const draftErrors: ParseError[] = []
  const diskRoot = parseTree(diskContent, diskErrors)
  const draftRoot = parseTree(draftContent, draftErrors)
  if (!diskRoot || !draftRoot || diskErrors.length || draftErrors.length) return draftContent

  const readJsonField = (node: JsonNode, field: (typeof ARRAY_ITEM_ID_FIELDS)[number]): string | undefined => {
    if (node.type !== 'object' || !node.children) return undefined
    const prop = node.children.find((child) => child.children?.[0]?.value === field)
    const val = prop?.children?.[1]
    return val?.type === 'string' && typeof val.value === 'string' && val.value.trim() ? val.value : undefined
  }

  const walk = (
    node: JsonNode,
    paths: string[][],
    onString: (ps: string[][], value: string, leaf: JsonNode) => void
  ) => {
    if (node.type === 'object' && node.children) {
      for (const prop of node.children) {
        const keyNode = prop.children?.[0]
        const valNode = prop.children?.[1]
        if (keyNode?.type === 'string' && typeof keyNode.value === 'string' && valNode) {
          if (
            factory &&
            paths[0].length === 0 &&
            keyNode.value === 'customModels' &&
            (valNode.type !== 'array' ||
              node.children.filter((prop) => prop.children?.[0]?.value === 'customModels').length !== 1)
          )
            continue
          walk(
            valNode,
            paths.map((p) => [...p, keyNode.value as string]),
            onString
          )
        }
      }
    } else if (node.type === 'array' && node.children) {
      const keySets =
        factory && paths[0].length === 1 && paths[0][0] === 'customModels'
          ? factoryModelKeys(node.children)
          : uniqueItemCandidateKeys(node.children, readJsonField)
      if (!keySets) return
      node.children.forEach((child, index) => {
        const keys = keySets[index]
        if (keys.length) {
          walk(
            child,
            paths.flatMap((p) => keys.map((k) => [...p, `#${k}`])),
            onString
          )
        }
      })
    } else if (node.type === 'string' && typeof node.value === 'string') {
      onString(paths, node.value, node)
    }
  }

  const originals = new Map<string, string | null>()
  walk(diskRoot, [[]], (paths, value) => {
    if (!value || value.includes(MASKED_VAULT_SECRET)) return
    for (const path of paths) {
      if (isCredentialPath(path)) setUniqueOriginal(originals, JSON.stringify(path), value)
    }
  })

  const edits: { offset: number; length: number; content: string }[] = []
  walk(draftRoot, [[]], (paths, value, leaf) => {
    if (value !== MASKED_VAULT_SECRET) return
    const original = resolveUniqueOriginal(
      originals,
      paths.map((path) => JSON.stringify(path))
    )
    if (original !== undefined) {
      edits.push({ offset: leaf.offset, length: leaf.length, content: JSON.stringify(original) })
    }
  })
  return edits.length ? applyEdits(draftContent, edits) : draftContent
}

function restoreYamlMaskedContent(diskContent: string, draftContent: string): string {
  const diskDoc = parseYamlDocument(diskContent)
  const draftDoc = parseYamlDocument(draftContent)
  if (diskDoc.errors.length || draftDoc.errors.length) return draftContent

  const readYamlField = (node: unknown, field: (typeof ARRAY_ITEM_ID_FIELDS)[number]): string | undefined => {
    if (!isMap(node)) return undefined
    const val = node.get(field)
    return typeof val === 'string' && val.trim() ? val : undefined
  }

  const walk = (
    node: unknown,
    paths: string[][],
    onScalar: (ps: string[][], value: string, leaf: { value: unknown }) => void
  ) => {
    if (isMap(node)) {
      for (const pair of node.items) {
        if (isScalar(pair.key) && typeof pair.key.value === 'string') {
          const key = pair.key.value
          walk(
            pair.value,
            paths.map((p) => [...p, key]),
            onScalar
          )
        }
      }
    } else if (isSeq(node)) {
      const keySets = uniqueItemCandidateKeys(node.items, readYamlField)
      node.items.forEach((child, index) => {
        const keys = keySets[index]
        if (keys.length) {
          walk(
            child,
            paths.flatMap((p) => keys.map((k) => [...p, `#${k}`])),
            onScalar
          )
        }
      })
    } else if (isScalar(node) && typeof node.value === 'string') {
      onScalar(paths, node.value, node)
    }
  }

  const originals = new Map<string, string | null>()
  walk(diskDoc.contents, [[]], (paths, value) => {
    if (!value || value.includes(MASKED_VAULT_SECRET)) return
    for (const path of paths) {
      if (isCredentialPath(path)) setUniqueOriginal(originals, JSON.stringify(path), value)
    }
  })

  let changed = false
  walk(draftDoc.contents, [[]], (paths, value, leaf) => {
    if (value !== MASKED_VAULT_SECRET) return
    const original = resolveUniqueOriginal(
      originals,
      paths.map((path) => JSON.stringify(path))
    )
    if (original !== undefined) {
      leaf.value = original
      changed = true
    }
  })
  return changed ? draftDoc.toString() : draftContent
}

function restoreTomlMaskedContent(diskContent: string, draftContent: string): string {
  let diskObj: Record<string, unknown>
  let draftObj: Record<string, unknown>
  try {
    diskObj = parseToml(diskContent)
    draftObj = parseToml(draftContent)
  } catch {
    return draftContent
  }

  const readObjField = (item: unknown, field: (typeof ARRAY_ITEM_ID_FIELDS)[number]): string | undefined => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
    const val = (item as Record<string, unknown>)[field]
    return typeof val === 'string' && val.trim() ? val : undefined
  }

  const walk = (
    node: unknown,
    paths: string[][],
    onString: (ps: string[][], value: string, assign: (next: string) => void) => void
  ) => {
    if (Array.isArray(node)) {
      const keySets = uniqueItemCandidateKeys(node, readObjField)
      node.forEach((child, index) => {
        const keys = keySets[index]
        if (keys.length) {
          walk(
            child,
            paths.flatMap((p) => keys.map((k) => [...p, `#${k}`])),
            onString
          )
        }
      })
    } else if (node && typeof node === 'object') {
      const record = node as Record<string, unknown>
      for (const [key, val] of Object.entries(record)) {
        const nextPaths = paths.map((p) => [...p, key])
        if (typeof val === 'string') {
          onString(nextPaths, val, (next) => {
            record[key] = next
          })
        } else {
          walk(val, nextPaths, onString)
        }
      }
    }
  }

  const originals = new Map<string, string | null>()
  walk(diskObj, [[]], (paths, value) => {
    if (!value || value.includes(MASKED_VAULT_SECRET)) return
    for (const path of paths) {
      if (isCredentialPath(path)) setUniqueOriginal(originals, JSON.stringify(path), value)
    }
  })

  let changed = false
  walk(draftObj, [[]], (paths, value, assign) => {
    if (value !== MASKED_VAULT_SECRET) return
    const original = resolveUniqueOriginal(
      originals,
      paths.map((path) => JSON.stringify(path))
    )
    if (original !== undefined) {
      assign(original)
      changed = true
    }
  })
  return changed ? stringifyToml(draftObj) : draftContent
}

function restoreDotenvMaskedContent(diskContent: string, draftContent: string): string {
  const originals = new Map<string, string | null>()
  for (const match of diskContent.matchAll(DOTENV_CREDENTIAL_LINE)) {
    const varName = match[2]
    const rawValue = match[3]
    if (!CREDENTIAL_FIELD.test(varName) || !rawValue || rawValue.includes(MASKED_VAULT_SECRET)) continue
    setUniqueOriginal(originals, varName, rawValue)
  }
  const maskedLiteral = JSON.stringify(MASKED_VAULT_SECRET)
  return draftContent.replace(DOTENV_CREDENTIAL_LINE, (full, prefix: string, varName: string, rawValue: string) => {
    if (!CREDENTIAL_FIELD.test(varName)) return full
    if (rawValue !== maskedLiteral && rawValue !== MASKED_VAULT_SECRET) return full
    const original = originals.get(varName)
    return typeof original === 'string' ? prefix + original : full
  })
}

async function restoreMaskedConfigFiles(
  files: InputFor<'code_cli.write_config'>['files']
): Promise<InputFor<'code_cli.write_config'>['files']> {
  const maskedTargets = files.flatMap((file) =>
    'content' in file && file.content?.includes(MASKED_VAULT_SECRET) ? [file.target] : []
  )
  if (!maskedTargets.length) return files
  const diskByTarget = new Map((await readCliConfigFiles(maskedTargets)).map((entry) => [entry.target, entry.content]))
  return files.map((file) => {
    if (!('content' in file) || !file.content?.includes(MASKED_VAULT_SECRET)) return file
    const diskContent = diskByTarget.get(file.target)
    if (!diskContent) return file
    const language = CLI_CONFIG_FILE_SPECS[file.target].language
    const content =
      language === 'json'
        ? restoreJsonMaskedContent(diskContent, file.content, file.target === 'factory-settings')
        : language === 'yaml'
          ? restoreYamlMaskedContent(diskContent, file.content)
          : language === 'toml'
            ? restoreTomlMaskedContent(diskContent, file.content)
            : restoreDotenvMaskedContent(diskContent, file.content)
    return content === file.content ? file : { ...file, content }
  })
}
