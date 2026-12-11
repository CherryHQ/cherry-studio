import type { AgentChange } from '@earendil-works/pi-durable'

import { application } from '@application'
import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import { mcpServerService } from '@data/services/McpServerService'
import { ensureAgentDataDirectory } from '@main/ai/agents/agentDataDirectory'
import { resolveAgentCapabilities, resolveMountedMcpServers } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { resolveGlobalContextSettings } from '@main/ai/contextBuild/resolveRequestContextSettings'
import { buildMcpToolWireId } from '@main/ai/mcp/mcpToolId'
import { listBuiltinToolPolicies } from '@main/ai/toolApproval/builtinToolPolicy'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import { autoDiscoverGitBash } from '@main/utils/commandResolver'
import { rtkRewrite } from '@main/utils/rtk'
import { getPathFromEnvironment, getShellEnv } from '@main/utils/shellEnv'
import { normalizePiDisabledToolId } from '@shared/ai/piBuiltinTools'
import { isMcpToolForcePromptBySource } from '@shared/ai/tools/mcpSourcePolicy'
import { isUniqueModelId } from '@shared/data/types/model'

import { resolveAgentCompactionPolicy, resolveAgentMaxTurns } from '../agentConfigurationRuntime'
import { resolveAgentContextWindow } from '../agentContextWindow'
import { buildAgentMcpServers, warmAgentMcpToolCatalogs } from '../agentMcpServers'
import { prepareAgentSessionWorkspaceDirectory } from '../agentSessionWorkspace'
import type { AgentRuntimeConnectInput, AgentRuntimeEvent } from '../types'
import { createDurableMcp } from './durableMcp'
import { buildDurablePrompt } from './durablePrompt'
import { type DurableSandbox, prepareDurableSandbox } from './durableSandbox'
import { withDurableShellTimeout } from './durableShellTimeout'
import { capturePiConnectionSnapshot } from './piConnectionSignature'
import { buildPiMcpToolName, isPiToolDisabled, resolvePiDisabledTools } from './piMcpExtension'
import { loadPiSdk } from './piSdk'
import { buildPiLoginPathPrefix, mergePiShellExecutionEnv } from './piShell'

