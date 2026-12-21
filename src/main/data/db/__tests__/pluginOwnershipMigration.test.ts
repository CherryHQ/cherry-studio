import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { mcpToolTable } from '@data/db/schemas/mcpTool'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { mcpServerService } from '@data/services/McpServerService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'

describe('upgrade existing plugin packages and tool policies', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0065_plugin_entities' })
  it('preserves package bindings, disabled children, overlapping tool rules and independent servers', () => {
    dbh.sqlite.exec(`
      INSERT INTO plugin_installation(id,source,digest,install_state,created_at,updated_at) VALUES ('pkg','zip','hash','installed-disabled',1,2);
      INSERT INTO mcp_server(id,name,is_active,install_source,source_plugin_id,disabled_tools,disabled_auto_approve_tools,created_at,updated_at)
        VALUES ('srv','Shared',1,'plugin','pkg','["read","read"]','["read","write"]',1,2),
               ('remote','Shared',1,'manual',NULL,NULL,'["mcp__Shared__*"]',1,2);
      INSERT INTO mcp_server(id,name,install_source,disabled_auto_approve_tools,created_at,updated_at)
        VALUES ('fs','@cherry/filesystem','builtin','["edit","delete"]',1,2);
      INSERT INTO agent_global_skill(id,name,folder_name,source,source_plugin_id,content_hash,is_enabled,created_at,updated_at)
        VALUES ('skill','Demo','demo','plugin','pkg','abc',0,1,2);
      INSERT INTO plugin_component(id,plugin_id,kind,component_key,target_id,relative_path,created_at,updated_at)
        VALUES ('a','pkg','skill','demo','skill','skills/demo',1,2),('b','pkg','mcp','mcp','srv','.',1,2);
    `)
    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
    expect(pluginInstallationService.getById('pkg')).toMatchObject({
      digest: 'hash',
      source: 'zip',
      installState: 'installed-disabled'
    })
    expect(mcpServerService.getById('srv')).toMatchObject({
      isActive: false,
      toolSettings: { read: { enabled: false, autoApprove: false }, write: { autoApprove: false } }
    })
    dbh.db.transaction((tx) => pluginInstallationService.setInstallStateTx(tx, 'pkg', 'installed-enabled'))
    expect(mcpServerService.getById('srv').isActive).toBe(true)
    expect(agentGlobalSkillService.getById('skill')).toMatchObject({
      sourcePluginSkillPath: 'skills/demo',
      isGlobalEnabled: false
    })
    expect(mcpServerService.getById('remote')).toMatchObject({
      isActive: true,
      toolSettings: { 'mcp__Shared__*': { autoApprove: false } }
    })
    mcpServerService.updateToolAccess('srv', {
      kind: 'tool',
      server: 'Shared',
      name: 'read',
      field: 'enabled',
      value: null
    })
    expect(mcpServerService.getById('srv')).toMatchObject({
      toolSettings: { read: { autoApprove: false }, write: { autoApprove: false } }
    })
    expect(mcpServerService.getById('fs').toolSettings).toEqual({
      write: { autoApprove: true },
      edit: { autoApprove: false },
      delete: { autoApprove: false }
    })
    mcpServerService.delete('fs')
    mcpServerService.delete('remote')
    expect(
      dbh.db
        .select()
        .from(mcpToolTable)
        .all()
        .map((row) => row.serverId)
    ).toEqual(['srv', 'srv'])
  })
})
