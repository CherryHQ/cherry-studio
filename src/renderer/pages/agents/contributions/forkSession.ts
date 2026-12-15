import i18n, { type TFunction } from 'i18next'

import { getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import { ipcApi } from '@renderer/ipc'
import type { ProvisionerInfo, workspaceEnvironmentCatalogService as catalog } from '@renderer/services/agents'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentSessionForkTargetEnvironment } from '@shared/ipc/schemas/ai'
import type { InputFor } from '@shared/ipc/types'

export type ForkSource = Pick<
  AgentSessionEntity,
  'id' | 'workspaceId' | 'workspace' | 'environment' | 'environmentId' | 'agentId'
>
type Catalog = ReturnType<typeof catalog.getSnapshot>

interface ForkChoice {
  readonly id: string
  readonly label: string
  readonly target: AgentSessionForkTargetEnvironment
  readonly provisioner?: ProvisionerInfo
}

export function forkChoices(t: TFunction, source: ForkSource, data: Catalog): ForkChoice[] {
  const choices: ForkChoice[] = [
    { id: 'inherit', label: t('agent.session.derived_workspace.current_copy'), target: { kind: 'inherit' } }
  ]
  if (source.environmentId && data.workspacePath)
    choices.push({ id: 'workspace-root', label: data.workspacePath, target: { kind: 'workspace-root' } })
  for (const env of data.environments) {
    if (env.id !== source.environmentId)
      choices.push({ id: 'existing:' + env.id, label: env.name, target: { kind: 'existing', environmentId: env.id } })
  }
  for (const provisioner of data.provisioners) {
    const { pluginId, provisionerId, labelKey } = provisioner
    choices.push({
      id: JSON.stringify([pluginId, provisionerId]),
      label: i18n.t(labelKey, { ns: [getPluginI18nNamespace(pluginId), 'translation'], defaultValue: provisionerId }),
      target: { kind: 'provision', pluginId, provisionerId, options: {} },
      provisioner
    })
  }
  return choices
}

export async function runFork(input: InputFor<'ai.agent.session.fork'>) {
  const { sessionId } = await ipcApi.request('ai.agent.session.fork', input)
  openRoute('/app/agents', { sessionId })
}
