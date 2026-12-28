import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { agentTable, type InsertAgentRow } from '@data/db/schemas/agent'
import { appStateTable } from '@data/db/schemas/appState'
import { seeders } from '@data/db/seeding/seederRegistry'
import { CherryAiDefaultModelSeeder } from '@data/db/seeding/seeders/cherryaiDefaultModelSeeder'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { CHERRYAI_DEFAULT_UNIQUE_MODEL_ID } from '@shared/data/presets/cherryai'

describe('CherryDoctorRuntimeUpgradeSeeder', () => {
  const dbh = setupTestDatabase()
  const upgradeSeeders = seeders.filter(({ name }) => name === 'cherryDoctorRuntimeUpgrade')

  function insertAgent(overrides: Partial<InsertAgentRow> = {}) {
    return dbh.db
      .insert(agentTable)
      .values({
        name: 'System Doctor',
        instructions: '',
        type: 'claude-code',
        configuration: { builtin_role: 'doctor', permission_mode: 'bypassPermissions' },
        orderKey: 'a0',
        ...overrides
      })
      .returning()
      .get()
  }

  it('upgrades the existing Doctor on startup while preserving its model and configuration', () => {
    new CherryAiDefaultModelSeeder().run(dbh.db)
    dbh.db
      .insert(appStateTable)
      .values({ key: 'seedRunner:bootstrapCompleted', value: { completedAt: 1 } })
      .run()
    const doctor = insertAgent({
      model: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
      disabledTools: ['Bash', 'mcp__cherry-tools__web_fetch']
    })
    const assistant = insertAgent({ configuration: { builtin_role: 'assistant' } })
    const deleted = insertAgent({ deletedAt: 1 })

    new SeedRunner(dbh.db).runAll(upgradeSeeders)

    const upgraded = dbh.db.select().from(agentTable).where(eq(agentTable.id, doctor.id)).get()
    expect(upgraded).toEqual({
      ...doctor,
      type: 'pi-durable',
      updatedAt: expect.any(Number),
      disabledTools: expect.arrayContaining([
        'Bash',
        'mcp__cherry-tools__web_fetch',
        'bash',
        'powershell',
        'read',
        'edit',
        'write',
        'codemode'
      ])
    })
    expect(dbh.db.select().from(agentTable).all()).toEqual(expect.arrayContaining([assistant, deleted]))
    for (const seeder of upgradeSeeders) seeder.run(dbh.db)
    expect(dbh.db.select().from(agentTable).all()).toEqual(expect.arrayContaining([upgraded, assistant, deleted]))
    expect(dbh.db.select().from(agentTable).all()).toHaveLength(3)
  })

  it('leaves a profile without a Doctor empty', () => {
    new SeedRunner(dbh.db).runAll(upgradeSeeders)
    expect(dbh.db.select().from(agentTable).all()).toEqual([])
  })
})
