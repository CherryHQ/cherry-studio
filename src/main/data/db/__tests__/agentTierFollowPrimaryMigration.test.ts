import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import { describe, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { generateOrderKeyBetween } from '@data/services/utils/orderKey'

/**
 * Regression guard for the historical tier-default normalization (migration 0066).
 *
 * Agents created before tiers were editable received `plan_model`/`small_model` copied
 * from the primary model. Now that a non-empty tier is an explicit pin surviving primary
 * changes, those copies would keep resolving Sonnet/Haiku to the old primary. The migration
 * clears only tiers still equal to the primary — current resolution is unchanged (empty
 * follows the primary) — and leaves deliberate overrides untouched.
 */
function readBackfillStatements(): string[] {
  const dir = resolveMigrationsPath()
  const file = readdirSync(dir).find((name) => /^0066_.*\.sql$/.test(name))
  if (!file) throw new Error('0066 tier normalization migration not found')
  return readFileSync(join(dir, file), 'utf-8')
    .split('--> statement-breakpoint')
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0)
}

describe('agent tier follow-primary normalization (migration 0066)', () => {
  const dbh = setupTestDatabase()

  const PRIMARY = 'provider-a::model-a'
  const OTHER = 'provider-b::model-b'

  function seedAgent(id: string, planModel: string | null, smallModel: string | null) {
    dbh.db
      .insert(agentTable)
      .values({
        id,
        type: 'claude-code',
        name: id,
        instructions: '',
        orderKey: `k-${id}`,
        model: PRIMARY,
        planModel,
        smallModel
      })
      .run()
  }

  function tiersOf(id: string): { planModel: string | null; smallModel: string | null } {
    return dbh.sqlite
      .prepare('SELECT plan_model AS planModel, small_model AS smallModel FROM agent WHERE id = ?')
      .get(id) as {
      planModel: string | null
      smallModel: string | null
    }
  }

  it('clears tiers copied from the primary and preserves deliberate overrides', () => {
    for (const providerId of ['provider-a', 'provider-b']) {
      dbh.db
        .insert(userProviderTable)
        .values({ providerId, name: providerId, orderKey: generateOrderKeyBetween(null, null) })
        .onConflictDoNothing()
        .run()
    }
    dbh.db
      .insert(userModelTable)
      .values([
        {
          id: PRIMARY,
          providerId: 'provider-a',
          modelId: 'model-a',
          name: 'model-a',
          capabilities: [],
          supportsStreaming: true,
          orderKey: generateOrderKeyBetween(null, null)
        },
        {
          id: OTHER,
          providerId: 'provider-b',
          modelId: 'model-b',
          name: 'model-b',
          capabilities: [],
          supportsStreaming: true,
          orderKey: generateOrderKeyBetween(null, null)
        }
      ])
      .onConflictDoNothing()
      .run()

    seedAgent('agent-copied', PRIMARY, PRIMARY)
    seedAgent('agent-mixed', PRIMARY, OTHER)
    seedAgent('agent-override', OTHER, null)

    // Pre-condition: the copied defaults are stored as explicit-looking pins.
    expect(tiersOf('agent-copied')).toEqual({ planModel: PRIMARY, smallModel: PRIMARY })

    for (const statement of readBackfillStatements()) dbh.sqlite.exec(statement)

    expect(tiersOf('agent-copied')).toEqual({ planModel: null, smallModel: null })
    expect(tiersOf('agent-mixed')).toEqual({ planModel: null, smallModel: OTHER })
    expect(tiersOf('agent-override')).toEqual({ planModel: OTHER, smallModel: null })
  })
})
