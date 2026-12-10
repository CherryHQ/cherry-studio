import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import type { ClaudeCodeReplayState } from '@data/db/schemas/agentSessionClaudeCodeReplay'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

describe('Claude Code replay migrate-forward', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0053_agent_session_claude_code_replay' })

  it('moves each Session replay map into rows and strips it from every context projection', () => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'Work', path: '/test', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values(
        ['replayed', 'plain'].map((id, index) => ({ id, workspaceId: 'workspace', name: id, orderKey: `a${index}` }))
      )
      .run()

    const routed: ClaudeCodeReplayState = {
      modelAddress: 'wire:model',
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      metadata: { cherry: { replayRouteId: 'route-a' } }
    }
    const root = { version: 3, sources: { native: { messageId: 'message', offset: 0, count: 1 } }, removed: [] }
    const insertContext = dbh.sqlite.prepare(`INSERT INTO agent_session_context
      (id, session_id, parent_context_id, runtime_kind, status, handoff_status, projection_state, created_at, updated_at)
      VALUES (?, ?, ?, 'claude-code', 'pending', 'none', ?, ?, ?)`)
    const seedContext = (id: string, sessionId: string, createdAt: number, projection: unknown, parentId?: string) =>
      insertContext.run(
        id,
        sessionId,
        parentId ?? null,
        projection === null ? null : JSON.stringify(projection),
        createdAt,
        createdAt
      )
    seedContext('first-without-replay', 'replayed', 100, { referenceHistory: true })
    seedContext('oldest-with-replay', 'replayed', 200, {
      root,
      claudeCodeReplay: { bound: routed, unbound: null, disputed: 'ambiguous' }
    })
    seedContext('newer-with-replay', 'replayed', 300, { claudeCodeReplay: { bound: 'ambiguous', stray: null } })
    seedContext('child-with-replay', 'replayed', 150, { claudeCodeReplay: { child: null } }, 'oldest-with-replay')
    seedContext('no-projection', 'plain', 100, null)

    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))

    expect(
      dbh.sqlite.prepare('SELECT session_id, key FROM agent_session_claude_code_replay ORDER BY key').all()
    ).toEqual([
      { session_id: 'replayed', key: 'bound' },
      { session_id: 'replayed', key: 'disputed' },
      { session_id: 'replayed', key: 'unbound' }
    ])
    expect(contexts.readClaudeCodeReplay('replayed', ['bound', 'unbound', 'disputed', 'stray', 'child'])).toEqual(
      new Map<string, unknown>([
        ['bound', routed],
        ['unbound', null],
        ['disputed', 'ambiguous']
      ])
    )
    expect(
      Object.fromEntries(
        dbh.sqlite
          .prepare<[], { id: string; projection_state: string | null }>(
            'SELECT id, projection_state FROM agent_session_context'
          )
          .all()
          .map((row) => [row.id, row.projection_state === null ? null : JSON.parse(row.projection_state)])
      )
    ).toEqual({
      'first-without-replay': { referenceHistory: true },
      'oldest-with-replay': { root },
      'newer-with-replay': {},
      'child-with-replay': {},
      'no-projection': null
    })
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])

    contexts.saveClaudeCodeReplay('replayed', [
      ['bound', { ...routed, metadata: { cherry: { replayRouteId: 'route-b' } } }],
      ['unbound', null]
    ])
    expect(contexts.readClaudeCodeReplay('replayed', ['bound', 'unbound'])).toEqual(
      new Map<string, unknown>([
        ['bound', 'ambiguous'],
        ['unbound', null]
      ])
    )
  })
})
