import { describe, expect, it } from 'vitest'

import type { Group } from '@shared/data/types/group'

import { projectAssistantGroupTree } from '../assistantGroupTree'

const stamp = '2026-12-16T00:00:00.000Z'
function folder(id: string, name: string, orderKey: string, parentId: string | null = null): Group {
  return { id, entityType: 'assistant', name, orderKey, parentId, createdAt: stamp, updatedAt: stamp }
}

describe('assistant group tree projection', () => {
  it('puts every folder immediately below its own ancestors and orders siblings only', () => {
    const rows = projectAssistantGroupTree([
      folder('leaf', 'Leaf', 'a9', 'child'),
      folder('second', 'Second', 'a1'),
      folder('child', 'Child', 'a3', 'first'),
      folder('first', 'First', 'a0')
    ])
    expect(rows.map(({ path }) => path)).toEqual(['First', 'First / Child', 'First / Child / Leaf', 'Second'])
    expect(rows[2].ancestorIds).toEqual(['first', 'child'])
  })

  it('keeps identical promoted paths distinct and retains their labels when siblings are reordered', () => {
    const first = folder('abcdef01', 'Planning', 'a1', 'work')
    const second = folder('abcdef02', 'Planning', 'a2', 'work')
    const work = folder('work', 'Work', 'a0')
    const labels = (a: Group, b: Group) =>
      Object.fromEntries(projectAssistantGroupTree([work, a, b]).map(({ group, path }) => [group.id, path]))
    const original = labels(first, second)
    expect(original[first.id]).not.toEqual(original[second.id])
    expect(original[first.id]).toMatch(/^Work \/ Planning \(abcdef01\)$/)
    expect(labels({ ...first, orderKey: 'a3' }, second)).toEqual(original)
  })

  it('keeps orphaned and cyclic folder rows reachable once', () => {
    const rows = projectAssistantGroupTree([
      folder('a', 'A', 'a0', 'b'),
      folder('b', 'B', 'a1', 'a'),
      folder('orphan', 'Orphan', 'a2', 'missing')
    ])
    expect(rows.map(({ group }) => group.id)).toEqual(['orphan', 'a', 'b'])
  })
})
