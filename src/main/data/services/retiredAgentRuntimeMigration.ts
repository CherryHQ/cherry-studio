import { and, eq, inArray, isNotNull, isNull, like, sql } from 'drizzle-orm'

import { agentTable } from '@data/db/schemas/agent'
import { agentRuntimeBackendTable } from '@data/db/schemas/agentRuntimeBackend'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { appStateTable } from '@data/db/schemas/appState'
import type { DbType } from '@data/db/types'
import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import { LEGACY_DSH_TOOL_PREFIX } from '@shared/ai/retiredAgentRuntime'

const MIGRATION_KEY_PREFIX = 'agent-runtime-migration:'
const IMPORT_SESSION_KEY_PREFIX = 'conversation-import:session:'
const PI_FILE_SHELL_TOOLS = new Set(['read', 'edit', 'write', 'bash'])

/**
 * Upgrade retired `dsh` and legacy `pi` Agents to `pi-durable`, detach active
 * `pi` branch anchors so sessions continue cleanly via Durable `referenceHistory`,
 * and clear obsolete migration/import-initialization markers.
 */
export function migrateRetiredAgentRuntimes(db: DbType): void {
  db.transaction(
    (tx) => {
      const dshAgents = tx.select().from(agentTable).where(eq(agentTable.type, 'dsh')).all()
      for (const agent of dshAgents) {
        const configuration = { ...agent.configuration }
        if (configuration.permission_mode === 'plan') configuration.permission_mode = 'default'
        const disabledTools = [
          ...new Set(
            agent.disabledTools.flatMap((name) => {
              if (name === BROWSER_TOOL_GROUP) return [name]
              const nativeName = name.toLowerCase()
              if (PI_FILE_SHELL_TOOLS.has(nativeName)) return [nativeName]
              if (nativeName === 'read_image') return ['read']
              if (nativeName === 'pwsh') return ['bash']
              return name.startsWith('mcp__') ? [`${LEGACY_DSH_TOOL_PREFIX}${name}`] : []
            })
          )
        ]
        tx.update(agentTable)
          .set({ type: 'pi-durable', configuration, disabledTools, updatedAt: agent.updatedAt })
          .where(eq(agentTable.id, agent.id))
          .run()
      }

      const piAgents = tx
        .select({ id: agentTable.id, updatedAt: agentTable.updatedAt })
        .from(agentTable)
        .where(eq(agentTable.type, 'pi'))
        .all()
      for (const agent of piAgents) {
        tx.update(agentTable)
          .set({ type: 'pi-durable', updatedAt: agent.updatedAt })
          .where(eq(agentTable.id, agent.id))
          .run()
      }

      const piBackends = tx
        .select({ id: agentRuntimeBackendTable.id })
        .from(agentRuntimeBackendTable)
        .where(sql`json_extract(${agentRuntimeBackendTable.locator}, '$.kind') = 'pi'`)
        .all()
        .map((row) => row.id)

      if (piBackends.length > 0) {
        tx.update(agentSessionContextTable)
          .set({ anchorMessageId: null, updatedAt: Date.now() })
          .where(
            and(
              inArray(agentSessionContextTable.backendId, piBackends),
              isNull(agentSessionContextTable.parentContextId),
              isNotNull(agentSessionContextTable.anchorMessageId)
            )
          )
          .run()
      }

      tx.delete(appStateTable)
        .where(like(appStateTable.key, `${MIGRATION_KEY_PREFIX}%`))
        .run()

      tx.update(appStateTable)
        .set({ value: sql`json_remove(${appStateTable.value}, '$.initialization')` })
        .where(
          and(
            like(appStateTable.key, `${IMPORT_SESSION_KEY_PREFIX}%`),
            sql`json_type(${appStateTable.value}, '$.initialization') IS NOT NULL`
          )
        )
        .run()
    },
    { behavior: 'immediate' }
  )
}
