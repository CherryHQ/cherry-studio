import { eq, inArray, like } from 'drizzle-orm'

import { agentTable } from '@data/db/schemas/agent'
import { appStateTable } from '@data/db/schemas/appState'
import type { DbType } from '@data/db/types'
import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import { LEGACY_DSH_TOOL_PREFIX } from '@shared/ai/retiredAgentRuntime'

const MIGRATION_KEY_PREFIX = 'agent-runtime-migration:'
const PI_FILE_SHELL_TOOLS = new Set(['read', 'edit', 'write', 'bash'])

/** Normalize any retired `dsh` or legacy `pi` agents to `pi-durable`. */
export function queueRetiredAgentRuntimeMigration(db: DbType): void {
  db.transaction(
    (tx) => {
      const agents = tx
        .select()
        .from(agentTable)
        .where(inArray(agentTable.type, ['dsh', 'pi']))
        .all()
      for (const agent of agents) {
        if (agent.type === 'dsh') {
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
        } else {
          tx.update(agentTable)
            .set({ type: 'pi-durable', updatedAt: agent.updatedAt })
            .where(eq(agentTable.id, agent.id))
            .run()
        }
      }
      tx.delete(appStateTable)
        .where(like(appStateTable.key, `${MIGRATION_KEY_PREFIX}%`))
        .run()
    },
    { behavior: 'immediate' }
  )
}
