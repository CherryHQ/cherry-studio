import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { v4 as uuidv4 } from 'uuid'
import { describe, expect, it } from 'vitest'

import { agentTable, type InsertAgentRow } from '@data/db/schemas/agent'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { seeders } from '@data/db/seeding/seederRegistry'
import { CherryAgentRuntimeUpgradeSeeder } from '@data/db/seeding/seeders/CherryAgentRuntimeUpgradeSeeder'
import { CherryAiDefaultModelSeeder } from '@data/db/seeding/seeders/cherryaiDefaultModelSeeder'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { agentSessionService } from '@data/services/AgentSessionService'
import { BUILTIN_AGENT_ROLE, CHERRY_SUPPORT_AGENT_ID } from '@shared/ai/builtinAgent'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { CHERRYAI_DEFAULT_UNIQUE_MODEL_ID } from '@shared/data/presets/cherryai'
import { CLAUDE_CODE_PROVIDER_ID } from '@shared/data/presets/claudeCode'
import { createUniqueModelId, parseUniqueModelId } from '@shared/data/types/model'

const ANTHROPIC_MODEL_ID = createUniqueModelId('anthropic', 'claude-sonnet-4-5')
const SUBSCRIPTION_MODEL_ID = createUniqueModelId(CLAUDE_CODE_PROVIDER_ID, 'claude-sonnet-4-5')
const ANTHROPIC_HAIKU_MODEL_ID = createUniqueModelId('anthropic', 'claude-haiku-4-5')

