import { isDeepStrictEqual } from 'node:util'

import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { t } from '@main/i18n'
import { mergeEnvironment } from '@main/utils/env'
import { getLocalAgentModelSelection } from '@shared/ai/localAgent'
import {
  getLocalAgentLaunchBinding,
  getLocalAgentModelStorage,
  supportsManagedDeepSeekHarnessGateway
} from '@shared/ai/localAgentModel'
import type { UniqueModelId } from '@shared/data/types/model'

export async function selectLocalAgentModel(
  agentId: string,
  nativeModel?: string,
  selection: { sourceModelId?: UniqueModelId; sourceModelViaGateway?: boolean } = {}
) {
  const agent = agentService.getAgent(agentId)
  const runtime = agent?.localRuntime
  const storage = getLocalAgentModelStorage(runtime?.presetId)
  if (agent?.type !== 'local' || !runtime || !storage) throw new Error(t('code_cli.model.unsupported'))

  if (selection.sourceModelId || selection.sourceModelViaGateway) {
    const effectiveEnv = mergeEnvironment(runtime.env, agent.configuration?.env_vars)
    const managedDeepSeekHarness = supportsManagedDeepSeekHarnessGateway({ ...runtime, env: effectiveEnv })
    const supportsCherryModel =
      !runtime.executableOverride &&
      (managedDeepSeekHarness ||
        getLocalAgentLaunchBinding(runtime.presetId) ||
        (storage.type === 'agent' && storage.gatewayModelEndpoint))
    if (
      !supportsCherryModel ||
      !selection.sourceModelId ||
      !selection.sourceModelViaGateway ||
      nativeModel !== undefined
    )
      throw new Error(t('code_cli.model.cherry_model_unsupported'))
  }
  const localRuntime = {
    nativeModel,
    sourceModelId: selection.sourceModelId,
    sourceModelViaGateway: selection.sourceModelId ? true : undefined
  }
  if (
    isDeepStrictEqual(
      getLocalAgentModelSelection(runtime),
      getLocalAgentModelSelection({ ...runtime, ...localRuntime })
    )
  )
    return agent

  const updated = agentService.updateAgent(agentId, { localRuntime })
  if (!updated) throw new Error(t('code_cli.model.agent_missing'))
  return updated
}

export async function selectLocalRuntimeModel(
  runtimeId: string,
  nativeModel?: string,
  selection: { sourceModelId?: UniqueModelId; sourceModelViaGateway?: boolean } = {}
) {
  const runtime = agentProviderService.getRuntime(runtimeId)
  const storage = getLocalAgentModelStorage(runtime?.presetId)
  if (!runtime || !storage) throw new Error(t('code_cli.model.unsupported'))

  if (selection.sourceModelId || selection.sourceModelViaGateway) {
    const managedDeepSeekHarness = supportsManagedDeepSeekHarnessGateway(runtime)
    const supportsCherryModel =
      !runtime.executableOverride &&
      (managedDeepSeekHarness ||
        getLocalAgentLaunchBinding(runtime.presetId) ||
        (storage.type === 'agent' && storage.gatewayModelEndpoint))
    if (
      !supportsCherryModel ||
      !selection.sourceModelId ||
      !selection.sourceModelViaGateway ||
      nativeModel !== undefined
    )
      throw new Error(t('code_cli.model.cherry_model_unsupported'))
  }
  const nextSettings = {
    nativeModel,
    sourceModelId: selection.sourceModelId,
    sourceModelViaGateway: selection.sourceModelId ? true : undefined
  }
  if (
    isDeepStrictEqual(
      getLocalAgentModelSelection(runtime),
      getLocalAgentModelSelection({ ...runtime, ...nextSettings })
    )
  )
    return runtime

  return agentService.updateLocalRuntime(runtimeId, { settings: nextSettings }).runtime
}
