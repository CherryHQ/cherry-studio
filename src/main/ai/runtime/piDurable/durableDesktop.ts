import type { AgentChange } from '@earendil-works/pi-durable'

import { application } from '@application'
import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import { ensureAgentDataDirectory } from '@main/ai/agents/agentDataDirectory'
import { resolveMountedMcpServers } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { listBuiltinToolPolicies } from '@main/ai/toolApproval/builtinToolPolicy'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import { rtkRewrite } from '@main/utils/rtk'
import { getPathFromEnvironment, getShellEnv } from '@main/utils/shellEnv'
import { normalizePiDisabledToolId } from '@shared/ai/piBuiltinTools'
import { isUniqueModelId } from '@shared/data/types/model'

import { buildAgentMcpServers, warmAgentMcpToolCatalogs } from '../agentMcpServers'
import { prepareAgentSessionWorkspaceDirectory } from '../agentSessionWorkspace'
import type { AgentRuntimeConnectInput, AgentRuntimeEvent } from '../types'
import { createDurableMcp } from './durableMcp'
import { buildDurablePrompt } from './durablePrompt'
import { withDurableShellTimeout } from './durableShellTimeout'
import { capturePiConnectionSnapshot } from './piConnectionSignature'
import { buildPiMcpToolName, isPiToolDisabled, resolvePiDisabledTools } from './piMcpExtension'
import { loadPiSdk } from './piSdk'
import { buildPiLoginPathPrefix, mergePiShellExecutionEnv, resolvePiShellPath } from './piShell'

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
  await warmAgentMcpToolCatalogs(discovery.agent.mcps ?? [])
  const snapshot = await capturePiConnectionSnapshot(
    input.sessionId,
    input.agentId,
    input.modelId,
    input.knowledgeBaseIds
  )
  const { session, agent } = snapshot
  const cwd = session.workspace.path
  await prepareAgentSessionWorkspaceDirectory(session)
  let permissionMode = input.permissionModeOverride ?? agent.configuration?.permission_mode ?? 'default'
  let disabled = new Set((agent.disabledTools ?? []).map(normalizePiDisabledToolId))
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
    { createCodemodeExtension },
    { createToolSearchExtension },
    { CodemodeSandbox },
    images,
    pi,
    env
  ] = await Promise.all([
    import('@earendil-works/pi-durable'),
    import('@earendil-works/pi-durable/tools'),
    import('@earendil-works/pi-durable/env/node'),
    import('@earendil-works/chord/context'),
    import('@earendil-works/pi-durable/codemode'),
    import('@earendil-works/pi-durable/tool-search'),
    import('@earendil-works/pi-codemode'),
    import('@earendil-works/pi-durable/images/node'),
    loadPiSdk(),
    getShellEnv()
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
  try {
    disabled = resolvePiDisabledTools(agent.disabledTools ?? [], mcp.metadata)
    const isDisabled = (name: string) => isPiToolDisabled(disabled, name, mcp.metadata.get(name))
    const registry = native.createRegistry()
    const coding = tools.createCodingTools({ images: await images.createNodePhotonImages() })
    const commandPrefix = buildPiLoginPathPrefix(getPathFromEnvironment(env))
    const bash = tools.createBashTool({ commandPrefix })
    registry.install(
      native.defineExtension({
        ...coding,
        tools: [
          ...(coding.tools ?? []).filter((tool) => tool.name !== 'bash'),
          withDurableShellTimeout(bash),
          ...(process.platform === 'win32' ? [withDurableShellTimeout(tools.createPowerShellTool())] : [])
        ]
      })
    )
    registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox(), models: false }))
    registry.install(createToolSearchExtension())
    registry.install(mcp.extension)
    registry.install(native.defineExtension({ name: 'cherry.desktop', sections: prompt.sections }))
    if (namespace) {
      for (const extension of registry.snapshot().installed()) {
        registry.uninstall(extension)
        registry.install(native.defineExtension({ ...extension, name: `${namespace}/${extension.name}` }))
      }
    }
    const environment = new NodeExecutionEnv({
      cwd,
      shellPath: resolvePiShellPath(),
      // Per-call PATH overrides the SDK's inherited environment. Merge the complete PATH here.
      shellEnv: mergePiShellExecutionEnv(env)
    })
    const installedTools = registry
      .snapshot()
      .installed()
      .flatMap((extension) => extension.tools ?? [])
    const agentConfig: AgentChange = {
      ...(namespace && { extensions: registry.snapshot().installed() }),
      tools: { remove: installedTools.filter((tool) => isDisabled(tool.name)) },
      cwd,
      instructions: prompt.instructions
    }
    const isGenUiTool = (name: string) => {
      const tool = mcp.metadata.get(name)
      return tool !== undefined && isGenUiToolName(tool.name, tool.serverId)
    }
    // A child task works for its parent, which reads only the child's final text and never sees a drawn UI.
    const childAgentConfig: AgentChange = {
      ...agentConfig,
      tools: { remove: installedTools.filter((tool) => isDisabled(tool.name) || isGenUiTool(tool.name)) }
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
        isDisabled,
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
        await mcp.close()
        await environment.cleanup(BACKGROUND_CONTEXT)
      }
    }
  } catch (error) {
    await mcp.close()
    throw error
  }
}
