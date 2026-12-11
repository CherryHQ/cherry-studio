import { describe, expect, it } from 'vitest'

import { GitBrandIcon, GitHubBrandIcon, NpmBrandIcon, PnpmBrandIcon } from '../shared/CommandBrandIcons'
import { getCommandKindIcon } from '../ToolHeader'

describe('getCommandKindIcon', () => {
  it('classifies the program after a leading cd', () => {
    expect(getCommandKindIcon('cd /repo && git status --short')).toBe(GitBrandIcon)
  })

  it('skips env assignments and resolves program paths', () => {
    expect(getCommandKindIcon('CI=1 /usr/local/bin/pnpm test')).toBe(PnpmBrandIcon)
  })

  it('tells the GitHub CLI apart from git and maps npx to npm', () => {
    expect(getCommandKindIcon('gh pr list --author me | head')).toBe(GitHubBrandIcon)
    expect(getCommandKindIcon('npx vitest run')).toBe(NpmBrandIcon)
  })

  it('returns nothing for unbranded or cd-only commands', () => {
    expect(getCommandKindIcon('echo hello')).toBeUndefined()
    expect(getCommandKindIcon('cd /repo')).toBeUndefined()
  })
})