describe('CherryAgentRuntimeUpgradeSeeder', () => {
  const dbh = setupTestDatabase()

  function insertAgent(overrides: Partial<InsertAgentRow> = {}) {
    return dbh.db
      .insert(agentTable)
      .values({
        name: 'Cherry Assistant',
        instructions: '',
        type: 'claude-code',
        configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT, permission_mode: 'acceptEdits' },
        orderKey: 'a0',
        updatedAt: 1,
        ...overrides
      })
      .returning()
      .get()
  }

  function insertModels() {
    dbh.db
      .insert(userProviderTable)
      .values([
        { providerId: 'anthropic', presetProviderId: 'anthropic', name: 'Anthropic', orderKey: 'a0' },
        {
          providerId: CLAUDE_CODE_PROVIDER_ID,
          presetProviderId: CLAUDE_CODE_PROVIDER_ID,
          name: 'Claude Code',
          orderKey: 'a1'
        }
      ])
      .run()
    dbh.db
      .insert(userModelTable)
      .values(
        [ANTHROPIC_MODEL_ID, SUBSCRIPTION_MODEL_ID, ANTHROPIC_HAIKU_MODEL_ID].map((id, index) => ({
          id,
          providerId: parseUniqueModelId(id).providerId,
          modelId: parseUniqueModelId(id).modelId,
          name: parseUniqueModelId(id).modelId,
          capabilities: [],
          supportsStreaming: true,
          orderKey: `a${index}`
        }))
      )
      .run()
  }

  function typeOf(id: string) {
    return dbh.db.select({ type: agentTable.type }).from(agentTable).where(eq(agentTable.id, id)).get()?.type
  }

  function run() {
    new CherryAgentRuntimeUpgradeSeeder().run(dbh.db)
  }

  it('moves unmodified Cherry Assistant and Cherry Support to Pi Durable and keeps their settings', () => {
    insertModels()
    const assistant = insertAgent({ model: ANTHROPIC_MODEL_ID, instructions: 'Custom prompt' })
    const support = insertAgent({
      id: CHERRY_SUPPORT_AGENT_ID,
      name: 'Cherry Support',
      configuration: { builtin_role: BUILTIN_AGENT_ROLE.SUPPORT, permission_mode: 'bypassPermissions' },
      disabledTools: ['mcp__cherry-tools__web_fetch'],
      orderKey: 'a1'
    })

    run()

    const rows = dbh.db.select().from(agentTable).all()
    expect(rows).toEqual(
      expect.arrayContaining([
        { ...assistant, type: 'pi-durable', updatedAt: expect.any(Number) },
        { ...support, type: 'pi-durable', updatedAt: expect.any(Number) }
      ])
    )
    expect(rows.every((row) => row.updatedAt > 1)).toBe(true)
  })

  it.each([
    ['no environment variables', {}],
    ['an invalid tool search setting', { enable_tool_search: 'sometimes' }],
    ['only keys that Claude Code blocks', { ANTHROPIC_API_KEY: 'sk-x', node_options: '--inspect' }]
  ])('moves an Agent whose environment override has %s', (_case, envVars) => {
    const assistant = insertAgent({
      configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT, permission_mode: 'acceptEdits', env_vars: envVars }
    })

    run()

    expect(typeOf(assistant.id)).toBe('pi-durable')
  })

  it('moves an Agent whose plan and small models are its primary model', () => {
    insertModels()
    const assistant = insertAgent({
      model: ANTHROPIC_MODEL_ID,
      planModel: ANTHROPIC_MODEL_ID,
      smallModel: ANTHROPIC_MODEL_ID
    })

    run()

    expect(typeOf(assistant.id)).toBe('pi-durable')
  })

  it.each(['smallModel', 'planModel'] as const)('preserves a %s that differs from a Session model', (tier) => {
    insertModels()
    const assistant = insertAgent({ model: ANTHROPIC_MODEL_ID, [tier]: ANTHROPIC_MODEL_ID })
    dbh.db.transaction((tx) =>
      agentSessionService.createTx(tx, uuidv4(), {
        agentId: assistant.id,
        model: ANTHROPIC_HAIKU_MODEL_ID,
        name: '',
        workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
      })
    )

    run()

    expect(typeOf(assistant.id)).toBe('claude-code')
  })

  it('also moves a soft-deleted Cherry Assistant so a restore does not bring Claude Code back', () => {
    const assistant = insertAgent({ deletedAt: 1 })

    run()

    expect(typeOf(assistant.id)).toBe('pi-durable')
  })

  it('moves an Agent whose model neither runtime can drive', () => {
    new CherryAiDefaultModelSeeder().run(dbh.db)
    const assistant = insertAgent({ model: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID })

    run()

    expect(typeOf(assistant.id)).toBe('pi-durable')
  })

  it.each([
    [
      'plan mode, which Pi Durable does not have',
      { configuration: { builtin_role: 'assistant', permission_mode: 'plan' } }
    ],
    ['a hand-disabled Claude built-in tool', { disabledTools: ['Bash', 'mcp__cherry-tools__web_fetch'] }],
    ['a Claude Code subscription model', { model: SUBSCRIPTION_MODEL_ID }],
    [
      'a per-Agent environment variable',
      { configuration: { builtin_role: 'assistant', permission_mode: 'acceptEdits', env_vars: { MY_TOKEN: 'x' } } }
    ],
    [
      'an empty per-Agent environment value, which Claude Code still sets',
      { configuration: { builtin_role: 'assistant', permission_mode: 'acceptEdits', env_vars: { MY_FLAG: '' } } }
    ],
    ...['', 'auto:5'].map((value): [string, Partial<InsertAgentRow>] => [
      `tool search "${value}"`,
      {
        configuration: {
          builtin_role: 'assistant',
          permission_mode: 'acceptEdits',
          env_vars: { ENABLE_TOOL_SEARCH: value }
        }
      }
    ]),
    ['a plan model', { model: ANTHROPIC_MODEL_ID, planModel: ANTHROPIC_HAIKU_MODEL_ID }],
    ['a small model', { model: ANTHROPIC_MODEL_ID, smallModel: ANTHROPIC_HAIKU_MODEL_ID }]
  ] satisfies [string, Partial<InsertAgentRow>][])('keeps an Agent with %s on Claude Code', (_case, overrides) => {
    insertModels()
    const assistant = insertAgent(overrides)

    run()

    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, assistant.id)).get()).toEqual(assistant)
  })

  it('keeps an Agent on Claude Code when one of its Sessions overrides the model with a subscription model', () => {
    insertModels()
    const assistant = insertAgent({ model: ANTHROPIC_MODEL_ID })
    dbh.db.transaction((tx) =>
      agentSessionService.createTx(tx, uuidv4(), {
        agentId: assistant.id,
        model: SUBSCRIPTION_MODEL_ID,
        name: '',
        workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
      })
    )

    run()

    expect(typeOf(assistant.id)).toBe('claude-code')
  })

  it('leaves user Agents, untrusted Support markers and the Doctor alone', () => {
    const userAgent = insertAgent({ name: 'Mine', configuration: { permission_mode: 'default' } })
    const fakeSupport = insertAgent({ configuration: { builtin_role: BUILTIN_AGENT_ROLE.SUPPORT }, orderKey: 'a1' })
    const doctor = insertAgent({ configuration: { builtin_role: BUILTIN_AGENT_ROLE.DOCTOR }, orderKey: 'a2' })

    run()

    expect(dbh.db.select().from(agentTable).all()).toEqual(expect.arrayContaining([userAgent, fakeSupport, doctor]))
  })

  it('is registered after Cherry Support claims its reserved identity', () => {
    const names = seeders.map(({ name }) => name)
    expect(names.indexOf('cherryAgentRuntimeUpgrade')).toBeGreaterThan(names.indexOf('cherrySupport'))

    const support = insertAgent({ id: CHERRY_SUPPORT_AGENT_ID, configuration: { builtin_role: 'support' } })
    new SeedRunner(dbh.db).runAll(seeders.filter(({ name }) => name === 'cherryAgentRuntimeUpgrade'))

    expect(typeOf(support.id)).toBe('pi-durable')
  })
})
