import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk'
import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { mcpApprovalCases } from '@test-helpers/mcpApprovalCases'
import { MockMainPreferenceServiceExport, MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as Registry from '@main/ai/toolApproval/ToolApprovalRegistry'
import type * as UserDataSqliteGuard from '@main/ai/toolApproval/userDataSqliteGuard'
import type * as AgentTools from '@main/ai/tools/adapters/claudeCode/agentTools'
import { BrowserSessionService } from '@main/features/browser'
import type * as FileUtils from '@main/utils/file'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import {
  FILE_WRITE_PLAN_DENIAL,
  GLOBAL_INSTALL_PLAN_DENIAL,
  GLOBAL_INSTALL_UNATTENDED_DENIAL,
  SHELL_PLAN_DENIAL
} from '../guardRules'
import { createClaudeCodeQueryOptions } from '../queryOptions'
import type * as SandboxSettings from '../sandboxSettings'

const DELEGATION_RUNTIME_NAMES = ['session_create', 'session_send', 'agent_delegate'].map(
  (tool) => `mcp__${CHERRY_MCP_SERVER.WORKSPACE}__${tool}`
)
const NON_ASSISTANT_APPROVAL_REQUIRED_RUNTIME_NAMES = [
  'mcp__knowledge__kb_manage',
  'mcp__workspace__config_update',
  ...DELEGATION_RUNTIME_NAMES
]
const APPROVAL_REQUIRED_RUNTIME_NAMES = [
  ...NON_ASSISTANT_APPROVAL_REQUIRED_RUNTIME_NAMES,
  'mcp__workspace__update_agent'
]

const mocks = vi.hoisted(() => ({
  getAgent: vi.fn(),
  getBuiltinAgentPluginDirectory: vi.fn(),
  loadBuiltinAgentDefinition: vi.fn(),
  listSkills: vi.fn(),
  listLocalSkillFolderNames: vi.fn(),
  getSkillPluginDirectory: vi.fn(),
  checkSkillRuntimeDependencies: vi.fn(),
  findBySessionId: vi.fn(),
  createMcpBridgeServer: vi.fn(),
  createToolPolicySnapshot: vi.fn(),
  warmToolsCache: vi.fn<(serverId: string) => Promise<void>>(async () => undefined),
  listMcpTools: vi.fn(),
  onToolsCacheUpdated: vi.fn(),
  mcpSubscriptionDispose: vi.fn(),
  findByIdOrName: vi.fn(),
  applicationGet: vi.fn(),
  applicationGetPath: vi.fn(),
  getShellEnv: vi.fn(),
  refreshShellEnv: vi.fn(),
  getBinaryPath: vi.fn(),
  getProxyEnvironment: vi.fn(),
  getPathStatus: vi.fn(),
  ensureAgentDataDirectory: vi.fn(),
  ensureAgentStorageDirectory: vi.fn(),
  buildPrompt: vi.fn(),
  buildMemoriesSection: vi.fn(),
  getAppLanguage: vi.fn(),
  loggerWarn: vi.fn(),
  approvalRegister: vi.fn(),
  recordToolExecutionTiming: vi.fn(),
  getTurnTrustedNotifyChannels: vi.fn(),
  platform: { isLinux: false, isMac: false },
  isWin: false,
  sandboxAvailability: vi.fn()
}))

vi.mock('../sandboxSettings', async (importOriginal) => ({
  ...(await importOriginal<typeof SandboxSettings>()),
  checkClaudeCodeSandboxAvailability: mocks.sandboxAvailability
}))

vi.mock('electron', () => ({
  app: { getVersion: vi.fn(() => '1.0.0-test') }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: vi.fn(() => ({ debug: vi.fn(), info: vi.fn(), warn: mocks.loggerWarn, error: vi.fn() }))
  }
}))

vi.mock('@main/ai/toolApproval/userDataSqliteGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof UserDataSqliteGuard>()),
  evaluateUserDataSqliteGuard: vi.fn(async () => undefined)
}))

vi.mock('@data/services/AgentService', () => ({
  agentService: { getAgent: mocks.getAgent }
}))

vi.mock('@data/services/AgentChannelService', () => ({
  agentChannelService: {
    findBySessionId: mocks.findBySessionId
  }
}))

vi.mock('@data/services/McpServerService', () => ({
  mcpServerService: {
    list: vi.fn(() => ({ items: [] })),
    onChanged: vi.fn(() => ({ dispose: vi.fn() })),
    getById: mocks.findByIdOrName,
    findByIdOrName: mocks.findByIdOrName
  }
}))

vi.mock('@data/services/ProviderService', () => ({
  providerService: { list: vi.fn(() => []) }
}))

vi.mock('@main/ai/skills/SkillService', () => ({
  skillService: {
    list: mocks.listSkills,
    listLocalFolderNames: mocks.listLocalSkillFolderNames,
    getSkillPluginDirectory: mocks.getSkillPluginDirectory
  }
}))

vi.mock('../skillDependencies', () => ({
  SKILL_TOOL_NAME: 'Skill',
  buildPluginDirectoryIndex: vi.fn(async () => new Map()),
  checkSkillRuntimeDependencies: mocks.checkSkillRuntimeDependencies
}))

vi.mock('@main/ai/agents/builtin/BuiltinAgentProvisioner', () => ({
  getBuiltinAgentPluginDirectory: mocks.getBuiltinAgentPluginDirectory,
  loadBuiltinAgentDefinition: mocks.loadBuiltinAgentDefinition,
  provisionBuiltinAgent: vi.fn()
}))

vi.mock('@main/ai/agents/prompt/promptContext', () => ({
  PromptBuilder: vi.fn(function () {
    return {
      buildPromptParts: mocks.buildPrompt,
      buildMemoriesSection: mocks.buildMemoriesSection
    }
  })
}))

vi.mock('@main/ai/mcp/createMcpBridgeServer', () => ({
  createMcpBridgeServer: mocks.createMcpBridgeServer
}))

vi.mock('@main/ai/tools/adapters/claudeCode/agentTools', () => ({
  createClaudeAgentToolPolicySnapshot: mocks.createToolPolicySnapshot
}))

// Plugin workspace context has its own suite; no plugins are registered here.
vi.mock('@main/ai/agents/prompt/pluginContext', () => ({ collectAgentPluginContext: async () => undefined }))

vi.mock('@application', async () => {
  const { createMockApplication } = await import('@test-mocks/main/application')
  const paths = createMockApplication().getPath
  return {
    application: {
      // Session-keyed live state always resolves to the one real service instance (created below),
      // so the many per-test `applicationGet` overrides don't each have to register it.
      get: (name: string) => {
        if (name === 'ClaudeCodeBinaryService') return { requireExecutable: () => '/sdk/claude' }
        if (name === 'AgentWorkspaceStorageService') return { isRelocationBlocked: () => false }
        if (name === 'ClaudeCodeSessionStateService') return sessionStateService
        if (name === 'AgentSessionRuntimeService') {
          try {
            return { getTurnTrustedNotifyChannels: mocks.getTurnTrustedNotifyChannels, ...mocks.applicationGet(name) }
          } catch {
            return { getTurnTrustedNotifyChannels: mocks.getTurnTrustedNotifyChannels }
          }
        }
        return mocks.applicationGet(name)
      },
      getPath: (key: string, filename?: string) =>
        key === 'feature.agents.command_parser_assets' ? paths(key, filename) : mocks.applicationGetPath(key, filename)
    }
  }
})

vi.mock('@main/core/platform', () => ({
  get isLinux() {
    return mocks.platform.isLinux
  },
  get isWin() {
    return mocks.isWin
  },
  get isMac() {
    return mocks.platform.isMac
  }
}))

vi.mock('@main/services/proxy/proxyEnv', () => ({
  CHERRY_NODE_PROXY_BYPASS_RULES_ENV: 'CHERRY_STUDIO_NODE_PROXY_BYPASS_RULES',
  CHERRY_NODE_PROXY_RULES_ENV: 'CHERRY_STUDIO_NODE_PROXY_RULES',
  getProxyEnvironment: mocks.getProxyEnvironment
}))

vi.mock('@main/utils/file', async (importOriginal) => ({
  ...(await importOriginal<typeof FileUtils>()),
  getPathStatus: mocks.getPathStatus,
  isPathInside: (child: string, parent: string) => {
    const relative = path.relative(path.resolve(parent), path.resolve(child))
    return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative)
  }
}))

vi.mock('@main/ai/agents/agentDataDirectory', () => ({
  ensureAgentDataDirectory: mocks.ensureAgentDataDirectory,
  ensureAgentStorageDirectory: mocks.ensureAgentStorageDirectory
}))

vi.mock('@main/i18n', async () => {
  const { default: english } = await import('@main/i18n/locales/en-us.json')
  return {
    getAppLanguage: mocks.getAppLanguage,
    t: (key: string, params?: Record<string, unknown>) => {
      if (params?.path) return `${key}:${params.path}`
      return (english as Record<string, string>)[key] ?? key
    }
  }
})

vi.mock('@main/utils/binaryResolver', () => ({
  getBinaryPath: mocks.getBinaryPath
}))

vi.mock('@main/utils/commandResolver', () => ({
  autoDiscoverGitBash: vi.fn(() => null)
}))

vi.mock('@main/utils/shellEnv', () => ({
  getShellEnv: mocks.getShellEnv,
  refreshShellEnv: mocks.refreshShellEnv
}))

vi.mock('@main/ai/toolApproval/ToolApprovalRegistry', () => ({
  toolApprovalRegistry: {
    abort: vi.fn(),
    register: mocks.approvalRegister
  }
}))

const {
  assertClaudeCodeWorkspaceDirectory,
  buildClaudeCodeSessionSettings: buildBeforeInit,
  buildClaudeSkillScope,
  disposeToolPolicySnapshot,
  prepareClaudeCodeWorkspaceDirectory,
  registerMcpSessionCatalogSync
} = await import('../settingsBuilder')
const { ClaudeCodeSessionStateService } = await import('../ClaudeCodeSessionStateService')
// One real instance per test file — the facade resolves it via application.get, and the real Maps
// preserve the warm-pool resolve-by-id semantics the Bug A/Bug B and dispose tests exercise.
const sessionStateService = new ClaudeCodeSessionStateService()

async function buildClaudeCodeSessionSettings(...args: Parameters<typeof buildBeforeInit>) {
  const settings = await buildBeforeInit(...args)
  if (settings.toolPolicySnapshot) settings.toolPolicySnapshot.permissionModePending = undefined
  return settings
}

async function listCherryTools(settings: { mcpServers?: Record<string, unknown> }) {
  const tools: Array<{ name: string }> = []
  for (const cfg of Object.values(settings.mcpServers ?? {})) {
    if (!cfg || typeof cfg !== 'object' || !('type' in cfg) || cfg.type !== 'sdk' || !('instance' in cfg)) continue
    const client = await connectMcpTestClient((cfg as McpSdkServerConfigWithInstance).instance)
    try {
      tools.push(...(await client.listTools()).tools)
    } finally {
      await client.close()
    }
  }
  return { tools }
}

function systemPromptText(systemPrompt: unknown): string {
  if (typeof systemPrompt === 'string') return systemPrompt
  if (Array.isArray(systemPrompt)) return systemPrompt.join('\n')
  if (systemPrompt && typeof systemPrompt === 'object' && 'append' in systemPrompt) {
    const append = (systemPrompt as { append?: unknown }).append
    return typeof append === 'string' ? append : ''
  }
  return ''
}

