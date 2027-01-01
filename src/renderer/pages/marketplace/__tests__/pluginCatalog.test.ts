import type { TFunction } from 'i18next'
import { describe, expect, it } from 'vitest'

import { PRESET_PLUGIN_MARKETPLACE_ITEMS } from '@shared/data/presets/pluginMarketplace'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { OfficialPluginRelease } from '@shared/ipc/schemas/plugin'
import type { PluginMarketplaceItem } from '@shared/types/pluginMarketplace'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

import { buildPluginMarketEntries, orderPluginItems, selectPluginEntries } from '../pluginCatalog'

const t = ((key: string) => key) as unknown as TFunction
const item = (id: string, over: Partial<PluginMarketplaceItem> = {}): PluginMarketplaceItem => ({
  id,
  name: { zh: id, en: id },
  description: { zh: `${id} 说明`, en: null },
  icon: null,
  category: 'dev-data',
  docUrl: null,
  install: { kind: 'builtin', name: BuiltinMcpServerNames.fetch, auth: 'none', params: [] },
  confirmTools: [],
  pinnedRank: null,
  calls7d: null,
  ...over
})
const build = (
  over: Partial<Parameters<typeof buildPluginMarketEntries>[0]> = {}
): ReturnType<typeof buildPluginMarketEntries> =>
  buildPluginMarketEntries({
    items: PRESET_PLUGIN_MARKETPLACE_ITEMS,
    releases: [],
    releasesSettled: false,
    servers: [],
    plugins: [],
    language: 'en-US',
    t,
    ...over
  })
const server = (name: string, isActive: boolean, installSource = 'builtin') =>
  ({ id: `${name}:${installSource}`, name, isActive, installSource }) as McpServer

describe('orderPluginItems', () => {
  const items = [
    item('pin-6', { pinnedRank: 6 }),
    item('low', { calls7d: 1 }),
    item('new'),
    item('top', { calls7d: 90 }),
    item('mid', { calls7d: 7 }),
    item('pin-2', { pinnedRank: 2 })
  ]
  const order = (filtered: boolean) => orderPluginItems(items, (entry) => entry, filtered).map(({ id }) => id)

  it('gives pinned entries their slot in the full list and clamps a slot past the end', () => {
    expect(order(false)).toEqual(['top', 'pin-2', 'mid', 'low', 'new', 'pin-6'])
  })

  it('leads a filtered list with the pinned entries', () => {
    expect(order(true)).toEqual(['pin-2', 'pin-6', 'top', 'mid', 'low', 'new'])
  })
})

describe('plugin market entries', () => {
  const select = (entries: ReturnType<typeof build>, query: string, category = '') =>
    selectPluginEntries(entries, { category, query, sort: 'popular', language: 'en-US' }).map(({ id }) => id)

  it('offers neither Dify nor DiDi and puts Git fifth and GitHub sixth', () => {
    const ids = select(build(), '')
    expect(ids).not.toContain('dify-knowledge')
    expect(ids).not.toContain('didi-mcp')
    expect(ids.slice(4, 6)).toEqual(['git', 'github'])
  })

  it('drops official entries once the signed catalog has answered without them', () => {
    const git = { pluginId: 'cherry.git', version: '1.0.0' } as OfficialPluginRelease
    const ids = build({ releases: [git], releasesSettled: true }).map(({ id }) => id)
    expect(ids).toContain('git')
    expect(ids).not.toContain('github')
  })

  it('joins both Kling editions into one entry and prefers the one in use', () => {
    const servers = [server(BuiltinMcpServerNames.klingCn, false), server(BuiltinMcpServerNames.kling, true)]
    const matches = build({ servers }).filter((entry) => entry.server)
    expect(matches.map((entry) => [entry.id, entry.server?.name])).toEqual([['kling', BuiltinMcpServerNames.kling]])
  })

  it('does not take a server the user named like a preset for an installed entry', () => {
    const entries = build({ servers: [server(BuiltinMcpServerNames.fetch, true, 'manual')] })
    expect(entries.find(({ id }) => id === 'fetch')?.server).toBeUndefined()
  })

  it('links a remote entry to the server installed from it, also when it replaces a preset', () => {
    const install = { kind: 'remote', type: 'sse', url: 'https://mcp.example.com', auth: 'none', params: [] } as const
    const items = [item('maps', { install }), item('flomo', { install }), item('other', { install })]
    const maps = { ...server('Renamed', true, 'manual'), marketplaceId: 'maps' }
    const flomo = server(BuiltinMcpServerNames.flomo, true)
    const entries = build({ items, servers: [server('other', true, 'manual'), maps, flomo] })
    expect(entries.map((entry) => entry.server?.id)).toEqual([maps.id, flomo.id, undefined])
  })

  it('shows Chinese when an entry has no English text and searches both languages', () => {
    const entries = build({ items: [item('notes', { name: { zh: '笔记', en: null } }), item('other')] })
    expect(entries[0]).toMatchObject({ name: '笔记', summary: 'notes 说明' })
    expect(select(entries, '笔记')).toEqual(['notes'])
    expect(select(entries, 'NOTES')).toEqual(['notes'])
  })
})