export async function prepareDurableDesktop(
  input: AgentRuntimeConnectInput,
  emit: (event: AgentRuntimeEvent) => void,
  root?: { contextId: string; namespace: string }
) {
  const namespace = root?.namespace
  if (!isUniqueModelId(input.modelId)) throw new Error('Provider model required')
  const discovery = await capturePiConnectionSnapshot(
    input.sessionId,
    input.agentId,
    input.modelId,
    input.knowledgeBaseIds
  )
  const hasUserMcps = (discovery.agent.mcps?.length ?? 0) > 0
  let snapshot = discovery
  if (hasUserMcps) {
    await warmAgentMcpToolCatalogs(discovery.agent.mcps ?? [])
    snapshot = await capturePiConnectionSnapshot(input.sessionId, input.agentId, input.modelId, input.knowledgeBaseIds)
  }
  const { session, agent } = snapshot
  const cwd = session.workspace.path
  await prepareAgentSessionWorkspaceDirectory(session)
  let permissionMode = input.permissionModeOverride ?? agent.configuration?.permission_mode ?? 'default'
  let disabled = new Set((agent.disabledTools ?? []).map(normalizePiDisabledToolId))
  const shellDisabled = disabled.has('bash') && (process.platform !== 'win32' || disabled.has('powershell'))
  const readDisabled = disabled.has('read')
  const allCodingDisabled = readDisabled && disabled.has('write') && disabled.has('edit') && shellDisabled
  const codemodeDisabled = disabled.has('codemode')
  const agentDataPath = await ensureAgentDataDirectory(application.getPath('feature.agents.data'), agent.id)
  const mountedServers = resolveMountedMcpServers(agent, {
    browserEnabled: application.get('PreferenceService').get('app.browser.agent_control.enabled'),
    computerUseEnabled: application.get('PreferenceService').get('app.computer_use.agent_control.enabled'),
    channelLinked: snapshot.linkedChannel !== null
  })
  const mountedPolicies = listBuiltinToolPolicies({ mountedServers })
  const policies = (approval: string, enforce = false) =>
    new Set(
      mountedPolicies
        .filter((policy) => policy.approval === approval && (!enforce || policy.bypassApproval === 'enforce'))
        .map((policy) => buildPiMcpToolName(policy.serverName, policy.toolName))
    )
  const [
    native,
    tools,
    { NodeExecutionEnv },
    { BACKGROUND_CONTEXT },
    codemodeExtModule,
    { createToolSearchExtension },
    codemodePkgModule,
    images,
    pi,
    env
  ] = await Promise.all([
    import('@earendil-works/pi-durable'),
    allCodingDisabled ? Promise.resolve(undefined) : import('@earendil-works/pi-durable/tools'),
    import('@earendil-works/pi-durable/env/node'),
    import('@earendil-works/chord/context'),
    codemodeDisabled ? Promise.resolve(undefined) : import('@earendil-works/pi-durable/codemode'),
    import('@earendil-works/pi-durable/tool-search'),
    codemodeDisabled ? Promise.resolve(undefined) : import('@earendil-works/pi-codemode'),
    readDisabled ? Promise.resolve(undefined) : import('@earendil-works/pi-durable/images/node'),
    loadPiSdk(),
    shellDisabled ? Promise.resolve<Record<string, string>>({}) : getShellEnv()
  ])
  const prompt = await buildDurablePrompt(pi, {
    agent,
    cwd,
    agentDataPath,
    effectiveLanguage: snapshot.effectiveLanguage,
    modelName: snapshot.model.name ?? snapshot.model.id,
    channelLinked: snapshot.linkedChannel !== null,
    genUiEnabled: application.get('PreferenceService').get('chat.gen_ui.enabled'),
    disabledTools: disabled,
    knowledgeBaseScope: resolveKnowledgeBaseScope(agent.knowledgeBaseIds, input.knowledgeBaseIds),
    skillPaths: snapshot.additionalSkillPaths,
    mcpInstructions: snapshot.mcpInstructions
  })
  const mcp = await createDurableMcp(
    buildAgentMcpServers(
      session,
      agent,
      mountedServers,
      snapshot.mcpServerSnapshots,
      snapshot.linkedChannel,
      agentDataPath,
      input.knowledgeBaseIds,
      undefined,
      input.modelId
    )
  )
  const shellEnv = shellDisabled ? {} : mergePiShellExecutionEnv(env)
  let sandbox: DurableSandbox | undefined
  try {
    disabled = resolvePiDisabledTools(agent.disabledTools ?? [], mcp.metadata)
    sandbox = shellDisabled
      ? undefined
      : await prepareDurableSandbox({
          overlay: resolveAgentCapabilities(agent).sandbox,
          sessionId: input.sessionId,
          cwd,
          agentDataPath,
          shellEnv
        })
    const isDisabled = (name: string) => isPiToolDisabled(disabled, name, mcp.metadata.get(name))
    const isMcpToolApprovalRequired = (toolName: string): boolean => {
      const meta = mcp.metadata.get(toolName)
      if (!meta) return false
      const snapshotServer = snapshot.mcpServerSnapshots.get(meta.serverName)
      if (!snapshotServer || snapshotServer.id !== meta.serverId) return false
      let server = snapshotServer
      try {
        server = mcpServerService.getById(snapshotServer.id)
      } catch {
        // Last-known policy: keep the snapshot's rule if the row is missing or unreadable mid-turn.
        server = snapshotServer
      }
      return isMcpToolForcePromptBySource(server, {
        id: buildMcpToolWireId({ serverId: server.id, serverName: server.name, toolName: meta.name }),
        name: meta.name
      })
    }
    const registry = native.createRegistry()
    let commandPrefix: string | undefined
    if (!allCodingDisabled && tools) {
      const coding = tools.createCodingTools(
        readDisabled || !images ? {} : { images: await images.createNodePhotonImages() }
      )
      if (shellDisabled) {
        registry.install(
          native.defineExtension({
            ...coding,
            tools: (coding.tools ?? []).filter((tool) => tool.name !== 'bash' && tool.name !== 'powershell')
          })
        )
      } else {
        const loginPath = getPathFromEnvironment(env)
        // The prefix appends the login PATH inside the command, past the sandbox's own PATH.
        commandPrefix = buildPiLoginPathPrefix(sandbox ? await sandbox.trustedPath(loginPath) : loginPath)
        const bash = tools.createBashTool({ commandPrefix })
        registry.install(
          native.defineExtension({
            ...coding,
            tools: [
              ...(coding.tools ?? []).filter((tool) => tool.name !== 'bash'),
              sandbox ? sandbox.wrapBash(withDurableShellTimeout(bash)) : withDurableShellTimeout(bash),
              ...(process.platform === 'win32' ? [withDurableShellTimeout(tools.createPowerShellTool())] : [])
            ]
          })
        )
      }
    }
    if (!codemodeDisabled && codemodeExtModule && codemodePkgModule) {
      registry.install(
        codemodeExtModule.createCodemodeExtension({ sandbox: new codemodePkgModule.CodemodeSandbox(), models: false })
      )
    }
    registry.install(createToolSearchExtension())
    registry.install(mcp.extension)
    const desktopExtensionName = 'cherry.desktop'
    const childDesktopExtensionName = 'cherry.desktop-child'
    registry.install(native.defineExtension({ name: desktopExtensionName, sections: prompt.sections }))
    registry.install(native.defineExtension({ name: childDesktopExtensionName, sections: prompt.childSections }))
    if (namespace) {
      for (const extension of registry.snapshot().installed()) {
        registry.uninstall(extension)
        registry.install(native.defineExtension({ ...extension, name: `${namespace}/${extension.name}` }))
      }
    }
    const installed = registry.snapshot().installed()
    const rootDesktopName = namespace ? `${namespace}/${desktopExtensionName}` : desktopExtensionName
    const childDesktopName = namespace ? `${namespace}/${childDesktopExtensionName}` : childDesktopExtensionName
    const disabledTools = installed
      .flatMap((extension) => extension.tools ?? [])
      .filter((tool) => isDisabled(tool.name))
    const environment = new NodeExecutionEnv({
      cwd,
      shellPath: !shellDisabled && process.platform === 'win32' ? (autoDiscoverGitBash() ?? undefined) : undefined,
      // Per-call PATH overrides the SDK's inherited environment. Merge the complete PATH here.
      shellEnv
    })
    const agentConfig: AgentChange = {
      extensions: installed.filter((extension) => extension.name !== childDesktopName),
      tools: { remove: disabledTools },
      cwd,
      instructions: prompt.instructions,
      maxTurns: resolveAgentMaxTurns(agent.configuration),
      compaction: resolveAgentCompactionPolicy(
        agent.configuration,
        resolveGlobalContextSettings(),
        resolveAgentContextWindow(snapshot.model)
      )
    }
    const isGenUiTool = (name: string) => {
      const tool = mcp.metadata.get(name)
      return tool !== undefined && isGenUiToolName(tool.name, tool.serverId)
    }
    // An isolated child task's parent reads only its final text and never sees a drawn UI. A child that inherits
    // the parent's config keeps the tool, and piApprovalFacts denies its call instead.
    const childAgentConfig: AgentChange = {
      extensions: installed.filter((extension) => extension.name !== rootDesktopName),
      tools: {
        remove: installed
          .flatMap((extension) => extension.tools ?? [])
          .filter((tool) => isDisabled(tool.name) || isGenUiTool(tool.name))
      },
      cwd,
      instructions: null
    }
    return {
      snapshot,
      registry,
      agentConfig,
      childAgentConfig,
      mcp,
      environment,
      approval: {
        sessionId: input.sessionId,
        workspacePath: cwd,
        agentDataPath,
        emit,
        getInteractionState: () =>
          application.get('AgentSessionRuntimeService').getInteractionState(input.sessionId, root?.contextId),
        getPermissionMode: () => permissionMode,
        builtinRole: agent.configuration?.builtin_role,
        sandboxed: sandbox !== undefined,
        isDisabled,
        isMcpToolApprovalRequired,
        async rewriteBashCommand(command: string): Promise<string | null> {
          // The tool argument can replace PATH after Bash has started.
          if (/(?:^|[\s;&|()'"])(?:PATH|'PATH'|"PATH")\+?=/.test(command)) return null
          try {
            const candidate = await rtkRewrite(command)
            if (candidate === null) return null
            // A startup hook can change what the approved Bash would resolve.
            if (env.BASH_ENV ?? process.env.BASH_ENV) return null
            // A relative lookup can stop resolving after the command changes directories.
            const absolutePath =
              process.platform === 'win32' ? '( "$rtk_path" == /* || "$rtk_path" == [a-zA-Z]:/* )' : '"$rtk_path" == /*'
            const probe = `rtk_path=$(command -v rtk) && [[ ${absolutePath} && -f "$rtk_path" && -x "$rtk_path" ]]`
            const lookup = commandPrefix ? `${commandPrefix}\n${probe}` : probe
            const result = await environment.exec(
              lookup,
              { cwd, env: { BASH_ENV: '' }, inheritEnv: true, timeout: 2 },
              BACKGROUND_CONTEXT
            )
            return result.ok && result.value.exitCode === 0 ? candidate : null
          } catch {
            return null
          }
        },
        additionalReadOnlyRoots: [...prompt.skillPaths, application.getPath('feature.agents.outputs')],
        autoApprovedTools: policies('auto'),
        approvalRequiredTools: policies('required'),
        nonBypassableApprovalTools: policies('required', true),
        delegationTools: policies('delegation')
      },
      async reconcile(next: AgentRuntimeConnectInput, active: boolean) {
        if (!isUniqueModelId(next.modelId)) throw new Error('Provider model required')
        const current = await capturePiConnectionSnapshot(
          next.sessionId,
          next.agentId,
          next.modelId,
          next.knowledgeBaseIds
        )
        const names = resolvePiDisabledTools(current.agent.disabledTools ?? [], mcp.metadata)
        const mode = next.permissionModeOverride ?? current.agent.configuration?.permission_mode ?? 'default'
        // The approval gate reads the mode per tool call, so a change applies mid-turn from the next call.
        const permissionChanged = mode !== permissionMode
        permissionMode = mode
        disabled = active ? new Set([...disabled, ...names]) : names
        return { signature: current.signature, permissionChanged }
      },
      async close() {
        try {
          await mcp.close()
          await environment.cleanup(BACKGROUND_CONTEXT)
        } finally {
          await sandbox?.close()
        }
      }
    }
  } catch (error) {
    try {
      await mcp.close()
    } finally {
      await sandbox?.close()
    }
    throw error
  }
}
