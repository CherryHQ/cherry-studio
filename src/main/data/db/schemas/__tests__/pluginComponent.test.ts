import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { pluginComponentTable } from '@data/db/schemas/pluginComponent'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { mcpServerService } from '@data/services/McpServerService'
import { pluginComponentService } from '@data/services/PluginComponentService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'

describe('pluginComponent schema & service', () => {
  const dbh = setupTestDatabase()

  function seedPlugin(id: string) {
    dbh.db.transaction((tx) => {
      pluginInstallationService.upsertTx(tx, {
        id,
        source: 'local',
        digest: `digest-${id}`
      })
    })
  }

  it('enforces FK cascade, kind CHECK, and dual unique constraints across component kinds', () => {
    seedPlugin('plugin-alpha')

    expect(() =>
      dbh.db
        .insert(pluginComponentTable)
        .values({
          pluginId: 'plugin-alpha',
          kind: 'hook' as never,
          componentKey: 'k1',
          targetId: 't1',
          relativePath: null
        })
        .run()
    ).toThrow()

    dbh.db.transaction((tx) => {
      pluginComponentService.upsertTx(tx, {
        pluginId: 'plugin-alpha',
        kind: 'skill',
        componentKey: 'shared-key',
        targetId: 'skill-target-1',
        relativePath: 'skills/shared-key'
      })
      pluginComponentService.upsertTx(tx, {
        pluginId: 'plugin-alpha',
        kind: 'mcp',
        componentKey: 'shared-key',
        targetId: 'mcp-target-1',
        relativePath: '.'
      })
    })

    expect(pluginComponentService.listByPlugin('plugin-alpha')).toHaveLength(2)

    expect(() =>
      dbh.db
        .insert(pluginComponentTable)
        .values({
          pluginId: 'plugin-alpha',
          kind: 'skill',
          componentKey: 'shared-key',
          targetId: 'skill-target-other',
          relativePath: 'skills/other'
        })
        .run()
    ).toThrow()

    expect(() =>
      dbh.db
        .insert(pluginComponentTable)
        .values({
          pluginId: 'plugin-alpha',
          kind: 'skill',
          componentKey: 'different-key',
          targetId: 'skill-target-1',
          relativePath: 'skills/other'
        })
        .run()
    ).toThrow()

    dbh.db.transaction((tx) => {
      pluginInstallationService.deleteByIdTx(tx, 'plugin-alpha')
    })
    expect(pluginComponentService.listByPlugin('plugin-alpha')).toEqual([])
  })

  it('re-anchors swapped component keys inside syncKindTx and hydrates skill/mcp provenance', () => {
    seedPlugin('plugin-beta')

    const skillA = agentGlobalSkillService.insert({
      name: 'Skill A',
      folderName: 'plugin-beta--a',
      source: 'plugin',
      contentHash: 'hash-a'
    })
    const skillB = agentGlobalSkillService.insert({
      name: 'Skill B',
      folderName: 'plugin-beta--b',
      source: 'plugin',
      contentHash: 'hash-b'
    })
    const [mcpA] = mcpServerService.createMany([
      {
        name: 'Beta MCP',
        type: 'stdio',
        installSource: 'plugin'
      }
    ])

    dbh.db.transaction((tx) => {
      pluginComponentService.syncKindTx(tx, 'plugin-beta', 'skill', [
        { componentKey: 'a', targetId: skillA.id, relativePath: 'skills/a' },
        { componentKey: 'b', targetId: skillB.id, relativePath: 'skills/b' }
      ])
      pluginComponentService.syncKindTx(tx, 'plugin-beta', 'mcp', [
        { componentKey: 'runner', targetId: mcpA.id, relativePath: '.' }
      ])
    })

    // Re-keying a target inside the same transaction must delete stale rows before inserting new keys.
    dbh.db.transaction((tx) => {
      pluginComponentService.syncKindTx(tx, 'plugin-beta', 'skill', [
        { componentKey: 'renamed-a', targetId: skillA.id, relativePath: 'skills/renamed-a' }
      ])
    })

    expect(pluginComponentService.listByPluginAndKind('plugin-beta', 'skill')).toEqual([
      expect.objectContaining({
        componentKey: 'renamed-a',
        targetId: skillA.id,
        relativePath: 'skills/renamed-a'
      })
    ])
    expect(agentGlobalSkillService.getById(skillA.id)).toMatchObject({
      sourcePluginId: 'plugin-beta',
      sourcePluginSkillPath: 'skills/renamed-a'
    })
    // Skill B now has no component anchor -> plugin_component is the sole ownership source.
    expect(agentGlobalSkillService.getById(skillB.id)).toMatchObject({
      sourcePluginId: null,
      sourcePluginSkillPath: null
    })
    expect(mcpServerService.getById(mcpA.id)).toMatchObject({
      sourcePluginId: 'plugin-beta'
    })
    expect(dbh.db.select().from(pluginComponentTable).where(eq(pluginComponentTable.kind, 'mcp')).all()).toHaveLength(1)

    // Multiple virtual built-in components with null targetId coexist under the unique (kind, target_id) index.
    dbh.db
      .insert(pluginComponentTable)
      .values([
        { pluginId: 'plugin-beta', kind: 'skill', componentKey: 'role-a', targetId: null },
        { pluginId: 'plugin-beta', kind: 'skill', componentKey: 'role-b', targetId: null }
      ])
      .run()
    expect(
      pluginComponentService.listByPluginAndKind('plugin-beta', 'skill').filter((row) => row.targetId === null)
    ).toHaveLength(2)
  })
})
