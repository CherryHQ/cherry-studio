import { describe, expect, it } from 'vitest'

import enUs from '../../locales/en-us.json'
import zhCn from '../../locales/zh-cn.json'

const sidebarBadgeLabelKey = 'sidebar.badge.worktree.label'

describe('VCS sidebar badge locale catalogs', () => {
  it('translates the worktree sidebar badge label for Simplified Chinese', () => {
    // zh-cn once shipped the English source copy, so the session sidebar "Show" submenu mixed an
    // English VCS option into an otherwise Chinese menu.
    expect(zhCn[sidebarBadgeLabelKey]).not.toBe(enUs[sidebarBadgeLabelKey])
    expect(zhCn[sidebarBadgeLabelKey]).toMatch(/\p{Script=Han}/u)
  })
})
