import { and, eq, isNotNull, isNull } from 'drizzle-orm'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import type { CoordinatorInputOptions } from '@data/db/schemas/agentSessionMessage'
import { assistantProjectTable, personalAssistantTable } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { isAgentModelSelectable } from '@shared/ai/agentRuntimeCapabilities'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { deriveThinkingOptions } from '@shared/ai/reasoning'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { isUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

import { listProjectsTx } from './assistantProjects'
import { modelService } from './ModelService'
import { personalAssistantService as pa } from './PersonalAssistantService'
import { providerService } from './ProviderService'

export const coordinatorModelKey = 'feature.personal_assistant.model_id'

function findSelectablePiModelTx(tx: DbOrTx, id: string | null | undefined) {
  if (!isUniqueModelId(id)) return null
  const model = modelService.findByIdTx(tx, id)
  if (!model?.isEnabled) return null
  const provider = providerService.getByProviderIdTx(tx, model.providerId)
  return provider.isEnabled && isAgentModelSelectable('pi-durable', model, provider) ? model : null
}

export function selectablePiModelTx(tx: DbOrTx, id: string | null | undefined): id is UniqueModelId {
  return !!findSelectablePiModelTx(tx, id)
}

// Older profiles stored a model on each coordinator. Never silently choose between conflicting projects.
function initialCoordinatorModelTx(tx: DbOrTx) {
  const global = pa.getGlobalBindingTx(tx, 'empty')
  if (global) {
    const row = tx.select({ model: agentTable.model }).from(agentTable).where(eq(agentTable.id, global.agentId)).get()
    return row?.model
  }
  if (tx.select().from(personalAssistantTable).get()) return null
  const projects = tx
    .select({ workspaceId: assistantProjectTable.workspaceId, model: agentTable.model })
    .from(assistantProjectTable)
    .leftJoin(agentTable, eq(agentTable.id, assistantProjectTable.agentId))
    .where(isNotNull(assistantProjectTable.agentId))
    .all()
  if (!projects.length) return application.get('PreferenceService').get('chat.default_model_id')

  // A damaged binding is evidence of an existing profile but cannot supply a model.
  const bound = new Set(
    listProjectsTx(tx)
      .filter(({ binding }) => binding === 'bound')
      .map(({ workspaceId }) => workspaceId)
  )
  const models = new Set(projects.filter(({ workspaceId }) => bound.has(workspaceId)).map(({ model }) => model))
  return models.size === 1 ? models.values().next().value : null
}

/** Inputs accepted before model snapshots existed still use the shared selection. */
export function findCoordinatorModelTx(tx: DbOrTx, accepted?: CoordinatorInputOptions) {
  if (accepted?.modelId !== undefined) {
    const model = findSelectablePiModelTx(tx, accepted.modelId)
    const effort = accepted.reasoningEffort
    if (model && effort && effort !== 'default' && !deriveThinkingOptions(model)?.includes(effort)) return null
    return model
  }
  const selected = application.get('PreferenceService').get(coordinatorModelKey) ?? initialCoordinatorModelTx(tx)
  return findSelectablePiModelTx(tx, selected)
}

export function getCoordinatorModelTx(tx: DbOrTx): UniqueModelId | null {
  return findCoordinatorModelTx(tx)?.id ?? null
}

export async function initializeCoordinatorModel() {
  const prefs = application.get('PreferenceService')
  if (prefs.get(coordinatorModelKey) == null) {
    const tx = application.get('DbService').getDb()
    await prefs.set(coordinatorModelKey, getCoordinatorModelTx(tx) ?? '')
  }
}

export function resolveSessionModel(
  sessionId: string,
  agent: AgentEntity,
  override?: UniqueModelId | null
): UniqueModelId | null {
  if (agent.configuration?.builtin_role === BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT) {
    const db = application.get('DbService').getDb()
    if (pa.getCoordinatorBindingTx(db, sessionId)?.agentId === agent.id) return getCoordinatorModelTx(db)
  }
  return override ?? agent.model
}

export function readSessionModelTx(tx: DbOrTx, sessionId: string, accepted?: CoordinatorInputOptions) {
  const row = tx
    .select({
      purpose: agentSessionTable.purpose,
      override: agentSessionTable.model,
      updatedAt: agentSessionTable.updatedAt,
      agentId: agentTable.id,
      agentType: agentTable.type,
      agentModel: agentTable.model,
      agentUpdatedAt: agentTable.updatedAt
    })
    .from(agentSessionTable)
    .innerJoin(agentTable, eq(agentTable.id, agentSessionTable.agentId))
    .where(and(eq(agentSessionTable.id, sessionId), isNull(agentSessionTable.deletedAt), isNull(agentTable.deletedAt)))
    .get()
  if (!row) throw DataApiErrorFactory.notFound('Work target')
  const selected =
    row.purpose === 'coordinator' && pa.getCoordinatorBindingTx(tx, sessionId)?.agentId === row.agentId
      ? findCoordinatorModelTx(tx, accepted)?.id
      : (row.override ?? row.agentModel)
  return { ...row, model: isUniqueModelId(selected) ? selected : null }
}
