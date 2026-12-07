import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:fs', () => ({ default: { existsSync: vi.fn(() => false) } }))

import fs from 'node:fs'

import { buildClaudeMcpRuntimeToolName, isMcpToolDisallowed, resolveDisallowedTools } from '../toolConditions'

const existsSync = vi.mocked(fs.existsSync)

beforeEach(() => {
  existsSync.mockReset()
  existsSync.mockReturnValue(false)
})

describe('resolveDisallowedTools', () => {
  it('disables a user tool and its dependents (BashOutput follows Bash)', () => {
    const disallowed = new Set(resolveDisallowedTools({ disabledTools: ['Bash'] }))
    expect(disallowed.has('Bash')).toBe(true)
    expect(disallowed.has('BashOutput')).toBe(true)
  })

  it('honors user opt-outs for notify and config autonomy tools', () => {
    const disallowed = new Set(
      resolveDisallowedTools({ disabledTools: ['mcp__cherry-tools__notify', 'mcp__cherry-tools__config'] })
    )
    expect(disallowed.has('mcp__cherry-tools__notify')).toBe(true)
    expect(disallowed.has('mcp__cherry-tools__config')).toBe(true)
  })

  it('disabling the "Knowledge Search" toggle also revokes kb_list and kb_read (they dependsOn kb_search)', () => {
    // kb_read returns whole documents and kb_list browses every base — strictly more than kb_search's
    // chunks — so the visible kb_search toggle must honestly cover them, not leave read access reachable.
    const enabled = new Set(resolveDisallowedTools({}))
    expect(enabled.has('mcp__cherry-tools__kb_list')).toBe(false)
    expect(enabled.has('mcp__cherry-tools__kb_read')).toBe(false)

    const disallowed = new Set(resolveDisallowedTools({ disabledTools: ['mcp__cherry-tools__kb_search'] }))
    expect(disallowed.has('mcp__cherry-tools__kb_search')).toBe(true)
    expect(disallowed.has('mcp__cherry-tools__kb_list')).toBe(true)
    expect(disallowed.has('mcp__cherry-tools__kb_read')).toBe(true)
    // kb_manage has its own toggle and is independent of the search toggle.
    expect(disallowed.has('mcp__cherry-tools__kb_manage')).toBe(false)
  })

  it('ignores a disabledTools entry for a non-user tool', () => {
    const base = new Set(resolveDisallowedTools({}))
    const withAgent = new Set(resolveDisallowedTools({ disabledTools: ['Agent'] }))
    expect(withAgent).toEqual(base)
  })

  it('passes external MCP disabled entries through to the SDK disallowedTools list', () => {
    const disallowed = new Set(
      resolveDisallowedTools({ disabledTools: ['mcp__docs__search_docs', 'mcp__docs__*', 'Agent'] })
    )

    expect(disallowed.has('mcp__docs__search_docs')).toBe(true)
    expect(disallowed.has('mcp__docs__*')).toBe(true)
    expect(disallowed.has('Agent')).toBe(false)
  })

  it('disables worktree tools without .git but keeps notify available (self-degrades when no channels)', () => {
    existsSync.mockReturnValue(false) // no .git
    const disallowed = new Set(resolveDisallowedTools({}, { cwd: '/ws' }))
    expect(disallowed.has('EnterWorktree')).toBe(true)
    expect(disallowed.has('ExitWorktree')).toBe(true)
    // notify is no longer channel-gated: it reports "no connected channels" at call time instead of
    // being hard-disabled, so an agent can add its first channel and notify in the same session.
    expect(disallowed.has('mcp__cherry-tools__notify')).toBe(false)
    expect(disallowed.has('mcp__cherry-tools__config')).toBe(false)
  })

  it('enables worktree tools with .git and keeps notify/config available', () => {
    existsSync.mockReturnValue(true) // .git present
    const disallowed = new Set(resolveDisallowedTools({}, { cwd: '/ws' }))
    expect(disallowed.has('EnterWorktree')).toBe(false)
    expect(disallowed.has('ExitWorktree')).toBe(false)
    expect(disallowed.has('mcp__cherry-tools__notify')).toBe(false)
    expect(disallowed.has('mcp__cherry-tools__config')).toBe(false)
  })
})

describe('buildClaudeMcpRuntimeToolName', () => {
  it('normalizes the record key and wire name while preserving case, hyphens, and underscores', () => {
    expect(buildClaudeMcpRuntimeToolName('docs.v2', 'search.docs')).toBe('mcp__docs_v2__search_docs')
    expect(buildClaudeMcpRuntimeToolName('Docs-v2_dev', 'Search-Docs_raw')).toBe('mcp__Docs-v2_dev__Search-Docs_raw')
  })
})

describe('isMcpToolDisallowed', () => {
  it.each(['mcp__docs_v2__search_docs', 'mcp__*', 'mcp__docs_v2', 'mcp__docs_v2__*'])('matches %s', (rule) => {
    expect(isMcpToolDisallowed('docs.v2', 'search.docs', [rule])).toBe(true)
  })

  it('uses the record key and accepts only the supported wildcard forms', () => {
    expect(isMcpToolDisallowed('docs.v2', 'search.docs', [])).toBe(false)
    expect(isMcpToolDisallowed('docs.v2', 'search.docs', ['mcp__Docs__search_docs', 'mcp__Docs__*'])).toBe(false)
    expect(isMcpToolDisallowed('docs.v2', 'search.docs', ['mcp__docs_v2__search_*'])).toBe(false)
    expect(isMcpToolDisallowed('docs.v2', 'fetch', ['mcp__docs_v2__search_docs'])).toBe(false)
  })

  it('matches server rules by the full server key', () => {
    for (const rule of ['mcp__a', 'mcp__a__*']) {
      expect(isMcpToolDisallowed('a', 'b', [rule])).toBe(true)
      expect(isMcpToolDisallowed('a__b', 'x', [rule])).toBe(false)
    }
    expect(isMcpToolDisallowed('a__b', 'x', ['mcp__a__b__*'])).toBe(true)
    expect(isMcpToolDisallowed('a', 'b', ['mcp__a__b__*'])).toBe(false)
  })

  it('matches an ambiguous bare rule as both an exact tool rule and a server rule', () => {
    expect(isMcpToolDisallowed('a__b', 'x', ['mcp__a__b'])).toBe(true)
    expect(isMcpToolDisallowed('a', 'b', ['mcp__a__b'])).toBe(true)
    expect(isMcpToolDisallowed('a', 'c', ['mcp__a__b'])).toBe(false)
  })
})
