import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { resolveAutomationAccess } from '@main/ai/agents/builtin/builtinAgentCapabilities'

describe('0074_first_class_local_runtime migration', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0074_first_class_local_runtime' })

  it('migrates preset bases, archived bases, custom ACP bases, custom local profiles, and session contexts cleanly', () => {
    dbh.sqlite.exec(`
      INSERT INTO agent_provider (id, preset_id, executable, args, env, encrypted_env, account, created_at, updated_at)
      VALUES
        ('prov-agy', 'antigravity-acp', NULL, NULL, '{"FOO":"bar"}', 'enc-agy', '{"methodId":"oauth-personal"}', 100, 101),
        ('prov-agy-old', 'antigravity-acp', NULL, '["--old"]', NULL, 'enc-old', NULL, 50, 51),
        ('prov-claude', 'claude', NULL, NULL, NULL, NULL, NULL, 200, 201),
        ('prov-custom-active', NULL, '/usr/local/bin/my-acp', '["--serve"]', NULL, 'enc-custom', NULL, 300, 301),
        ('prov-custom-archived', NULL, '/usr/local/bin/old-acp', NULL, NULL, NULL, NULL, 400, 401),
        ('prov-custom-disabled-active', NULL, '/usr/local/bin/disabled-acp', NULL, NULL, NULL, NULL, 450, 451),
        ('prov-custom-disabled-archived', NULL, '/usr/local/bin/disabled-archived-acp', NULL, NULL, NULL, NULL, 460, 461),
        ('prov-purged-preset', 'codex', NULL, NULL, NULL, NULL, NULL, 500, 501);

      INSERT INTO agent (id, type, name, description, instructions, disabled_tools, configuration, order_key, created_at, updated_at, deleted_at)
      VALUES
        ('agent-agy-base', 'local', 'Google Antigravity', '', '', '[]', '{}', 'a0', 100, 101, NULL),
        ('agent-agy-custom', 'local', 'Agy Coder', 'Coding', 'Be concise', '[]', '{"local_profile":true,"avatar":"🚀"}', 'a1', 102, 103, NULL),
        ('agent-agy-custom-disabled', 'local', 'Agy Disabled Profile', '', '', '[]', '{"local_profile":true}', 'a1b', 104, 105, NULL),
        ('agent-claude-archived', 'local', 'Claude Code', '', '', '[]', '{}', 'a2', 200, 201, 250),
        ('agent-custom-base', 'local', 'My ACP', '', '', '[]', '{}', 'a3', 300, 301, NULL),
        ('agent-custom-profile', 'local', 'My ACP Helper', '', '', '[]', '{"local_profile":true}', 'a4', 302, 303, NULL),
        ('agent-custom-archived-base', 'local', 'Old ACP', '', '', '[]', '{}', 'a5', 400, 401, 450),
        ('agent-custom-disabled-base', 'local', 'Saved Draft ACP', '', '', '[]', '{}', 'a5b', 450, 451, NULL),
        ('agent-custom-disabled-archived-base', 'local', 'Archived Draft ACP', '', '', '[]', '{}', 'a5c', 460, 461, 465),
        ('agent-codex-orphan-profile', 'local', 'Codex Custom', '', '', '[]', '{"local_profile":true}', 'a6', 502, 503, NULL);

      INSERT INTO agent_provider_binding (agent_id, provider_id, enabled, browser_control, model)
      VALUES
        ('agent-agy-base', 'prov-agy', 1, 'inherit', '{"kind":"native","modelId":"gemini-3-pro"}'),
        ('agent-agy-custom', 'prov-agy', 1, 'readonly', '{"kind":"native-default"}'),
        ('agent-agy-custom-disabled', 'prov-agy', 0, 'inherit', '{"kind":"native-default"}'),
        ('agent-claude-archived', 'prov-claude', 1, 'inherit', '{"kind":"native-default"}'),
        ('agent-custom-base', 'prov-custom-active', 1, 'disabled', '{"kind":"native-default"}'),
        ('agent-custom-profile', 'prov-custom-active', 1, 'readonly', '{"kind":"native-default"}'),
        ('agent-custom-archived-base', 'prov-custom-archived', 1, 'disabled', '{"kind":"native-default"}'),
        ('agent-custom-disabled-base', 'prov-custom-disabled-active', 0, 'disabled', '{"kind":"native-default"}'),
        ('agent-custom-disabled-archived-base', 'prov-custom-disabled-archived', 0, 'disabled', '{"kind":"native-default"}'),
        ('agent-codex-orphan-profile', 'prov-purged-preset', 1, 'inherit', '{"kind":"native-default"}');

      INSERT INTO agent_workspace (id, name, type, path, order_key, created_at, updated_at)
      VALUES ('ws-1', 'WS', 'system', '/tmp/ws-1', 'a0', 100, 100);

      INSERT INTO agent_session (id, agent_id, workspace_id, name, order_key, last_activity_at, created_at, updated_at)
      VALUES ('sess-1', 'agent-agy-base', 'ws-1', 'Chat', 'a0', 100, 100, 100);

      INSERT INTO agent_session_context (id, session_id, runtime_kind, local_provider_id, native_thread_id, status, created_at, updated_at)
      VALUES ('ctx-1', 'sess-1', 'local', 'prov-agy-old', 'native-1', 'active', 100, 100);
    `)

    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))

    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])

    const runtimes = dbh.sqlite
      .prepare(
        'SELECT id, name, preset_id, current_provider_id, enabled, default_model, deleted_at FROM local_runtime ORDER BY created_at'
      )
      .all()
    expect(runtimes).toEqual([
      {
        id: 'prov-agy',
        name: 'Google Antigravity',
        preset_id: 'antigravity-acp',
        current_provider_id: 'prov-agy',
        enabled: 1,
        default_model: '{"kind":"native","modelId":"gemini-3-pro"}',
        deleted_at: null
      },
      {
        id: 'prov-claude',
        name: 'Claude Code',
        preset_id: 'claude',
        current_provider_id: 'prov-claude',
        enabled: 0,
        default_model: '{"kind":"native-default"}',
        deleted_at: null
      },
      {
        id: 'agent-custom-base',
        name: 'My ACP',
        preset_id: null,
        current_provider_id: 'prov-custom-active',
        enabled: 1,
        default_model: '{"kind":"native-default"}',
        deleted_at: null
      },
      {
        id: 'agent-custom-archived-base',
        name: 'Old ACP',
        preset_id: null,
        current_provider_id: 'prov-custom-archived',
        enabled: 0,
        default_model: '{"kind":"native-default"}',
        deleted_at: null
      },
      {
        id: 'agent-custom-disabled-base',
        name: 'Saved Draft ACP',
        preset_id: null,
        current_provider_id: 'prov-custom-disabled-active',
        enabled: 0,
        default_model: '{"kind":"native-default"}',
        deleted_at: null
      },
      {
        id: 'agent-custom-disabled-archived-base',
        name: 'Archived Draft ACP',
        preset_id: null,
        current_provider_id: 'prov-custom-disabled-archived',
        enabled: 0,
        default_model: '{"kind":"native-default"}',
        deleted_at: null
      },
      {
        id: 'prov-purged-preset',
        name: 'codex',
        preset_id: 'codex',
        current_provider_id: 'prov-purged-preset',
        enabled: 0,
        default_model: '{"kind":"native-default"}',
        deleted_at: null
      }
    ])

    // Both former Base and former Custom Profile share the same local_runtime.id.
    const bindings = dbh.sqlite
      .prepare('SELECT agent_id, runtime_id, enabled, model FROM agent_provider_binding ORDER BY agent_id')
      .all()
    expect(bindings).toEqual([
      {
        agent_id: 'agent-agy-base',
        runtime_id: 'prov-agy',
        enabled: 1,
        model: '{"kind":"native","modelId":"gemini-3-pro"}'
      },
      {
        agent_id: 'agent-agy-custom',
        runtime_id: 'prov-agy',
        enabled: 1,
        model: '{"kind":"native-default"}'
      },
      {
        agent_id: 'agent-agy-custom-disabled',
        runtime_id: 'prov-agy',
        enabled: 0,
        model: '{"kind":"native-default"}'
      },
      {
        agent_id: 'agent-claude-archived',
        runtime_id: 'prov-claude',
        enabled: 1,
        model: '{"kind":"native-default"}'
      },
      {
        agent_id: 'agent-codex-orphan-profile',
        runtime_id: 'prov-purged-preset',
        enabled: 1,
        model: '{"kind":"native-default"}'
      },
      {
        agent_id: 'agent-custom-archived-base',
        runtime_id: 'agent-custom-archived-base',
        enabled: 1,
        model: '{"kind":"native-default"}'
      },
      {
        agent_id: 'agent-custom-base',
        runtime_id: 'agent-custom-base',
        enabled: 1,
        model: '{"kind":"native-default"}'
      },
      {
        agent_id: 'agent-custom-disabled-archived-base',
        runtime_id: 'agent-custom-disabled-archived-base',
        enabled: 1,
        model: '{"kind":"native-default"}'
      },
      {
        agent_id: 'agent-custom-disabled-base',
        runtime_id: 'agent-custom-disabled-base',
        enabled: 1,
        model: '{"kind":"native-default"}'
      },
      {
        agent_id: 'agent-custom-profile',
        runtime_id: 'agent-custom-base',
        enabled: 1,
        model: '{"kind":"native-default"}'
      }
    ])

    // Legacy browser_control = 'disabled' and 'readonly' migrate conservatively into disabled_tools ('mcp__browser')
    // so an upgrade never silently grants write access to previously read-only browser agents.
    const disabledByAgent = new Map(
      (
        dbh.sqlite.prepare('SELECT id, disabled_tools FROM agent').all() as Array<{
          id: string
          disabled_tools: string
        }>
      ).map((row) => [row.id, JSON.parse(row.disabled_tools)])
    )
    expect(disabledByAgent.get('agent-agy-base')).toEqual([])
    expect(disabledByAgent.get('agent-agy-custom')).toEqual(['mcp__browser'])
    expect(disabledByAgent.get('agent-custom-base')).toEqual(['mcp__browser'])
    expect(disabledByAgent.get('agent-custom-archived-base')).toEqual(['mcp__browser'])
    expect(disabledByAgent.get('agent-custom-profile')).toEqual(['mcp__browser'])

    // Verify effective automation permission after migration denies browser mutations on former readonly agents.
    expect(
      resolveAutomationAccess(
        {
          type: 'local',
          configuration: {},
          disabledTools: disabledByAgent.get('agent-agy-custom') as string[],
          localRuntime: {
            runtimeId: 'prov-agy',
            providerId: 'prov-agy',
            presetId: 'antigravity-acp',
            enabled: true,
            args: [],
            env: {}
          }
        },
        { channelLinked: false, browserEnabled: true }
      )
    ).toEqual({ browser: false, computer: false })

    // configuration.local_profile is completely removed while preserving custom avatar and other keys.
    const configs = dbh.sqlite.prepare('SELECT id, configuration FROM agent ORDER BY id').all() as Array<{
      id: string
      configuration: string
    }>
    for (const row of configs) {
      expect(JSON.parse(row.configuration)).not.toHaveProperty('local_profile')
    }
    expect(JSON.parse(configs.find((c) => c.id === 'agent-agy-custom')!.configuration)).toEqual({ avatar: '🚀' })

    // Historical provider snapshot and encrypted credentials remain untouched.
    expect(dbh.sqlite.prepare('SELECT local_provider_id FROM agent_session_context WHERE id = ?').get('ctx-1')).toEqual(
      { local_provider_id: 'prov-agy-old' }
    )
    expect(
      dbh.sqlite.prepare('SELECT encrypted_env, account FROM agent_provider WHERE id = ?').get('prov-agy')
    ).toEqual({ encrypted_env: 'enc-agy', account: '{"methodId":"oauth-personal"}' })

    // Archived custom ACP base migrates as disabled (not deleted) so Settings can recover it
    // and its restored agent can run again with the preserved executable and credentials.
    expect(agentProviderService.listRuntimes().map((rt) => rt.id)).toContain('agent-custom-archived-base')
    expect(agentService.restoreAgent('agent-custom-archived-base')).toMatchObject({
      id: 'agent-custom-archived-base',
      deletedAt: undefined
    })
    agentService.updateLocalRuntime('agent-custom-archived-base', { settings: { enabled: true } })
    const recovered = agentService.getAgent('agent-custom-archived-base')
    expect(recovered?.localRuntime).toMatchObject({
      runtimeId: 'agent-custom-archived-base',
      providerId: 'prov-custom-archived',
      enabled: true,
      executableOverride: '/usr/local/bin/old-acp'
    })

    // Legacy unarchived and archived runtime owners saved before first enable (binding.enabled = 0)
    // transfer disablement to local_runtime.enabled while keeping their own binding enabled,
    // so enabling the migrated runtime makes the original agent immediately runnable without creating a replacement.
    expect(agentProviderService.getBinding('agent-custom-disabled-base')?.enabled).toBe(false)
    agentService.updateLocalRuntime('agent-custom-disabled-base', { settings: { enabled: true } })
    expect(agentProviderService.getBinding('agent-custom-disabled-base')).toMatchObject({
      runtimeId: 'agent-custom-disabled-base',
      providerId: 'prov-custom-disabled-active',
      enabled: true,
      executableOverride: '/usr/local/bin/disabled-acp'
    })
    expect(agentProviderService.listBoundAgentIds('agent-custom-disabled-base')).toEqual(['agent-custom-disabled-base'])

    expect(agentProviderService.getBinding('agent-custom-disabled-archived-base')?.enabled).toBe(false)
    expect(agentService.restoreAgent('agent-custom-disabled-archived-base')).toMatchObject({
      id: 'agent-custom-disabled-archived-base',
      deletedAt: undefined
    })
    agentService.updateLocalRuntime('agent-custom-disabled-archived-base', { settings: { enabled: true } })
    expect(agentProviderService.getBinding('agent-custom-disabled-archived-base')).toMatchObject({
      runtimeId: 'agent-custom-disabled-archived-base',
      providerId: 'prov-custom-disabled-archived',
      enabled: true,
      executableOverride: '/usr/local/bin/disabled-archived-acp'
    })
    expect(agentProviderService.listBoundAgentIds('agent-custom-disabled-archived-base')).toEqual([
      'agent-custom-disabled-archived-base'
    ])

    // Genuine custom-profile binding preferences (local_profile = true, enabled = 0) are preserved.
    expect(agentProviderService.getBinding('agent-agy-custom-disabled')?.enabled).toBe(false)
  })
})
