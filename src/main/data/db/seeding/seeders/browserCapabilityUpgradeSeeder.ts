import { and, eq, inArray } from 'drizzle-orm'

import { agentTable } from '@data/db/schemas/agent'
import { agentMcpServerTable } from '@data/db/schemas/agentRelations'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { mcpToolTable } from '@data/db/schemas/mcpTool'
import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

import type { DbType, ISeeder } from '../../types'

export class BrowserCapabilityUpgradeSeeder implements ISeeder {
  readonly name = 'browserCapabilityUpgrade'
  readonly description = 'Move legacy browser bindings to conversation browser capabilities'
  readonly version = '1'

  run(db: DbType): void {
    const servers = db
      .select()
      .from(mcpServerTable)
      .where(and(eq(mcpServerTable.type, 'inMemory'), eq(mcpServerTable.name, BuiltinMcpServerNames.browser)))
      .all()
    if (!servers.length) return
    const ids = servers.map((server) => server.id)
    const overridden = new Set(
      db
        .select({ id: mcpToolTable.serverId })
        .from(mcpToolTable)
        .where(inArray(mcpToolTable.serverId, ids))
        .all()
        .map((row) => row.id)
    )
    const restricted = new Set(
      servers.filter((server) => !server.isActive || overridden.has(server.id)).map((server) => server.id)
    )
    db.transaction((tx) => {
      const agentLinks = tx
        .select()
        .from(agentMcpServerTable)
        .where(inArray(agentMcpServerTable.mcpServerId, ids))
        .all()
      for (const link of agentLinks) {
        if (!restricted.has(link.mcpServerId)) continue
        const agent = tx.select().from(agentTable).where(eq(agentTable.id, link.agentId)).get()
        if (!agent || agent.disabledTools.includes(BROWSER_TOOL_GROUP)) continue
        tx.update(agentTable)
          .set({ disabledTools: [...agent.disabledTools, BROWSER_TOOL_GROUP] })
          .where(eq(agentTable.id, agent.id))
          .run()
      }
      tx.delete(agentMcpServerTable).where(inArray(agentMcpServerTable.mcpServerId, ids)).run()
      tx.update(mcpServerTable).set({ isActive: false }).where(inArray(mcpServerTable.id, ids)).run()
    })
  }
}
