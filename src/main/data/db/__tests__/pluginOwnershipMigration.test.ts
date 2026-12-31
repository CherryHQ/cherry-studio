import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { mcpToolTable } from '@data/db/schemas/mcpTool'
import { pluginTable } from '@data/db/schemas/plugin'
import { pluginEntityStateTable, pluginKvTable, pluginSecretTable } from '@data/db/schemas/pluginStorage'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { mcpServerService } from '@data/services/McpServerService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { pluginStorageService } from '@data/services/PluginStorageService'

describe('upgrade existing plugin packages and tool policies', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0065_plugin_ownership' })
  it('preserves package bindings, disabled children, overlapping tool rules and independent servers', () => {
    dbh.sqlite.exec(`
      INSERT INTO plugin_installation(id,source,digest,install_state,created_at,updated_at) VALUES ('pkg','zip','hash','installed-disabled',1,2);
      INSERT INTO mcp_server(id,name,is_active,install_source,source_plugin_id,disabled_tools,disabled_auto_approve_tools,created_at,updated_at)
        VALUES ('srv','Shared',1,'plugin','pkg','["read","read"]','["read","write"]',1,2),
               ('legacy-srv','Legacy Shared',0,'plugin','pkg',NULL,NULL,1,2),
               ('remote','Shared',1,'manual',NULL,NULL,'["mcp__Shared__*"]',1,2);
      INSERT INTO mcp_server(id,name,install_source,disabled_auto_approve_tools,created_at,updated_at)
        VALUES ('fs','@cherry/filesystem','builtin','["edit","delete"]',1,2);
      INSERT INTO agent_global_skill(id,name,folder_name,source,source_plugin_id,content_hash,is_enabled,created_at,updated_at)
        VALUES ('skill','Demo','demo','plugin','pkg','abc',0,1,2),
               ('legacy-skill','Legacy Demo','legacy-demo','plugin','pkg','def',1,1,2);
      INSERT INTO plugin_component(id,plugin_id,kind,component_key,target_id,relative_path,created_at,updated_at)
        VALUES ('a','pkg','skill','demo','skill','skills/demo',1,2),('b','pkg','mcp','mcp','srv','.',1,2);
      INSERT INTO plugin_kv(plugin_id,key,value_json,revision,created_at,updated_at)
        VALUES ('pkg','k1','"v1"',1,1,2),
               ('builtin.vcs','k2','"v2"',1,1,2),
               ('deleted-pkg','orphan','"gone"',1,1,2);
      INSERT INTO plugin_entity_state(plugin_id,entity_type,entity_id,namespace,key,value_json,revision,created_at,updated_at)
        VALUES ('pkg','session','s1','ns','k1','"ev1"',1,1,2),
               ('builtin.vcs','session','s1','ns','k2','"ev2"',1,1,2),
               ('deleted-pkg','session','s1','ns','orphan','"egone"',1,1,2);
      INSERT INTO plugin_secret(plugin_id,key,secret_value,created_at,updated_at)
        VALUES ('pkg','s1','sec1',1,2),
               ('builtin.vcs','s2','sec2',1,2),
               ('deleted-pkg','orphan','sgone',1,2);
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
      sourcePluginId: 'pkg',
      toolSettings: { read: { enabled: false, autoApprove: false }, write: { autoApprove: false } }
    })
    expect(mcpServerService.getById('legacy-srv')).toMatchObject({
      isActive: false,
      sourcePluginId: 'pkg'
    })
    expect(agentGlobalSkillService.getById('legacy-skill')).toMatchObject({
      sourcePluginId: 'pkg',
      sourcePluginSkillPath: null,
      isGlobalEnabled: false
    })
    expect(dbh.db.select().from(pluginTable).all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'builtin.vcs', source: 'builtin', enabled: false })])
    )
    expect(pluginStorageService.getKv('pkg', 'k1')?.value).toBe('v1')
    expect(pluginStorageService.getKv('builtin.vcs', 'k2')?.value).toBe('v2')
    expect(pluginStorageService.getKv('deleted-pkg', 'orphan')).toBeUndefined()
    expect(pluginStorageService.getEntity('pkg', 'session', 's1', 'ns', 'k1')?.value).toBe('ev1')
    expect(pluginStorageService.getEntity('builtin.vcs', 'session', 's1', 'ns', 'k2')?.value).toBe('ev2')
    expect(pluginStorageService.getEntity('deleted-pkg', 'session', 's1', 'ns', 'orphan')).toBeUndefined()
    expect(pluginStorageService.getSecret('pkg', 's1')).toBe('sec1')
    expect(pluginStorageService.getSecret('builtin.vcs', 's2')).toBe('sec2')
    expect(pluginStorageService.getSecret('deleted-pkg', 'orphan')).toBeUndefined()
    dbh.db.transaction((tx) => pluginInstallationService.setInstallStateTx(tx, 'pkg', 'installed-enabled'))
    expect(mcpServerService.getById('srv').isActive).toBe(true)
    expect(mcpServerService.getById('legacy-srv').isActive).toBe(false)
    expect(agentGlobalSkillService.getById('legacy-skill')?.isGlobalEnabled).toBe(true)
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
    dbh.db.transaction((tx) => pluginInstallationService.deleteByIdTx(tx, 'pkg'))
    expect(
      dbh.db
        .select()
        .from(pluginKvTable)
        .all()
        .map((row) => row.pluginId)
    ).toEqual(['builtin.vcs'])
    expect(
      dbh.db
        .select()
        .from(pluginEntityStateTable)
        .all()
        .map((row) => row.pluginId)
    ).toEqual(['builtin.vcs'])
    expect(
      dbh.db
        .select()
        .from(pluginSecretTable)
        .all()
        .map((row) => row.pluginId)
    ).toEqual(['builtin.vcs'])
  })
})
