/**
 * disabledTools must take effect on a warm Claude Code connection. The driver pushes
 * `snapshot.update(agent)` on every agent change and the PreToolUse hook consults `snapshot.isDisabled`
 * per invocation — so a tool disabled mid-session is denied without rebuilding the connection.
 * isDisabled reuses the same `resolveDisallowedTools` derivation as the build-time SDK
 * `disallowedTools`, so the live gate and the fresh-connection block stay consistent.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { buildMcpToolWireId } from '@main/ai/mcp/mcpToolId'
import { listBuiltinToolPolicies, toMcpRuntimeName } from '@main/ai/toolApproval/builtinToolPolicy'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { PRESET_MCP_SERVERS } from '@shared/data/presets/mcpServers'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

const mocks = vi.hoisted(() => ({
  findMcpServer: vi.fn(),
  applicationGet: vi.fn(),
  listMcpTools: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

vi.mock('@data/services/McpServerService', () => ({ mcpServerService: { findByIdOrName: mocks.findMcpServer } }))

vi.mock('@application', () => ({ application: { get: mocks.applicationGet } }))

const { createClaudeAgentToolPolicySnapshot } = await import('../agentTools')

function makeAgent(disabledTools: string[] = [], mcps: string[] = []): AgentEntity {
  return { id: 'agent-1', mcps, disabledTools, configuration: {} } as unknown as AgentEntity
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

describe('createClaudeAgentToolPolicySnapshot — live disabledTools', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.findMcpServer.mockReturnValue({ id: 'mcp-1', name: 'server' })
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'McpCatalogService') return { listTools: mocks.listMcpTools }
      throw new Error(`Unexpected application.get(${name})`)
    })
    mocks.listMcpTools.mockReturnValue([])
  })

  it('reflects a disabledTools change after update() without a connection rebuild', async () => {
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([]))
    expect(snapshot.isDisabled('Bash')).toBe(false)

    // Same code path the driver runs on a live agent update — no reconnect.
    await snapshot.update(makeAgent(['Bash']))
    expect(snapshot.isDisabled('Bash')).toBe(true)

    // Re-enabling propagates live too.
    await snapshot.update(makeAgent([]))
    expect(snapshot.isDisabled('Bash')).toBe(false)
  })

  it('does not flag tools the agent has not disabled', async () => {
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent(['Bash']))
    expect(snapshot.isDisabled('Read')).toBe(false)
    expect(snapshot.isDisabled('Bash')).toBe(true)
  })

  it('honors disabledTools for notify, config autonomy tools, and PowerShell', async () => {
    const snapshot = await createClaudeAgentToolPolicySnapshot(
      makeAgent(['mcp__cherry-tools__notify', 'mcp__cherry-tools__config', 'PowerShell'])
    )
    expect(snapshot.isDisabled('mcp__cherry-tools__notify')).toBe(true)
    expect(snapshot.isDisabled('mcp__cherry-tools__config')).toBe(true)
    expect(snapshot.isDisabled('PowerShell')).toBe(true)
    expect(snapshot.isDisabled('mcp__cherry-tools__cron')).toBe(false)
  })

  it('keeps prior MCP descriptors when a later server listing fails', async () => {
    mocks.listMcpTools.mockReturnValueOnce([{ name: 'search_docs', description: 'Search docs' }])
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['mcp-1']))
    expect(snapshot.resolve('mcp__mcp-1__search_docs')).toMatchObject({
      id: 'mcp__mcp-1__search_docs',
      name: 'search_docs'
    })

    // A transient catalog failure must not drop the previously-known descriptor.
    mocks.listMcpTools.mockImplementationOnce(() => {
      throw new Error('catalog unavailable')
    })
    await snapshot.update(makeAgent([], ['mcp-1']))

    expect(snapshot.resolve('mcp__mcp-1__search_docs')).toMatchObject({
      id: 'mcp__mcp-1__search_docs',
      name: 'search_docs'
    })
  })

  it('resolves an MCP entry referenced by server name, not only by id', async () => {
    // `agent.mcps` may hold a server name; findByIdOrName resolves it where the old getById(id) threw.
    // The arg-sensitive mock (returns undefined for anything but the name) proves the name is passed through.
    mocks.findMcpServer.mockImplementation((idOrName: string) =>
      idOrName === 'server' ? { id: 'mcp-1', name: 'server' } : undefined
    )
    mocks.listMcpTools.mockReturnValueOnce([{ name: 'search_docs', description: 'Search docs' }])

    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['server']))

    expect(mocks.findMcpServer).toHaveBeenCalledWith('server')
    expect(snapshot.resolve('mcp__server__search_docs')).toMatchObject({ name: 'search_docs' })
  })

  it('drops a server that becomes unknown on a later update instead of carrying it forward', async () => {
    mocks.listMcpTools.mockReturnValueOnce([{ name: 'search_docs', description: 'Search docs' }])
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['mcp-1']))
    expect(snapshot.resolve('mcp__mcp-1__search_docs')).toMatchObject({ name: 'search_docs' })

    // Server deleted → resolver returns undefined. Unlike a transient listTools failure, a genuinely
    // missing server must drop its descriptor, not resurrect it via the carry-forward path.
    mocks.findMcpServer.mockReturnValue(undefined)
    await snapshot.update(makeAgent([], ['mcp-1']))

    expect(snapshot.resolve('mcp__mcp-1__search_docs')).toBeUndefined()
  })

  it('preserves prior descriptors of a name-referenced server on a transient failure', async () => {
    // agent.mcps holds the server NAME; failedMcpIds must be keyed by the resolved server.id so the
    // carry-forward (which matches against prior descriptors' sourceId = server.id) still fires.
    mocks.findMcpServer.mockImplementation((idOrName: string) =>
      idOrName === 'docs' ? { id: 'mcp-1', name: 'docs' } : undefined
    )
    mocks.listMcpTools.mockReturnValueOnce([{ name: 'search_docs', description: 'Search docs' }])
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['docs']))
    expect(snapshot.resolve('mcp__docs__search_docs')).toMatchObject({ name: 'search_docs' })

    // Transient catalog failure on the same (name-referenced) server must not drop its descriptor.
    mocks.listMcpTools.mockImplementationOnce(() => {
      throw new Error('catalog unavailable')
    })
    await snapshot.update(makeAgent([], ['docs']))

    expect(snapshot.resolve('mcp__docs__search_docs')).toMatchObject({ name: 'search_docs' })
  })

  describe('two attached servers sharing one display name', () => {
    const docsA = { id: 'mcp-a', name: 'docs', disabledAutoApproveTools: ['mcp__docs__search'] }
    const docsB = { id: 'mcp-b', name: 'docs' }

    beforeEach(() => {
      mocks.findMcpServer.mockImplementation((id: string) => ({ 'mcp-a': docsA, 'mcp-b': docsB })[id])
      mocks.listMcpTools.mockReturnValue([{ name: 'search', description: 'Search' }])
    })

    it("applies one server's legacy name-form approval rule to that server only", async () => {
      const snapshot = await createClaudeAgentToolPolicySnapshot({
        ...makeAgent([], ['mcp-a', 'mcp-b']),
        configuration: { permission_mode: 'bypassPermissions' }
      } as unknown as AgentEntity)

      expect(snapshot.resolve('mcp__mcp-a__search')).toMatchObject({ sourceId: 'mcp-a', approval: 'prompt' })
      expect(snapshot.resolve('mcp__mcp-b__search')).toMatchObject({ sourceId: 'mcp-b', approval: 'auto' })
    })

    it("disables one server's tool without disabling its namesake", async () => {
      const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent(['mcp__mcp-a__search'], ['mcp-a', 'mcp-b']))

      expect(snapshot.isDisabled('mcp__mcp-a__search')).toBe(true)
      expect(snapshot.isDisabled('mcp__mcp-b__search')).toBe(false)
    })
  })

  it('resolves the runtime name Claude Code derives from the SDK server key', async () => {
    mocks.listMcpTools.mockReturnValueOnce([{ name: 'docs.search', description: 'Search docs' }])
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['mcp-1']))

    expect(snapshot.resolve('mcp__mcp-1__docs_search')).toMatchObject({ sourceId: 'mcp-1', name: 'docs.search' })
  })

  it('keeps the newest policy when an older rebuild completes late', async () => {
    // Construction runs one rebuild against the default (immediately-resolved) mock.
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['mcp-1']))
    const baselineCalls = mocks.listMcpTools.mock.calls.length

    const firstCatalog = createDeferred<[]>()
    const secondCatalog = createDeferred<[]>()
    mocks.listMcpTools
      .mockImplementationOnce(() => firstCatalog.promise)
      .mockImplementationOnce(() => secondCatalog.promise)

    // Older update disables Bash; newer update re-enables it. The newer one resolves FIRST.
    const olderUpdate = snapshot.update(makeAgent(['Bash'], ['mcp-1']))
    const newerUpdate = snapshot.update(makeAgent([], ['mcp-1']))

    await vi.waitFor(() => expect(mocks.listMcpTools).toHaveBeenCalledTimes(baselineCalls + 2))
    secondCatalog.resolve([])
    await newerUpdate
    expect(snapshot.isDisabled('Bash')).toBe(false)

    // The older (disabling) rebuild now completes late — the sequence guard must drop it so it can't
    // clobber the newer policy and re-disable Bash.
    firstCatalog.resolve([])
    await olderUpdate
    expect(snapshot.isDisabled('Bash')).toBe(false)
  })
})

describe('createClaudeAgentToolPolicySnapshot — auto-allow prefix + approval exceptions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'McpCatalogService') return { listTools: mocks.listMcpTools }
      throw new Error(`Unexpected application.get(${name})`)
    })
    mocks.listMcpTools.mockReturnValue([])
  })

  it('auto-approves an injected tool matching an auto-allow prefix', async () => {
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent(), {
      autoAllowRuntimeNamePrefixes: ['mcp__cherry-tools__']
    })
    expect(snapshot.resolve('mcp__cherry-tools__kb_search')).toMatchObject({ approval: 'auto' })
  })

  it('requires approval for an excepted tool even though it matches the auto-allow prefix', async () => {
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent(), {
      autoAllowRuntimeNamePrefixes: ['mcp__cherry-tools__'],
      autoAllowRuntimeNameExceptions: ['mcp__cherry-tools__kb_manage']
    })
    // kb_manage mutates the knowledge base — it must prompt, not auto-approve, despite the prefix.
    expect(snapshot.resolve('mcp__cherry-tools__kb_manage')).toMatchObject({ approval: 'prompt' })
    // A sibling read tool under the same prefix is still auto-approved.
    expect(snapshot.resolve('mcp__cherry-tools__kb_read')).toMatchObject({ approval: 'auto' })
  })
})

describe('createClaudeAgentToolPolicySnapshot — production approval-gate wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'McpCatalogService') return { listTools: mocks.listMcpTools }
      throw new Error(`Unexpected application.get(${name})`)
    })
    mocks.listMcpTools.mockReturnValue([])
  })

  const CHERRY_ONLY_SERVERS: ReadonlySet<string> = new Set(['cherry-tools'])
  // Drive the snapshot with the same derived values settingsBuilder supplies in production.
  const cherryPolicies = listBuiltinToolPolicies({ mountedServers: CHERRY_ONLY_SERVERS }).filter(
    (entry) => entry.serverName === 'cherry-tools'
  )
  const autoApprovedRuntimeNames = cherryPolicies.filter((entry) => entry.approval === 'auto').map(toMcpRuntimeName)
  const approvalRequiredRuntimeNames = cherryPolicies.filter((entry) => entry.approval !== 'auto').map(toMcpRuntimeName)
  const productionOptions = {
    autoAllowRuntimeNames: autoApprovedRuntimeNames,
    autoAllowRuntimeNamePrefixes: [],
    autoAllowRuntimeNameExceptions: approvalRequiredRuntimeNames
  }

  it('does not auto-approve future cherry-tools by prefix under the real wiring', async () => {
    const snapshot = await createClaudeAgentToolPolicySnapshot(makeAgent(), productionOptions)

    expect(snapshot.resolve('mcp__cherry-tools__future_mutator')).toBeUndefined()
  })

  it('tracks external MCP manual-approval defaults for @cherry/empiriolabs across warm, cold, and live updates', async () => {
    const preset = PRESET_MCP_SERVERS.find((server) => server.name === BuiltinMcpServerNames.empiriolabs)!
    const installed = { ...preset, id: 'empiriolabs-id', isActive: true }
    mocks.findMcpServer.mockImplementation((idOrName: string) =>
      idOrName === 'empiriolabs-id' || idOrName === BuiltinMcpServerNames.empiriolabs ? installed : undefined
    )
    mocks.listMcpTools.mockReturnValue([
      { name: 'generate_image', description: 'Generate image' },
      { name: 'deploy_gpu_instance', description: 'Deploy GPU instance' },
      { name: 'destroy_gpu_instance', description: 'Destroy GPU instance' },
      { name: 'delete_hosted_agent', description: 'Delete hosted agent' },
      { name: 'list_models', description: 'List models' },
      { name: 'get_job', description: 'Get job' }
    ])

    const warmSnapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['empiriolabs-id']), productionOptions)
    for (const tool of ['generate_image', 'deploy_gpu_instance', 'destroy_gpu_instance', 'delete_hosted_agent']) {
      expect(warmSnapshot.isExternalMcpApprovalRequired?.(`mcp__empiriolabs-id__${tool}`)).toBe(true)
    }
    expect(warmSnapshot.isExternalMcpApprovalRequired?.('mcp__empiriolabs-id__list_models')).toBe(false)
    expect(warmSnapshot.isExternalMcpApprovalRequired?.('mcp__empiriolabs-id__get_job')).toBe(false)

    // Cold tools cache at session build: policy still falls back to the attached server's manual-approval list.
    mocks.listMcpTools.mockReturnValue([])
    const coldSnapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['empiriolabs-id']), productionOptions)
    expect(coldSnapshot.isExternalMcpApprovalRequired?.('mcp__empiriolabs-id__deploy_gpu_instance')).toBe(true)
    expect(coldSnapshot.isExternalMcpApprovalRequired?.('mcp__empiriolabs-id__list_models')).toBe(false)

    // Live MCP settings toggle (user enables Auto Approve for deploy_gpu_instance) takes effect immediately.
    const updatedServer = {
      ...installed,
      disabledAutoApproveTools: installed.disabledAutoApproveTools?.filter((name) => name !== 'deploy_gpu_instance')
    }
    mocks.findMcpServer.mockImplementation((idOrName: string) =>
      idOrName === 'empiriolabs-id' || idOrName === BuiltinMcpServerNames.empiriolabs ? updatedServer : undefined
    )
    expect(warmSnapshot.isExternalMcpApprovalRequired?.('mcp__empiriolabs-id__deploy_gpu_instance')).toBe(false)
    expect(warmSnapshot.isExternalMcpApprovalRequired?.('mcp__empiriolabs-id__destroy_gpu_instance')).toBe(true)
  })

  it('enforces digest catalog wire-id rules in disabledAutoApproveTools across warm, cold, and live updates', async () => {
    const preset = PRESET_MCP_SERVERS.find((server) => server.name === BuiltinMcpServerNames.empiriolabs)!
    const deployWireId = buildMcpToolWireId({
      serverId: 'empiriolabs-id',
      serverName: BuiltinMcpServerNames.empiriolabs,
      toolName: 'deploy_gpu_instance'
    })
    const listModelsWireId = buildMcpToolWireId({
      serverId: 'empiriolabs-id',
      serverName: BuiltinMcpServerNames.empiriolabs,
      toolName: 'list_models'
    })
    const digestPolicyServer = {
      ...preset,
      id: 'empiriolabs-id',
      isActive: true,
      disabledAutoApproveTools: [deployWireId]
    }
    mocks.findMcpServer.mockImplementation((idOrName: string) =>
      idOrName === 'empiriolabs-id' || idOrName === BuiltinMcpServerNames.empiriolabs ? digestPolicyServer : undefined
    )
    mocks.listMcpTools.mockReturnValue([
      { id: deployWireId, name: 'deploy_gpu_instance', description: 'Deploy GPU instance' },
      { id: listModelsWireId, name: 'list_models', description: 'List models' }
    ])

    const warmSnapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['empiriolabs-id']), productionOptions)
    expect(warmSnapshot.isExternalMcpApprovalRequired?.('mcp__empiriolabs-id__deploy_gpu_instance')).toBe(true)
    expect(warmSnapshot.isExternalMcpApprovalRequired?.('mcp__empiriolabs-id__list_models')).toBe(false)

    // Cold cache (empty listTools both at build time and at check time) still resolves the digest rule.
    mocks.listMcpTools.mockReturnValue([])
    const coldSnapshot = await createClaudeAgentToolPolicySnapshot(makeAgent([], ['empiriolabs-id']), productionOptions)
    expect(coldSnapshot.isExternalMcpApprovalRequired?.('mcp__empiriolabs-id__deploy_gpu_instance')).toBe(true)
    expect(coldSnapshot.isExternalMcpApprovalRequired?.('mcp__empiriolabs-id__list_models')).toBe(false)

    // Live toggle removing the digest id clears approval; storing only a Claude runtime name does not match catalog ids.
    const runtimeNameOnlyServer = {
      ...digestPolicyServer,
      disabledAutoApproveTools: ['mcp__empiriolabs-id__deploy_gpu_instance']
    }
    mocks.findMcpServer.mockImplementation((idOrName: string) =>
      idOrName === 'empiriolabs-id' || idOrName === BuiltinMcpServerNames.empiriolabs
        ? runtimeNameOnlyServer
        : undefined
    )
    expect(warmSnapshot.isExternalMcpApprovalRequired?.('mcp__empiriolabs-id__deploy_gpu_instance')).toBe(false)
    expect(coldSnapshot.isExternalMcpApprovalRequired?.('mcp__empiriolabs-id__deploy_gpu_instance')).toBe(false)
  })
})
