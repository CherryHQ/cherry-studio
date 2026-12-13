import { and, eq, isNotNull, or, sql } from 'drizzle-orm'

import { type AgentRow, agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { loggerService } from '@logger'
import { BUILTIN_AGENT_ROLE, CHERRY_SUPPORT_AGENT_ID } from '@shared/ai/builtinAgent'
import { hasEffectiveClaudeCodeEnvOverride } from '@shared/ai/claudeCodeEnvVars'
import { isPiCompatibleModel } from '@shared/ai/piModelCompatibility'
import { isGatewayRoutableModel } from '@shared/utils/model'

import type { DbType, ISeeder } from '../../types'

const logger = loggerService.withContext('CherryAgentRuntimeUpgradeSeeder')

type ReadTx = Pick<DbType, 'select'>

/**
 * Move Cherry Assistant and Cherry Support rows created before #25621 from Claude Code to Pi Durable.
 *
 * Users cannot change a protected Agent's runtime, so a `claude-code` row only records the build
 * that created it. A row moves only when every setting the user can edit still works on Pi Durable;
 * otherwise it stays on Claude Code and the reason is logged.
 */
export class CherryAgentRuntimeUpgradeSeeder implements ISeeder {
  readonly name = 'cherryAgentRuntimeUpgrade'
  readonly version = '1'
  readonly description = 'Upgrade unmodified Cherry Assistant and Cherry Support Agents to Pi Durable'

  run(db: DbType): void {
    db.transaction(
      (tx) => {
        const roleIs = (role: string) => sql`json_extract(${agentTable.configuration}, '$.builtin_role') = ${role}`
        const agents = tx
          .select()
          .from(agentTable)
          .where(
            and(
              eq(agentTable.type, 'claude-code'),
              or(
                roleIs(BUILTIN_AGENT_ROLE.ASSISTANT),
                and(eq(agentTable.id, CHERRY_SUPPORT_AGENT_ID), roleIs(BUILTIN_AGENT_ROLE.SUPPORT))
              )
            )
          )
          .all()

        for (const agent of agents) {
          const blocker = findPiDurableBlocker(tx, agent)
          if (blocker) {
            logger.info('Keeping built-in Agent on Claude Code', { agentId: agent.id, reason: blocker })
            continue
          }
          tx.update(agentTable)
            .set({ type: 'pi-durable', updatedAt: Math.max(Date.now(), agent.updatedAt + 1) })
            .where(eq(agentTable.id, agent.id))
            .run()
        }
      },
      { behavior: 'immediate' }
    )
  }
}

/** Name the first user setting that would not carry over to Pi Durable, or null when the move is safe. */
function findPiDurableBlocker(
  tx: ReadTx,
  agent: AgentRow
): 'permission_mode' | 'environment' | 'model_tiers' | 'disabled_tools' | 'model' | null {
  // Pi Durable has no plan mode.
  if (agent.configuration.permission_mode === 'plan') return 'permission_mode'

  // Claude Code passes the Agent's env_vars to its subprocess; Pi Durable uses the app shell environment.
  if (hasEffectiveClaudeCodeEnvOverride(agent.configuration.env_vars)) return 'environment'

  // Claude Code routes its Sonnet and Haiku aliases to planModel and smallModel. Pi Durable has no
  // model tiers, so a tier that differs from the primary model would be lost.
  if ([agent.planModel, agent.smallModel].some((tier) => tier && tier !== agent.model)) return 'model_tiers'

  // Pi maps only some Claude built-in tool names and adds its own (codemode, tool_search),
  // so a hand-disabled Claude built-in would not stay disabled. MCP names carry over.
  if (agent.disabledTools.some((name) => !name.startsWith('mcp__'))) return 'disabled_tools'

  const sessionModels = tx
    .select({ model: agentSessionTable.model })
    .from(agentSessionTable)
    .where(and(eq(agentSessionTable.agentId, agent.id), isNotNull(agentSessionTable.model)))
    .all()
    .flatMap(({ model }) => (model ? [model] : []))
  const models = new Set(agent.model ? [agent.model, ...sessionModels] : sessionModels)
  if ([...models].some((id) => losesModelOnPi(tx, id))) return 'model'

  return null
}

/** True for a model Claude Code can drive and Pi cannot, such as the Claude Code subscription login. */
function losesModelOnPi(tx: ReadTx, modelId: string): boolean {
  const model = modelService.findByIdTx(tx, modelId)
  const provider = model && providerService.getAuthMethodsByProviderIdTx(tx, model.providerId)
  if (!model || !provider) return false
  return isGatewayRoutableModel(model) && !isPiCompatibleModel(provider, model)
}
