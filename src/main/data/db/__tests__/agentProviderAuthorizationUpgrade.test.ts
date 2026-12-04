import { dirname, join } from 'node:path'

import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import { safeStorage } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'

import { application } from '@application'
import { applyMigrations } from '@data/db/applyMigrations'
import { agentTable } from '@data/db/schemas/agent'
import {
  agentProviderAuthorizationTable,
  agentProviderBindingTable,
  agentProviderTable
} from '@data/db/schemas/agentProvider'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { sweepAgentOrphans } from '@main/ai/agents/agentOrphanSweep'
import { resolveLocalLaunch } from '@main/ai/agentSession/localContext'
import { LocalRuntimeDriver } from '@main/ai/runtime/LocalRuntimeDriver'
import { protectLocalAgentEnvironment } from '@main/services/localAgentCredentials'

const dbh = setupTestDatabase({ beforeMigration: '0048_orange_the_initiative' })
afterEach(() => vi.restoreAllMocks())

it('upgrades shared and historical connections and preserves history through authorization changes and reclamation', async () => {
  const { db, sqlite } = dbh
  vi.spyOn(application, 'getPath').mockImplementation((key) => join(dirname(sqlite.name), key))
  vi.spyOn(safeStorage, 'isEncryptionAvailable').mockReturnValue(true)
  vi.spyOn(safeStorage, 'getSelectedStorageBackend').mockReturnValue('gnome_libsecret')
  vi.spyOn(safeStorage, 'encryptString').mockImplementation((value) => Buffer.from(value).reverse())
  vi.spyOn(safeStorage, 'decryptString').mockImplementation((value) => Buffer.from(value).reverse().toString())

  const insertProvider = sqlite.prepare(
    "INSERT INTO agent_provider (id, preset_id, account, encrypted_env, created_at, updated_at) VALUES (?, 'codex', ?, ?, 1, 1)"
  )
  const account = { methodId: 'api-key', accountId: 'fixture-account' }
  const sharedEnvelope = protectLocalAgentEnvironment({ env: { OPENAI_API_KEY: 'original-token' } }).encryptedEnv
  const historicalEnvelope = protectLocalAgentEnvironment({ env: { OPENAI_API_KEY: 'historical-token' } }).encryptedEnv
  insertProvider.run('shared', JSON.stringify(account), sharedEnvelope)
  insertProvider.run('historical', null, historicalEnvelope)
  insertProvider.run('cli-only', null, null)
  db.insert(agentTable)
    .values(
      ['first', 'second', 'third'].map((id, i) => ({
        id,
        type: 'local' as const,
        name: id,
        instructions: '',
        orderKey: `a${i}`
      }))
    )
    .run()
  db.insert(agentProviderBindingTable)
    .values(
      [
        ['first', 'shared'],
        ['second', 'shared'],
        ['third', 'cli-only']
      ].map(([agentId, providerId]) => ({
        agentId,
        providerId,
        enabled: true,
        model: { kind: 'native-default' as const }
      }))
    )
    .run()
  db.insert(agentWorkspaceTable).values({ id: 'workspace', path: '/fixture', name: 'Fixture', orderKey: 'a0' }).run()
  for (const id of ['shared', 'historical']) {
    db.insert(agentSessionTable)
      .values({ id, name: id, agentId: 'first', workspaceId: 'workspace', orderKey: id === 'shared' ? 'a0' : 'a1' })
      .run()
    db.insert(agentSessionContextTable)
      .values({
        id: `context-${id}`,
        sessionId: id,
        runtimeKind: 'local',
        localProviderId: id,
        nativeThreadId: `native-${id}`,
        status: 'active'
      })
      .run()
    insertAgentSessionMessages(db, {
      id: `message-${id}`,
      sessionId: id,
      contextId: `context-${id}`,
      role: 'assistant',
      status: 'success',
      data: { parts: [{ type: 'text', text: `Retained history for ${id}` }] }
    })
  }

  const expectRetainedHistory = () => {
    expect(db.select().from(agentSessionContextTable).all()).toEqual(
      expect.arrayContaining(
        ['shared', 'historical'].map((id) =>
          expect.objectContaining({
            id: `context-${id}`,
            sessionId: id,
            localProviderId: id,
            nativeThreadId: `native-${id}`,
            status: 'active'
          })
        )
      )
    )
    for (const id of ['shared', 'historical']) {
      expect(agentSessionMessageService.getSessionMessage(id, `message-${id}`)).toMatchObject({
        id: `message-${id}`,
        data: { parts: [{ type: 'text', text: `Retained history for ${id}` }] }
      })
    }
  }

  for (let run = 0; run < 2; run++) {
    applyMigrations(db, resolveMigrationsPath())

    expect(
      db
        .select({ id: agentProviderTable.id })
        .from(agentProviderTable)
        .all()
        .map(({ id }) => id)
        .sort()
    ).toEqual(['cli-only', 'historical', 'shared'])
    for (const id of ['first', 'second']) {
      expect(agentProviderService.getBinding(id)).toMatchObject({ providerId: 'shared', encryptedEnv: sharedEnvelope })
    }
    expect(agentProviderService.getProviderConfiguration('historical')?.encryptedEnv).toBeNull()
    expect(agentProviderService.getBinding('third')?.encryptedEnv).toBeUndefined()
    expectRetainedHistory()
    expect(
      sqlite.prepare("SELECT name FROM pragma_table_info('agent_provider') WHERE name = 'encrypted_env'").get()
    ).toBeUndefined()
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
    expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  }

  expect(resolveLocalLaunch('shared', 'first')?.config.env.OPENAI_API_KEY).toBe('original-token')
  const { encryptedEnv } = protectLocalAgentEnvironment({ env: { OPENAI_API_KEY: 'rotated-token' }, account }, 'first')
  agentService.updateAgent('first', {}, { encryptedLocalEnv: encryptedEnv, localAccount: account })
  for (const id of ['first', 'second']) {
    expect(resolveLocalLaunch('', id)?.config).toMatchObject({
      providerId: 'shared',
      account,
      env: { OPENAI_API_KEY: 'rotated-token' }
    })
  }

  agentService.updateAgent('second', { localRuntime: { providerId: 'cli-only' } })
  expect(agentProviderService.getBinding('second')?.providerId).toBe('cli-only')
  expect(resolveLocalLaunch('shared', 'first')?.config.env.OPENAI_API_KEY).toBe('rotated-token')

  agentService.updateAgent('second', { localRuntime: { providerId: 'shared' } })
  expect(agentProviderService.getBinding('second')?.providerId).toBe('shared')
  agentService.deleteAgent('second')
  expect(agentService.deleteAgent('second', { permanent: true }).deleted).toBe(true)
  await sweepAgentOrphans()
  expect(resolveLocalLaunch('shared', 'first')?.config.env.OPENAI_API_KEY).toBe('rotated-token')

  expect(agentProviderService.clearAuthorization('shared')).toEqual({ cleared: true, agentIds: ['first'] })
  const cleared = resolveLocalLaunch('shared', 'first')!
  expect(cleared.target.providerId).toBe('shared')
  expect(cleared.config.env).not.toHaveProperty('OPENAI_API_KEY')
  await expect(
    new LocalRuntimeDriver().connect({ sessionId: 'shared', agentId: 'first', modelId: 'runtime:first' })
  ).rejects.toMatchObject({ name: 'AuthenticationError', code: 'authentication-required' })
  expectRetainedHistory()

  agentService.deleteAgent('first')
  expect(agentService.deleteAgent('first', { permanent: true }).deleted).toBe(true)
  expectRetainedHistory()
  agentSessionService.delete('shared')
  await sweepAgentOrphans()
  expect(agentProviderService.getProviderConfiguration('shared')?.encryptedEnv).toBeNull()

  agentSessionService.delete('shared', { permanent: true })
  expect(agentProviderService.getProviderConfiguration('shared')).toBeDefined()
  await sweepAgentOrphans()
  expect(agentProviderService.getProviderConfiguration('shared')).toBeUndefined()
  expect(db.select().from(agentProviderAuthorizationTable).all()).toEqual([
    { providerId: 'historical', encryptedEnv: null }
  ])
})
