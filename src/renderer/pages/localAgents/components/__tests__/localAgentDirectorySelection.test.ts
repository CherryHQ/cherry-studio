import { describe, expect, it } from 'vitest'

import {
  DEFAULT_SELECTED_AGENT_ID,
  fallbackSelectedId,
  initialSelectedId,
  selectionExists
} from '../localAgentDirectorySelection'

const entries = [
  { id: 'pi', agent: undefined },
  { id: 'claude', agent: { id: 'agent-1' } },
  { id: 'agent-custom', agent: { id: 'agent-custom' } }
]

describe('initialSelectedId (#27014)', () => {
  it('prefers an explicitly requested entry over the persisted one', () => {
    expect(initialSelectedId('pi', 'agent-custom')).toBe('pi')
  })

  it('restores the persisted selection when no entry is requested', () => {
    expect(initialSelectedId(undefined, 'agent-custom')).toBe('agent-custom')
  })

  it('falls back to the default on the first visit (nothing persisted)', () => {
    expect(initialSelectedId(undefined, '')).toBe(DEFAULT_SELECTED_AGENT_ID)
  })

  it('ignores a persisted id when an entry is requested', () => {
    expect(initialSelectedId('deepseek-harness', 'pi')).toBe('deepseek-harness')
  })
})

describe('selectionExists', () => {
  it('matches by entry id and by agent id', () => {
    expect(selectionExists('claude', entries)).toBe(true)
    expect(selectionExists('agent-1', entries)).toBe(true)
  })

  it('rejects a selection that no longer has an entry', () => {
    expect(selectionExists('agent-archived', entries)).toBe(false)
  })
})

describe('fallbackSelectedId (#27014)', () => {
  it("falls back to the user's top entry", () => {
    expect(fallbackSelectedId(entries)).toBe('pi')
  })

  it('returns undefined when nothing is listed', () => {
    expect(fallbackSelectedId([])).toBeUndefined()
  })
})
