import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

const dbh = setupTestDatabase()

function explainPlan(sql: string, ...params: unknown[]): string {
  const rows = dbh.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>
  return rows.map((row) => row.detail).join('\n')
}

describe('Migration 0057 slow-query indexes', () => {
  it('creates all expected indexes and uses them in query plans', () => {
    const indexes = dbh.sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%'`)
      .all() as Array<{ name: string }>
    const indexNames = new Set(indexes.map((row) => row.name))

    for (const expectedIndex of [
      'agent_session_workspace_idx',
      'agent_session_agent_order_idx',
      'agent_session_ordinary_order_idx',
      'agent_session_deleted_at_id_idx',
      'agent_session_model_idx',
      'fe_deleted_created_id_idx',
      'agent_mcp_server_reverse_idx',
      'agent_knowledge_base_reverse_idx'
    ]) {
      expect(indexNames.has(expectedIndex)).toBe(true)
    }

    const wsPlan = explainPlan('SELECT id FROM agent_session WHERE workspace_id = ?', 'ws-1')
    expect(wsPlan).toMatch(/USING (?:COVERING )?INDEX agent_session_workspace_idx/)

    const agentOrderPlan = explainPlan(
      'SELECT id FROM agent_session WHERE agent_id = ? ORDER BY order_key ASC, id ASC LIMIT 51',
      'agent-1'
    )
    expect(agentOrderPlan).toMatch(/USING (?:COVERING )?INDEX agent_session_agent_order_idx/)
    expect(agentOrderPlan).not.toContain('TEMP B-TREE')

    const ordinaryPlan = explainPlan(
      `SELECT id FROM agent_session
       WHERE type = ? AND task_id IS NULL AND deleted_at IS NULL
       ORDER BY order_key ASC, id ASC LIMIT 51`,
      'conversation'
    )
    expect(ordinaryPlan).toMatch(/USING (?:COVERING )?INDEX agent_session_ordinary_order_idx/)
    expect(ordinaryPlan).not.toContain('TEMP B-TREE')

    const deletedPlan = explainPlan(
      'SELECT id FROM agent_session WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT 50',
      Date.now()
    )
    expect(deletedPlan).toMatch(/USING (?:COVERING )?INDEX agent_session_deleted_at_id_idx/)

    const modelPlan = explainPlan('SELECT id FROM agent_session WHERE model = ? AND model IS NOT NULL', 'model-1')
    expect(modelPlan).toMatch(/USING (?:COVERING )?INDEX agent_session_model_idx/)

    const fileEntryPlan = explainPlan(
      'SELECT * FROM file_entry WHERE deleted_at IS NULL ORDER BY created_at ASC, id ASC LIMIT 51'
    )
    expect(fileEntryPlan).toMatch(/USING (?:COVERING )?INDEX fe_deleted_created_id_idx/)
    expect(fileEntryPlan).not.toContain('TEMP B-TREE')

    const mcpReversePlan = explainPlan('SELECT agent_id FROM agent_mcp_server WHERE mcp_server_id = ?', 'mcp-1')
    expect(mcpReversePlan).toMatch(/USING (?:COVERING )?INDEX agent_mcp_server_reverse_idx/)

    const kbReversePlan = explainPlan('SELECT agent_id FROM agent_knowledge_base WHERE knowledge_base_id = ?', 'kb-1')
    expect(kbReversePlan).toMatch(/USING (?:COVERING )?INDEX agent_knowledge_base_reverse_idx/)

    const jobIdempotencyPlan = explainPlan(
      `SELECT id FROM job
       WHERE idempotency_key = ?
         AND idempotency_key IS NOT NULL
         AND status NOT IN ('completed','failed','cancelled')
         AND status IN (?, ?, ?)
       LIMIT 1`,
      'idem-1',
      'pending',
      'delayed',
      'running'
    )
    expect(jobIdempotencyPlan).toMatch(/USING (?:COVERING )?INDEX job_idempotency_key_partial_uq/)
    expect(jobIdempotencyPlan).not.toContain('job_status_idx')
  })
})
