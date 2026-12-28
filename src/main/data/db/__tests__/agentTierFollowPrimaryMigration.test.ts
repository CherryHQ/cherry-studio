import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import { describe, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { generateOrderKeyBetween } from '@data/services/utils/orderKey'

/**
 * Regression guard for the historical tier-default normalization (`agent_tier_follow_primary` migration).
 *
 * Agents created before tiers were editable received `plan_model`/`small_model` copied
 * from the primary model. Now that a non-empty tier is an explicit pin surviving primary
 * changes, those copies would keep resolving Sonnet/Haiku to the old primary. The migration
 * clears only tiers still equal to the primary — current resolution is unchanged (empty
 * follows the primary) — and leaves deliberate overrides untouched. Agents with a session
 * overriding the primary model are exempt: that session resolves a non-empty tier to the
 * agent default, so clearing would silently move its aliases to the session model.
 */
function readBackfillStatements(): string[] {
  const dir = resolveMigrationsPath()
  // Resolve through the production journal (databaseUpgrade reads it to decide
  // what runs), not by filename scan: a deregistered migration must fail here
  // just as it would never run in production. Rebases can renumber the
  // migration, so match the journal tag by slug and read its numbered file.
  const journal = JSON.parse(readFileSync(join(dir, 'meta', '_journal.json'), 'utf-8')) as {
    entries: { idx: number; tag: string }[]
  }
  const entry = journal.entries.find((candidate) => candidate.tag.endsWith('_agent_tier_follow_primary'))
  if (!entry) throw new Error('agent tier normalization migration is not registered in the journal')
  expect(entry.tag).toMatch(new RegExp(`^${String(entry.idx).padStart(4, '0')}_agent_tier_follow_primary$`))
  return readFileSync(join(dir, `${entry.tag}.sql`), 'utf-8')
    .split('--> statement-breakpoint')
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0)
}

describe('agent tier follow-primary normalization', () => {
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
    seedAgent('agent-session-override', PRIMARY, PRIMARY)
    seedAgent('agent-session-same-model', PRIMARY, PRIMARY)
    seedAgent('agent-session-follows', PRIMARY, PRIMARY)

    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-1', name: 'ws-1', path: '/tmp/ws-tier-migration', type: 'user', orderKey: 'w0' })
      .run()
    // A session on its own model resolves non-empty tiers to the agent default (PRIMARY);
    // clearing them would repoint its aliases at OTHER. Sessions following the agent
    // default (null or the same model) resolve an empty tier to the same PRIMARY.
    dbh.db
      .insert(agentSessionTable)
      .values([
        {
          id: 'session-override',
          agentId: 'agent-session-override',
          workspaceId: 'ws-1',
          name: 'session-override',
          orderKey: 's0',
          model: OTHER
        },
        {
          id: 'session-same-model',
          agentId: 'agent-session-same-model',
          workspaceId: 'ws-1',
          name: 'session-same-model',
          orderKey: 's1',
          model: PRIMARY
        },
        {
          id: 'session-follows',
          agentId: 'agent-session-follows',
          workspaceId: 'ws-1',
          name: 'session-follows',
          orderKey: 's2',
          model: null
        }
      ])
      .run()

    // Pre-condition: the copied defaults are stored as explicit-looking pins.
    expect(tiersOf('agent-copied')).toEqual({ planModel: PRIMARY, smallModel: PRIMARY })

    for (const statement of readBackfillStatements()) dbh.sqlite.exec(statement)

    expect(tiersOf('agent-copied')).toEqual({ planModel: null, smallModel: null })
    expect(tiersOf('agent-mixed')).toEqual({ planModel: null, smallModel: OTHER })
    expect(tiersOf('agent-override')).toEqual({ planModel: OTHER, smallModel: null })
    expect(tiersOf('agent-session-override')).toEqual({ planModel: PRIMARY, smallModel: PRIMARY })
    expect(tiersOf('agent-session-same-model')).toEqual({ planModel: null, smallModel: null })
    expect(tiersOf('agent-session-follows')).toEqual({ planModel: null, smallModel: null })
  })
})