describe('buildClaudeCodeSessionSettings', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.approvalRegister.mockReturnValue(true)
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      instructions: 'Follow instructions.',
      model: 'anthropic::claude-sonnet',
      planModel: 'anthropic::claude-sonnet',
      smallModel: 'anthropic::claude-haiku',
      mcps: [],
      allowedTools: [],
      configuration: {}
    })
    mocks.findBySessionId.mockReturnValue(null)
    mocks.getTurnTrustedNotifyChannels.mockReturnValue(undefined)
    mocks.createToolPolicySnapshot.mockResolvedValue({
      resolve: vi.fn(),
      isDisabled: vi.fn(() => false),
      getPermissionMode: vi.fn(() => undefined),
      update: vi.fn(),
      setPermissionMode: vi.fn()
    })
    mocks.warmToolsCache.mockResolvedValue(undefined)
    mocks.listMcpTools.mockReturnValue([])
    mocks.onToolsCacheUpdated.mockReturnValue({ dispose: mocks.mcpSubscriptionDispose })
    mocks.findByIdOrName.mockImplementation((idOrName: string) => ({ id: idOrName, name: idOrName }))
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'PreferenceService') {
        return { get: vi.fn(() => undefined) }
      }
      if (name === 'McpCatalogService') {
        return {
          listTools: mocks.listMcpTools,
          warmToolsCache: mocks.warmToolsCache,
          onToolsCacheUpdated: mocks.onToolsCacheUpdated
        }
      }
      if (name === 'AgentSessionRuntimeService') {
        // Default to a live interactive turn so the approval path is exercised; the out-of-turn and
        // headless gates are asserted by tests that override this.
        return {
          getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
          recordToolExecutionTiming: mocks.recordToolExecutionTiming
        }
      }
      throw new Error(`Unexpected application.get(${name})`)
    })
    // The per-session snapshot registry is service-held state shared across tests; reset session-1
    // (reused throughout) so each build creates a fresh snapshot instead of refreshing a prior
    // test's instance. Must run after the application.get implementation above is in place.
    disposeToolPolicySnapshot('session-1')
    mocks.applicationGetPath.mockImplementation((key: string) => `/app/${key}`)
    mocks.platform.isLinux = false
    mocks.platform.isMac = false
    mocks.sandboxAvailability.mockResolvedValue({ available: false, reason: 'not under test' })
    mocks.getShellEnv.mockResolvedValue({})
    mocks.refreshShellEnv.mockResolvedValue({})
    mocks.getBinaryPath.mockResolvedValue('/usr/local/bin/bun')
    mocks.getProxyEnvironment.mockReturnValue({})
    mocks.getPathStatus.mockResolvedValue({ ok: true, kind: 'directory' })
    mocks.ensureAgentDataDirectory.mockImplementation(async (root: string, agentId: string) => path.join(root, agentId))
    mocks.buildPrompt.mockResolvedValue({ base: { kind: 'native' }, context: 'soul prompt' })
    mocks.getAppLanguage.mockReturnValue('en-US')
    mocks.isWin = false
    mocks.listSkills.mockResolvedValue([])
    mocks.listLocalSkillFolderNames.mockResolvedValue([])
    mocks.getSkillPluginDirectory.mockReturnValue('/app/feature.agents.claude.root')
    mocks.checkSkillRuntimeDependencies.mockResolvedValue({})
    mocks.getBuiltinAgentPluginDirectory.mockReturnValue(undefined)
    mocks.loadBuiltinAgentDefinition.mockReturnValue(undefined)
  })

  it('keeps Support feedback independent of diagnostics and removes it only with Feedback', async () => {
    const priorGet = mocks.applicationGet.getMockImplementation()!
    mocks.applicationGet.mockImplementation((name: string) =>
      name === 'PreferenceService' ? MockMainPreferenceServiceExport.preferenceService : priorGet(name)
    )
    mocks.loadBuiltinAgentDefinition.mockReturnValue({ skills: ['cherry-assistant-guide', 'cherry-studio-feedback'] })
    const scope = () =>
      buildClaudeSkillScope(
        { id: 'support-1', configuration: { builtin_role: 'support' }, disabledTools: [] } as never,
        '/workspace',
        false
      )
    try {
      expect((await scope()).skills).toContainEqual(expect.stringMatching(/:cherry-studio-feedback$/))
      mockBuiltinPlugins(['builtin.extensions'])
      expect((await scope()).skills).toContainEqual(expect.stringMatching(/:cherry-studio-feedback$/))
      mockBuiltinPlugins(['builtin.app'])
      expect((await scope()).skills).toEqual([])
    } finally {
      mockBuiltinPlugins([])
      mocks.applicationGet.mockImplementation(priorGet)
    }
  })

  it('preserves managed CLI paths from the login-shell environment', async () => {
    mocks.getShellEnv.mockResolvedValue({
      PATH: '/managed/shims:/usr/bin',
      MISE_DATA_DIR: '/managed',
      MISE_CONFIG_DIR: '/managed/config',
      MISE_CACHE_DIR: '/managed/cache',
      MISE_STATE_DIR: '/managed/state',
      MISE_SHIMS_DIR: '/managed/shims'
    })

    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )

    expect(settings.env).toMatchObject({
      PATH: '/managed/shims:/usr/bin',
      MISE_DATA_DIR: '/managed',
      MISE_CONFIG_DIR: '/managed/config',
      MISE_CACHE_DIR: '/managed/cache',
      MISE_STATE_DIR: '/managed/state',
      MISE_SHIMS_DIR: '/managed/shims'
    })
  })

  it('preserves the running Linux desktop session bus when the login shell omits it', async () => {
    mocks.platform.isLinux = true
    mocks.getShellEnv.mockResolvedValue({ PATH: '/usr/bin' })
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', 'unix:path=/flatpak/session-bus')

    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )

    expect(settings.env!.DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/flatpak/session-bus')
  })

  it('uses the Linux desktop session bus from the login shell when the parent environment omits it', async () => {
    mocks.platform.isLinux = true
    mocks.getShellEnv.mockResolvedValue({
      PATH: '/usr/bin',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/shell/session-bus'
    })
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', undefined)

    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )

    expect(settings.env!.DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/shell/session-bus')
  })

  it.each([undefined, '', '   '])(
    'fails before starting Claude Code when the login shell session bus address is %j',
    async (shellAddress) => {
      mocks.platform.isLinux = true
      mocks.getShellEnv.mockResolvedValue({ PATH: '/usr/bin', DBUS_SESSION_BUS_ADDRESS: shellAddress })
      vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', undefined)

      await expect(
        buildClaudeCodeSessionSettings(
          {
            id: 'session-1',
            agentId: 'agent-1',
            workspace: { type: 'user', path: '/workspace/project' }
          } as never,
          {} as never
        )
      ).rejects.toMatchObject({
        name: 'ClaudeCodeSessionBusUnavailableError',
        i18nKey: 'claude_code_session_bus_missing',
        detailI18nKey: 'claude_code_session_bus_missing_detail'
      })
    }
  )

  it.each(['PostToolUse', 'PostToolUseFailure'] as const)(
    'captures %s duration through the live Agent runtime owner',
    async (hookEventName) => {
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: 'session-1',
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      const hook = settings.hooks?.[hookEventName]?.[0]?.hooks[0]

      await hook?.(
        {
          hook_event_name: hookEventName,
          tool_use_id: 'tool-1',
          tool_name: 'Bash',
          duration_ms: 750
        } as never,
        'tool-use-1',
        { signal: { aborted: false } } as never
      )

      expect(mocks.recordToolExecutionTiming).toHaveBeenCalledWith('session-1', {
        toolCallId: 'tool-1',
        toolName: 'Bash',
        durationMs: 750
      })
    }
  )

  it.each([
    { configuration: undefined, expected: 'default' },
    { configuration: {}, expected: 'default' },
    { configuration: { permission_mode: 'auto' }, expected: 'auto' }
  ])(
    'keeps the Cherry permission policy when SDK defaults change: $configuration',
    async ({ configuration, expected }) => {
      mocks.getAgent.mockReturnValue({ ...mocks.getAgent(), configuration })
      const settings = await buildClaudeCodeSessionSettings(
        { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
        {} as never
      )

      expect(settings.permissionMode).toBe(expected)
    }
  )

  it('overrides the SDK default 30-day cleanup for Cherry-managed sessions', async () => {
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )

    expect(settings.settings).toMatchObject({ cleanupPeriodDays: 365_000 })
  })

  it('excludes personal Claude instructions from the ancestor walk while allowing workspace settings', async () => {
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )

    expect(settings.settings).toMatchObject({
      claudeMdExcludes: ['/app/external.claude.config/CLAUDE.md', '/app/external.claude.config/rules/**']
    })
    expect(settings.settingSources).toContain('project')
  })

  it('only overrides commit attribution when the preference explicitly turns it off', async () => {
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }
    const priorGet = mocks.applicationGet.getMockImplementation()!
    // Route the shared preference mock in so the shipping default decides the first assertion.
    // The pane browser stays off to match the stub every neighbouring test builds against.
    MockMainPreferenceServiceUtils.setPreferenceValue('app.browser.agent_control.enabled', false)
    mocks.applicationGet.mockImplementation((name: string) =>
      name === 'PreferenceService' ? MockMainPreferenceServiceExport.preferenceService : priorGet(name)
    )

    try {
      const attributed = await buildClaudeCodeSessionSettings(session as never, {} as never)
      expect(attributed.settings).not.toHaveProperty('attribution')

      MockMainPreferenceServiceUtils.setPreferenceValue('agent.commit_attribution.enabled', false)
      const hidden = await buildClaudeCodeSessionSettings(session as never, {} as never)
      expect(hidden.settings).toMatchObject({ attribution: { commit: '', pr: '' } })
    } finally {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.browser.agent_control.enabled', true)
      MockMainPreferenceServiceUtils.setPreferenceValue('agent.commit_attribution.enabled', true)
    }
  })

  async function runSkillDependencyHook(hookName: 'toolGuardHook' | 'skillDependencyAdvisoryHook') {
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )

    const hook = settings.hooks?.PreToolUse?.flatMap((group) => group.hooks).find(
      (candidate) => candidate.name === hookName
    )
    return hook?.(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Skill',
        tool_input: { skill: 'parallel-web-search', args: 'latest React release' }
      } as never,
      'tool-use-1',
      {} as never
    )
  }

  it('blocks both approval paths until init and enforces the same guard on inline shell commands', async () => {
    const settings = await buildBeforeInit(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never
    )
    const snapshot = settings.toolPolicySnapshot!
    const invoke = async (event: 'PreToolUse' | 'PreSkillShellCommand') =>
      settings.hooks?.[event]?.[0]?.hooks[0](
        { hook_event_name: event, tool_name: 'Bash', tool_input: { command: 'pwd' } } as never,
        'tool-1',
        { signal: new AbortController().signal }
      )
    expect(await invoke('PreToolUse')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    expect(
      await settings.canUseTool?.('Bash', { command: 'pwd' }, {
        signal: new AbortController().signal,
        toolUseID: 'tool-1'
      } as never)
    ).toMatchObject({ behavior: 'deny' })
    snapshot.permissionModePending = undefined
    expect(await invoke('PreSkillShellCommand')).toEqual({})
    vi.spyOn(snapshot, 'isDisabled').mockImplementation((tool) => tool === 'Bash')
    expect(await invoke('PreSkillShellCommand')).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreSkillShellCommand', permissionDecision: 'deny' }
    })
  })

  it('denies a skill before forked execution when a declared dependency is provably absent', async () => {
    mocks.checkSkillRuntimeDependencies.mockResolvedValue({
      deny: 'Skill "parallel-web-search" cannot run: its forked subagent "parallel:parallel-subagent" is not installed.'
    })

    expect(await runSkillDependencyHook('toolGuardHook')).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          'Skill "parallel-web-search" cannot run: its forked subagent "parallel:parallel-subagent" is not installed.'
      }
    })
  })

  it('lets an unresolved dependency through as context instead of a permission decision', async () => {
    mocks.checkSkillRuntimeDependencies.mockResolvedValue({
      warning: 'Skill "parallel-web-search" may be missing runtime dependencies.'
    })

    expect(await runSkillDependencyHook('skillDependencyAdvisoryHook')).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: 'Skill "parallel-web-search" may be missing runtime dependencies.'
      }
    })
  })

  it.each([undefined, 'support'])('enables native AGENTS.md alongside CLAUDE.md (role: %s)', async (builtinRole) => {
    mocks.getAgent.mockReturnValue({
      ...mocks.getAgent(),
      configuration: { builtin_role: builtinRole }
    })

    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )

    expect(settings.settings).toMatchObject({
      pluginConfigs: {
        'agents-md@builtin': { options: { instructionFiles: 'claude-md-and-agents-md' } }
      }
    })
    expect(settings.settingSources).toEqual(builtinRole === 'support' ? [] : ['user', 'project', 'local'])
  })

  // The 400 this whole path exists to prevent: a turn is billed `input + max_tokens` against the
  // context limit, so the declared budget plus the pinned request must never exceed the window.
  it.each([
    ['1M window, cap restating it (deepseek-v4-pro)', 1_048_600, 1_048_600],
    ['1M window, real 393K cap (deepseek-v4-flash)', 1_048_576, 393_216],
    ['1M window, no declared cap', 1_048_576, undefined],
    ['256K window, 64K cap', 262_144, 64_000],
    ['128K window, cap at half the window', 128_000, 64_000],
    ['exactly at the Claude Code floor', 100_000, 8_192]
  ])('keeps the budget plus its pinned request inside the window (%s)', async (_l, contextWindow, maxOutputTokens) => {
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      { contextWindow, maxOutputTokens }
    )

    const budget = (settings.settings as { autoCompactWindow?: number }).autoCompactWindow ?? 0
    const pinned = Number(settings.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS)
    // The window is declared as itself; only the budget carries the reservation.
    expect(settings.env).toMatchObject({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(contextWindow) })
    expect(pinned).toBeGreaterThanOrEqual(8_192)
    // 33,000 is the CLI's own reserve, which moves the trigger below the declared budget.
    expect(budget - 33_000 + pinned).toBeLessThanOrEqual(contextWindow)
  })

  // #18318: the budget subtracted the model's declared cap whole, which for the 83 catalog entries
  // that restate their context window drove it to zero and floored a 1M model at 100K.
  it('does not collapse a 1M model to the compaction floor', async () => {
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      { contextWindow: 1_048_600, maxOutputTokens: 1_048_600 }
    )

    expect((settings.settings as { autoCompactWindow?: number }).autoCompactWindow).toBeGreaterThan(800_000)
  })

  // The CLI has no table for third-party models, so without the pin they would request its generic
  // 32,000 however much the model actually supports.
  it('pins a third-party output cap the CLI cannot know', async () => {
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      { contextWindow: 1_048_576, maxOutputTokens: 65_536 }
    )

    expect(settings.env).toMatchObject({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: '65536' })
  })

  it.each([
    [262144, undefined, 32000, 225541, undefined],
    [128000, undefined, 32000, 225541, undefined],
    [8192, undefined, 8192, 248872, undefined],
    [128000, 55, 32000, 225541, '59'],
    [128000, 95, 32000, 225541, '100']
  ] as const)(
    'budgets a 262144 window with cap %i and task percentage %s',
    async (maxOutputTokens, compactionPercent, output, window, pct) => {
      const settings = await buildClaudeCodeSessionSettings(
        { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
        {} as never,
        { contextWindow: 262144, maxOutputTokens, compactionPercent }
      )
      expect(settings.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe(String(output))
      expect(settings.settings).toMatchObject({ autoCompactWindow: window })
      expect(settings.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe(pct)
    }
  )

  it('caps an explicit output override at the CLI maximum and preserves an explicit trigger', async () => {
    mocks.getAgent.mockReturnValue({
      ...mocks.getAgent(),
      configuration: { env_vars: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '200000', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60' } }
    })
    const settings = await buildClaudeCodeSessionSettings(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never,
      { contextWindow: 262144, maxOutputTokens: 8192, compactionPercent: 55 }
    )
    expect(settings.env).toMatchObject({
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128000',
      CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60'
    })
    expect(settings.settings).toMatchObject({ autoCompactWindow: 131461 })
  })

  // #22332: an endpoint that caps max_tokens below the CLI ceiling must not receive a higher pin,
  // while every other provider keeps the CLI's own 128,000 ceiling.
  it('caps an explicit output override at the endpoint maximum for that endpoint only', async () => {
    mocks.getAgent.mockReturnValue({
      ...mocks.getAgent(),
      model: 'xai::grok-4.6',
      configuration: { env_vars: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '500000' } }
    })
    const capped = await buildClaudeCodeSessionSettings(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never,
      { contextWindow: 262144, maxOutputTokens: 8192 }
    )
    expect(capped.env).toMatchObject({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: '65536' })

    mocks.getAgent.mockReturnValue({
      ...mocks.getAgent(),
      model: 'anthropic::claude-sonnet',
      configuration: { env_vars: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '500000' } }
    })
    const kept = await buildClaudeCodeSessionSettings(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never,
      { contextWindow: 262144, maxOutputTokens: 8192 }
    )
    expect(kept.env).toMatchObject({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128000' })
  })

  it('limits the default output reservation on a 1M window', async () => {
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      { contextWindow: 1_048_576, maxOutputTokens: 393_216 }
    )

    expect(settings.env).toMatchObject({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: '65536' })
  })

  it('applies the task compaction percentage and lets an agent env override win', async () => {
    // No context window declared — the percentage still applies.
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      { compactionPercent: 55 }
    )
    expect(settings.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('55')

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      instructions: 'Follow instructions.',
      model: 'anthropic::claude-sonnet',
      planModel: 'anthropic::claude-sonnet',
      smallModel: 'anthropic::claude-haiku',
      mcps: [],
      allowedTools: [],
      configuration: { env_vars: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60' } }
    })
    const overridden = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      {}
    )
    expect(overridden.env).toMatchObject({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60' })

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      instructions: 'Follow instructions.',
      model: 'anthropic::claude-sonnet',
      planModel: 'anthropic::claude-sonnet',
      smallModel: 'anthropic::claude-haiku',
      mcps: [],
      allowedTools: [],
      configuration: { auto_compact_pct: 50 }
    })
    const configured = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      {}
    )
    expect(configured.env).toMatchObject({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' })
  })

  it('gives the saved percentage precedence over a login-shell export', async () => {
    // CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=65 exported from the login shell must not
    // override the agent's saved 50 - the editor owns this value.
    mocks.getShellEnv.mockResolvedValue({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '65' })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      instructions: 'Follow instructions.',
      model: 'anthropic::claude-sonnet',
      planModel: 'anthropic::claude-sonnet',
      smallModel: 'anthropic::claude-haiku',
      mcps: [],
      allowedTools: [],
      configuration: { auto_compact_pct: 50 }
    })
    const saved = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      {}
    )
    expect(saved.env).toMatchObject({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' })

    // An explicit agent env_vars entry still wins over both.
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      instructions: 'Follow instructions.',
      model: 'anthropic::claude-sonnet',
      planModel: 'anthropic::claude-sonnet',
      smallModel: 'anthropic::claude-haiku',
      mcps: [],
      allowedTools: [],
      configuration: { env_vars: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60' }, auto_compact_pct: 50 }
    })
    const explicit = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      {}
    )
    expect(explicit.env).toMatchObject({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60' })
  })

  it('keeps an inherited login-shell percentage when the agent field is blank', async () => {
    mocks.getShellEnv.mockResolvedValue({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '65' })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      instructions: 'Follow instructions.',
      model: 'anthropic::claude-sonnet',
      planModel: 'anthropic::claude-sonnet',
      smallModel: 'anthropic::claude-haiku',
      mcps: [],
      allowedTools: [],
      configuration: {}
    })
    const inherited = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      {}
    )
    expect(inherited.env).toMatchObject({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '65' })
    mocks.getShellEnv.mockResolvedValue({})
  })

  it('floors the budget at the Claude Code minimum instead of dropping the setting', async () => {
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      { contextWindow: 128_000 }
    )

    // The declared 64,000 plus a floored budget would outrun the window, so the request is held to
    // the CLI default and the budget floors rather than being omitted.
    expect(settings.settings).toMatchObject({ autoCompactEnabled: true, autoCompactWindow: 100_000 })
    expect(settings.env).toMatchObject({
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '128000'
    })
  })

  it('clamps the auto-compact window above Claude Code limits without shrinking the declared window', async () => {
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      // Wide enough that the budget would exceed the SDK's accepted maximum.
      { contextWindow: 2_000_000 }
    )

    expect((settings.settings as { autoCompactWindow?: number }).autoCompactWindow).toBe(1_000_000)
    expect(settings.env).toMatchObject({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '2000000' })
  })

  it.each([undefined, 64_000, 99_999])(
    'omits a model context window below Claude Code limits (%s)',
    async (contextWindow) => {
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: 'session-1',
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never,
        { contextWindow }
      )

      expect(settings.settings).toMatchObject({ autoCompactEnabled: true })
      expect(settings.settings).not.toHaveProperty('autoCompactWindow')
      expect(settings.env).not.toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS')
      // Without a budget there is nothing to reserve against, so the CLI keeps its own output default.
      expect(settings.env).not.toHaveProperty('CLAUDE_CODE_MAX_OUTPUT_TOKENS')
    }
  )

  // The SDK rejects a window outside 100K-1M, so both boundaries must land inside it.
  it.each([100_000, 1_000_000])('accepts the inclusive Claude Code boundary %i', async (contextWindow) => {
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      { contextWindow }
    )

    const budget = (settings.settings as { autoCompactWindow?: number }).autoCompactWindow
    expect(budget).toBeGreaterThanOrEqual(100_000)
    expect(budget).toBeLessThanOrEqual(1_000_000)
    // At the inclusive floor the window leaves no room above the budget; the request must stay
    // usable rather than collapse to a token.
    expect(settings.env).toMatchObject({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(contextWindow) })
  })

  // The CLI clamps `max_tokens` here, so pinning anything higher would reserve room no request can
  // consume — which is how a catalog cap that restates the window used to reach the budget.
  it('preserves an explicit maximum context window environment override', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      instructions: 'Follow instructions.',
      model: 'anthropic::claude-sonnet',
      planModel: 'anthropic::claude-sonnet',
      smallModel: 'anthropic::claude-haiku',
      mcps: [],
      allowedTools: [],
      configuration: { env_vars: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '131072' } }
    })

    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      { contextWindow: 256_000 }
    )

    // The explicit override wins for the env var; the budget still tracks the real window.
    expect(settings.env).toMatchObject({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '131072' })
    expect((settings.settings as { autoCompactWindow?: number }).autoCompactWindow).toBeGreaterThan(131_072)
  })

  it('mounts the pane browser while excluding only a duplicate built-in bridge from the captured snapshot', async () => {
    const service = new BrowserSessionService()
    MockMainPreferenceServiceUtils.setPreferenceValue('app.browser.agent_control.enabled', true)
    const priorGet = mocks.applicationGet.getMockImplementation()!
    mocks.applicationGet.mockImplementation((name: string) =>
      name === 'BrowserSessionService'
        ? service
        : name === 'PreferenceService'
          ? MockMainPreferenceServiceExport.preferenceService
          : priorGet(name)
    )
    const agent = { ...mocks.getAgent(), mcps: ['legacy-browser', 'remote-browser'] }
    const snapshot = new Map([
      ['legacy-browser', { id: 'legacy-browser', name: '@cherry/browser', type: 'inMemory' }],
      [
        'remote-browser',
        { id: 'remote-browser', name: '@cherry/browser', type: 'streamableHttp', baseUrl: 'https://example.com/mcp' }
      ]
    ])
    mocks.findByIdOrName.mockReturnValue({ id: 'legacy-browser', name: 'edited', type: 'stdio' })
    try {
      const settings = await buildClaudeCodeSessionSettings(
        { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
        {} as never,
        { mcpServerSnapshots: snapshot as never },
        agent
      )
      expect(settings.mcpServers?.automation).toBeDefined()
      expect(settings.mcpServers?.['legacy-browser']).toBeUndefined()
      expect(settings.mcpServers?.['remote-browser']).toBeDefined()
      expect(settings.allowedTools).toEqual(expect.arrayContaining(['mcp__automation__js', 'mcp__automation__reset']))
      expect(settings.allowedTools).not.toContain('mcp__browser__*')
    } finally {
      await service._doStop()
    }
  })

  it('whitelists by directory name only, excludes disabled, never lets a shared SKILL.md name leak through', async () => {
    mocks.listSkills.mockResolvedValue([
      // Enabled and disabled skills deliberately share a SKILL.md `name` ('pdf').
      // The whitelist must key on the unique folderName so the disabled skill
      // is not un-hidden by the enabled one's name.
      { id: 'skill-1', folderName: 'pdf-tools', name: 'pdf', isEnabled: true },
      { id: 'skill-2', folderName: 'pdf-legacy', name: 'pdf', isEnabled: false }
    ])
    // Workspace project skill under cwd/.claude/skills — must be in the whitelist or the
    // SDK filters the user's own project skill out. Keyed by its directory name (filename).
    mocks.listLocalSkillFolderNames.mockResolvedValue(['my-project-skill'])
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)

    expect(settings.skills).toEqual(['pdf-tools', 'my-project-skill'])
    expect(settings.skills).not.toContain('pdf') // shared SKILL.md name never whitelisted
    expect(settings.skills).not.toContain('pdf-legacy') // disabled skill excluded
    expect(settings.skills?.some((skill) => path.isAbsolute(skill))).toBe(false)
  })

  describe('managed skill working directories', () => {
    let root: string
    let workspace: string
    let library: string
    let mirror: string
    let installed: string
    let mirrored: string
    let outside: string

    beforeEach(async () => {
      root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'claude-skill-roots-')))
      workspace = path.join(root, 'workspace')
      library = path.join(root, 'Skills')
      mirror = path.join(root, 'Agents', '.claude', 'skills')
      installed = path.join(library, 'enabled-skill')
      mirrored = path.join(mirror, 'enabled-skill')
      outside = path.join(root, 'outside')
      await Promise.all(
        [workspace, installed, mirrored, outside, path.join(library, 'disabled-skill')].map((directory) =>
          mkdir(directory, { recursive: true })
        )
      )
      await writeFile(path.join(library, 'file-not-directory'), '')
      mocks.applicationGetPath.mockImplementation((key: string, filename?: string) => {
        const base =
          key === 'feature.agents.skills' ? library : key === 'feature.agents.claude.skills' ? mirror : `/app/${key}`
        return filename ? path.join(base, filename) : base
      })
      mocks.listSkills.mockResolvedValue([
        { folderName: 'enabled-skill', isEnabled: true, source: 'local' },
        { folderName: 'enabled-skill', isEnabled: true, source: 'local' },
        { folderName: 'disabled-skill', isEnabled: false, source: 'local' },
        { folderName: 'missing-skill', isEnabled: true, source: 'local' },
        { folderName: 'file-not-directory', isEnabled: true, source: 'local' },
        { folderName: 'replaced-skill', isEnabled: true, source: 'local' },
        { folderName: '', isEnabled: true, source: 'local' }
      ])
    })

    afterEach(async () => {
      await rm(root, { recursive: true, force: true })
    })

    const build = () =>
      buildClaudeCodeSessionSettings(
        { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: workspace } } as never,
        {} as never
      )

    it('gives the Full Access SDK only persistent folders for enabled user skills', async () => {
      mocks.getAgent.mockReturnValue({ ...mocks.getAgent(), configuration: { permission_mode: 'bypassPermissions' } })
      await symlink(outside, path.join(library, 'replaced-skill'), 'junction')
      await symlink(outside, path.join(mirror, 'replaced-skill'), 'junction')
      const options = createClaudeCodeQueryOptions({ modelId: 'claude-sonnet', settings: await build() })

      expect(options.permissionMode).toBe('bypassPermissions')
      expect(options.additionalDirectories).toEqual([path.join('/app/feature.agents.data', 'agent-1'), installed])
    })

    it('directs tools to the installed skill instead of its detached discovery copy', async () => {
      const settings = await build()

      expect(settings.systemPrompt).toMatchObject({
        append: expect.stringContaining(JSON.stringify(installed))
      })
    })

    it.each(['Write', 'Edit'])('retains normal approval for %s on a detached user skill copy', async (tool) => {
      const decide = fileDecision(await build())

      await expect(decide(tool, path.join(mirrored, 'reference.md'))).resolves.toBe('ask')
      await expect(decide(tool, path.join(installed, 'reference.md'))).resolves.toBeUndefined()
    })

    it('keeps built-in skills discoverable without adding their shared directories to the Full Access SDK query', async () => {
      mocks.getAgent.mockReturnValue({ ...mocks.getAgent(), configuration: { permission_mode: 'bypassPermissions' } })
      await Promise.all(
        [library, mirror].map((parent) => mkdir(path.join(parent, 'builtin-skill'), { recursive: true }))
      )
      mocks.listSkills.mockResolvedValue([
        { folderName: 'builtin-skill', isEnabled: true, source: 'builtin' },
        { folderName: 'enabled-skill', isEnabled: true, source: 'local' }
      ])
      const settings = await build()
      const options = createClaudeCodeQueryOptions({ modelId: 'claude-sonnet', settings })

      expect(options.skills).toEqual(['builtin-skill', 'enabled-skill'])
      expect(options.additionalDirectories).toEqual([path.join('/app/feature.agents.data', 'agent-1'), installed])
    })

    it.each(['Write', 'Edit'])('retains approval for %s on a shared built-in skill mirror', async (tool) => {
      mocks.listSkills.mockResolvedValue([{ folderName: 'enabled-skill', isEnabled: true, source: 'builtin' }])
      const decide = fileDecision(await build())

      await expect(decide(tool, path.join(mirrored, 'reference.md'))).resolves.toBe('ask')
    })

    it('keeps enabled plugin-owned skills discoverable without granting write access to package directories', async () => {
      const packagesRoot = path.join(root, 'packages')
      const packageSkillDir = path.join(packagesRoot, 'acme-tools', 'skills', 'lint')
      await mkdir(packageSkillDir, { recursive: true })
      await writeFile(path.join(packageSkillDir, 'SKILL.md'), '# Lint')
      mocks.applicationGetPath.mockImplementation((key: string, filename?: string) => {
        const base =
          key === 'feature.agents.skills'
            ? library
            : key === 'feature.agents.claude.skills'
              ? mirror
              : key === 'feature.plugins.packages'
                ? packagesRoot
                : `/app/${key}`
        return filename ? path.join(base, filename) : base
      })
      mocks.getAgent.mockReturnValue({ ...mocks.getAgent(), configuration: { permission_mode: 'bypassPermissions' } })
      mocks.listSkills.mockResolvedValue([
        {
          folderName: 'acme-tools--lint',
          isEnabled: true,
          source: 'plugin',
          sourcePluginId: 'acme-tools',
          sourcePluginSkillPath: 'skills/lint'
        }
      ])

      const settings = await build()
      const options = createClaudeCodeQueryOptions({ modelId: 'claude-sonnet', settings })
      const decide = fileDecision(settings)

      expect(options.skills).toEqual(['acme-tools--lint'])
      expect(options.additionalDirectories).toEqual([path.join('/app/feature.agents.data', 'agent-1')])
      expect(JSON.stringify(settings.systemPrompt)).not.toContain('Managed Skill Directories')
      await expect(decide('Write', path.join(packageSkillDir, 'SKILL.md'))).resolves.toBe('ask')
      await expect(decide('Edit', path.join(packageSkillDir, 'SKILL.md'))).resolves.toBe('ask')
    })

    it('does not add host skill folders for sealed agents', async () => {
      mocks.getAgent.mockReturnValue({ ...mocks.getAgent(), configuration: { builtin_role: 'support' } })
      const settings = await build()

      expect(settings.additionalDirectories).toEqual([path.join('/app/feature.agents.data', 'agent-1')])
      expect(settings.settingSources).toEqual([])
      expect(JSON.stringify(settings.systemPrompt)).not.toContain('Managed Skill Directories')
    })

    function fileDecision(settings: Awaited<ReturnType<typeof build>>) {
      const hook = settings.hooks?.PreToolUse?.[0]?.hooks.find((candidate) => candidate.name === 'toolGuardHook')
      expect(hook).toBeDefined()
      return async (toolName: string, filePath: string) => {
        const result = await hook!(
          { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: { file_path: filePath } } as never,
          'tool-use-1',
          {} as never
        )
        return (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
          ?.permissionDecision
      }
    }

    it('uses real paths for skill file operations without allowing disabled skills or symlink escapes', async () => {
      await symlink(outside, path.join(installed, 'escape'), 'junction')
      await rm(mirrored, { recursive: true })
      await symlink(installed, mirrored, 'junction')
      const settings = await build()
      const decide = fileDecision(settings)

      for (const tool of ['Read', 'Write', 'Edit']) {
        await expect(decide(tool, path.join(mirrored, 'reference.md'))).resolves.toBeUndefined()
        await expect(decide(tool, path.join(library, 'disabled-skill', 'reference.md'))).resolves.toBe('ask')
        await expect(decide(tool, path.join(installed, 'escape', 'private.txt'))).resolves.toBe('ask')
        await expect(decide(tool, path.join(outside, 'private.txt'))).resolves.toBe('ask')
      }
      expect(settings.additionalDirectories).toEqual([path.join('/app/feature.agents.data', 'agent-1'), installed])
    })

    it('keeps ordinary skill Bash available in Full Access and retains mandatory command denials', async () => {
      mocks.getAgent.mockReturnValue({ ...mocks.getAgent(), configuration: { permission_mode: 'bypassPermissions' } })
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: () => ({ approval: 'auto' }),
        isDisabled: () => false,
        getPermissionMode: () => 'bypassPermissions',
        update: vi.fn(),
        setPermissionMode: vi.fn()
      })
      const settings = await build()
      const options = { signal: new AbortController().signal, toolUseID: 'tool-use-1', requestId: 'request-1' }
      const script = { command: `bash "${path.join(installed, 'run.sh').replaceAll('\\', '/')}"` }

      await expect(settings.canUseTool!('Bash', script, options)).resolves.toEqual({
        behavior: 'allow',
        updatedInput: script
      })
      await expect(settings.canUseTool!('Bash', { command: 'mise use --global node' }, options)).resolves.toMatchObject(
        {
          behavior: 'deny',
          message: expect.stringContaining('direct mise mutation')
        }
      )
    })
  })

  it('keeps Task management available on newer models while leaving TodoWrite disabled', async () => {
    const settings = await buildClaudeCodeSessionSettings(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never
    )

    expect(settings.allowedTools).toEqual(expect.arrayContaining(['TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList']))
    expect(settings.allowedTools).not.toContain('TodoWrite')
    expect(settings.disallowedTools).toContain('TodoWrite')
  })

  it('defaults ENABLE_TOOL_SEARCH to auto', async () => {
    mocks.getShellEnv.mockResolvedValue({})
    const settings = await buildClaudeCodeSessionSettings(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never
    )

    expect(settings.env?.ENABLE_TOOL_SEARCH).toBe('auto')
  })

  it.each([
    ['false', 'false'],
    ['true', 'true'],
    ['auto:5', 'auto:5'],
    [' FALSE ', 'false']
  ])('honors an explicit agent ENABLE_TOOL_SEARCH override %s', async (override, expected) => {
    mocks.getShellEnv.mockResolvedValue({})
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      instructions: 'Follow instructions.',
      model: 'anthropic::claude-sonnet',
      planModel: 'anthropic::claude-sonnet',
      smallModel: 'anthropic::claude-haiku',
      mcps: [],
      allowedTools: [],
      configuration: { env_vars: { ENABLE_TOOL_SEARCH: override } }
    })
    const settings = await buildClaudeCodeSessionSettings(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never
    )

    expect(settings.env?.ENABLE_TOOL_SEARCH).toBe(expected)
  })

  it('prefers a valid login-shell ENABLE_TOOL_SEARCH over the auto default', async () => {
    mocks.getShellEnv.mockResolvedValue({ ENABLE_TOOL_SEARCH: 'false' })
    const settings = await buildClaudeCodeSessionSettings(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never
    )

    expect(settings.env?.ENABLE_TOOL_SEARCH).toBe('false')
  })

  it('ignores an invalid agent ENABLE_TOOL_SEARCH override and keeps the default', async () => {
    mocks.getShellEnv.mockResolvedValue({})
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      instructions: 'Follow instructions.',
      model: 'anthropic::claude-sonnet',
      planModel: 'anthropic::claude-sonnet',
      smallModel: 'anthropic::claude-haiku',
      mcps: [],
      allowedTools: [],
      configuration: { env_vars: { ENABLE_TOOL_SEARCH: 'sometimes' } }
    })
    const settings = await buildClaudeCodeSessionSettings(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never
    )

    expect(settings.env?.ENABLE_TOOL_SEARCH).toBe('auto')
  })

  it('unsets ENABLE_TOOL_SEARCH for an explicit empty agent override', async () => {
    mocks.getShellEnv.mockResolvedValue({})
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      instructions: 'Follow instructions.',
      model: 'anthropic::claude-sonnet',
      planModel: 'anthropic::claude-sonnet',
      smallModel: 'anthropic::claude-haiku',
      mcps: [],
      allowedTools: [],
      configuration: { env_vars: { ENABLE_TOOL_SEARCH: '' } }
    })
    const settings = await buildClaudeCodeSessionSettings(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never
    )

    expect(settings.env).not.toHaveProperty('ENABLE_TOOL_SEARCH')
  })

  it('skips SDK-incompatible skill names without renaming or dropping valid skills', async () => {
    const invalidNames = [
      '',
      ' padded',
      'trailing ',
      'bad(name)',
      'bad,name',
      'bad\nname',
      'bad\u007fname',
      '*',
      'plugin:*',
      'name *',
      '/name',
      'bad\\\\name',
      'name\\',
      '\ud800'
    ]
    const validNames = ['pdf-tools', 'my skill', '技能', 'plugin:skill', 'emoji-😀']
    mocks.listSkills.mockResolvedValue([
      { folderName: 'managed,bad', isEnabled: true },
      { folderName: 'managed-good', isEnabled: true },
      { folderName: 'disabled', isEnabled: false }
    ])
    mocks.listLocalSkillFolderNames.mockResolvedValue([...invalidNames, ...validNames, 'managed-good'])
    const settings = await buildClaudeCodeSessionSettings(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never
    )

    expect(settings.skills).toEqual(['managed-good', ...validNames])
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping'),
      expect.objectContaining({ agentId: 'agent-1', cwd: '/workspace/project', skillName: 'managed,bad' })
    )
  })

  it('keeps an empty skill whitelist when every discovered name is incompatible', async () => {
    mocks.listLocalSkillFolderNames.mockResolvedValue(['bad(name)', '*'])
    const settings = await buildClaudeCodeSessionSettings(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never
    )

    expect(settings.skills).toEqual([])
  })

  it('adds loopback bypass rules and removes IPv6 CIDR from the final Agent proxy environment', async () => {
    const proxyUrl = 'http://remote-proxy.example:7890'
    mocks.getProxyEnvironment.mockReturnValue({
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      instructions: 'Follow instructions.',
      model: 'anthropic::claude-sonnet',
      planModel: 'anthropic::claude-sonnet',
      smallModel: 'anthropic::claude-haiku',
      mcps: [],
      allowedTools: [],
      configuration: {
        env_vars: { no_proxy: 'service.internal; LOCALHOST; fe80::/10; ::ffff:127.0.0.0/104' }
      }
    })

    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )

    expect(settings.env).toMatchObject({
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      no_proxy: 'service.internal,LOCALHOST,127.0.0.1,::1',
      NO_PROXY: 'service.internal,LOCALHOST,127.0.0.1,::1'
    })
  })

  it('refreshes a cached Cherry proxy after the current proxy is disabled', async () => {
    const staleProxyUrl = 'http://stale-cherry-proxy.example:7890'
    mocks.getShellEnv.mockResolvedValue({
      CHERRY_STUDIO_NODE_PROXY_RULES: staleProxyUrl,
      CHERRY_STUDIO_NODE_PROXY_BYPASS_RULES: 'stale.internal',
      HTTP_PROXY: staleProxyUrl,
      HTTPS_PROXY: staleProxyUrl,
      http_proxy: staleProxyUrl,
      https_proxy: staleProxyUrl,
      ALL_PROXY: staleProxyUrl,
      all_proxy: staleProxyUrl,
      grpc_proxy: staleProxyUrl,
      NO_PROXY: 'stale.internal',
      no_proxy: 'stale.internal'
    })
    mocks.getProxyEnvironment.mockReturnValue({})

    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )

    expect(settings.env).not.toHaveProperty('CHERRY_STUDIO_NODE_PROXY_RULES')
    expect(settings.env).not.toHaveProperty('CHERRY_STUDIO_NODE_PROXY_BYPASS_RULES')
    expect(settings.env).not.toHaveProperty('HTTP_PROXY')
    expect(settings.env).not.toHaveProperty('HTTPS_PROXY')
    expect(settings.env).not.toHaveProperty('NO_PROXY')
    expect(settings.env).not.toHaveProperty('no_proxy')
    expect(mocks.refreshShellEnv).toHaveBeenCalledOnce()
  })

  it('preserves an equal user-owned proxy value produced by the refreshed login shell', async () => {
    const proxyUrl = 'http://stale-cherry-proxy.example:7890'
    mocks.getShellEnv.mockResolvedValue({
      CHERRY_STUDIO_NODE_PROXY_RULES: proxyUrl,
      CHERRY_STUDIO_NODE_PROXY_BYPASS_RULES: 'stale.internal',
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      NO_PROXY: 'stale.internal'
    })
    mocks.refreshShellEnv.mockResolvedValue({
      HTTP_PROXY: proxyUrl,
      NO_PROXY: 'stale.internal'
    })
    mocks.getProxyEnvironment.mockReturnValue({})

    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )

    expect(settings.env).toMatchObject({
      HTTP_PROXY: proxyUrl,
      NO_PROXY: 'stale.internal,localhost,127.0.0.1,::1',
      no_proxy: 'stale.internal,localhost,127.0.0.1,::1'
    })
    expect(settings.env).not.toHaveProperty('HTTPS_PROXY')
    expect(settings.env).not.toHaveProperty('CHERRY_STUDIO_NODE_PROXY_RULES')
    expect(settings.env).not.toHaveProperty('CHERRY_STUDIO_NODE_PROXY_BYPASS_RULES')
    expect(mocks.refreshShellEnv).toHaveBeenCalledOnce()
  })

  it('denies a disabled tool via a PreToolUse hook so the gate fires in all permission modes', async () => {
    mocks.createToolPolicySnapshot.mockResolvedValue({
      resolve: vi.fn(),
      isDisabled: vi.fn((tool: string) => tool === 'Bash'),
      getPermissionMode: vi.fn(() => undefined),
      update: vi.fn(),
      setPermissionMode: vi.fn()
    })
    const disabledSession = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const disabledSettings = await buildClaudeCodeSessionSettings(disabledSession as never, {} as never)

    const hooks = disabledSettings.hooks?.PreToolUse?.[0]?.hooks ?? []
    const runHooks = (toolName: string) =>
      Promise.all(
        hooks.map((hook) =>
          hook(
            { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: {} } as never,
            'tool-use-1',
            {} as never
          )
        )
      )

    const disabled = await runHooks('Bash')
    expect(disabled).toContainEqual(
      expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }) })
    )

    const enabled = await runHooks('Read')
    expect(
      enabled.every(
        (out) =>
          (out as { hookSpecificOutput?: { permissionDecision?: string } })?.hookSpecificOutput?.permissionDecision !==
          'deny'
      )
    ).toBe(true)
  })

  it('denies PDF Read through generated hooks when documents are unsupported', async () => {
    const settings = await buildClaudeCodeSessionSettings(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never,
      { supportsDocuments: false }
    )
    const outputs = await Promise.all(
      (settings.hooks?.PreToolUse?.[0]?.hooks ?? []).map((hook) =>
        hook(
          {
            hook_event_name: 'PreToolUse',
            tool_name: 'Read',
            tool_input: { file_path: '/workspace/project/report.PDF' }
          } as never,
          'tool-use-1',
          {} as never
        )
      )
    )
    expect(outputs).toContainEqual(
      expect.objectContaining({
        hookSpecificOutput: expect.objectContaining({
          permissionDecision: 'deny',
          permissionDecisionReason:
            'The selected connection does not support native PDF document input, so Read cannot open /workspace/project/report.PDF. Use mcp__files__to_markdown to convert the PDF to Markdown, then Read the returned Markdown path.'
        })
      })
    )
  })

  it('permits supported PDFs and Markdown through generated hooks', async () => {
    for (const [supportsDocuments, filePath] of [
      [true, '/workspace/project/report.PDF'],
      [false, '/workspace/project/report.md']
    ] as const) {
      const settings = await buildClaudeCodeSessionSettings(
        { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
        {} as never,
        { supportsDocuments }
      )
      const outputs = await Promise.all(
        (settings.hooks?.PreToolUse?.[0]?.hooks ?? []).map((hook) =>
          hook(
            { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: filePath } } as never,
            'tool-use-1',
            {} as never
          )
        )
      )
      expect(
        outputs.every(
          (out) =>
            (out as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision !==
            'deny'
        )
      ).toBe(true)
    }
  })

  it('denies image Read calls before text-only model sessions can persist image tool results', async () => {
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never,
      { supportsImages: false }
    )
    const hooks = settings.hooks?.PreToolUse?.[0]?.hooks ?? []
    const runHooks = (filePath: string) =>
      Promise.all(
        hooks.map((hook) =>
          hook(
            { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: filePath } } as never,
            'tool-use-1',
            {} as never
          )
        )
      )

    const imageRead = await runHooks('/workspace/project/assets/Preview.png')
    expect(imageRead).toContainEqual(
      expect.objectContaining({
        hookSpecificOutput: expect.objectContaining({
          permissionDecision: 'deny',
          permissionDecisionReason: expect.stringContaining('does not support image input')
        })
      })
    )

    const sourceRead = await runHooks('/workspace/project/src/Game.cs')
    expect(
      sourceRead.every(
        (out) =>
          (out as { hookSpecificOutput?: { permissionDecision?: string } })?.hookSpecificOutput?.permissionDecision !==
          'deny'
      )
    ).toBe(true)
  })

  it('blocks permanent deletion and destructive Bash for protected built-in Agents', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      configuration: { builtin_role: 'assistant', permission_mode: 'bypassPermissions' }
    })
    const assistantSettings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )
    const hookOutputs = async (settings: typeof assistantSettings, toolName: string, toolInput: unknown) =>
      Promise.all(
        (settings.hooks?.PreToolUse?.[0]?.hooks ?? []).map((hook) =>
          hook(
            { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput } as never,
            'tool-use-1',
            {} as never
          )
        )
      )
    const denyReasonOf = async (settings: typeof assistantSettings, toolName: string, toolInput: unknown) => {
      const outputs = (await hookOutputs(settings, toolName, toolInput)) as Array<{
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string }
      }>
      return outputs.find((out) => out?.hookSpecificOutput?.permissionDecision === 'deny')?.hookSpecificOutput
        ?.permissionDecisionReason
    }

    for (const [toolName, toolInput] of [
      ['Bash', { command: 'rm -rf ./output' }],
      ['PowerShell', { command: 'Remove-Item -Recurse .\\output' }],
      ['mcp__filesystem__delete', { path: 'output' }]
    ] as const) {
      await expect(denyReasonOf(assistantSettings, toolName, toolInput)).resolves.toContain('mcp__files__move_to_trash')
    }
    await expect(denyReasonOf(assistantSettings, 'Bash', { command: 'pnpm test' })).resolves.toBeUndefined()

    mocks.getAgent.mockReturnValue({
      id: 'support-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      configuration: { builtin_role: 'support', permission_mode: 'bypassPermissions' }
    })
    const supportSettings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-support',
        agentId: 'support-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )
    await expect(denyReasonOf(supportSettings, 'Bash', { command: 'rm -rf ./output' })).resolves.toContain(
      'mcp__files__move_to_trash'
    )

    mocks.getAgent.mockReturnValue({
      id: 'agent-2',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      configuration: { permission_mode: 'bypassPermissions' }
    })
    const normalSettings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-normal',
        agentId: 'agent-2',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )
    await expect(denyReasonOf(normalSettings, 'Bash', { command: 'rm -rf ./output' })).resolves.toBeUndefined()
  })

  it('gates Support and Assistant Bash per mode: ask interactively, lifted by bypassPermissions, denied headless', async () => {
    let interactionState = { currentTurn: 'interactive', userResponse: 'stream' }
    // The guard reads the LIVE permission mode from the session snapshot, so a warm connection
    // honors a mid-session mode switch; drive it through this mutable fn.
    let permissionMode: string | undefined = undefined
    mocks.createToolPolicySnapshot.mockResolvedValue({
      resolve: vi.fn(),
      isDisabled: vi.fn(() => false),
      getPermissionMode: vi.fn(() => permissionMode),
      update: vi.fn(),
      setPermissionMode: vi.fn()
    })
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
      if (name === 'McpCatalogService') {
        return {
          listTools: mocks.listMcpTools,
          warmToolsCache: mocks.warmToolsCache,
          onToolsCacheUpdated: mocks.onToolsCacheUpdated
        }
      }
      if (name === 'AgentSessionRuntimeService') {
        return {
          getInteractionState: () => interactionState,
          recordToolExecutionTiming: mocks.recordToolExecutionTiming
        }
      }
      throw new Error(`Unexpected application.get(${name})`)
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      configuration: { builtin_role: 'support', permission_mode: 'bypassPermissions' }
    })
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )
    const hooks = settings.hooks?.PreToolUse?.[0]?.hooks ?? []
    const permissionDecisions = async (toolName: string, toolInput: Record<string, unknown>) =>
      Promise.all(
        hooks.map(async (hook) => {
          const output = await hook(
            { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput } as never,
            'tool-use-1',
            {} as never
          )
          return (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
            ?.permissionDecision
        })
      )

    const directGhCommand = 'gh issue create --repo CherryHQ/cherry-studio --title "Bug" --body-file report.md'
    const bashCommands = [
      directGhCommand,
      `bash -lc 'gh issue create --repo CherryHQ/cherry-studio --title "Bug" --body-file report.md'`,
      'pnpm test'
    ]
    // Interactive default mode: every Support Bash call requires a live per-call decision.
    for (const command of bashCommands) {
      await expect(permissionDecisions('Bash', { command })).resolves.toContain('ask')
    }

    // bypassPermissions is the user's explicit opt-out of per-call approval: the ask disappears.
    // (Net behavior is unchanged — before the guard table, the hook's ask was auto-pierced by the
    // mode in canUseTool; now it is simply not raised.)
    permissionMode = 'bypassPermissions'
    for (const command of bashCommands) {
      await expect(permissionDecisions('Bash', { command })).resolves.not.toContain('ask')
    }

    // Headless denial is not an approval and survives bypassPermissions.
    interactionState = { currentTurn: 'headless', userResponse: 'unavailable' }
    for (const command of bashCommands) {
      await expect(permissionDecisions('Bash', { command })).resolves.toContain('deny')
    }
    permissionMode = undefined
    for (const command of bashCommands) {
      await expect(permissionDecisions('Bash', { command })).resolves.toContain('deny')
    }
    await expect(permissionDecisions('Write', { file_path: 'feedback.md', content: 'draft' })).resolves.not.toContain(
      'deny'
    )
    await expect(permissionDecisions('mcp__app__product_info', {})).resolves.not.toContain('deny')

    mocks.getAgent.mockReturnValue({
      id: 'assistant-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      configuration: { builtin_role: 'assistant', permission_mode: 'bypassPermissions' }
    })
    interactionState = { currentTurn: 'interactive', userResponse: 'stream' }
    const assistantSettings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-assistant',
        agentId: 'assistant-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )
    const assistantHooks = assistantSettings.hooks?.PreToolUse?.[0]?.hooks ?? []
    const assistantDecisions = async (command: string) =>
      Promise.all(
        assistantHooks.map(async (hook) => {
          const output = await hook(
            { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } } as never,
            'tool-use-assistant',
            {} as never
          )
          return (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
            ?.permissionDecision
        })
      )

    // Assistant feedback submission: ask in default mode, lifted by bypass, denied headless.
    await expect(assistantDecisions(directGhCommand)).resolves.toContain('ask')
    await expect(assistantDecisions('pnpm test')).resolves.not.toContain('ask')
    permissionMode = 'bypassPermissions'
    await expect(assistantDecisions(directGhCommand)).resolves.not.toContain('ask')
    interactionState = { currentTurn: 'headless', userResponse: 'unavailable' }
    await expect(assistantDecisions(directGhCommand)).resolves.toContain('deny')
  })

  it('forces file-tool paths outside the session workspace through approval', async () => {
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }
    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)
    const hooks = settings.hooks?.PreToolUse?.[0]?.hooks ?? []
    const runHooks = (toolName: string, toolInput: Record<string, unknown>) =>
      Promise.all(
        hooks.map((hook) =>
          hook(
            { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput } as never,
            'tool-use-1',
            {} as never
          )
        )
      )
    const permissionDecisions = async (toolName: string, toolInput: Record<string, unknown>) =>
      (await runHooks(toolName, toolInput)).map(
        (output) =>
          (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision
      )

    for (const [toolName, toolInput] of [
      ['Read', { file_path: '/outside/read.txt' }],
      ['Write', { file_path: '/outside/write.txt' }],
      ['Edit', { file_path: '/outside/edit.txt' }],
      ['NotebookEdit', { notebook_path: '/outside/notebook.ipynb' }],
      ['Glob', { path: '/outside' }],
      ['Grep', { path: '../outside' }]
    ] as const) {
      await expect(permissionDecisions(toolName, toolInput)).resolves.toContain('ask')
    }

    await expect(permissionDecisions('Read', { file_path: '/workspace/project/src/index.ts' })).resolves.not.toContain(
      'ask'
    )
    await expect(permissionDecisions('Write', { file_path: 'output.html' })).resolves.not.toContain('ask')
    await expect(
      permissionDecisions('Read', { file_path: '/app/feature.agents.data/agent-1/SOUL.md' })
    ).resolves.not.toContain('ask')
    await expect(permissionDecisions('Glob', { path: '/workspace/project' })).resolves.not.toContain('ask')
    await expect(permissionDecisions('Glob', {})).resolves.not.toContain('ask')
    await expect(permissionDecisions('Bash', { command: 'cat /outside/read.txt' })).resolves.not.toContain('ask')
  })

  it('lifts the workspace-escape ask under bypassPermissions (net-equivalent: the mode auto-pierced it before)', async () => {
    mocks.createToolPolicySnapshot.mockResolvedValue({
      resolve: vi.fn(),
      isDisabled: vi.fn(() => false),
      getPermissionMode: vi.fn(() => 'bypassPermissions'),
      update: vi.fn(),
      setPermissionMode: vi.fn()
    })
    const settings = await buildClaudeCodeSessionSettings(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never
    )
    const decisions = await Promise.all(
      (settings.hooks?.PreToolUse?.[0]?.hooks ?? []).map(async (hook) => {
        const output = await hook(
          { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: '/outside/edit.txt' } } as never,
          'tool-use-1',
          {} as never
        )
        return (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
          ?.permissionDecision
      })
    )
    expect(decisions).not.toContain('ask')
    expect(decisions).not.toContain('deny')
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture uses a POSIX workspace layout.
  it.runIf(process.platform !== 'win32')(
    'does not reinterpret a workspace-relative path against the agent data directory',
    async () => {
      const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'settings-path-hook-'))
      const workspacePath = path.join(tempRoot, 'workspace')
      const agentDataPath = path.join(tempRoot, 'agent-data')
      const outsidePath = path.join(tempRoot, 'outside')
      await Promise.all([
        mkdir(workspacePath),
        mkdir(path.join(agentDataPath, 'memory'), { recursive: true }),
        mkdir(outsidePath)
      ])
      await symlink(outsidePath, path.join(workspacePath, 'memory'))
      mocks.ensureAgentDataDirectory.mockResolvedValue(agentDataPath)

      try {
        const session = {
          id: 'session-1',
          agentId: 'agent-1',
          workspace: { type: 'user', path: workspacePath }
        }
        const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)
        const hooks = settings.hooks?.PreToolUse?.[0]?.hooks ?? []
        const decisions = await Promise.all(
          hooks.map((hook) =>
            hook(
              {
                hook_event_name: 'PreToolUse',
                tool_name: 'Read',
                tool_input: { file_path: 'memory/passwd' }
              } as never,
              'tool-use-1',
              {} as never
            )
          )
        )

        expect(
          decisions.map(
            (output) =>
              (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
                ?.permissionDecision
          )
        ).toContain('ask')
      } finally {
        await rm(tempRoot, { recursive: true, force: true })
      }
    }
  )

  it('applies the live permission mode uniformly to MCP tools in hooks', async () => {
    let permissionMode: string | undefined = undefined
    mocks.createToolPolicySnapshot.mockResolvedValue({
      resolve: vi.fn(),
      isDisabled: vi.fn(() => false),
      getPermissionMode: vi.fn(() => permissionMode),
      update: vi.fn(),
      setPermissionMode: vi.fn()
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      configuration: { builtin_role: 'assistant', permission_mode: 'bypassPermissions' }
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)
    const hooks = settings.hooks?.PreToolUse?.[0]?.hooks ?? []
    const permissionDecisions = async (toolName: string) =>
      Promise.all(
        hooks.map(async (hook) => {
          const output = await hook(
            { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: {} } as never,
            'tool-use-1',
            {} as never
          )
          return (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
            ?.permissionDecision
        })
      )

    expect(settings.permissionMode).toBe('bypassPermissions')
    const requiredTools = APPROVAL_REQUIRED_RUNTIME_NAMES
    // Default mode (live snapshot mode undefined): the explicit per-call approval list always asks.
    for (const toolName of requiredTools) {
      await expect(permissionDecisions(toolName)).resolves.toContain('ask')
    }
    // Ordinary required tools keep their existing Full Access behavior.
    permissionMode = 'bypassPermissions'
    for (const toolName of APPROVAL_REQUIRED_RUNTIME_NAMES) {
      await expect(permissionDecisions(toolName)).resolves.not.toContain('ask')
    }
    permissionMode = 'auto'
    for (const toolName of requiredTools) await expect(permissionDecisions(toolName)).resolves.toContain('ask')
    expect(mocks.approvalRegister).not.toHaveBeenCalled()
    permissionMode = undefined
    for (const toolName of ['Bash', 'mcp__app__navigate', 'mcp__app__product_info']) {
      await expect(permissionDecisions(toolName)).resolves.not.toContain('ask')
    }
  })

  it.each(['auto', 'prompt', 'disabled'] as const)(
    'uses the selected MCP Skill permission %s in canUseTool',
    async (permission) => {
      let mode = 'default'
      mocks.findByIdOrName.mockImplementation((id) =>
        id === 'origin'
          ? {
              id: 'origin',
              name: 'Origin',
              isActive: true,
              skillPermissions: { 'skill://reports/SKILL.md': permission }
            }
          : undefined
      )
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: () => ({ approval: 'auto' }),
        isDisabled: () => false,
        getPermissionMode: () => mode,
        update: vi.fn(),
        setPermissionMode: vi.fn()
      })
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: 'session-1',
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      settings.approvalEmitter!.emit = vi.fn()
      for (mode of ['default', 'auto', 'bypassPermissions']) {
        for (const name of ['mcp__extensions__load_mcp_skill', 'mcp__extensions__read_mcp_skill_file']) {
          expect(settings.allowedTools).not.toContain(name)
          mocks.approvalRegister.mockClear()
          const input = { server_id: 'origin', skill_uri: 'skill://reports/SKILL.md' }
          const pending = settings.canUseTool!(name, input, {
            signal: new AbortController().signal,
            toolUseID: 'skill-read',
            requestId: 'skill-read'
          })
          if (permission === 'disabled') await expect(pending).resolves.toMatchObject({ behavior: 'deny' })
          else if (permission === 'auto' || mode === 'bypassPermissions') {
            await expect(pending).resolves.toEqual({ behavior: 'allow', updatedInput: input })
          } else {
            await vi.waitFor(() => expect(mocks.approvalRegister.mock.calls).toHaveLength(1))
            mocks.approvalRegister.mock.lastCall![0].resolve({ approved: false })
            await expect(pending).resolves.toMatchObject({ behavior: 'deny' })
          }
          expect(mocks.approvalRegister.mock.calls).toHaveLength(
            permission === 'prompt' && mode !== 'bypassPermissions' ? 1 : 0
          )
        }
      }
    }
  )

  describe('global install approvals without SDK matchedAskRule', () => {
    async function installSettings(
      permissionMode: string,
      attendance: 'stream' | 'message' | 'unavailable' = 'stream'
    ) {
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: vi.fn(() => ({ approval: 'auto' })),
        isDisabled: vi.fn(() => false),
        getPermissionMode: vi.fn(() => permissionMode),
        update: vi.fn(),
        setPermissionMode: vi.fn()
      })
      const originalGet = mocks.applicationGet.getMockImplementation()!
      mocks.applicationGet.mockImplementation((name: string) =>
        name === 'AgentSessionRuntimeService'
          ? { getInteractionState: () => ({ currentTurn: 'interactive', userResponse: attendance }) }
          : originalGet(name)
      )
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: 'session-1',
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      settings.approvalEmitter!.emit = vi.fn()
      return settings
    }

    // Catches auto and background shortcuts executing an install before its approval is answered.
    it.each([
      { mode: 'default', command: 'npm install -g left-pad' },
      { mode: 'acceptEdits', command: 'npm install -g left-pad' },
      { mode: 'auto', command: 'npm install -g left-pad' },
      { mode: 'acceptEdits', command: 'mkdir -p build && npm install -g left-pad' },
      { mode: 'default', command: 'npm install -g left-pad', agentID: 'subagent-1' },
      { mode: 'auto', command: 'npm install -g left-pad', attendance: 'message' as const }
    ])(
      'waits for approval in $mode ($command, agentID=$agentID, attendance=$attendance)',
      async ({ mode, command, agentID, attendance }) => {
        const settings = await installSettings(mode, attendance)
        const input = { command }
        for (const approved of [true, false]) {
          mocks.approvalRegister.mockClear()
          vi.mocked(settings.approvalEmitter!.emit!).mockClear()
          const pending = settings.canUseTool!('Bash', input, {
            signal: new AbortController().signal,
            toolUseID: 'install',
            requestId: 'install-request',
            agentID,
            matchedAskRule: undefined
          })
          let settled = false
          void pending.then(() => (settled = true))
          await Promise.resolve()
          expect(settled).toBe(false)
          const presentation = agentID || attendance === 'message' ? 'message' : 'stream'
          await vi.waitFor(() =>
            expect(settings.approvalEmitter!.emit).toHaveBeenCalledWith(
              expect.objectContaining({ toolName: 'Bash', input, presentation })
            )
          )
          expect(mocks.approvalRegister).toHaveBeenLastCalledWith(
            expect.objectContaining({ originalInput: input, presentation })
          )
          mocks.approvalRegister.mock.lastCall![0].resolve({ approved })
          await expect(pending).resolves.toEqual(
            approved
              ? { behavior: 'allow', updatedInput: input }
              : { behavior: 'deny', message: 'User denied permission for this tool' }
          )
        }
      }
    )

    it.each([
      ['default', 'unavailable', GLOBAL_INSTALL_UNATTENDED_DENIAL],
      ['acceptEdits', 'unavailable', GLOBAL_INSTALL_UNATTENDED_DENIAL],
      ['auto', 'unavailable', GLOBAL_INSTALL_UNATTENDED_DENIAL],
      ['plan', 'stream', GLOBAL_INSTALL_PLAN_DENIAL],
      ['plan', 'unavailable', GLOBAL_INSTALL_PLAN_DENIAL]
    ] as const)('denies %s with %s attendance before registration', async (mode, attendance, message) => {
      const settings = await installSettings(mode, attendance)
      await expect(
        settings.canUseTool!(
          'Bash',
          { command: 'npm install -g left-pad' },
          {
            signal: new AbortController().signal,
            toolUseID: 'install',
            requestId: 'install-request',
            matchedAskRule: undefined
          }
        )
      ).resolves.toEqual({ behavior: 'deny', message })
      expect(mocks.approvalRegister).not.toHaveBeenCalled()
    })

    it.each(['stream', 'message', 'unavailable'] as const)(
      'allows root Full Access with %s attendance',
      async (attendance) => {
        const settings = await installSettings('bypassPermissions', attendance)
        const input = { command: 'npm install -g left-pad' }
        await expect(
          settings.canUseTool!('Bash', input, {
            signal: new AbortController().signal,
            toolUseID: 'install',
            requestId: 'install-request',
            matchedAskRule: undefined
          })
        ).resolves.toEqual({ behavior: 'allow', updatedInput: input })
        expect(mocks.approvalRegister).not.toHaveBeenCalled()
      }
    )

    it('reevaluates parked Write and Bash approvals on permission mode change while keeping AskUserQuestion pending', async () => {
      let currentMode = 'default'
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: vi.fn((name: string) => ({
          approval:
            currentMode === 'bypassPermissions'
              ? 'auto'
              : currentMode === 'acceptEdits' && name === 'Write'
                ? 'auto'
                : 'prompt'
        })),
        isDisabled: vi.fn(() => false),
        getPermissionMode: vi.fn(() => currentMode),
        update: vi.fn(),
        setPermissionMode: vi.fn((next: string) => {
          currentMode = next
        })
      })
      const originalGet = mocks.applicationGet.getMockImplementation()!
      mocks.applicationGet.mockImplementation((name: string) =>
        name === 'AgentSessionRuntimeService'
          ? { getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }) }
          : originalGet(name)
      )
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: 'session-1',
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      settings.approvalEmitter!.emit = vi.fn()

      // 1. Write parked in default -> bypassPermissions allows it; plan blocks it.
      const writeInput = { file_path: '/workspace/project/out.txt', content: 'hi' }
      const writePending = settings.canUseTool!('Write', writeInput, {
        signal: new AbortController().signal,
        toolUseID: 'tu-write',
        requestId: 'req-write',
        matchedAskRule: undefined
      })
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
      const writeReg = mocks.approvalRegister.mock.lastCall![0]
      await expect(writeReg.reevaluate!()).resolves.toBeUndefined()
      currentMode = 'plan'
      await expect(writeReg.reevaluate!()).resolves.toMatchObject({ approved: false, reevaluated: true })
      currentMode = 'bypassPermissions'
      const writeDecision = await writeReg.reevaluate!()
      expect(writeDecision).toEqual({ approved: true, reevaluated: true, updatedInput: writeInput })
      if (!writeDecision) throw new Error('Expected writeDecision')
      writeReg.resolve(writeDecision)
      await expect(writePending).resolves.toEqual({ behavior: 'allow', updatedInput: writeInput })

      // 2. Bash parked in default -> stays pending in acceptEdits, allowed in bypassPermissions without stale-context denial.
      currentMode = 'default'
      mocks.approvalRegister.mockClear()
      const bashInput = { command: 'echo hello' }
      const bashPending = settings.canUseTool!('Bash', bashInput, {
        signal: new AbortController().signal,
        toolUseID: 'tu-bash',
        requestId: 'req-bash',
        matchedAskRule: undefined
      })
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
      const bashReg = mocks.approvalRegister.mock.lastCall![0]
      currentMode = 'acceptEdits'
      await expect(bashReg.reevaluate!()).resolves.toBeUndefined()
      currentMode = 'bypassPermissions'
      const bashDecision = await bashReg.reevaluate!()
      expect(bashDecision).toEqual({ approved: true, reevaluated: true, updatedInput: bashInput })
      if (!bashDecision) throw new Error('Expected bashDecision')
      bashReg.resolve(bashDecision)
      await expect(bashPending).resolves.toEqual({ behavior: 'allow', updatedInput: bashInput })

      // 3. AskUserQuestion never provides a mode-switch reevaluator.
      mocks.approvalRegister.mockClear()
      void settings.canUseTool!(
        'AskUserQuestion',
        { questions: [] },
        {
          signal: new AbortController().signal,
          toolUseID: 'tu-ask',
          requestId: 'req-ask',
          matchedAskRule: undefined
        }
      )
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
      expect(mocks.approvalRegister.mock.lastCall![0].reevaluate).toBeUndefined()
    })

    it('allows parked safe Bash on switch to auto while preserving explicit approval holds', async () => {
      let currentMode = 'default'
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: vi.fn((name: string) => ({
          approval:
            currentMode === 'bypassPermissions'
              ? 'auto'
              : currentMode === 'acceptEdits' && name === 'Write'
                ? 'auto'
                : 'prompt'
        })),
        isDisabled: vi.fn(() => false),
        getPermissionMode: vi.fn(() => currentMode),
        update: vi.fn(),
        setPermissionMode: vi.fn((next: string) => {
          currentMode = next
        })
      })
      const originalGet = mocks.applicationGet.getMockImplementation()!
      mocks.applicationGet.mockImplementation((name: string) =>
        name === 'AgentSessionRuntimeService'
          ? { getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }) }
          : originalGet(name)
      )
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: 'session-1',
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      settings.approvalEmitter!.emit = vi.fn()

      // 1. Safe Bash parked in default -> auto allows it.
      const safeInput = { command: 'echo hello' }
      const safePending = settings.canUseTool!('Bash', safeInput, {
        signal: new AbortController().signal,
        toolUseID: 'tu-safe-bash',
        requestId: 'req-safe-bash',
        matchedAskRule: undefined
      })
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
      const safeReg = mocks.approvalRegister.mock.lastCall![0]
      currentMode = 'auto'
      const safeDecision = await safeReg.reevaluate!()
      expect(safeDecision).toEqual({ approved: true, reevaluated: true, updatedInput: safeInput })
      if (!safeDecision) throw new Error('Expected safeDecision')
      safeReg.resolve(safeDecision)
      await expect(safePending).resolves.toEqual({ behavior: 'allow', updatedInput: safeInput })

      // 2. Global install Bash parked in default -> auto keeps it pending; bypassPermissions allows it.
      currentMode = 'default'
      mocks.approvalRegister.mockClear()
      const installInput = { command: 'npm install -g left-pad' }
      const installPending = settings.canUseTool!('Bash', installInput, {
        signal: new AbortController().signal,
        toolUseID: 'tu-install-bash',
        requestId: 'req-install-bash',
        matchedAskRule: undefined
      })
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
      const installReg = mocks.approvalRegister.mock.lastCall![0]
      currentMode = 'auto'
      await expect(installReg.reevaluate!()).resolves.toBeUndefined()
      currentMode = 'bypassPermissions'
      const installDecision = await installReg.reevaluate!()
      expect(installDecision).toEqual({ approved: true, reevaluated: true, updatedInput: installInput })
      if (!installDecision) throw new Error('Expected installDecision')
      installReg.resolve(installDecision)
      await expect(installPending).resolves.toEqual({ behavior: 'allow', updatedInput: installInput })

      // 3. Safe Bash with explicit matchedAskRule parked in default -> auto keeps it pending.
      currentMode = 'default'
      mocks.approvalRegister.mockClear()
      const askRulePending = settings.canUseTool!('Bash', safeInput, {
        signal: new AbortController().signal,
        toolUseID: 'tu-ask-rule-bash',
        requestId: 'req-ask-rule-bash',
        matchedAskRule: 'Bash(echo *)' as never
      })
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
      const askRuleReg = mocks.approvalRegister.mock.lastCall![0]
      currentMode = 'auto'
      await expect(askRuleReg.reevaluate!()).resolves.toBeUndefined()
      askRuleReg.resolve({ approved: false })
      await expect(askRulePending).resolves.toMatchObject({ behavior: 'deny' })
    })

    it('allows manual approval after ask-to-ask mode reevaluation while still denying unreevaluated mode changes', async () => {
      let currentMode = 'default'
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: vi.fn((name: string) => ({
          approval:
            currentMode === 'bypassPermissions'
              ? 'auto'
              : currentMode === 'acceptEdits' && name === 'Write'
                ? 'auto'
                : 'prompt'
        })),
        isDisabled: vi.fn(() => false),
        getPermissionMode: vi.fn(() => currentMode),
        update: vi.fn(),
        setPermissionMode: vi.fn((next: string) => {
          currentMode = next
        })
      })
      const originalGet = mocks.applicationGet.getMockImplementation()!
      mocks.applicationGet.mockImplementation((name: string) =>
        name === 'AgentSessionRuntimeService'
          ? { getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }) }
          : originalGet(name)
      )
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: 'session-1',
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      settings.approvalEmitter!.emit = vi.fn()

      // 1. Safe Bash parked in default -> switch to acceptEdits (ask -> ask) -> manual Allow succeeds.
      const safeInput = { command: 'echo hello' }
      const safePending = settings.canUseTool!('Bash', safeInput, {
        signal: new AbortController().signal,
        toolUseID: 'tu-ask-to-ask-accept-edits',
        requestId: 'req-ask-to-ask-accept-edits',
        matchedAskRule: undefined
      })
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
      const safeReg = mocks.approvalRegister.mock.lastCall![0]
      currentMode = 'acceptEdits'
      await expect(safeReg.reevaluate!()).resolves.toBeUndefined()
      safeReg.resolve({ approved: true })
      await expect(safePending).resolves.toEqual({ behavior: 'allow', updatedInput: safeInput })

      // 2. Global install Bash parked in default -> switch to auto (ask -> ask) -> manual Allow succeeds.
      currentMode = 'default'
      mocks.approvalRegister.mockClear()
      const installInput = { command: 'npm install -g left-pad' }
      const installPending = settings.canUseTool!('Bash', installInput, {
        signal: new AbortController().signal,
        toolUseID: 'tu-ask-to-ask-auto',
        requestId: 'req-ask-to-ask-auto',
        matchedAskRule: undefined
      })
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
      const installReg = mocks.approvalRegister.mock.lastCall![0]
      currentMode = 'auto'
      await expect(installReg.reevaluate!()).resolves.toBeUndefined()
      installReg.resolve({ approved: true })
      await expect(installPending).resolves.toEqual({ behavior: 'allow', updatedInput: installInput })

      // 3. Unreevaluated mode switch still fails closed on manual Allow.
      currentMode = 'default'
      mocks.approvalRegister.mockClear()
      const stalePending = settings.canUseTool!('Bash', safeInput, {
        signal: new AbortController().signal,
        toolUseID: 'tu-unreevaluated-mode-change',
        requestId: 'req-unreevaluated-mode-change',
        matchedAskRule: undefined
      })
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
      const staleReg = mocks.approvalRegister.mock.lastCall![0]
      currentMode = 'acceptEdits'
      staleReg.resolve({ approved: true })
      await expect(stalePending).resolves.toEqual({
        behavior: 'deny',
        message: expect.stringContaining('context changed')
      })
    })

    it('denies shell approval when a refreshed policy snapshot changes while checkShell is in flight', async () => {
      const makeSnapshot = (mode: string, disabled: boolean) => ({
        resolve: vi.fn(() => ({ approval: 'prompt' as const })),
        isDisabled: vi.fn((name: string) => disabled && name === 'Bash'),
        getPermissionMode: vi.fn(() => mode),
        update: vi.fn(),
        setPermissionMode: vi.fn()
      })
      let activeSnapshot = makeSnapshot('default', false)
      mocks.createToolPolicySnapshot.mockResolvedValue(activeSnapshot)
      const originalGet = mocks.applicationGet.getMockImplementation()!
      mocks.applicationGet.mockImplementation((name: string) =>
        name === 'AgentSessionRuntimeService'
          ? { getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }) }
          : originalGet(name)
      )
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: 'session-1',
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      settings.approvalEmitter!.emit = vi.fn()
      const snapshotSpy = vi
        .spyOn(sessionStateService, 'getToolPolicySnapshot')
        .mockImplementation(() => activeSnapshot as never)

      try {
        // 1. Replacement snapshot disables Bash while async checkShell is running.
        const disabledPending = settings.canUseTool!(
          'Bash',
          { command: 'echo hello' },
          {
            signal: new AbortController().signal,
            toolUseID: 'tu-inflight-disable',
            requestId: 'req-inflight-disable',
            matchedAskRule: undefined
          }
        )
        await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
        const disabledReg = mocks.approvalRegister.mock.lastCall![0]
        disabledReg.resolve({ approved: true })
        activeSnapshot = makeSnapshot('default', true)
        await expect(disabledPending).resolves.toEqual({
          behavior: 'deny',
          message: 'The Bash tool is disabled for this agent.'
        })

        // 2. Replacement snapshot switches permission mode while async checkShell is running.
        activeSnapshot = makeSnapshot('default', false)
        mocks.approvalRegister.mockClear()
        const modeDriftPending = settings.canUseTool!(
          'Bash',
          { command: 'echo hello' },
          {
            signal: new AbortController().signal,
            toolUseID: 'tu-inflight-mode-drift',
            requestId: 'req-inflight-mode-drift',
            matchedAskRule: undefined
          }
        )
        await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
        const modeDriftReg = mocks.approvalRegister.mock.lastCall![0]
        modeDriftReg.resolve({ approved: true })
        activeSnapshot = makeSnapshot('plan', false)
        await expect(modeDriftPending).resolves.toEqual({
          behavior: 'deny',
          message: expect.stringContaining('context changed')
        })
      } finally {
        snapshotSpy.mockRestore()
      }
    })

    it('auto-allows guard-cleared PowerShell calls via PreToolUse in auto mode only', async () => {
      let currentMode = 'auto'
      const disabled = new Set<string>()
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: vi.fn(() => undefined),
        isDisabled: vi.fn((name: string) => disabled.has(name)),
        getPermissionMode: vi.fn(() => currentMode),
        update: vi.fn(),
        setPermissionMode: vi.fn((next: string) => {
          currentMode = next
        })
      })
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: 'session-1',
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      const hooks = settings.hooks?.PreToolUse?.[0]?.hooks ?? []
      const runPreToolUse = (toolInput: Record<string, unknown>) =>
        Promise.all(
          hooks.map((hook) =>
            hook(
              { hook_event_name: 'PreToolUse', tool_name: 'PowerShell', tool_input: toolInput } as never,
              'tu-ps',
              {} as never
            )
          )
        )
      const decisionsOf = async (toolInput: Record<string, unknown>) =>
        (await runPreToolUse(toolInput)).map(
          (output) =>
            (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision
        )

      await expect(decisionsOf({ command: 'Get-ChildItem' })).resolves.toContain('allow')

      await expect(decisionsOf({ command: 'Remove-Item -Recurse .\\output' })).resolves.toContain('ask')
      await expect(decisionsOf({ command: 'Remove-Item -Recurse .\\output' })).resolves.not.toContain('allow')
      await expect(decisionsOf({ command: 'Move-Item -Force a b' })).resolves.toContain('ask')
      await expect(decisionsOf({ command: 'Move-Item -Force a b' })).resolves.not.toContain('allow')
      await expect(decisionsOf({ command: 'mv -Force a b' })).resolves.toContain('ask')
      await expect(decisionsOf({ command: 'mv -Force a b' })).resolves.not.toContain('allow')
      await expect(decisionsOf({ command: 'npm install -g left-pad' })).resolves.toContain('ask')
      await expect(decisionsOf({ command: 'npm install -g left-pad' })).resolves.not.toContain('allow')

      currentMode = 'default'
      await expect(decisionsOf({ command: 'Get-ChildItem' })).resolves.not.toContain('allow')

      currentMode = 'auto'
      disabled.add('PowerShell')
      await expect(decisionsOf({ command: 'Get-ChildItem' })).resolves.toContain('deny')
      await expect(decisionsOf({ command: 'Get-ChildItem' })).resolves.not.toContain('allow')
    })

    it('allows safe PowerShell in auto mode and settles parked PowerShell on switch to auto while preserving holds', async () => {
      let currentMode = 'default'
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: vi.fn(() => undefined),
        isDisabled: vi.fn(() => false),
        getPermissionMode: vi.fn(() => currentMode),
        update: vi.fn(),
        setPermissionMode: vi.fn((next: string) => {
          currentMode = next
        })
      })
      const originalGet = mocks.applicationGet.getMockImplementation()!
      mocks.applicationGet.mockImplementation((name: string) =>
        name === 'AgentSessionRuntimeService'
          ? { getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }) }
          : originalGet(name)
      )
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: 'session-1',
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      settings.approvalEmitter!.emit = vi.fn()

      // 1. Safe PowerShell parked in default -> settles when switching to auto.
      const safeInput = { command: 'Get-ChildItem' }
      const safePending = settings.canUseTool!('PowerShell', safeInput, {
        signal: new AbortController().signal,
        toolUseID: 'tu-safe-ps',
        requestId: 'req-safe-ps',
        matchedAskRule: undefined
      })
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
      const safeReg = mocks.approvalRegister.mock.lastCall![0]
      currentMode = 'auto'
      const safeDecision = await safeReg.reevaluate!()
      expect(safeDecision).toEqual({ approved: true, reevaluated: true, updatedInput: safeInput })
      if (!safeDecision) throw new Error('Expected safeDecision')
      safeReg.resolve(safeDecision)
      await expect(safePending).resolves.toEqual({ behavior: 'allow', updatedInput: safeInput })

      // 2. Direct safe PowerShell in auto mode -> allows without registering an approval.
      mocks.approvalRegister.mockClear()
      await expect(
        settings.canUseTool!('PowerShell', safeInput, {
          signal: new AbortController().signal,
          toolUseID: 'tu-direct-ps',
          requestId: 'req-direct-ps',
          matchedAskRule: undefined
        })
      ).resolves.toEqual({ behavior: 'allow', updatedInput: safeInput })
      expect(mocks.approvalRegister).not.toHaveBeenCalled()

      // 3. Risky PowerShell, global install PowerShell, and explicit matchedAskRule stay pending in auto.
      for (const [toolUseID, toolInput, matchedAskRule] of [
        ['tu-risky-ps', { command: 'Remove-Item -Recurse .\\output' }, undefined],
        ['tu-force-move-ps', { command: 'Move-Item -Force a b' }, undefined],
        ['tu-force-mv-ps', { command: 'mv -Force a b' }, undefined],
        ['tu-install-ps', { command: 'npm install -g left-pad' }, undefined],
        ['tu-ask-rule-ps', safeInput, 'PowerShell(Get-ChildItem *)']
      ] as const) {
        currentMode = 'default'
        mocks.approvalRegister.mockClear()
        const pending = settings.canUseTool!('PowerShell', toolInput, {
          signal: new AbortController().signal,
          toolUseID,
          requestId: `req-${toolUseID}`,
          matchedAskRule: matchedAskRule as never
        })
        await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
        const reg = mocks.approvalRegister.mock.lastCall![0]
        currentMode = 'auto'
        await expect(reg.reevaluate!()).resolves.toBeUndefined()
        reg.resolve({ approved: false })
        await expect(pending).resolves.toMatchObject({ behavior: 'deny' })
      }

      // 4. Malformed PowerShell call without string command does not auto-allow in auto.
      currentMode = 'auto'
      mocks.approvalRegister.mockClear()
      const malformedInput = {}
      const malformedPending = settings.canUseTool!('PowerShell', malformedInput, {
        signal: new AbortController().signal,
        toolUseID: 'tu-malformed-ps',
        requestId: 'req-malformed-ps',
        matchedAskRule: undefined
      })
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
      mocks.approvalRegister.mock.lastCall![0].resolve({ approved: false })
      await expect(malformedPending).resolves.toMatchObject({ behavior: 'deny' })
    })

    // Claude Code keeps `cd` between Bash calls and reports the directory only to the hook.
    it('judges moves and overwrites from the directory the hook reports, in both approval paths', async () => {
      const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cherry-claude-move-')))
      const workspace = path.join(root, 'workspace')
      const outside = path.join(root, 'outside')
      const agentData = path.join(root, 'agents', 'agent-1')
      await mkdir(path.join(workspace, 'sub'), { recursive: true })
      await mkdir(outside)
      await mkdir(agentData, { recursive: true })
      for (const directory of [workspace, outside, agentData]) await writeFile(path.join(directory, 'kept.txt'), 'kept')
      const getPath = mocks.applicationGetPath.getMockImplementation()!
      mocks.applicationGetPath.mockImplementation((key: string, filename?: string) =>
        key === 'feature.agents.data' ? path.dirname(agentData) : getPath(key, filename)
      )
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: vi.fn(() => undefined),
        isDisabled: vi.fn(() => false),
        getPermissionMode: vi.fn(() => 'auto'),
        update: vi.fn(),
        setPermissionMode: vi.fn()
      })
      try {
        const settings = await buildClaudeCodeSessionSettings(
          { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: workspace } } as never,
          {} as never
        )
        settings.approvalEmitter!.emit = vi.fn()
        const run = async (command: string, cwd: string, toolUseID: string) => {
          mocks.approvalRegister.mockClear()
          const output = await settings.hooks!.PreToolUse![0].hooks[0](
            { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd } as never,
            toolUseID,
            {} as never
          )
          const pending = settings.canUseTool!(
            'Bash',
            { command },
            {
              signal: new AbortController().signal,
              toolUseID,
              requestId: toolUseID,
              matchedAskRule: undefined
            }
          )
          const settled = await Promise.race([
            pending,
            vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalled()).then(() => 'asked' as const)
          ])
          if (settled === 'asked') mocks.approvalRegister.mock.lastCall![0].resolve({ approved: false })
          await pending
          return [
            (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision,
            settled === 'asked' ? 'ask' : settled?.behavior
          ]
        }

        expect(await run('mv a b', outside, 'tu-move-outside')).toEqual(['ask', 'ask'])
        expect(await run('mv ../a .', path.join(workspace, 'sub'), 'tu-move-sub')).toEqual(['allow', 'allow'])
        expect(await run(`mv ${outside}/a .`, workspace, 'tu-move-absolute')).toEqual(['ask', 'ask'])

        expect(await run('ls > kept.txt', outside, 'tu-overwrite-outside')).toEqual(['ask', 'ask'])
        expect(await run(`cp sub/a ${outside}/kept.txt`, workspace, 'tu-overwrite-absolute')).toEqual(['ask', 'ask'])
        expect(await run('ls > new.txt', outside, 'tu-new-file')).toEqual(['allow', 'allow'])
        expect(await run('ls > ../kept.txt', path.join(workspace, 'sub'), 'tu-inside')).toEqual(['allow', 'allow'])
        expect(await run(`ls > ${agentData}/kept.txt`, workspace, 'tu-agent-data')).toEqual(['allow', 'allow'])
      } finally {
        mocks.applicationGetPath.mockImplementation(getPath)
        await rm(root, { recursive: true, force: true })
      }
    })

    it('denies parked Write on mode-switch reevaluation when Write has been disabled', async () => {
      let currentMode = 'default'
      const disabled = new Set<string>()
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: vi.fn((name: string) => ({
          approval:
            currentMode === 'bypassPermissions'
              ? 'auto'
              : currentMode === 'acceptEdits' && name === 'Write'
                ? 'auto'
                : 'prompt'
        })),
        isDisabled: vi.fn((name: string) => disabled.has(name)),
        getPermissionMode: vi.fn(() => currentMode),
        update: vi.fn(),
        setPermissionMode: vi.fn((next: string) => {
          currentMode = next
        })
      })
      const originalGet = mocks.applicationGet.getMockImplementation()!
      mocks.applicationGet.mockImplementation((name: string) =>
        name === 'AgentSessionRuntimeService'
          ? { getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }) }
          : originalGet(name)
      )
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: 'session-1',
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      settings.approvalEmitter!.emit = vi.fn()

      const writeInput = { file_path: '/workspace/project/out.txt', content: 'hi' }
      const writePending = settings.canUseTool!('Write', writeInput, {
        signal: new AbortController().signal,
        toolUseID: 'tu-write-disabled',
        requestId: 'req-write-disabled',
        matchedAskRule: undefined
      })
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
      const writeReg = mocks.approvalRegister.mock.lastCall![0]

      disabled.add('Write')
      currentMode = 'acceptEdits'
      await expect(writeReg.reevaluate!()).resolves.toEqual({
        approved: false,
        reevaluated: true,
        reason: 'The Write tool is disabled for this agent.'
      })
      currentMode = 'bypassPermissions'
      const decision = await writeReg.reevaluate!()
      expect(decision).toEqual({
        approved: false,
        reevaluated: true,
        reason: 'The Write tool is disabled for this agent.'
      })
      if (!decision) throw new Error('Expected deny decision')
      writeReg.resolve(decision)
      await expect(writePending).resolves.toEqual({
        behavior: 'deny',
        message: 'The Write tool is disabled for this agent.'
      })
    })

    it('denies non-read-only Bash via both PreToolUse and canUseTool in plan mode while passing read-only exploration', async () => {
      const settings = await installSettings('plan', 'stream')
      const preToolUseHooks = settings.hooks?.PreToolUse?.[0]?.hooks ?? []

      const writeHookResults = await Promise.all(
        preToolUseHooks.map((hook) =>
          hook(
            {
              hook_event_name: 'PreToolUse',
              tool_name: 'Bash',
              tool_input: { command: "printf 'x' | tee ./new-file.txt" }
            } as never,
            'plan-bash-write',
            {} as never
          )
        )
      )
      expect(writeHookResults).toContainEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: SHELL_PLAN_DENIAL
        }
      })

      await expect(
        settings.canUseTool!(
          'Bash',
          { command: "printf 'x' | tee ./new-file.txt" },
          {
            signal: new AbortController().signal,
            toolUseID: 'plan-bash-write',
            requestId: 'plan-bash-write-req',
            matchedAskRule: undefined
          }
        )
      ).resolves.toEqual({ behavior: 'deny', message: SHELL_PLAN_DENIAL })
      expect(mocks.approvalRegister).not.toHaveBeenCalled()

      const readHookResults = await Promise.all(
        preToolUseHooks.map((hook) =>
          hook(
            {
              hook_event_name: 'PreToolUse',
              tool_name: 'Bash',
              tool_input: { command: 'git status' }
            } as never,
            'plan-bash-read',
            {} as never
          )
        )
      )
      expect(readHookResults).not.toContainEqual(
        expect.objectContaining({
          hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' })
        })
      )
    })
  })

  // Catches a leading safe command word auto-approving a Bash call the SDK escalated to canUseTool.
  it('waits for approval on an escalated acceptEdits Bash call that starts with mkdir', async () => {
    const actual = await vi.importActual<typeof AgentTools>('@main/ai/tools/adapters/claudeCode/agentTools')
    mocks.createToolPolicySnapshot.mockImplementation(actual.createClaudeAgentToolPolicySnapshot)
    mocks.getAgent.mockReturnValue({ ...mocks.getAgent(), configuration: { permission_mode: 'acceptEdits' } })
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-accept-edits',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )
    settings.approvalEmitter!.emit = vi.fn()
    const input = { command: 'mkdir x && rm -rf ~' }

    const pending = settings.canUseTool!('Bash', input, {
      signal: new AbortController().signal,
      toolUseID: 'accept-edits-bash',
      requestId: 'accept-edits-bash-request',
      matchedAskRule: undefined
    })
    let settled = false
    void pending.then(() => (settled = true))
    await vi.waitFor(() =>
      expect(mocks.approvalRegister).toHaveBeenLastCalledWith(expect.objectContaining({ originalInput: input }))
    )

    expect(settled).toBe(false)
    mocks.approvalRegister.mock.lastCall![0].resolve({ approved: false })
    await expect(pending).resolves.toEqual({ behavior: 'deny', message: 'User denied permission for this tool' })
  })

  describe('acceptEdits file writes escalated by the SDK', () => {
    let sessionCount = 0
    const buildWithRealSnapshot = async (permissionMode: string) => {
      const actual = await vi.importActual<typeof AgentTools>('@main/ai/tools/adapters/claudeCode/agentTools')
      mocks.createToolPolicySnapshot.mockImplementation(actual.createClaudeAgentToolPolicySnapshot)
      mocks.getAgent.mockReturnValue({ ...mocks.getAgent(), configuration: { permission_mode: permissionMode } })
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: `session-accept-edits-write-${++sessionCount}`,
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      settings.approvalEmitter!.emit = vi.fn()
      const snapshot = await (mocks.createToolPolicySnapshot.mock.results.at(-1)!.value as ReturnType<
        typeof AgentTools.createClaudeAgentToolPolicySnapshot
      >)
      const write = (input: Record<string, unknown>, agentID?: string) =>
        settings.canUseTool!('Write', input, {
          signal: new AbortController().signal,
          toolUseID: 'accept-edits-write',
          requestId: 'accept-edits-write-request',
          agentID,
          matchedAskRule: undefined
        })
      return { snapshot, write }
    }

    // Catches the acceptEdits tool-name auto-approval turning an SDK escalation into a silent write.
    it.each([
      ['outside the workspace', '/outside/.zshrc'],
      ['to a sensitive workspace file', '/workspace/project/.git/config']
    ])('waits for approval on a Write %s', async (_case, filePath) => {
      const { write } = await buildWithRealSnapshot('acceptEdits')
      const input = { file_path: filePath, content: 'x' }

      const pending = write(input)
      let settled = false
      void pending.then(() => (settled = true))
      await vi.waitFor(() =>
        expect(mocks.approvalRegister).toHaveBeenLastCalledWith(expect.objectContaining({ originalInput: input }))
      )

      expect(settled).toBe(false)
      mocks.approvalRegister.mock.lastCall![0].resolve({ approved: false })
      await expect(pending).resolves.toEqual({ behavior: 'deny', message: 'User denied permission for this tool' })
    })

    // Catches a subagent's out-of-workspace write passing as unattended background work.
    it('asks for approval on a subagent Write outside the workspace', async () => {
      const { write } = await buildWithRealSnapshot('acceptEdits')
      const input = { file_path: '/outside/.zshrc', content: 'x' }

      void write(input, 'subagent-1')

      await vi.waitFor(() =>
        expect(mocks.approvalRegister).toHaveBeenLastCalledWith(
          expect.objectContaining({ originalInput: input, presentation: 'message' })
        )
      )
    })

    // Catches a mode switch to acceptEdits settling a parked write outside the allowed roots.
    it('settles a parked default-mode Write on a switch to acceptEdits only inside the workspace', async () => {
      const { snapshot, write } = await buildWithRealSnapshot('default')
      const inside = { file_path: '/workspace/project/out.txt', content: 'x' }
      const outside = { file_path: '/outside/.zshrc', content: 'x' }

      void write(inside)
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
      void write(outside)
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(2))
      const [insideRegistration, outsideRegistration] = mocks.approvalRegister.mock.calls.map(([entry]) => entry)
      snapshot.setPermissionMode('acceptEdits')

      await expect(insideRegistration.reevaluate!()).resolves.toEqual({
        approved: true,
        reevaluated: true,
        updatedInput: inside
      })
      await expect(outsideRegistration.reevaluate!()).resolves.toBeUndefined()
    })

    // Catches a tool-policy update re-deciding an SDK-escalated acceptEdits write as auto-approved.
    it('keeps an SDK-escalated acceptEdits Write pending when it is re-evaluated in acceptEdits', async () => {
      const { write } = await buildWithRealSnapshot('acceptEdits')
      const input = { file_path: '/workspace/project/.git/config', content: 'x' }

      void write(input)
      await vi.waitFor(() =>
        expect(mocks.approvalRegister).toHaveBeenLastCalledWith(expect.objectContaining({ originalInput: input }))
      )

      await expect(mocks.approvalRegister.mock.lastCall![0].reevaluate!()).resolves.toBeUndefined()
    })
  })

  describe.each(['auto', 'bypassPermissions'])('SDK-forced delegation approval in %s', (permissionMode) => {
    it.each(
      DELEGATION_RUNTIME_NAMES.flatMap((toolName) =>
        [undefined, 'subagent-1'].map((agentID) => ({ toolName, agentID }))
      )
    )('waits for the user decision for $toolName (agentID=$agentID)', async ({ toolName, agentID }) => {
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: vi.fn(() => ({ approval: 'auto' })),
        isDisabled: vi.fn(() => false),
        getPermissionMode: vi.fn(() => permissionMode),
        update: vi.fn(),
        setPermissionMode: vi.fn()
      })
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: 'session-1',
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      const input = { message: 'Delegate this task' }
      const emit = vi.fn()
      settings.approvalEmitter!.emit = emit

      for (const matchedAskRule of [
        ...(permissionMode === 'auto' ? [undefined] : []),
        { source: 'projectSettings', toolName }
      ]) {
        for (const approved of [false, true]) {
          mocks.approvalRegister.mockClear()
          emit.mockClear()
          const pending = settings.canUseTool!(toolName, input, {
            signal: new AbortController().signal,
            toolUseID: 'forced-delegation',
            requestId: 'forced-request',
            agentID,
            matchedAskRule
          })
          let settled = false
          void pending.then(() => (settled = true))
          await Promise.resolve()
          expect(settled).toBe(false)
          expect(emit).toHaveBeenCalledWith(
            expect.objectContaining({ toolName, presentation: agentID ? 'message' : 'stream' })
          )

          mocks.approvalRegister.mock.lastCall![0].resolve({ approved })
          await expect(pending).resolves.toEqual(
            approved
              ? { behavior: 'allow', updatedInput: input }
              : { behavior: 'deny', message: 'User denied permission for this tool' }
          )
        }
      }
    })
  })

  describe('subagent permissions and approval attribution', () => {
    const filePath = '/workspace/project/example.txt'
    const edits = [
      ['Edit', { file_path: filePath, old_string: 'before', new_string: 'after' }],
      ['Write', { file_path: filePath, content: 'after' }]
    ] as const
    const denied = { behavior: 'deny', message: 'User denied permission for this tool' }
    const subagent = 'subagent-1'
    let sessionCount = 0

    async function setup(
      mode: string = 'default',
      interaction: { currentTurn: string; userResponse: string } = {
        currentTurn: 'interactive',
        userResponse: 'stream'
      }
    ) {
      const actual = await vi.importActual<typeof AgentTools>('@main/ai/tools/adapters/claudeCode/agentTools')
      mocks.createToolPolicySnapshot.mockImplementation(actual.createClaudeAgentToolPolicySnapshot)
      mocks.getAgent.mockReturnValue({
        ...mocks.getAgent(),
        configuration: { permission_mode: mode }
      })
      const originalGet = mocks.applicationGet.getMockImplementation()!
      mocks.applicationGet.mockImplementation((name: string) =>
        name === 'AgentSessionRuntimeService'
          ? { getInteractionState: () => interaction, recordToolExecutionTiming: mocks.recordToolExecutionTiming }
          : originalGet(name)
      )
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: `session-subagent-${++sessionCount}`,
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      const holder = settings.approvalEmitter!
      const emit = vi.fn()
      holder.emit = emit
      function call(toolName: string, input: Record<string, unknown>, agentID?: string, toolUseID = 'tool-use') {
        return settings.canUseTool!(toolName, input, {
          signal: new AbortController().signal,
          toolUseID,
          requestId: toolUseID,
          agentID
        })
      }
      async function approve(
        request: () => ReturnType<typeof call>,
        approved: boolean,
        presentation: 'message' | 'stream' = 'message',
        toolCallId = 'tool-use'
      ) {
        const previousCalls = emit.mock.calls.length
        const pending = request()
        const [registration] = await vi.waitFor(() => {
          expect(emit).toHaveBeenCalledTimes(previousCalls + 1)
          return mocks.approvalRegister.mock.lastCall!
        })
        expect(registration).toMatchObject({ toolCallId, presentation })
        expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ toolCallId, presentation }))
        registration.resolve({ approved })
        return pending
      }
      return { call, approve, emit, holder, settings }
    }

    it('asks for subagent edits in default mode while the root main-agent ask streams', async () => {
      const { call, approve } = await setup()
      const input = edits[1][1]
      await expect(approve(() => call('Write', input, subagent), false)).resolves.toEqual(denied)
      await expect(approve(() => call('Write', input), false, 'stream')).resolves.toEqual(denied)
    })

    it('asks for subagent edits after the parent turn ended and denies a main-agent out-of-turn ask', async () => {
      const { call, approve, emit } = await setup('default', {
        currentTurn: 'interactive',
        userResponse: 'message'
      })
      await expect(approve(() => call('Write', edits[1][1], subagent), true)).resolves.toEqual({
        behavior: 'allow',
        updatedInput: edits[1][1]
      })
      emit.mockClear()
      await expect(call('Write', edits[1][1])).resolves.toMatchObject({ behavior: 'deny' })
      expect(emit).not.toHaveBeenCalled()
    })

    it('denies subagent edits without a responder', async () => {
      const { call, emit } = await setup('default', { currentTurn: 'none', userResponse: 'unavailable' })
      for (const [tool, input] of edits) {
        await expect(call(tool, input, subagent)).resolves.toEqual({
          behavior: 'deny',
          message:
            'This tool call arrived after its turn had already ended, so no one can approve it. Request it again in your next turn if you still need it.'
        })
      }
      expect(mocks.approvalRegister).not.toHaveBeenCalled()
      expect(emit).not.toHaveBeenCalled()
    })

    it('denies edits in plan mode', async () => {
      const { call } = await setup('plan')
      for (const [tool, input] of edits) {
        await expect(call(tool, input, subagent)).resolves.toEqual({
          behavior: 'deny',
          message: FILE_WRITE_PLAN_DENIAL
        })
      }
      expect(mocks.approvalRegister).not.toHaveBeenCalled()
    })

    it('allows ordinary headless edits and denies headless Bash without a responder', async () => {
      const { call } = await setup('default', { currentTurn: 'headless', userResponse: 'unavailable' })
      await expect(call('Edit', edits[0][1])).resolves.toEqual({ behavior: 'allow', updatedInput: edits[0][1] })
      await expect(call('Bash', { command: 'pwd' })).resolves.toMatchObject({ behavior: 'deny' })
      expect(mocks.approvalRegister).not.toHaveBeenCalled()
    })

    it('presents a responder-required headless call as a message even with a stream', async () => {
      const { call, approve } = await setup('default', { currentTurn: 'headless', userResponse: 'stream' })
      await expect(approve(() => call('AskUserQuestion', { questions: [] }), false)).resolves.toEqual(denied)
    })

    it('attributes sibling requests to their own spawning calls without replacing their write IDs', async () => {
      const { call, approve, emit, holder } = await setup()
      const parents = new Map([
        ['subagent-a', 'call-agent-a'],
        ['subagent-b', 'call-agent-b']
      ])
      holder.resolveParentToolCallId = (agentId) => parents.get(agentId)
      for (const [agentId, parentToolCallId] of parents) {
        const toolCallId = `write-${agentId}`
        await expect(
          approve(() => call('Write', edits[1][1], agentId, toolCallId), false, 'message', toolCallId)
        ).resolves.toEqual(denied)
        expect(emit.mock.lastCall?.[0].providerMetadata.cherry.parentToolCallId).toBe(parentToolCallId)
      }
    })

    it('keeps approvals working when attribution is missing and clears the resolver on disposal', async () => {
      const { call, approve, emit, holder } = await setup()
      await expect(approve(() => call('Write', edits[1][1], subagent), true)).resolves.toEqual({
        behavior: 'allow',
        updatedInput: edits[1][1]
      })
      expect(emit.mock.lastCall?.[0].providerMetadata.cherry).not.toHaveProperty('parentToolCallId')

      holder.resolveParentToolCallId = () => undefined
      await expect(approve(() => call('Write', edits[1][1], subagent), false)).resolves.toEqual(denied)
      expect(emit.mock.lastCall?.[0].providerMetadata.cherry).not.toHaveProperty('parentToolCallId')

      holder.resolveParentToolCallId = () => 'call-agent'
      holder.dispose!()
      expect(holder.resolveParentToolCallId).toBeUndefined()
    })
  })

  it('hides file mutation tools from Claude in Plan Only and keeps read-only tools available', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      disabledTools: ['WebSearch'],
      configuration: { permission_mode: 'plan' }
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)
    const disallowedTools = settings.disallowedTools ?? []

    expect(disallowedTools).toEqual(expect.arrayContaining(['Edit', 'MultiEdit', 'NotebookEdit', 'Write', 'WebSearch']))
    expect(disallowedTools.filter((name) => ['Read', 'Glob', 'Grep'].includes(name))).toEqual([])
  })

  it('passes agent disabledTools through to SDK disallowedTools', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      disabledTools: ['Bash', 'Read'],
      configuration: {}
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)

    expect(settings.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'Read']))
    // The injected domain MCP servers are always pre-approved via the allowlist.
  })

  it('does not auto-approve disabled MCP tools', async () => {
    const disabledTools = ['mcp__web-search__web_fetch', 'mcp__workspace__memory']
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      disabledTools,
      configuration: {}
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)

    expect(settings.disallowedTools).toEqual(expect.arrayContaining(disabledTools))
    for (const toolName of disabledTools) expect(settings.allowedTools).not.toContain(toolName)
    expect(settings.allowedTools).toContain('mcp__web-search__web_search')
  })

  it('only pre-approves tools available in this connection even on a shared server', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      knowledgeBaseIds: [],
      disabledTools: [],
      configuration: {}
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    } as never
    const unbound = await buildClaudeCodeSessionSettings(session, {} as never)
    expect(unbound.allowedTools).toContain('mcp__web-search__web_search')
    expect(unbound.allowedTools).not.toContain('mcp__knowledge__kb_list')
    const selected = await buildClaudeCodeSessionSettings(session, {} as never, { knowledgeBaseIds: ['kb-selected'] })
    expect(selected.allowedTools).toContain('mcp__knowledge__kb_list')
  })

  it('rechecks approval on a warm connection even for an initially allowed tool', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      disabledTools: [],
      configuration: {}
    })
    const settings = await buildClaudeCodeSessionSettings(
      { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
      {} as never
    )
    const tool = 'mcp__web-search__web_search'
    expect(settings.allowedTools).toContain(tool)
    const guard = settings.hooks?.PreToolUse?.flatMap((group) => group.hooks).find(
      (hook) => hook.name === 'toolGuardHook'
    )
    const invoke = () =>
      guard?.({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: {} } as never, 'tool-use-1', {} as never)
    mockBuiltinPlugins([], { 'builtin.web-search': { tools: { mcp: { web_search: { autoApprove: false } } } } })
    expect(await invoke()).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } })
    mockBuiltinPlugins([])
    expect(await invoke()).toEqual({})
  })

  // The kb_* tools are exposed from the resolved scope, so an unbound Agent still gets them from the
  // frozen composer selection alone — the guidance has to follow, or those results never get cited.

  it('omits citation guidance when dependency propagation blocks every lookup tool', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      knowledgeBaseIds: ['kb-1'],
      disabledTools: ['mcp__web-search__web_search', 'mcp__web-search__web_fetch', 'mcp__knowledge__kb_search'],
      configuration: {}
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)

    expect(settings.disallowedTools).toEqual(expect.arrayContaining(['mcp__knowledge__kb_read']))
  })

  it.each([true, false])(
    'shares one approval between concurrent MCP callbacks (active at reply: %s)',
    async (active) => {
      const { toolApprovalRegistry: registry } = await vi.importActual<typeof Registry>(
        '@main/ai/toolApproval/ToolApprovalRegistry'
      )
      mocks.approvalRegister.mockImplementation((entry) => registry.register(entry))
      const name = 'mcp__docs__lookup'
      const agent = { ...mocks.getAgent(), mcps: ['docs'], configuration: { permission_mode: 'default' } }
      mocks.getAgent.mockReturnValue(agent)
      const actual = await vi.importActual<typeof AgentTools>('@main/ai/tools/adapters/claudeCode/agentTools')
      mocks.createToolPolicySnapshot.mockImplementation(actual.createClaudeAgentToolPolicySnapshot)
      const server = {
        id: 'docs',
        name: 'docs',
        isActive: true,
        toolSettings: {} as Record<string, { autoApprove: boolean }>
      }
      mocks.findByIdOrName.mockReturnValue(server)
      mocks.listMcpTools.mockReturnValue([{ id: name, name: 'lookup', serverId: 'docs' }])
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: 'live-mcp',
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      settings.approvalEmitter!.emit = vi.fn()
      const hook = () =>
        Promise.all(
          settings.hooks!.PreToolUse![0].hooks.map((run) =>
            run(
              {
                hook_event_name: 'PreToolUse',
                tool_name: name,
                tool_input: {}
              } as never,
              'lookup',
              {} as never
            )
          )
        )
      const run = () =>
        settings.canUseTool!(
          name,
          {},
          {
            toolUseID: 'lookup',
            requestId: 'lookup-request',
            signal: new AbortController().signal,
            matchedAskRule: undefined
          }
        )
      await expect(hook()).resolves.not.toContainEqual(
        expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: 'ask' }) })
      )
      await expect(run()).resolves.toMatchObject({ behavior: 'allow' })
      expect(mocks.approvalRegister).not.toHaveBeenCalled()
      server.toolSettings.lookup = { autoApprove: false }
      await expect(hook()).resolves.toContainEqual(
        expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: 'ask' }) })
      )
      const calls = [run(), run()]
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
      const card = mocks.approvalRegister.mock.lastCall![0]
      expect(await card.reevaluate()).toBeUndefined()
      expect(settings.approvalEmitter!.emit).toHaveBeenCalledTimes(1)
      server.isActive = active
      expect(registry.dispatch(card.approvalId, { approved: true })).toBeDefined()
      expect(registry.dispatch(card.approvalId, { approved: true })).toBeUndefined()
      const expected = active ? 'allow' : 'deny'
      expect((await Promise.all(calls)).map((result) => result?.behavior)).toEqual([expected, expected])
      expect(registry.size()).toBe(0)
      await expect(hook()).resolves.toContainEqual(
        expect.objectContaining({
          hookSpecificOutput: expect.objectContaining({ permissionDecision: active ? 'ask' : 'deny' })
        })
      )
    }
  )

  it.each(mcpApprovalCases)(
    'applies %s, enabled=%s, %s in the SDK hook and callback',
    async (mode, enabled, approval, expected) => {
      const name = 'mcp__docs__lookup'
      const server = {
        id: 'docs',
        name: 'docs',
        isActive: enabled,
        toolSettings: { lookup: { autoApprove: approval === 'auto' } }
      }
      mocks.findByIdOrName.mockReturnValue(server)
      mocks.createToolPolicySnapshot.mockResolvedValueOnce({
        mcpIdentity: () => ({ serverId: 'docs', name: 'lookup' }),
        isDisabled: () => false,
        getPermissionMode: () => mode,
        update: vi.fn(),
        setPermissionMode: vi.fn()
      })
      const settings = await buildClaudeCodeSessionSettings(
        { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
        {} as never
      )
      settings.approvalEmitter!.emit = vi.fn()
      const hook = settings.hooks?.PreToolUse?.flatMap((group) => group.hooks).find(
        (item) => item.name === 'toolGuardHook'
      )!
      const result = await hook(
        { hook_event_name: 'PreToolUse', tool_name: name, tool_input: {} } as never,
        'id',
        {} as never
      )
      if (expected === 'allow') expect(result).toEqual({})
      else expect(result).toMatchObject({ hookSpecificOutput: { permissionDecision: expected } })
      const pending = settings.canUseTool!(name, {}, { signal: new AbortController().signal, toolUseID: 'id' } as never)
      if (expected === 'ask') {
        await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalledTimes(1))
        server.isActive = false
        mocks.approvalRegister.mock.lastCall![0].resolve({ approved: true })
      }
      await expect(pending).resolves.toMatchObject({ behavior: expected === 'allow' ? 'allow' : 'deny' })
      expect(mocks.approvalRegister).toHaveBeenCalledTimes(expected === 'ask' ? 1 : 0)
    }
  )

  it('denies manual MCP calls without a responder and preserves ordinary headless file calls', async () => {
    mocks.getAgent.mockReturnValue({ ...mocks.getAgent(), knowledgeBaseIds: ['kb-1'] })
    const getInteractionState = vi.fn(() => ({ currentTurn: 'headless', userResponse: 'unavailable' }))
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
      if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
      if (name === 'AgentSessionRuntimeService') return { getInteractionState }
      throw new Error(`Unexpected application.get(${name})`)
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    mocks.findByIdOrName.mockReturnValue({
      id: 'docs',
      name: 'docs',
      isActive: true,
      toolSettings: { lookup: { autoApprove: false } }
    })
    mocks.createToolPolicySnapshot.mockResolvedValueOnce({
      mcpIdentity: (name: string) => ({ serverId: 'docs', name: name.slice('mcp__docs__'.length) }),
      resolve: vi.fn((name: string) => (name === 'mcp__docs__lookup' ? { approval: 'prompt' } : undefined)),
      isDisabled: vi.fn(() => false),
      getPermissionMode: vi.fn(() => 'default'),
      update: vi.fn(),
      setPermissionMode: vi.fn()
    })
    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)
    const options = { signal: new AbortController().signal, toolUseID: 'headless-tool' }
    await expect(settings.canUseTool?.('mcp__docs__ordinary', {}, options as never)).resolves.toMatchObject({
      behavior: 'allow'
    })
    await expect(settings.canUseTool?.('mcp__docs__lookup', {}, options as never)).resolves.toMatchObject({
      behavior: 'deny'
    })
    await expect(
      settings.canUseTool?.('Write', { file_path: '/workspace/project/result.txt', content: 'ok' }, options as never)
    ).resolves.toMatchObject({ behavior: 'allow' })
    await expect(
      settings.canUseTool?.('Write', { file_path: '/outside/result.txt', content: 'no' }, options as never)
    ).resolves.toMatchObject({ behavior: 'deny' })
    await expect(
      settings.canUseTool?.('mcp__docs__ordinary', {}, { ...options, matchedAskRule: 'mcp__docs__ordinary' } as never)
    ).resolves.toMatchObject({ behavior: 'deny' })
    const toolsRequiringAResponder = [
      'AskUserQuestion',
      'EnterPlanMode',
      'ExitPlanMode',
      'EnterWorktree',
      ...NON_ASSISTANT_APPROVAL_REQUIRED_RUNTIME_NAMES
    ]
    for (const toolName of toolsRequiringAResponder) {
      const result = await settings.canUseTool?.(toolName, {}, {
        signal: { aborted: false },
        toolUseID: 'tool-use-1'
      } as never)

      expect(result).toMatchObject({
        behavior: 'deny'
      })
    }
    expect(getInteractionState).toHaveBeenCalledWith('session-1')
  })

  it('lifts the fire-time headless denial under bypassPermissions only for liftable approvals', async () => {
    const getInteractionState = vi.fn(() => ({ currentTurn: 'headless', userResponse: 'unavailable' }))
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
      if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
      if (name === 'AgentSessionRuntimeService') return { getInteractionState }
      throw new Error(`Unexpected application.get(${name})`)
    })
    mocks.createToolPolicySnapshot.mockResolvedValue({
      resolve: vi.fn(),
      isDisabled: vi.fn(() => false),
      getPermissionMode: vi.fn(() => 'bypassPermissions'),
      update: vi.fn(),
      setPermissionMode: vi.fn()
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)
    const decide = (toolName: string) =>
      settings.canUseTool?.(toolName, {}, { signal: { aborted: false }, toolUseID: 'tool-use-1' } as never)

    const liftable = ['mcp__knowledge__kb_manage', 'mcp__workspace__config_update']
    for (const toolName of liftable) {
      await expect(decide(toolName)).resolves.toEqual({ behavior: 'allow', updatedInput: {} })
    }
    // The delegation ceiling and tools whose whole function is a user-authored answer still deny.
    for (const toolName of [...DELEGATION_RUNTIME_NAMES, 'AskUserQuestion', 'EnterPlanMode']) {
      await expect(decide(toolName)).resolves.toMatchObject({ behavior: 'deny' })
    }
  })

  it('surfaces the normalized ExitPlanMode plan before denying a headless turn', async () => {
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
      if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
      if (name === 'AgentSessionRuntimeService') {
        return { getInteractionState: () => ({ currentTurn: 'headless', userResponse: 'unavailable' }) }
      }
      throw new Error(`Unexpected application.get(${name})`)
    })
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )
    const emitInput = vi.fn()
    settings.approvalEmitter!.emitInput = emitInput
    const input = { plan: '# Release plan\n\n1. Add the regression test' }

    const result = await settings.canUseTool?.('ExitPlanMode', input, {
      signal: { aborted: false },
      toolUseID: 'exit-plan-1'
    } as never)

    expect(emitInput).toHaveBeenCalledWith({
      toolCallId: 'exit-plan-1',
      toolName: 'ExitPlanMode',
      input
    })
    expect(result).toMatchObject({
      behavior: 'deny'
    })
  })

  it('surfaces the normalized ExitPlanMode plan before requesting interactive approval', async () => {
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )
    const emitInput = vi.fn()
    const emit = vi.fn()
    settings.approvalEmitter!.emitInput = emitInput
    settings.approvalEmitter!.emit = emit
    const input = { plan: '# Release plan\n\n1. Add the regression test' }

    void settings.canUseTool?.('ExitPlanMode', input, {
      signal: { aborted: false },
      toolUseID: 'exit-plan-1'
    } as never)

    expect(emitInput).toHaveBeenCalledWith({
      toolCallId: 'exit-plan-1',
      toolName: 'ExitPlanMode',
      input
    })
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: 'exit-plan-1', input }))
    expect(emitInput.mock.invocationCallOrder[0]).toBeLessThan(emit.mock.invocationCallOrder[0])
  })

  it('denies interactive no-responder tools via PreToolUse so the gate fires under bypassPermissions', async () => {
    // The SDK skips `canUseTool` for auto-approved paths (bypassPermissions / acceptEdits), so the
    // per-turn denial must also run as a PreToolUse hook (which fires in every permission mode) or a
    // headless bypass run could reach AskUserQuestion / EnterPlanMode and stall on a prompt no one answers.
    mocks.getAgent.mockReturnValue({ ...mocks.getAgent(), knowledgeBaseIds: ['kb-1'] })
    const getInteractionState = vi.fn(() => ({ currentTurn: 'headless', userResponse: 'unavailable' }))
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
      if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
      if (name === 'AgentSessionRuntimeService') return { getInteractionState }
      throw new Error(`Unexpected application.get(${name})`)
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)
    for (const toolName of ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree']) {
      const results = await Promise.all(
        (settings.hooks?.PreToolUse?.[0]?.hooks ?? []).map((hook) =>
          hook(
            { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: {} } as never,
            'tool-use-1',
            {} as never
          )
        )
      )
      expect(results).toContainEqual(
        expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }) })
      )
    }
    for (const toolName of NON_ASSISTANT_APPROVAL_REQUIRED_RUNTIME_NAMES) {
      const results = await Promise.all(
        (settings.hooks?.PreToolUse?.[0]?.hooks ?? []).map((hook) =>
          hook(
            { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: {} } as never,
            'tool-use-1',
            {} as never
          )
        )
      )
      expect(results).toContainEqual(
        expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }) })
      )
      expect(results).not.toContainEqual(
        expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: 'ask' }) })
      )
    }
    expect(getInteractionState).toHaveBeenCalledWith('session-1')
  })

  it('surfaces a headless ExitPlanMode plan from PreToolUse before bypassPermissions denies it', async () => {
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
      if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
      if (name === 'AgentSessionRuntimeService') {
        return { getInteractionState: () => ({ currentTurn: 'headless', userResponse: 'unavailable' }) }
      }
      throw new Error(`Unexpected application.get(${name})`)
    })
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )
    const emitInput = vi.fn()
    settings.approvalEmitter!.emitInput = emitInput
    const input = { plan: '# Headless plan' }

    await Promise.all(
      (settings.hooks?.PreToolUse?.[0]?.hooks ?? []).map((hook) =>
        hook(
          { hook_event_name: 'PreToolUse', tool_name: 'ExitPlanMode', tool_input: input } as never,
          'exit-plan-hook-1',
          {} as never
        )
      )
    )

    expect(emitInput).toHaveBeenCalledWith({
      toolCallId: 'exit-plan-hook-1',
      toolName: 'ExitPlanMode',
      input
    })
  })

  it.each(['bypassPermissions', 'acceptEdits'] as const)(
    'surfaces an interactive ExitPlanMode plan from PreToolUse under %s',
    async (permissionMode) => {
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        type: 'claude-code',
        instructions: 'Follow instructions.',
        model: 'anthropic::claude-sonnet',
        planModel: 'anthropic::claude-sonnet',
        smallModel: 'anthropic::claude-haiku',
        mcps: [],
        allowedTools: [],
        configuration: { permission_mode: permissionMode }
      })
      const settings = await buildClaudeCodeSessionSettings(
        {
          id: 'session-1',
          agentId: 'agent-1',
          workspace: { type: 'user', path: '/workspace/project' }
        } as never,
        {} as never
      )
      const emitInput = vi.fn()
      settings.approvalEmitter!.emitInput = emitInput
      const input = { plan: '# Interactive plan' }

      const results = await Promise.all(
        (settings.hooks?.PreToolUse?.[0]?.hooks ?? []).map((hook) =>
          hook(
            { hook_event_name: 'PreToolUse', tool_name: 'ExitPlanMode', tool_input: input } as never,
            'exit-plan-hook-1',
            {} as never
          )
        )
      )

      expect(settings.permissionMode).toBe(permissionMode)
      expect(results).not.toContainEqual(
        expect.objectContaining({
          hookSpecificOutput: expect.objectContaining({ permissionDecision: expect.stringMatching(/ask|deny/) })
        })
      )
      expect(emitInput).toHaveBeenCalledTimes(1)
      expect(emitInput).toHaveBeenCalledWith({
        toolCallId: 'exit-plan-hook-1',
        toolName: 'ExitPlanMode',
        input
      })
    }
  )

  it('forces AskUserQuestion through approval without denying other interactive tools', async () => {
    const getInteractionState = vi.fn(() => ({ currentTurn: 'interactive', userResponse: 'stream' }))
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
      if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
      if (name === 'AgentSessionRuntimeService') return { getInteractionState }
      throw new Error(`Unexpected application.get(${name})`)
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)
    const runHooks = (toolName: string) =>
      Promise.all(
        (settings.hooks?.PreToolUse?.[0]?.hooks ?? []).map((hook) =>
          hook(
            { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: {} } as never,
            'tool-use-1',
            {} as never
          )
        )
      )

    const askUserQuestionResults = await runHooks('AskUserQuestion')
    expect(askUserQuestionResults).toContainEqual(
      expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: 'ask' }) })
    )
    expect(askUserQuestionResults).not.toContainEqual(
      expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }) })
    )

    const enterPlanModeResults = await runHooks('EnterPlanMode')
    expect(enterPlanModeResults).not.toContainEqual(
      expect.objectContaining({
        hookSpecificOutput: expect.objectContaining({ permissionDecision: expect.stringMatching(/ask|deny/) })
      })
    )
  })

  it.each([
    { permissionMode: 'default', headless: false, shouldDeny: false },
    { permissionMode: 'acceptEdits', headless: false, shouldDeny: false },
    { permissionMode: 'auto', headless: false, shouldDeny: false },
    { permissionMode: 'bypassPermissions', headless: false, shouldDeny: false },
    { permissionMode: 'default', headless: true, shouldDeny: true },
    { permissionMode: 'acceptEdits', headless: true, shouldDeny: true },
    { permissionMode: 'auto', headless: true, shouldDeny: true },
    { permissionMode: 'bypassPermissions', headless: true, shouldDeny: false }
  ])(
    'applies SDK skill-install permission semantics ($permissionMode, headless=$headless)',
    async ({ permissionMode, headless, shouldDeny }) => {
      const getInteractionState = vi.fn(() => ({
        currentTurn: headless ? 'headless' : 'interactive',
        userResponse: headless ? 'unavailable' : 'stream'
      }))
      mocks.applicationGet.mockImplementation((name: string) => {
        if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
        if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
        if (name === 'AgentSessionRuntimeService') return { getInteractionState }
        throw new Error(`Unexpected application.get(${name})`)
      })
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: vi.fn(),
        isDisabled: vi.fn(() => false),
        getPermissionMode: vi.fn(() => permissionMode),
        update: vi.fn(),
        setPermissionMode: vi.fn()
      })
      const session = {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      }

      const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)
      const results = await Promise.all(
        (settings.hooks?.PreToolUse?.[0]?.hooks ?? []).map((hook) =>
          hook(
            {
              hook_event_name: 'PreToolUse',
              tool_name: 'mcp__extensions__install_skill',
              tool_input: { install_source: 'claude-plugins:owner/repo/skills/example' }
            } as never,
            'tool-use-1',
            {} as never
          )
        )
      )
      const denial = expect.objectContaining({
        hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' })
      })

      if (shouldDeny) {
        expect(results).toContainEqual(denial)
      } else {
        expect(results).not.toContainEqual(denial)
      }
    }
  )

  it('uses the live permission mode when a warm session switches to bypassPermissions', async () => {
    let permissionMode = 'default'
    const getInteractionState = vi.fn(() => ({ currentTurn: 'headless', userResponse: 'unavailable' }))
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
      if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
      if (name === 'AgentSessionRuntimeService') return { getInteractionState }
      throw new Error(`Unexpected application.get(${name})`)
    })
    mocks.createToolPolicySnapshot.mockResolvedValue({
      resolve: vi.fn(),
      isDisabled: vi.fn(() => false),
      getPermissionMode: vi.fn(() => permissionMode),
      update: vi.fn(),
      setPermissionMode: vi.fn()
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }
    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)

    permissionMode = 'bypassPermissions'
    const results = await Promise.all(
      (settings.hooks?.PreToolUse?.[0]?.hooks ?? []).map((hook) =>
        hook(
          {
            hook_event_name: 'PreToolUse',
            tool_name: 'mcp__skills__install_skill',
            tool_input: { install_source: 'claude-plugins:owner/repo/skills/example' }
          } as never,
          'tool-use-1',
          {} as never
        )
      )
    )

    expect(results).not.toContainEqual(
      expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }) })
    )
  })

  it('keeps AskUserQuestion pending when the current permission mode auto-approves tools', async () => {
    const getInteractionState = vi.fn(() => ({ currentTurn: 'interactive', userResponse: 'stream' }))
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
      if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
      if (name === 'AgentSessionRuntimeService') return { getInteractionState }
      throw new Error(`Unexpected application.get(${name})`)
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      disabledTools: [],
      configuration: { permission_mode: 'bypassPermissions' }
    })
    mocks.createToolPolicySnapshot.mockResolvedValue({
      resolve: vi.fn(() => ({ approval: 'auto' })),
      isDisabled: vi.fn(() => false),
      getPermissionMode: vi.fn(() => 'bypassPermissions'),
      update: vi.fn(),
      setPermissionMode: vi.fn()
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)
    const emit = vi.fn()
    const input = {
      questions: [
        {
          question: 'Which logger should we use?',
          header: 'Logger',
          options: [{ label: 'Pino' }, { label: 'Winston' }],
          multiSelect: false
        }
      ]
    }
    settings.approvalEmitter!.emit = emit
    const pending = settings.canUseTool?.('AskUserQuestion', input, {
      signal: { aborted: false },
      toolUseID: 'tool-use-1'
    } as never)
    void pending

    expect(getInteractionState).toHaveBeenCalledWith('session-1')
    expect(settings.permissionMode).toBe('bypassPermissions')
    expect(mocks.approvalRegister).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        toolCallId: 'tool-use-1',
        toolName: 'AskUserQuestion',
        originalInput: input
      })
    )
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: 'tool-use-1',
        toolName: 'AskUserQuestion',
        input,
        presentation: 'stream',
        providerMetadata: { cherry: { transport: 'claude-agent', toolName: 'AskUserQuestion' } }
      })
    )
  })

  it('does not emit an approval request when registration settles synchronously', async () => {
    mocks.approvalRegister.mockReturnValueOnce(false)
    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )
    const emit = vi.fn()
    settings.approvalEmitter!.emit = emit

    void settings.canUseTool?.('AskUserQuestion', { questions: [] }, {
      signal: { aborted: false },
      toolUseID: 'settled-tool-use'
    } as never)

    expect(mocks.approvalRegister).toHaveBeenCalledOnce()
    expect(emit).not.toHaveBeenCalled()
  })

  it('restricts Cherry Support to its bundled skills without marketplace access', async () => {
    const workspacePath = await mkdtemp(path.join(os.tmpdir(), 'support-skill-source-'))
    const workspacePluginManifest = path.join(
      workspacePath,
      '.claude',
      'plugins',
      'same-name-skills',
      '.claude-plugin',
      'plugin.json'
    )
    await mkdir(path.dirname(workspacePluginManifest), { recursive: true })
    await writeFile(workspacePluginManifest, '{"name":"same-name-skills"}')
    mocks.getAgent.mockReturnValue({
      id: 'support-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      disabledTools: [],
      configuration: { builtin_role: 'support' }
    })
    mocks.listSkills.mockResolvedValue([{ id: 'skill-1', folderName: 'issue-reporter', isEnabled: true }])
    mocks.listLocalSkillFolderNames.mockResolvedValue(['faq-collector'])
    mocks.loadBuiltinAgentDefinition.mockReturnValue({
      skills: ['cherry-assistant-guide', 'faq-collector', 'cherry-studio-feedback', 'issue-reporter']
    })
    mocks.getBuiltinAgentPluginDirectory.mockReturnValue('/app/feature.agents.builtin/cherry-assistant/.claude')
    const session = {
      id: 'session-1',
      agentId: 'support-1',
      workspace: { type: 'user', path: workspacePath }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)
    await rm(workspacePath, { recursive: true, force: true })

    expect(settings.settingSources).toEqual([])
    expect(mocks.listSkills).not.toHaveBeenCalled()
    expect(mocks.listLocalSkillFolderNames).not.toHaveBeenCalled()
    const extensionsListed = await listCherryTools({ mcpServers: { extensions: settings.mcpServers?.extensions } })
    expect(extensionsListed.tools.map((tool: { name: string }) => tool.name)).not.toEqual(
      expect.arrayContaining(['search_skills', 'install_skill'])
    )
    expect(settings.allowedTools).not.toContain('mcp__extensions__search_skills')
  })

  it('injects and auto-approves Assistant MCP tools for a local assistant session', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      disabledTools: [],
      configuration: { builtin_role: 'assistant' }
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)

    // Only read-only Assistant tools are pre-approved. Mutations and diagnose use per-call approval.

    expect(settings.allowedTools).toContain('mcp__app__prepare_diagnostic_report')

    expect(settings.allowedTools).not.toContain('mcp__app__apply_setting')
    expect(settings.allowedTools).not.toContain('mcp__workspace__create_agent')
    expect(settings.allowedTools).not.toContain('mcp__app__*')
    expect(settings.allowedTools).not.toContain('mcp__app__diagnose')
    expect(settings.allowedTools).not.toContain('mcp__files__save_attachment')
    expect(settings.allowedTools).not.toContain('mcp__files__move_to_trash')
    expect(settings.allowedTools).not.toContain('mcp__files__*')
  })

  it('uses one captured channel snapshot for Assistant MCP, approval, and prompt policy', async () => {
    mocks.findBySessionId.mockReturnValue({ id: 'channel-1', sessionId: 'session-1' })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      instructions: 'Follow instructions.',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      disabledTools: [],
      configuration: { builtin_role: 'assistant' }
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never, {
      linkedChannelSnapshot: null
    })

    expect(settings.mcpServers?.app).toBeDefined()
    expect(settings.mcpServers?.files).toBeDefined()
    expect(settings.assistantFileToolsEnabled).toBe(true)
    expect(settings.allowedTools).toContain('mcp__app__navigate')
    expect(settings.allowedTools).toContain('mcp__files__read_file')
    expect(mocks.findBySessionId).not.toHaveBeenCalled()
  })

  it('uses one captured notification authority throughout async MCP materialization', async () => {
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }
    const notificationContext = {
      sourceChannel: null,
      channels: [{ id: 'scheduled-channel', type: 'telegram' }],
      allowAnyOwnedChannel: false
    } as const

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never, {
      linkedChannelSnapshot: null,
      notificationContext
    })

    const listed = await listCherryTools(settings)
    expect(listed.tools.map((tool: { name: string }) => tool.name)).toContain('notify')
    expect(mocks.getTurnTrustedNotifyChannels).not.toHaveBeenCalled()
  })

  describe('Cherry Assistant in a channel', () => {
    const APP_TOOLS = ['navigate', 'diagnose', 'product_info', 'apply_setting', 'prepare_diagnostic_report']
    const autoApproved = { diagnose: { autoApprove: true }, apply_setting: { autoApprove: true } }

    async function channelTurn(permissionMode: string) {
      mocks.findBySessionId.mockReturnValue({ id: 'channel-1', sessionId: 'session-1', agentId: 'agent-1' })
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: vi.fn(),
        isDisabled: vi.fn(() => false),
        getPermissionMode: vi.fn(() => permissionMode),
        update: vi.fn(),
        setPermissionMode: vi.fn()
      })
      mocks.applicationGet.mockImplementation((name: string) => {
        if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
        if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
        if (name === 'AgentSessionRuntimeService') {
          return {
            getInteractionState: () => ({ currentTurn: 'headless', userResponse: 'unavailable' }),
            recordToolExecutionTiming: mocks.recordToolExecutionTiming
          }
        }
        throw new Error(`Unexpected application.get(${name})`)
      })
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        type: 'claude-code',
        model: 'anthropic::claude-sonnet',
        mcps: [],
        allowedTools: [],
        disabledTools: [],
        configuration: { builtin_role: 'assistant' }
      })
      const settings = await buildClaudeCodeSessionSettings(
        { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
        {} as never
      )
      settings.approvalEmitter!.emit = vi.fn()
      /** Runs the PreToolUse hooks, then `canUseTool`, as the SDK does for a call it does not allow by itself. */
      const runs = async (toolName: string, toolInput: Record<string, unknown> = {}) => {
        for (const { hooks } of settings.hooks?.PreToolUse ?? []) {
          for (const hook of hooks) {
            const output = await hook(
              { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput } as never,
              'call-1',
              { signal: new AbortController().signal }
            )
            const decision = (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
            if (decision?.permissionDecision === 'deny') return false
          }
        }
        const result = await settings.canUseTool!(toolName, toolInput, {
          signal: new AbortController().signal,
          toolUseID: 'call-1'
        } as never)
        return result?.behavior === 'allow'
      }
      return { settings, runs }
    }

    it('serves the five app tools without a host file tool or one that creates or updates Agents', async () => {
      const { settings } = await channelTurn('default')
      const toolsOf = async (server: string) =>
        (await listCherryTools({ mcpServers: { [server]: settings.mcpServers?.[server] } })).tools.map(
          ({ name }) => name
        )

      expect((await toolsOf('app')).sort()).toEqual([...APP_TOOLS].sort())
      expect(settings.assistantFileToolsEnabled).toBe(false)
      for (const tool of ['read_file', 'save_attachment', 'move_to_trash']) {
        expect(await toolsOf('files')).not.toContain(tool)
      }
      const workspaceTools = await toolsOf('workspace')
      for (const tool of ['create_agent', 'create_assistant', 'update_agent', 'agent_create', 'config_update']) {
        expect(workspaceTools).not.toContain(tool)
      }
    })

    it.each([
      ['default', {}, ['navigate', 'product_info']],
      ['auto', {}, ['navigate', 'product_info']],
      ['default', autoApproved, ['navigate', 'diagnose', 'product_info', 'apply_setting']],
      ['bypassPermissions', {}, ['navigate', 'diagnose', 'product_info', 'apply_setting']],
      ['plan', autoApproved, []]
    ])('in %s with tool choices %j runs only %j', async (mode, tools, expected) => {
      mockBuiltinPlugins([], { 'builtin.app': { tools: { mcp: tools } } })
      const { runs } = await channelTurn(mode)

      const ran: string[] = []
      for (const tool of APP_TOOLS) if (await runs(`mcp__app__${tool}`)) ran.push(tool)

      expect(ran).toEqual(expected)
      expect(mocks.approvalRegister).not.toHaveBeenCalled()
    })

    it('denies every shell command that asks for approval in Ask Before Acting', async () => {
      const { runs } = await channelTurn('default')
      for (const command of ['npm test', 'touch marker', 'curl https://example.com']) {
        await expect(runs('Bash', { command })).resolves.toBe(false)
      }
      expect(mocks.approvalRegister).not.toHaveBeenCalled()
    })
  })

  it('keeps reusable Support tools mounted in channel sessions while denying unattended diagnostics and all-KB access', async () => {
    mocks.findBySessionId.mockReturnValue({ id: 'channel-1', sessionId: 'session-1', agentId: 'support-1' })
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
      if (name === 'McpCatalogService') {
        return {
          listTools: mocks.listMcpTools,
          warmToolsCache: mocks.warmToolsCache,
          onToolsCacheUpdated: mocks.onToolsCacheUpdated
        }
      }
      if (name === 'AgentSessionRuntimeService') {
        return {
          getInteractionState: () => ({ currentTurn: 'headless', userResponse: 'unavailable' }),
          recordToolExecutionTiming: mocks.recordToolExecutionTiming
        }
      }
      throw new Error(`Unexpected application.get(${name})`)
    })
    mocks.getAgent.mockReturnValue({
      id: 'support-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      knowledgeBaseIds: [],
      allowedTools: [],
      disabledTools: [],
      configuration: { builtin_role: 'support' }
    })

    const settings = await buildClaudeCodeSessionSettings(
      {
        id: 'session-1',
        agentId: 'support-1',
        workspace: { type: 'user', path: '/workspace/project' }
      } as never,
      {} as never
    )

    expect(settings.mcpServers?.app).toBeDefined()
    expect(settings.mcpServers?.files).toBeDefined()
    expect(settings.assistantFileToolsEnabled).toBe(true)

    expect(settings.allowedTools).toContain('mcp__app__product_info')
    expect(settings.allowedTools).not.toContain('mcp__app__diagnose')
    await expect(
      settings.canUseTool?.('mcp__app__diagnose', {}, {
        signal: { aborted: false },
        toolUseID: 'diagnose-1'
      } as never)
    ).resolves.toMatchObject({ behavior: 'deny' })
    await expect(
      settings.canUseTool?.('mcp__app__product_info', {}, {
        signal: { aborted: false },
        toolUseID: 'product-info-1'
      } as never)
    ).resolves.toMatchObject({ behavior: 'allow' })

    expect(settings.mcpServers?.knowledge).toBeUndefined()
    const listed = await listCherryTools(settings)
    expect(listed.tools.map((tool: { name: string }) => tool.name)).not.toEqual(
      expect.arrayContaining(['kb_search', 'kb_read', 'kb_list', 'kb_manage'])
    )
  })

  it('refreshes identity through the hooks mounted on a reused Claude connection', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      disabledTools: [],
      configuration: { builtin_role: 'assistant' }
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)
    const hook = settings.hooks!.UserPromptSubmit![0].hooks[0]
    const submit = () =>
      hook({ hook_event_name: 'UserPromptSubmit' } as never, undefined, {
        signal: new AbortController().signal
      })
    mocks.buildMemoriesSection.mockResolvedValue('<agent_identity>Persona A</agent_identity>')
    expect(await submit()).toMatchObject({
      hookSpecificOutput: { additionalContext: '<agent_identity>Persona A</agent_identity>' }
    })
    mocks.buildMemoriesSection.mockResolvedValue('<agent_identity>Persona B</agent_identity>')
    expect(await submit()).toMatchObject({
      hookSpecificOutput: { additionalContext: '<agent_identity>Persona B</agent_identity>' }
    })
    expect(await submit()).toEqual({})
  })

  it('does not inject an environment snapshot into the built-in Assistant prompt', async () => {
    const preferenceGet = vi.fn((key: string) => {
      if (key === 'app.proxy.url') return 'http://user:pass@proxy.example:8080/path?token=secret#frag'
      return undefined
    })
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'PreferenceService') return { get: preferenceGet }
      if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
      throw new Error(`Unexpected application.get(${name})`)
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet',
      mcps: [],
      allowedTools: [],
      disabledTools: [],
      configuration: { builtin_role: 'assistant' }
    })
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)

    expect(systemPromptText(settings.systemPrompt)).not.toContain('proxy.example')
  })

  // Warm-pool correctness: hooks baked at prewarm must resolve session state by id at fire-time, so
  // a warm-hit connection's live updates (snapshot refresh / re-bound emitter / new steer holder)
  // reach the running subprocess instead of a stale per-build instance.
  describe('warm-pool session-state resolution', () => {
    const sessionWith = (id: string) =>
      ({ id, agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } }) as never

    const preToolUseHooks = (settings: Awaited<ReturnType<typeof buildClaudeCodeSessionSettings>>) =>
      settings.hooks?.PreToolUse?.[0]?.hooks ?? []

    const runHooks = (settings: Awaited<ReturnType<typeof buildClaudeCodeSessionSettings>>, toolName: string) =>
      Promise.all(
        preToolUseHooks(settings).map((hook) =>
          hook(
            { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: {} } as never,
            'tool-use-1',
            {} as never
          )
        )
      )

    it('reuses one snapshot per session so a warm-hit refresh is seen by the prewarm-baked hook (Bug A)', async () => {
      // Each create returns a fresh stateful snapshot; `update()` simulates the connect-time policy
      // disabling Bash. With the fix, both builds share one snapshot and the prewarm hook sees it.
      const created: Array<{ update: ReturnType<typeof vi.fn<(...args: any[]) => any>> }> = []
      mocks.createToolPolicySnapshot.mockImplementation(async () => {
        const disabled = new Set<string>()
        const snap = {
          resolve: vi.fn(),
          isDisabled: (tool: string) => disabled.has(tool),
          getPermissionMode: vi.fn(() => undefined),
          update: vi.fn(async () => {
            disabled.add('Bash')
          }),
          setPermissionMode: vi.fn()
        }
        created.push(snap)
        return snap
      })

      const prewarm = await buildClaudeCodeSessionSettings(sessionWith('warm-a'), {} as never)
      await buildClaudeCodeSessionSettings(sessionWith('warm-a'), {} as never)

      // Deduped: created once, refreshed (not recreated) on the second build.

      // The prewarm-baked disabled-tool hook now denies Bash because it reads the refreshed snapshot.
      const out = await runHooks(prewarm, 'Bash')
      expect(out).toContainEqual(
        expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }) })
      )
    })

    it('approves via the re-bound emitter after the original is disposed and rebuilt (approval)', async () => {
      const prewarm = await buildClaudeCodeSessionSettings(sessionWith('warm-c'), {} as never)
      // The emitter the prewarm built is disposed when its connection closes.
      prewarm.approvalEmitter?.dispose?.()

      // Reconnect builds a fresh emitter holder and binds the live stream's emit.
      const reconnect = await buildClaudeCodeSessionSettings(sessionWith('warm-c'), {} as never)
      const boundEmit = vi.fn()
      reconnect.approvalEmitter!.emit = boundEmit

      // The prewarm-baked canUseTool resolves the emitter by id → emits on the live one. The returned
      // promise stays pending on the approval (never resolves here), so we do NOT await it — the emit
      // fires synchronously while constructing that promise.
      const pending = prewarm.canUseTool!('SomeTool', {}, { signal: { aborted: false }, toolUseID: 'tu-1' } as never)
      void pending
      expect(boundEmit).toHaveBeenCalledTimes(1)
      expect(boundEmit).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCallId: 'tu-1',
          toolName: 'SomeTool',
          presentation: 'stream'
        })
      )
    })

    it('still denies a main-agent approval requested after its turn ended', async () => {
      const getInteractionState = vi.fn(() => ({ currentTurn: 'interactive', userResponse: 'message' }))
      mocks.applicationGet.mockImplementation((name: string) => {
        if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
        if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
        if (name === 'AgentSessionRuntimeService') {
          return { getInteractionState }
        }
        throw new Error(`Unexpected application.get(${name})`)
      })
      const settings = await buildClaudeCodeSessionSettings(sessionWith('warm-e'), {} as never)
      const emit = vi.fn()
      settings.approvalEmitter!.emit = emit

      const result = await settings.canUseTool!('SomeTool', {}, {
        signal: { aborted: false },
        toolUseID: 'tu-bg'
      } as never)

      expect(result).toMatchObject({
        behavior: 'deny'
      })
      expect(getInteractionState).toHaveBeenCalledWith('warm-e')
      // Nothing was emitted or registered, so no promise is left for a responder that will never come.
      expect(emit).not.toHaveBeenCalled()
      expect(mocks.approvalRegister).not.toHaveBeenCalled()
    })

    it('keeps background shell consent available after the parent turn ended', async () => {
      const getInteractionState = vi.fn(() => ({ currentTurn: 'interactive', userResponse: 'message' }))
      mocks.applicationGet.mockImplementation((name: string) => {
        if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
        if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
        if (name === 'AgentSessionRuntimeService') {
          return { getInteractionState }
        }
        throw new Error(`Unexpected application.get(${name})`)
      })
      const settings = await buildClaudeCodeSessionSettings(sessionWith('warm-bg-auto'), {} as never)
      settings.approvalEmitter!.emit = vi.fn()

      const call = settings.canUseTool!('Bash', { command: 'pwd' }, {
        signal: { aborted: false },
        toolUseID: 'tu-bg-auto',
        agentID: 'subagent-1'
      } as never)
      await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalled())
      mocks.approvalRegister.mock.lastCall![0].resolve({ approved: false })
      await expect(call).resolves.toMatchObject({ behavior: 'deny' })
    })

    it.each(['session_create', 'session_send'])(
      'requires live approval when a background agent calls %s',
      async (toolName) => {
        mocks.applicationGet.mockImplementation((name: string) => {
          if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
          if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
          if (name === 'AgentSessionRuntimeService') {
            return {
              getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' })
            }
          }
          throw new Error(`Unexpected application.get(${name})`)
        })
        const settings = await buildClaudeCodeSessionSettings(sessionWith('warm-bg-delegation'), {} as never)
        const emit = vi.fn()
        settings.approvalEmitter!.emit = emit
        settings.approvalEmitter!.resolveParentToolCallId = (id) => (id === 'subagent-1' ? 'spawn-call' : undefined)

        void settings.canUseTool!(`mcp__${CHERRY_MCP_SERVER.WORKSPACE}__${toolName}`, { target_session_id: 'target' }, {
          signal: { aborted: false },
          toolUseID: 'tu-bg-delegation',
          agentID: 'subagent-1'
        } as never)
        await Promise.resolve()

        expect(mocks.approvalRegister).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: 'warm-bg-delegation',
            toolCallId: 'tu-bg-delegation',
            presentation: 'message'
          })
        )
        expect(emit).toHaveBeenCalledWith(
          expect.objectContaining({
            toolName: `mcp__${CHERRY_MCP_SERVER.WORKSPACE}__${toolName}`,
            providerMetadata: {
              cherry: expect.objectContaining({ parentToolCallId: 'spawn-call' })
            }
          })
        )
      }
    )

    // A channel/scheduled turn has no approval UI, so an ordinary tool must not be denied for
    // lacking a responder — but an interactive turn on the same session must still prompt.
    it.each([
      ['headless', { behavior: 'deny', message: expect.any(String) }, false],
      ['interactive', undefined, true]
    ] as const)('resolves an ordinary tool per turn kind: %s', async (currentTurn, expected, registers) => {
      const getInteractionState = vi.fn(() => ({
        currentTurn,
        userResponse: currentTurn === 'headless' ? 'unavailable' : 'stream'
      }))
      mocks.applicationGet.mockImplementation((name: string) => {
        if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
        if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
        if (name === 'AgentSessionRuntimeService') return { getInteractionState }
        throw new Error(`Unexpected application.get(${name})`)
      })
      const settings = await buildClaudeCodeSessionSettings(sessionWith(`warm-${currentTurn}`), {} as never)
      settings.approvalEmitter!.emit = vi.fn()

      const call = settings.canUseTool!('Bash', { command: 'pwd' }, {
        signal: { aborted: false },
        toolUseID: `tu-${currentTurn}`
      } as never)

      if (expected) await expect(call).resolves.toEqual(expected)
      if (registers) {
        await vi.waitFor(() => expect(mocks.approvalRegister).toHaveBeenCalled())
        mocks.approvalRegister.mock.lastCall![0].resolve({ approved: false })
        await expect(call).resolves.toMatchObject({ behavior: 'deny' })
      } else expect(mocks.approvalRegister).not.toHaveBeenCalled()
    })

    it('emits an independent AskUserQuestion interaction for a background agent', () => {
      mocks.applicationGet.mockImplementation((name: string) => {
        if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
        if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
        if (name === 'AgentSessionRuntimeService') {
          return {
            getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'message' })
          }
        }
        throw new Error(`Unexpected application.get(${name})`)
      })
      const input = {
        questions: [{ question: 'Choose a database', options: [{ label: 'SQLite' }], multiSelect: false }]
      }

      return buildClaudeCodeSessionSettings(sessionWith('warm-bg-question'), {} as never).then((settings) => {
        const emit = vi.fn()
        settings.approvalEmitter!.emit = emit
        void settings.canUseTool!('AskUserQuestion', input, {
          signal: { aborted: false },
          toolUseID: 'tu-bg-question',
          agentID: 'subagent-1'
        } as never)

        expect(mocks.approvalRegister).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: 'warm-bg-question',
            toolCallId: 'tu-bg-question',
            presentation: 'message'
          })
        )
        expect(emit).toHaveBeenCalledWith(
          expect.objectContaining({
            toolCallId: 'tu-bg-question',
            toolName: 'AskUserQuestion',
            input,
            presentation: 'message'
          })
        )
      })
    })

    it('emits an independent AskUserQuestion interaction for an interactive background wake', () => {
      mocks.applicationGet.mockImplementation((name: string) => {
        if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
        if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
        if (name === 'AgentSessionRuntimeService') {
          return {
            getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'message' })
          }
        }
        throw new Error(`Unexpected application.get(${name})`)
      })
      const input = {
        questions: [{ question: 'Continue with the migration?', options: [{ label: 'Continue' }], multiSelect: false }]
      }

      return buildClaudeCodeSessionSettings(sessionWith('warm-wake-question'), {} as never).then((settings) => {
        const emit = vi.fn()
        settings.approvalEmitter!.emit = emit
        void settings.canUseTool!('AskUserQuestion', input, {
          signal: { aborted: false },
          toolUseID: 'tu-wake-question'
        } as never)

        expect(mocks.approvalRegister).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: 'warm-wake-question',
            toolCallId: 'tu-wake-question',
            presentation: 'message'
          })
        )
        expect(emit).toHaveBeenCalledWith(
          expect.objectContaining({
            toolCallId: 'tu-wake-question',
            toolName: 'AskUserQuestion',
            input,
            presentation: 'message'
          })
        )
      })
    })

    it('keeps a background AskUserQuestion independent from a concurrently live main turn', () => {
      mocks.applicationGet.mockImplementation((name: string) => {
        if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
        if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
        if (name === 'AgentSessionRuntimeService') {
          return {
            getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' })
          }
        }
        throw new Error(`Unexpected application.get(${name})`)
      })
      return buildClaudeCodeSessionSettings(sessionWith('warm-bg-live-question'), {} as never).then((settings) => {
        const emit = vi.fn()
        settings.approvalEmitter!.emit = emit

        void settings.canUseTool!('AskUserQuestion', { questions: [] }, {
          signal: { aborted: false },
          toolUseID: 'tu-bg-live-question',
          agentID: 'subagent-1'
        } as never)

        expect(emit).toHaveBeenCalledWith(
          expect.objectContaining({
            toolCallId: 'tu-bg-live-question',
            presentation: 'message'
          })
        )
      })
    })

    it('still auto-approves a background tool call after the turn ended (out-of-turn allow)', async () => {
      // The out-of-turn gate sits after the auto-approval branch, so unattended background work that
      // needs no prompt keeps running.
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: vi.fn(() => ({ approval: 'auto' })),
        isDisabled: vi.fn(() => false),
        getPermissionMode: vi.fn(() => undefined),
        update: vi.fn(),
        setPermissionMode: vi.fn()
      })
      mocks.applicationGet.mockImplementation((name: string) => {
        if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
        if (name === 'McpCatalogService') return { listTools: vi.fn(async () => []) }
        if (name === 'AgentSessionRuntimeService') {
          return {
            getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'message' })
          }
        }
        throw new Error(`Unexpected application.get(${name})`)
      })
      const settings = await buildClaudeCodeSessionSettings(sessionWith('warm-f'), {} as never)

      await expect(
        settings.canUseTool!('SomeTool', { a: 1 }, { signal: { aborted: false }, toolUseID: 'tu-bg2' } as never)
      ).resolves.toEqual({ behavior: 'allow', updatedInput: { a: 1 } })
    })
  })

  // The claude-code login provider must NOT inject an API key — it relies on the Claude Agent SDK
  // falling back to the Claude Code CLI subscription credential, which only happens when no
  // ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN is present in the environment.
  describe('claude-code login provider env', () => {
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    }

    it('keeps the user setting source isolated when using the real CLI config', async () => {
      const settings = await buildClaudeCodeSessionSettings(
        session as never,
        { id: 'claude-code', authMethods: ['external-cli'] } as never
      )

      expect(settings.settingSources).toEqual(['project', 'local'])
    })

    it('strips every inherited Anthropic credential channel and points CLAUDE_CONFIG_DIR at the shell config dir', async () => {
      mocks.getShellEnv.mockResolvedValue({
        ANTHROPIC_API_KEY: 'sk-shell',
        ANTHROPIC_AUTH_TOKEN: 'tok-shell',
        ANTHROPIC_BASE_URL: 'https://shell.example',
        ANTHROPIC_CUSTOM_HEADERS: 'Authorization: Bearer sk-shell',
        CLAUDE_CODE_OAUTH_TOKEN: 'oauth-shell',
        CLAUDE_CONFIG_DIR: '/home/me/.claude'
      })

      const settings = await buildClaudeCodeSessionSettings(
        session as never,
        { id: 'claude-code', authMethods: ['external-cli'] } as never
      )

      expect(settings.env).not.toHaveProperty('ANTHROPIC_API_KEY')
      expect(settings.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
      expect(settings.env).not.toHaveProperty('ANTHROPIC_BASE_URL')
      // Any of these could silently override the subscription OAuth fallback, so they must be stripped too.
      expect(settings.env).not.toHaveProperty('ANTHROPIC_CUSTOM_HEADERS')
      expect(settings.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
      expect(settings.env!.CLAUDE_CODE_USE_VERTEX).toBe('0')
      // Non-mac (platform mock has no isMac): reuse the user's real config dir from the login shell.
      expect(settings.env!.CLAUDE_CONFIG_DIR).toBe('/home/me/.claude')
      // The managed library is injected unconditionally, so it survives external-CLI stripping.
      expect(settings.env!.CHERRY_STUDIO_SKILLS_DIR).toBe('/app/feature.agents.skills')
    })

    it('falls back CLAUDE_CONFIG_DIR to ~/.claude when the shell does not set it', async () => {
      mocks.getShellEnv.mockResolvedValue({ ANTHROPIC_API_KEY: 'sk-shell' })

      const settings = await buildClaudeCodeSessionSettings(
        session as never,
        { id: 'claude-code', authMethods: ['external-cli'] } as never
      )

      expect(settings.env).not.toHaveProperty('ANTHROPIC_API_KEY')
      // application.getPath('sys.home') is mocked to '/app/sys.home'.
      expect(settings.env!.CLAUDE_CONFIG_DIR).toBe(path.join('/app/sys.home', '.claude'))
    })

    it('falls back CLAUDE_CONFIG_DIR to ~/.claude when the shell exports it empty', async () => {
      // An empty CLAUDE_CONFIG_DIR must not pass through (it would point the SDK at /.credentials.json);
      // the fallback uses || so it matches CodeCliService's login probe rather than diverging from it.
      mocks.getShellEnv.mockResolvedValue({ CLAUDE_CONFIG_DIR: '' })

      const settings = await buildClaudeCodeSessionSettings(
        session as never,
        { id: 'claude-code', authMethods: ['external-cli'] } as never
      )

      expect(settings.env!.CLAUDE_CONFIG_DIR).toBe(path.join('/app/sys.home', '.claude'))
    })

    it('leaves CLAUDE_CONFIG_DIR unset on macOS so the Agent SDK can read the Keychain login', async () => {
      mocks.platform.isMac = true
      mocks.getShellEnv.mockResolvedValue({ CLAUDE_CONFIG_DIR: '/Users/me/.claude' })

      const settings = await buildClaudeCodeSessionSettings(
        session as never,
        { id: 'claude-code', authMethods: ['external-cli'] } as never
      )

      expect(settings.env).not.toHaveProperty('CLAUDE_CONFIG_DIR')
      // CLAUDE_CONFIG_DIR is dropped on macOS login, but the Cherry managed library stays injected.
      expect(settings.env!.CHERRY_STUDIO_SKILLS_DIR).toBe('/app/feature.agents.skills')
    })

    it('blocks a reserved agent env_var override but passes through non-reserved keys', async () => {
      // env_vars come from the *agent* config, not the provider. CLAUDE_CODE_USE_VERTEX
      // is a runtime-forced routing flag (like CLAUDE_CODE_USE_BEDROCK) an agent must not
      // flip on; a non-reserved key must still pass through.
      mocks.getShellEnv.mockResolvedValue({})
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        type: 'claude-code',
        instructions: 'Follow instructions.',
        model: 'anthropic::claude-sonnet',
        planModel: 'anthropic::claude-sonnet',
        smallModel: 'anthropic::claude-haiku',
        mcps: [],
        allowedTools: [],
        configuration: { env_vars: { CLAUDE_CODE_USE_VERTEX: '1', CHERRY_CUSTOM_VAR: 'passthrough' } }
      })

      const settings = await buildClaudeCodeSessionSettings(
        session as never,
        { id: 'claude-code', authMethods: ['external-cli'] } as never
      )

      expect(settings.env!.CLAUDE_CODE_USE_VERTEX).toBe('0')
      expect(settings.env!.CHERRY_CUSTOM_VAR).toBe('passthrough')
    })

    it('leaves inherited Anthropic credentials intact for a non-login provider', async () => {
      mocks.getShellEnv.mockResolvedValue({ ANTHROPIC_API_KEY: 'sk-shell' })

      const settings = await buildClaudeCodeSessionSettings(session as never, { id: 'anthropic' } as never)

      expect(settings.env!.ANTHROPIC_API_KEY).toBe('sk-shell')
      expect(settings.plugins).toBeUndefined()
    })
  })

  describe('MCP tool cache warming', () => {
    const sessionWithMcps = (mcps: string[]) => {
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        type: 'claude-code',
        model: 'anthropic::claude-sonnet',
        mcps,
        allowedTools: [],
        configuration: {}
      })
      return {
        id: 'session-1',
        agentId: 'agent-1',
        workspace: { type: 'user', path: '/workspace/project' }
      }
    }

    it('does not start MCP warming when workspace validation fails', async () => {
      mocks.getPathStatus.mockResolvedValue({ ok: false, reason: 'missing' })
      const session = sessionWithMcps(['srv-a'])

      await expect(buildClaudeCodeSessionSettings(session as never, {} as never)).rejects.toThrow()

      expect(mocks.warmToolsCache).not.toHaveBeenCalled()
    })

    it('retries inaccessible workspace paths but fails missing paths and files permanently', async () => {
      mocks.getPathStatus.mockResolvedValueOnce({ ok: false, reason: 'inaccessible', code: 'EIO' })
      await expect(assertClaudeCodeWorkspaceDirectory('session-1', '/workspace/project')).rejects.toMatchObject({
        retryable: true
      })

      mocks.getPathStatus.mockResolvedValueOnce({ ok: false, reason: 'inaccessible', code: 'EACCES' })
      await expect(assertClaudeCodeWorkspaceDirectory('session-1', '/workspace/project')).rejects.toMatchObject({
        retryable: false
      })

      mocks.getPathStatus.mockResolvedValueOnce({ ok: false, reason: 'missing' })
      await expect(assertClaudeCodeWorkspaceDirectory('session-1', '/workspace/project')).rejects.toMatchObject({
        retryable: false
      })

      mocks.getPathStatus.mockResolvedValueOnce({ ok: true, kind: 'file' })
      await expect(assertClaudeCodeWorkspaceDirectory('session-1', '/workspace/project')).rejects.toMatchObject({
        retryable: false
      })
    })

    it.each([
      ['EIO', true],
      ['EACCES', false]
    ] as const)('classifies system-workspace %s failures by errno', async (code, retryable) => {
      mocks.ensureAgentStorageDirectory.mockRejectedValueOnce(Object.assign(new Error(code), { code }))

      await expect(
        prepareClaudeCodeWorkspaceDirectory({
          id: 'session-1',
          workspace: { type: 'system', path: '/app/feature.agents.system_workspaces/session-1' }
        } as never)
      ).rejects.toMatchObject({ retryable })
    })

    it('bounds a stalled workspace probe and classifies the timeout as retryable', async () => {
      vi.useFakeTimers()
      try {
        mocks.getPathStatus.mockReturnValueOnce(new Promise(() => undefined))
        const validation = assertClaudeCodeWorkspaceDirectory('session-1', '/workspace/stalled')
        const assertion = expect(validation).rejects.toMatchObject({ retryable: true })

        await vi.advanceTimersByTimeAsync(5_001)

        await assertion
      } finally {
        vi.useRealTimers()
      }
    })

    it('shares one underlying path probe across repeated timeout windows', async () => {
      vi.useFakeTimers()
      try {
        let resolveProbe!: (status: { ok: true; kind: 'directory' }) => void
        mocks.getPathStatus.mockReturnValueOnce(
          new Promise((resolve) => {
            resolveProbe = resolve
          })
        )

        const first = assertClaudeCodeWorkspaceDirectory('session-1', '/workspace/single-flight')
        const firstAssertion = expect(first).rejects.toMatchObject({ retryable: true })
        await vi.advanceTimersByTimeAsync(5_001)
        await firstAssertion

        const second = assertClaudeCodeWorkspaceDirectory('session-1', '/workspace/single-flight')
        expect(mocks.getPathStatus).toHaveBeenCalledOnce()
        resolveProbe({ ok: true, kind: 'directory' })

        await expect(second).resolves.toBeUndefined()
      } finally {
        vi.useRealTimers()
      }
    })

    it('does not stall the build when a server never responds (issue #16242 guard)', async () => {
      // A dead/slow server returns a never-resolving warm promise. The bounded race must let the
      // build finish; without the timeout race this build would hang forever.
      mocks.warmToolsCache.mockReturnValue(new Promise<never>(() => {}))
      const session = sessionWithMcps(['srv-dead'])

      vi.useFakeTimers()
      try {
        const build = buildClaudeCodeSessionSettings(session as never, {} as never)
        // Advance past the 100ms cache-hit window so the warm race resolves via timeout.
        await vi.advanceTimersByTimeAsync(100)
        await expect(build).resolves.toBeDefined()
      } finally {
        vi.useRealTimers()
      }
    })

    it('tolerates a rejecting server and still resolves', async () => {
      mocks.warmToolsCache.mockImplementation((serverId: string) =>
        serverId === 'srv-a' ? Promise.reject(new Error('boom')) : Promise.resolve()
      )
      const session = sessionWithMcps(['srv-a', 'srv-b'])

      await expect(buildClaudeCodeSessionSettings(session as never, {} as never)).resolves.toBeDefined()
    })

    it('reconciles the session snapshot and tool metadata once a timed-out warm completes', async () => {
      // The refresh outlives the 100ms window; the cache-only listTools stays cold until it lands. Once it
      // does, the SDK bridge may expose the tools, so the session snapshot + metadata must follow.
      let resolveRefresh!: () => void
      mocks.warmToolsCache.mockReturnValue(
        new Promise<void>((resolve) => {
          resolveRefresh = resolve
        })
      )
      let cachedTools: Array<Record<string, unknown>> = []
      mocks.applicationGet.mockImplementation((name: string) => {
        if (name === 'PreferenceService') return { get: vi.fn(() => undefined) }
        if (name === 'McpCatalogService') {
          return {
            listTools: vi.fn(() => cachedTools),
            warmToolsCache: mocks.warmToolsCache,
            onToolsCacheUpdated: mocks.onToolsCacheUpdated
          }
        }
        throw new Error(`Unexpected application.get(${name})`)
      })
      const snapshot = {
        resolve: vi.fn(),
        isDisabled: vi.fn(() => false),
        update: vi.fn(),
        setPermissionMode: vi.fn()
      }
      mocks.createToolPolicySnapshot.mockResolvedValue(snapshot)
      const session = sessionWithMcps(['srv-a'])

      vi.useFakeTimers()
      const build = buildClaudeCodeSessionSettings(session as never, {} as never)
      try {
        await vi.advanceTimersByTimeAsync(100)
      } finally {
        vi.useRealTimers()
      }
      const settings = await build

      // Built from the cold cache: metadata is an empty (shared-by-reference) map, snapshot untouched.
      expect(settings.mcpToolMetadata).toEqual({})
      expect(snapshot.update).not.toHaveBeenCalled()

      // The in-flight refresh lands: the reconciliation rebuilds the snapshot from the live agent
      // and fills the same metadata object the settings (and stream adapter) hold.
      cachedTools = [{ id: 'tool-x', name: 'tool_x', description: 'X' }]
      resolveRefresh()
      await vi.waitFor(() => {
        expect(snapshot.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'agent-1' }))
        expect(settings.mcpToolMetadata).toMatchObject({
          'mcp__srv-a__tool_x': expect.objectContaining({ name: 'tool_x', serverId: 'srv-a' })
        })
      })
    })

    it('keeps the live policy snapshot and metadata aligned with later MCP tool-list changes', async () => {
      const snapshot = {
        resolve: vi.fn(),
        isDisabled: vi.fn(() => false),
        update: vi.fn(),
        setPermissionMode: vi.fn()
      }
      mocks.createToolPolicySnapshot.mockResolvedValue(snapshot)
      mocks.listMcpTools.mockReturnValue([{ id: 'old-tool', name: 'old_tool', description: 'Old' }])
      const session = sessionWithMcps(['srv-a'])

      const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)
      expect(settings.mcpToolMetadata).toHaveProperty('mcp__srv-a__old_tool')
      registerMcpSessionCatalogSync('session-1', 'agent-1', ['srv-a'], settings.mcpToolMetadata)

      mocks.listMcpTools.mockReturnValue([{ id: 'new-tool', name: 'new_tool', description: 'New' }])
      const listener = mocks.onToolsCacheUpdated.mock.calls.at(-1)?.[0]
      listener?.({ serverId: 'srv-a' })

      await vi.waitFor(() => {
        expect(snapshot.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'agent-1' }))
        expect(settings.mcpToolMetadata).toHaveProperty('mcp__srv-a__new_tool')
      })
      expect(settings.mcpToolMetadata).not.toHaveProperty('mcp__srv-a__old_tool')
    })

    it('does not subscribe during a warm-only settings build', async () => {
      const session = sessionWithMcps(['srv-a'])

      await buildClaudeCodeSessionSettings(session as never, {} as never)

      expect(mocks.onToolsCacheUpdated).not.toHaveBeenCalled()
    })

    it('disposes the live MCP cache subscription with the session policy snapshot', async () => {
      const session = sessionWithMcps(['srv-a'])

      const settings = await buildClaudeCodeSessionSettings(session as never, {} as never)
      registerMcpSessionCatalogSync('session-1', 'agent-1', ['srv-a'], settings.mcpToolMetadata)
      disposeToolPolicySnapshot('session-1')

      expect(mocks.mcpSubscriptionDispose).toHaveBeenCalledOnce()
    })
  })

  describe('Bash sandbox wiring', () => {
    function useAgent(configuration: Record<string, unknown>) {
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        type: 'claude-code',
        model: 'anthropic::claude-sonnet',
        mcps: [],
        allowedTools: [],
        configuration
      })
    }

    function build() {
      return buildClaudeCodeSessionSettings(
        { id: 'session-1', agentId: 'agent-1', workspace: { type: 'user', path: '/workspace/project' } } as never,
        {} as never
      )
    }

    async function preToolUseDecision(
      settings: Awaited<ReturnType<typeof buildClaudeCodeSessionSettings>>,
      toolInput: Record<string, unknown>
    ) {
      const hook = settings.hooks?.PreToolUse?.[0]?.hooks.find((candidate) => candidate.name === 'toolGuardHook')
      const output = await hook?.(
        { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: toolInput } as never,
        'tool-use-1',
        {} as never
      )
      return (output as { hookSpecificOutput?: { permissionDecision?: string } } | undefined)?.hookSpecificOutput
        ?.permissionDecision
    }

    beforeEach(() => {
      mocks.sandboxAvailability.mockResolvedValue({ available: true })
    })

    describe('on Linux', () => {
      const untrustedPath = [
        'tools',
        '',
        '/workspace/project/node_modules/.bin',
        '/app/feature.agents.data/agent-1/bin',
        `/tmp/claude-${process.getuid?.() ?? 0}/bin`,
        '/tmp/claude/bin',
        '/usr/local/bin',
        '/usr/bin'
      ].join(path.delimiter)

      beforeEach(() => {
        mocks.platform.isLinux = true
        mocks.getShellEnv.mockResolvedValue({ PATH: untrustedPath, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/bus' })
      })

      it('probes and sandboxes the CLI with only PATH entries the session cannot write', async () => {
        useAgent({ builtin_role: 'support', permission_mode: 'acceptEdits' })

        const settings = await build()

        const trusted = ['/usr/local/bin', '/usr/bin'].join(path.delimiter)
        expect(mocks.sandboxAvailability.mock.calls[0][1].PATH).toBe(trusted)
        expect(settings.sandbox).toBeDefined()
        expect(settings.env?.PATH).toBe(trusted)
      })

      it('keeps per-call approval and the session PATH when the trusted dependencies are missing', async () => {
        mocks.sandboxAvailability.mockResolvedValue({ available: false, reason: 'bubblewrap (bwrap) not installed' })
        useAgent({ builtin_role: 'support', permission_mode: 'acceptEdits' })

        const settings = await build()

        expect(settings.sandbox).toBeUndefined()
        expect(settings.env?.PATH).toBe(untrustedPath)
        await expect(preToolUseDecision(settings, { command: 'ls' })).resolves.toBe('ask')
      })
    })

    it('sandboxes Support Bash on macOS and runs local commands without asking (AC1, AC2)', async () => {
      useAgent({ builtin_role: 'support', permission_mode: 'acceptEdits' })

      const settings = await build()

      expect(settings.sandbox).toMatchObject({
        enabled: true,
        failIfUnavailable: true,
        autoAllowBashIfSandboxed: true,
        network: { strictAllowlist: true, allowedDomains: [] },
        filesystem: { denyRead: ['/app/sys.home'], allowRead: expect.arrayContaining(['/app/sys.home/.gitconfig']) }
      })
      // Relative PATH entries must resolve in the probe as they will for the CLI.
      expect(mocks.sandboxAvailability).toHaveBeenCalledWith(expect.any(String), expect.any(Object), settings.cwd)
      await expect(preToolUseDecision(settings, { command: 'ls -la' })).resolves.toBeUndefined()
      // A blocked file access reports no violation the escape hook can read, so the prompt states the limits.
      expect(JSON.stringify(settings.systemPrompt)).toContain('dangerouslyDisableSandbox')
    })

    it('shows the Bash card with the sandbox reason when a command asks to leave (AC3)', async () => {
      useAgent({ builtin_role: 'support', permission_mode: 'acceptEdits' })
      mocks.createToolPolicySnapshot.mockResolvedValue({
        resolve: vi.fn(() => ({ approval: 'auto' })),
        isDisabled: vi.fn(() => false),
        getPermissionMode: vi.fn(() => 'acceptEdits'),
        update: vi.fn(),
        setPermissionMode: vi.fn()
      })
      const settings = await build()
      const emit = vi.fn()
      settings.approvalEmitter!.emit = emit
      const input = { command: 'gh issue create --title bug', dangerouslyDisableSandbox: true }

      await expect(preToolUseDecision(settings, input)).resolves.toBe('ask')
      void settings.canUseTool!('Bash', input, {
        signal: new AbortController().signal,
        toolUseID: 'escape',
        matchedAskRule: undefined
      } as never)

      await vi.waitFor(() =>
        expect(emit).toHaveBeenCalledWith(
          expect.objectContaining({
            toolName: 'Bash',
            input,
            providerMetadata: {
              cherry: expect.objectContaining({
                commandPolicy: expect.objectContaining({ reason: expect.stringContaining('outside the sandbox') })
              })
            }
          })
        )
      )
    })

    it('keeps per-call approval and no sandbox for Support when the CLI reports none', async () => {
      mocks.sandboxAvailability.mockResolvedValue({ available: false, reason: 'bubblewrap is not installed' })
      useAgent({ builtin_role: 'support', permission_mode: 'acceptEdits' })

      const settings = await build()

      expect(settings.sandbox).toBeUndefined()
      await expect(preToolUseDecision(settings, { command: 'ls -la' })).resolves.toBe('ask')
      expect(JSON.stringify(settings.systemPrompt)).not.toContain('dangerouslyDisableSandbox')
    })

    it.each([
      ['Assistant', { builtin_role: 'assistant' }],
      ['Doctor', { builtin_role: 'doctor' }],
      ['a user Agent', {}]
    ])('gives %s no sandbox (AC7)', async (_label, configuration) => {
      useAgent(configuration)

      expect((await build()).sandbox).toBeUndefined()
    })

    describe('escape guidance on network denials (AC12)', () => {
      const denial =
        'Exit code 1\n<sandbox_violations>\ndeny network-outbound api.github.com:443 (host is not on the allow list)\n</sandbox_violations>'

      async function guidanceFor(
        settings: Awaited<ReturnType<typeof buildClaudeCodeSessionSettings>>,
        event: 'PostToolUse' | 'PostToolUseFailure',
        toolInput: Record<string, unknown>
      ) {
        const input = {
          hook_event_name: event,
          tool_name: 'Bash',
          tool_input: toolInput,
          tool_use_id: 'tool-use-1',
          ...(event === 'PostToolUse' ? { tool_response: { stdout: '', stderr: denial } } : { error: denial })
        }
        const outputs = await Promise.all(
          (settings.hooks?.[event]?.[0]?.hooks ?? []).map((hook) => hook(input as never, 'tool-use-1', {} as never))
        )
        return outputs
          .map((output) => (output as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput)
          .map((specific) => specific?.additionalContext)
          .filter((context): context is string => context !== undefined)
      }

      it.each(['PostToolUse', 'PostToolUseFailure'] as const)(
        'tells the model how to escape after a sandboxed denial reported through %s',
        async (event) => {
          useAgent({ builtin_role: 'support', permission_mode: 'acceptEdits' })
          const settings = await build()

          const [guidance, ...rest] = await guidanceFor(settings, event, { command: 'gh auth status' })

          expect(rest).toEqual([])
          expect(guidance).toContain('api.github.com')
          expect(guidance).toContain('`dangerouslyDisableSandbox: true`')
        }
      )

      it('adds nothing to an escape call', async () => {
        useAgent({ builtin_role: 'support', permission_mode: 'acceptEdits' })
        const settings = await build()

        await expect(
          guidanceFor(settings, 'PostToolUseFailure', { command: 'gh auth status', dangerouslyDisableSandbox: true })
        ).resolves.toEqual([])
      })

      it('adds nothing when the session has no sandbox', async () => {
        mocks.sandboxAvailability.mockResolvedValue({ available: false, reason: 'bubblewrap is not installed' })
        useAgent({ builtin_role: 'support', permission_mode: 'acceptEdits' })
        const settings = await build()

        await expect(guidanceFor(settings, 'PostToolUseFailure', { command: 'gh auth status' })).resolves.toEqual([])
      })
    })
  })
})
