import { asc, eq, inArray } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentTable } from '@data/db/schemas/agent'
import { agentKnowledgeBaseTable, agentMcpServerTable } from '@data/db/schemas/assistantRelations'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import type { DbOrTx } from '@data/db/types'
import { t } from '@main/i18n'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import {
  DEFAULT_PA_QUIET_HOURS,
  PaPermissionModeSchema,
  type PaQuietHours,
  PaQuietHoursSchema,
  type PaSettings,
  type UpdatePaSettings
} from '@shared/data/api/schemas/paSettings'
import { isBrowserMcpServer } from '@shared/utils/mcp'

import definition from '../../../../resources/builtin-agents/personal-assistant/agent.json'
import { agentGlobalSkillService } from './AgentGlobalSkillService'
import { agentService } from './AgentService'
import { assertProjectWorkAllowedTx, findProjectTx } from './assistantProjects'
import { parseBuiltinAgentDefaults } from './builtinAgentDefaults'
import { mcpServerService } from './McpServerService'
import { flushQuietHoursBriefsTx, isWithinQuietHours } from './paQuietHours'
import { personalAssistantService as pa } from './PersonalAssistantService'
import { isCoordinatorAgentTx } from './utils/coordinatorAgent'

type PaSettingsSource = Omit<PaSettings, 'skills' | 'quietHours'> & { agentId?: string }

function invalidBinding(): never {
  throw DataApiErrorFactory.conflict(t('agent.builtin.personal_assistant.binding_invalid'), 'Personal Assistant')
}

function readSourceTx(tx: DbOrTx): PaSettingsSource {
  const binding = pa.getGlobalBindingTx(tx)
  if (!binding) {
    const defaults = parseBuiltinAgentDefaults(BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT, definition)
    return {
      mcps: [],
      knowledgeBaseIds: [],
      disabledTools: [...(defaults.disabledTools ?? [])],
      permissionMode: PaPermissionModeSchema.parse(defaults.configuration.permission_mode)
    }
  }
  const { agentId } = binding
  const row = tx
    .select({ configuration: agentTable.configuration, disabledTools: agentTable.disabledTools })
    .from(agentTable)
    .where(eq(agentTable.id, agentId))
    .get()
  if (!row) invalidBinding()
  const mode = PaPermissionModeSchema.safeParse(row.configuration.permission_mode ?? 'default')
  if (!mode.success) invalidBinding()
  const mcps = tx
    .select({ id: agentMcpServerTable.mcpServerId })
    .from(agentMcpServerTable)
    .where(eq(agentMcpServerTable.agentId, agentId))
    .orderBy(asc(agentMcpServerTable.createdAt))
    .all()
  const knowledgeBaseIds = tx
    .select({ id: agentKnowledgeBaseTable.knowledgeBaseId })
    .from(agentKnowledgeBaseTable)
    .where(eq(agentKnowledgeBaseTable.agentId, agentId))
    .orderBy(asc(agentKnowledgeBaseTable.knowledgeBaseId))
    .all()
  return {
    agentId,
    mcps: mcps.map(({ id }) => id),
    knowledgeBaseIds: knowledgeBaseIds.map(({ id }) => id),
    disabledTools: row.disabledTools,
    permissionMode: mode.data
  }
}

export function getPaSettingsSource(sessionId: string, agentId: string): PaSettingsSource | undefined {
  const db = application.get('DbService').getDb()
  const binding = pa.getCoordinatorBindingTx(db, sessionId)
  if (!binding && !isCoordinatorAgentTx(db, agentId) && pa.getPurpose(sessionId) !== 'coordinator') return
  if (!binding || binding.agentId !== agentId) invalidBinding()
  if (binding.workspaceId) assertProjectWorkAllowedTx(db, binding.workspaceId)
  const base = readSourceTx(db)
  if (!binding.workspaceId) return base
  const override = findProjectTx(db, binding.workspaceId)?.policyOverride
  if (!override) return base
  return {
    ...base,
    ...(override.permissionMode !== undefined && { permissionMode: override.permissionMode }),
    ...(override.mcps !== undefined && { mcps: override.mcps }),
    ...(override.disabledTools !== undefined && { disabledTools: override.disabledTools })
  }
}

// The running agent keeps its own identity, memory directory, paths and task permissions.
export function resolveSessionAgentSettings(sessionId: string, agent: AgentEntity) {
  if (agent.configuration?.builtin_role !== BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT) return { agent }
  const settings = getPaSettingsSource(sessionId, agent.id)
  if (!settings) invalidBinding()
  return {
    settings,
    agent: {
      ...agent,
      mcps: settings.mcps,
      knowledgeBaseIds: settings.knowledgeBaseIds,
      disabledTools: settings.disabledTools,
      configuration: { ...agent.configuration, permission_mode: settings.permissionMode }
    }
  }
}

