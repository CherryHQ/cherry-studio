import { describe, expect, it } from 'vitest'

import enUs from '../../locales/en-us.json'
import zhCn from '../../locales/zh-cn.json'
import { surfaces } from '../surfaces'
import { readGitSurface } from '../worktreeBadge'

const sidebarBadgeLabelKey = 'sidebar.badge.worktree.label'

describe('VCS sidebar badge locale catalogs', () => {
  it('translates the worktree sidebar badge label for Simplified Chinese', () => {
    // zh-cn once shipped the English source copy, so the session sidebar "Show" submenu mixed an
    // English VCS option into an otherwise Chinese menu.
    expect(zhCn[sidebarBadgeLabelKey]).not.toBe(enUs[sidebarBadgeLabelKey])
    expect(zhCn[sidebarBadgeLabelKey]).toMatch(/\p{Script=Han}/u)
  })
})

it('publishes an opt-in worktree badge only for a matching environment', () => {
  expect(surfaces.badge).toMatchObject({ id: 'worktree', defaultVisible: false, labelKey: sidebarBadgeLabelKey })
  expect(readGitSurface({}).badge).toBeUndefined()
  expect(readGitSurface({ environment: { provisionerId: 'other', label: 'topic' } }).badge).toBeUndefined()
  const read = (label: string) => readGitSurface({ environment: { provisionerId: 'worktree', label } }).badge
  expect(read('')).toBeUndefined()
  const badge = read('feat/sidebar-show')
  expect(badge?.label).toBe('feat/sidebar-show')
  expect(badge?.content?.elements).toMatchObject([
    { type: 'Stack' },
    { type: 'Icon', props: { symbol: 'git-branch' } },
    { type: 'Text', props: { text: 'feat/sidebar-show' } }
  ])
  const long = 'cherry/' + 'long-branch-'.repeat(13)
  expect(read(long)?.label).toBe(long)
  expect(read(long)?.content?.elements[2]).toMatchObject({ props: { text: long.slice(0, 47) + '…' } })
})
