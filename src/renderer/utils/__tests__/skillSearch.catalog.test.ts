import { describe, expect, it, vi } from 'vitest'

import { searchSkillMarketplaces } from '@shared/utils/skillMarketplace'

import { loadClaudePluginsSkills, loadSkillsShLeaderboard, searchSkills } from '../skillSearch'

// Shape verified against the official registry API on 2026-11-14.
const pdf = {
  id: '63d64579-47a6-4a5a-9457-ae16e08b7d1d',
  name: 'pdf',
  namespace: '@anthropics/skills/pdf',
  sourceUrl: 'https://github.com/anthropics/skills/tree/main/skills/pdf',
  metadata: { repoOwner: 'anthropics', repoName: 'skills', directoryPath: 'skills/pdf' }
}

it('repairs display text across registries without rewriting source identities', async () => {
  const name = '办公助手'
  const broken = String.fromCharCode(...new TextEncoder().encode(name))
  const skill = { name: broken, description: broken, source: 'owner/repo', skillId: 'office', installs: 3 }
  const fetchPage = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ page: 0, hasMore: false, skills: [skill] }))
  try {
    const page = await loadSkillsShLeaderboard(0)
    const results = await searchSkillMarketplaces(
      'office',
      async () => ({ query: 'office', count: 1, skills: [{ ...skill, id: 'owner/repo/office' }] }),
      undefined,
      'skills.sh'
    )
    for (const entry of [page.items[0], results[0]])
      expect(entry).toMatchObject({
        name,
        description: name,
        installSource: 'skills.sh:owner/repo/office',
        sourceUrl: 'https://skills.sh/owner/repo/office'
      })
  } finally {
    fetchPage.mockRestore()
  }
  const claude = await searchSkillMarketplaces(
    'office',
    async () => ({ skills: [{ ...pdf, name: broken }] }),
    undefined,
    'claude-plugins.dev'
  )
  expect(claude[0]).toMatchObject({
    name,
    description: null,
    installSource: 'claude-plugins:anthropics/skills/skills/pdf'
  })
})

describe('claude-plugins.dev independent skills', () => {
  it('recovers misdecoded Claude registry descriptions without changing valid or mixed text', async () => {
    const original = 'WPS Office 跨应用智能助手，统一管理 Excel、Word、PPT'
    const broken = String.fromCharCode(...new TextEncoder().encode(original))
    const preserved = [original, 'Crème brûlée · café', 'Mixed 中文 ' + broken, 'invalid \u0094 bytes']
    const skills = [broken, ...preserved].map((description) => ({ ...pdf, description }))
    const page = await loadClaudePluginsSkills(0, async () => ({ skills, offset: 0, limit: 20, total: skills.length }))
    expect(page.items.map((item) => item.description)).toEqual([original, ...preserved])
    const results = await searchSkillMarketplaces('wps', async () => ({ skills }), undefined, 'claude-plugins.dev')
    expect(results[0].description).toBe(original)
  })

  it('browses without a search term and advances past entries that cannot be installed', async () => {
    const page = await loadClaudePluginsSkills(
      2,
      async (url) => {
        expect(url).toBe('https://api.claude-plugins.dev/api/skills/search?limit=2&offset=2')
        return { skills: [{ ...pdf, metadata: null }, pdf], offset: 2, limit: 2, total: 5 }
      },
      2
    )
    expect(page).toMatchObject({ hasMore: true, nextOffset: 4 })
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({
      name: 'pdf',
      sourceRegistry: 'claude-plugins.dev',
      installSource: 'claude-plugins:anthropics/skills/skills/pdf'
    })
  })

  it('stops on the final page and preserves the exact skill directory in search', async () => {
    const response = { skills: [pdf], offset: 0, limit: 20, total: 1 }
    expect(await loadClaudePluginsSkills(0, async () => response)).toMatchObject({ hasMore: false, nextOffset: 1 })
    const results = await searchSkillMarketplaces(
      'pdf',
      async (url) => {
        expect(url).toBe('https://api.claude-plugins.dev/api/skills/search?q=pdf&limit=20')
        return response
      },
      undefined,
      'claude-plugins.dev'
    )
    expect(results.map((item) => item.installSource)).toEqual(['claude-plugins:anthropics/skills/skills/pdf'])
  })

  it.each([
    { skills: [pdf], offset: 1, limit: 20, total: 2 },
    { skills: [], offset: 0, limit: 20, total: 2 },
    { skills: [pdf], offset: 0, limit: 20 },
    { skills: [pdf], offset: 0, limit: 20, total: -1 }
  ])('rejects a broken pagination response instead of looping', async (response) => {
    await expect(loadClaudePluginsSkills(0, async () => response)).rejects.toThrow('pagination')
  })

  it('rejects invalid offsets before any network request', async () => {
    await expect(
      loadClaudePluginsSkills(-1, async () => {
        throw new Error('unexpected network')
      })
    ).rejects.toThrow('pagination')
  })
})

it.each(['search', 'browse'])(
  'omits site-hosted skills.sh entries from %s while retaining repository results',
  async (mode) => {
    const site = {
      id: 'skills.volces.com/byted-web-search',
      source: 'skills.volces.com',
      skillId: 'byted-web-search',
      name: 'byted-web-search',
      installs: 56734
    }
    const repository = {
      ...site,
      id: 'bytedance/agentkit-samples/byted-web-search',
      source: 'bytedance/agentkit-samples',
      installs: 636
    }
    const fetchPage = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({ query: 'byted-web-search', count: 2, page: 0, hasMore: true, skills: [site, repository] })
      )
    try {
      const page = mode === 'browse' ? await loadSkillsShLeaderboard(0) : null
      const entries = page ? page.items : await searchSkills('byted-web-search', 'skills.sh')
      expect(entries.map((entry) => entry.installSource)).toEqual([
        'skills.sh:bytedance/agentkit-samples/byted-web-search'
      ])
      expect(entries[0].sourceUrl).toBe('https://skills.sh/bytedance/agentkit-samples/byted-web-search')
      expect(entries[0].downloads).toBe(636)
      if (page) expect(page.hasMore).toBe(true)
    } finally {
      fetchPage.mockRestore()
    }
  }
)
