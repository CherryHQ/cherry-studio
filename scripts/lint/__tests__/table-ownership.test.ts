import { describe, expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

const ownRule = (d: { ruleId: string }) => d.ruleId === 'table-ownership/owner-only-write'

describe('table-ownership/owner-only-write', () => {
  it('allows direct and order-key writes inside the owning data service', () => {
    const { diagnostics } = lintSources({
      'src/main/data/services/AgentWorkspaceService.ts': `import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { applyMoves, insertWithOrderKey } from '@data/services/utils/orderKey'

export function mutate(tx: any) {
  tx.insert(agentWorkspaceTable).values({}).run()
  tx.update(agentWorkspaceTable).set({}).run()
  tx.delete(agentWorkspaceTable).run()
  insertWithOrderKey(tx, agentWorkspaceTable, {}, {})
  applyMoves(tx, agentWorkspaceTable, [], {})
}`,
      'src/main/data/services/JobScheduleService.ts': `import { jobScheduleTable } from '@data/db/schemas/job'

export function mutate(tx: any) {
  tx.insert(jobScheduleTable).values({}).run()
  tx.update(jobScheduleTable).set({}).run()
  tx.delete(jobScheduleTable).run()
}`
    })

    expect(diagnostics.filter(ownRule)).toEqual([])
  })

  it('rejects direct, aliased, namespace, and order-key writes outside the owning service', () => {
    const { diagnostics } = lintSources({
      'src/main/remoteAccess/rogueWriter.ts': `import { agentWorkspaceTable as wsTable } from '@data/db/schemas/agentWorkspace'
import * as sessionSchema from '@data/db/schemas/agentSession'
import { pinTable } from '../data/db/schemas/pin'
import { applyMoves as reorderRows, insertWithOrderKey } from '@data/services/utils/orderKey'

export function bad(tx: any) {
  tx.insert(wsTable).values({}).run()
  tx.update(sessionSchema.agentSessionTable).set({}).run()
  tx.delete(pinTable).run()
  insertWithOrderKey(tx, wsTable, {}, {})
  reorderRows(tx, wsTable, [], {})
}`
    })

    const hits = diagnostics.filter(ownRule)
    expect(hits).toHaveLength(5)
    expect(hits.every((d) => d.severity === 'error')).toBe(true)
    expect(hits.map((d) => d.message)).toEqual([
      expect.stringContaining('agentWorkspaceTable'),
      expect.stringContaining('agentSessionTable'),
      expect.stringContaining('pinTable'),
      expect.stringContaining('insertWithOrderKey()'),
      expect.stringContaining('applyMoves()')
    ])
  })

  it('allows read-only queries and non-protected table writes in non-owner files', () => {
    const { diagnostics } = lintSources({
      'src/main/remoteAccess/reader.ts': `import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionTable as sessions } from '@data/db/schemas/agentSession'
import { artifactTable } from '@data/db/schemas/artifact'

export function readAndWriteOther(db: any) {
  db.select().from(agentWorkspaceTable).innerJoin(sessions, null).all()
  db.insert(artifactTable).values({}).run()
}`
    })

    expect(diagnostics.filter(ownRule)).toEqual([])
  })

  it('exempts seeding, restore, and test files', () => {
    const source = `import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
export function seed(tx: any) {
  tx.insert(agentWorkspaceTable).values({}).run()
}`
    const { diagnostics } = lintSources({
      'src/main/data/db/seeding/seedWorkspaces.ts': source,
      'src/main/data/db/restore/restoreWorkspaces.ts': source,
      'src/main/remoteAccess/__tests__/helper.ts': source,
      'src/main/remoteAccess/helper.test.ts': source
    })

    expect(diagnostics.filter(ownRule)).toEqual([])
  })

  it('allows only the exact audited baseline count per file and rejects any new write', () => {
    const { diagnostics } = lintSources({
      // GroupService.ts has exactly 1 audited baseline entry for agentSessionTable.
      'src/main/data/services/GroupService.ts': `import { agentSessionTable } from '@data/db/schemas/agentSession'

export function legacyAndNew(tx: any) {
  tx.update(agentSessionTable).set({ groupId: null }).run()
  tx.delete(agentSessionTable).run()
}`
    })

    const hits = diagnostics.filter(ownRule)
    expect(hits).toHaveLength(1)
    expect(hits[0].message).toContain('.delete()')
    expect(hits[0].message).toContain('AgentSessionService.ts')
  })
})
