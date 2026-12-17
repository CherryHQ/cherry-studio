import { describe, expect, it, vi } from 'vitest'

import type { TerminalBlockRead, TerminalBlockSummary } from '@shared/types/terminal'

import { GhosttySearchCapacityError, type GhosttyTerminalCore } from '../../ghostty/GhosttyTerminalCore'
import type { TerminalBlockIndex } from '../TerminalBlockIndex'
import { TerminalSearch } from '../TerminalSearch'

function createSummary(id: string, contentRevision = 1): TerminalBlockSummary {
  return {
    outputEmpty: false,
    id,
    contentRevision,
    command: 'echo hello',
    cwd: '/tmp',
    status: 'completed',
    timing: { kind: 'completed', durationMs: 10 },
    exitCode: 0,
    reliable: true,
    prompt: { x: 0, y: 0 },
    output: { x: 0, y: 1 },
    end: { x: 0, y: 3 }
  }
}

function createContentRead(
  id: string,
  contentRevision: number,
  options?: { partial?: ('history' | 'size' | 'metadata')[]; unmappedTail?: boolean }
): Extract<TerminalBlockRead, { kind: 'content' }> {
  const block = createSummary(id, contentRevision)
  const text = options?.unmappedTail ? 'hit alpha\nhit beta' : 'hit alpha\nplain line'
  const mapping = [
    { start: 0, end: 9, from: { x: 0, y: 1 }, to: { x: 8, y: 1 } },
    ...(options?.unmappedTail ? [] : [{ start: 10, end: 20, from: { x: 0, y: 2 }, to: { x: 9, y: 2 } }])
  ]
  return {
    kind: 'content',
    block,
    text,
    partial: options?.partial ?? [],
    mapping
  }
}

function createCoreStub(
  overrides: Partial<
    Pick<GhosttyTerminalCore, 'openSearch' | 'openSnapshotSearch' | 'advanceSearch' | 'navigateSearch' | 'closeSearch'>
  > = {}
) {
  const stub = {
    openSearch: vi.fn(),
    openSnapshotSearch: vi.fn(),
    advanceSearch: vi.fn(),
    navigateSearch: vi.fn(),
    closeSearch: vi.fn(),
    ...overrides
  }
  return {
    core: stub as unknown as GhosttyTerminalCore,
    spies: stub
  }
}

function createBlocksStub(
  summariesImpl: () => TerminalBlockSummary[],
  searchSnapshotImpl: (blockId: string) => TerminalBlockRead
) {
  const stub = {
    summaries: vi.fn(summariesImpl),
    searchSnapshot: vi.fn(searchSnapshotImpl)
  }
  return {
    blocks: stub as unknown as TerminalBlockIndex,
    spies: stub
  }
}