export function listPaSkills(agentId?: string) {
  if (agentId) return agentGlobalSkillService.list({ agentId })
  return agentGlobalSkillService
    .list()
    .filter((skill) => skill.isGlobalEnabled)
    .map((skill) => ({ ...skill, isEnabled: skill.source === 'builtin' }))
}

export function readPaQuietHoursTx(tx: DbOrTx): PaQuietHours {
  const binding = pa.getGlobalBindingTx(tx, 'empty')
  if (!binding) return { ...DEFAULT_PA_QUIET_HOURS }
  const row = tx
    .select({ configuration: agentTable.configuration })
    .from(agentTable)
    .where(eq(agentTable.id, binding.agentId))
    .get()
  const parsed = PaQuietHoursSchema.safeParse(row?.configuration?.quiet_hours)
  return parsed.success ? parsed.data : { ...DEFAULT_PA_QUIET_HOURS }
}

export function readPaSettings(): PaSettings {
  const db = application.get('DbService').getDb()
  const { agentId, ...settings } = readSourceTx(db)
  return { ...settings, skills: listPaSkills(agentId), quietHours: readPaQuietHoursTx(db) }
}

export function updatePaSettings({
  mcps,
  knowledgeBaseIds,
  skillUpdates,
  disabledTools,
  permissionMode,
  quietHours
}: UpdatePaSettings): PaSettings {
  const configurationPatch: Record<string, unknown> = {}
  if (permissionMode !== undefined) configurationPatch.permission_mode = permissionMode
  if (quietHours !== undefined) configurationPatch.quiet_hours = quietHours
  const configuration = Object.keys(configurationPatch).length > 0 ? configurationPatch : undefined
  const { binding, notifyCreated, flushedBrief } = application.get('DbService').withWriteTx((tx) => {
    const result = pa.ensureGlobalTx(tx)
    const id = result.binding.agentId
    const current = tx
      .select({ configuration: agentTable.configuration, updatedAt: agentTable.updatedAt })
      .from(agentTable)
      .where(eq(agentTable.id, id))
      .get()
    if (!current) invalidBinding()
    if (mcps) {
      const selected = readSourceTx(tx).mcps
      for (const serverId of mcps) {
        const server = mcpServerService.getByIdTx(tx, serverId)
        if (isBrowserMcpServer(server) || (!server.isActive && !selected.includes(server.id)))
          throw DataApiErrorFactory.notFound('McpServer', server.id)
      }
      agentService.replaceMcpsTx(tx, id, mcps)
    }
    if (knowledgeBaseIds !== undefined) {
      if (knowledgeBaseIds.length > 0) {
        const existing = tx
          .select({ id: knowledgeBaseTable.id })
          .from(knowledgeBaseTable)
          .where(inArray(knowledgeBaseTable.id, knowledgeBaseIds))
          .all()
        const existingIds = new Set(existing.map((row) => row.id))
        const missingId = knowledgeBaseIds.find((kbId) => !existingIds.has(kbId))
        if (missingId) throw DataApiErrorFactory.notFound('KnowledgeBase', missingId)
      }
      tx.delete(agentKnowledgeBaseTable).where(eq(agentKnowledgeBaseTable.agentId, id)).run()
      if (knowledgeBaseIds.length > 0) {
        tx.insert(agentKnowledgeBaseTable)
          .values(knowledgeBaseIds.map((knowledgeBaseId) => ({ agentId: id, knowledgeBaseId })))
          .run()
      }
    }
    if (skillUpdates) {
      for (const update of skillUpdates) {
        if (update.isEnabled && !agentGlobalSkillService.getByIdTx(tx, update.skillId)?.isGlobalEnabled)
          throw DataApiErrorFactory.notFound('Skill', update.skillId)
      }
      agentGlobalSkillService.applyJoinUpdatesByAgentTx(tx, id, skillUpdates)
    }
    agentService.updateAgentTx(tx, id, {
      updatedAt: Math.max(Date.now(), current.updatedAt + 1),
      ...(disabledTools && { disabledTools }),
      ...(configuration && { configuration: { ...current.configuration, ...configuration } })
    })
    const now = Date.now()
    const flushedBrief =
      quietHours !== undefined && (!quietHours.enabled || !isWithinQuietHours(quietHours, now))
        ? flushQuietHoursBriefsTx(tx, result.binding.mainSessionId, quietHours, now)
        : false
    return { ...result, flushedBrief }
  })
  notifyCreated()
  agentService.notifyAgentUpdated(binding.agentId, {
    mcps,
    knowledgeBaseIds,
    skillUpdates,
    disabledTools,
    configuration
  })
  for (const { skillId } of skillUpdates ?? []) agentGlobalSkillService.notifyAgentSkillChange(skillId)
  notifyDataApiDataChange([
    { endpoint: '/pa/settings' },
    ...(flushedBrief ? [{ endpoint: '/pa/conversation' as const }] : [])
  ])
  return readPaSettings()
}