describe('TerminalSearch', () => {
  it('releases snapshot budget, clears stale block matches, and rejects navigation when a populated block becomes unavailable', () => {
    const { core, spies: coreSpies } = createCoreStub()
    let available = true
    const summary = createSummary('res:1', 1)
    const content = createContentRead('res:1', 1, { partial: ['size'], unmappedTail: true })
    const { blocks, spies: blockSpies } = createBlocksStub(
      () => (available ? [summary] : []),
      () => (available ? content : { kind: 'unavailable' })
    )

    const search = new TerminalSearch('view-1', 1, { kind: 'block', blockId: 'res:1' }, 'hit', core, blocks)
    const initial = search.step(1)
    expect(initial).toMatchObject({
      status: 'caught-up',
      count: 2,
      selected: {
        index: 0,
        range: { start: { x: 0, y: 1 }, end: { x: 8, y: 1 } }
      },
      highlightsLimited: true,
      partial: true
    })
    expect(initial.matches).toHaveLength(1)

    const selected = search.navigate(initial.resultRevision, 'next', 1)
    expect(selected?.selected).toEqual({
      index: 1,
      range: null
    })

    available = false
    const unavailable = search.step(2)
    expect(unavailable).toEqual({
      queryRevision: 1,
      resultRevision: selected!.resultRevision + 1,
      status: 'unavailable',
      count: 0,
      selected: null,
      matches: [],
      highlightsLimited: false,
      partial: false
    })
    expect(coreSpies.closeSearch).toHaveBeenCalledTimes(1)
    expect(coreSpies.closeSearch).toHaveBeenCalledWith('view-1')

    expect(search.navigate(unavailable.resultRevision, 'next', 2)).toBeNull()
    expect(search.projection).toEqual(unavailable)

    const callsAfterUnavailable = blockSpies.searchSnapshot.mock.calls.length
    expect(search.step(3)).toEqual(unavailable)
    expect(blockSpies.searchSnapshot).toHaveBeenCalledTimes(callsAfterUnavailable)
    expect(coreSpies.closeSearch).toHaveBeenCalledTimes(1)
  })

  it('releases snapshot budget and rejects navigation when a block is unavailable on the first step', () => {
    const { core, spies: coreSpies } = createCoreStub()
    const { blocks } = createBlocksStub(
      () => [],
      () => ({ kind: 'unavailable' })
    )

    const search = new TerminalSearch('view-1', 2, { kind: 'block', blockId: 'res:1' }, 'hit', core, blocks)
    const result = search.step(1)

    expect(result).toEqual({
      queryRevision: 2,
      resultRevision: 1,
      status: 'unavailable',
      count: 0,
      selected: null,
      matches: [],
      highlightsLimited: false,
      partial: false
    })
    expect(coreSpies.closeSearch).toHaveBeenCalledTimes(1)
    expect(coreSpies.closeSearch).toHaveBeenCalledWith('view-1')
    expect(search.navigate(result.resultRevision, 'next', 1)).toBeNull()
  })

  it('clears stale block matches and rejects navigation when snapshot reading throws capacity error', () => {
    const { core, spies: coreSpies } = createCoreStub()
    let revision = 1
    let shouldThrow = false
    const { blocks } = createBlocksStub(
      () => [createSummary('res:1', revision)],
      () => {
        if (shouldThrow) throw new GhosttySearchCapacityError()
        return createContentRead('res:1', revision, { partial: ['history'], unmappedTail: true })
      }
    )

    const search = new TerminalSearch('view-1', 3, { kind: 'block', blockId: 'res:1' }, 'hit', core, blocks)
    const found = search.step(1)
    expect(found.count).toBe(2)

    revision = 2
    shouldThrow = true
    const failed = search.step(2)
    expect(failed).toEqual({
      queryRevision: 3,
      resultRevision: found.resultRevision + 1,
      status: 'capacity',
      count: 0,
      selected: null,
      matches: [],
      highlightsLimited: false,
      partial: false
    })
    expect(coreSpies.closeSearch).toHaveBeenCalledTimes(1)
    expect(search.navigate(failed.resultRevision, 'next', 2)).toBeNull()
    expect(search.projection).toEqual(failed)
  })

  it('clears count, highlightsLimited, and partial and rejects navigation when native search fails during navigate', () => {
    const initialMatches = [{ start: { x: 0, y: 0 }, end: { x: 2, y: 0 } }]
    const { core, spies: coreSpies } = createCoreStub({
      advanceSearch: vi.fn(() => ({
        status: 'complete' as const,
        count: 3,
        selected: null,
        matches: initialMatches,
        highlightsLimited: true
      })),
      navigateSearch: vi
        .fn()
        .mockImplementationOnce(() => ({
          status: 'complete' as const,
          count: 3,
          selected: { index: 2, range: initialMatches[0] },
          matches: initialMatches,
          highlightsLimited: true
        }))
        .mockImplementation(() => {
          throw new GhosttySearchCapacityError()
        })
    })
    const { blocks } = createBlocksStub(
      () => [],
      () => ({ kind: 'unavailable' })
    )

    const search = new TerminalSearch('view-1', 4, { kind: 'terminal' }, 'hit', core, blocks)
    const found = search.step(1)
    expect(found).toMatchObject({
      status: 'caught-up',
      count: 3,
      selected: { index: 0, range: initialMatches[0] },
      highlightsLimited: true
    })

    const failed = search.navigate(found.resultRevision, 'next', 1)
    expect(failed).toEqual({
      queryRevision: 4,
      resultRevision: found.resultRevision + 1,
      status: 'capacity',
      count: 0,
      selected: null,
      matches: [],
      highlightsLimited: false,
      partial: false
    })
    expect(coreSpies.closeSearch).toHaveBeenCalledTimes(1)
    expect(search.navigate(failed!.resultRevision, 'next', 1)).toBeNull()
  })

  it('returns null from navigate when construction fails with capacity error', () => {
    const { core } = createCoreStub({
      openSearch: vi.fn(() => {
        throw new GhosttySearchCapacityError()
      })
    })
    const { blocks } = createBlocksStub(
      () => [],
      () => ({ kind: 'unavailable' })
    )

    const search = new TerminalSearch('view-1', 5, { kind: 'terminal' }, 'hit', core, blocks)
    expect(search.projection).toEqual({
      queryRevision: 5,
      resultRevision: 0,
      status: 'capacity',
      count: 0,
      selected: null,
      matches: [],
      highlightsLimited: false,
      partial: false
    })
    expect(search.navigate(0, 'next', 0)).toBeNull()
    expect(search.navigate(0, 'previous', -1)).toBeNull()
  })
})
