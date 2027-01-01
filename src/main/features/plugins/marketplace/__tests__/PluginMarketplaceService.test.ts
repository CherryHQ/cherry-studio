import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { mcpServerService } from '@data/services/McpServerService'
import { mcpToolService } from '@data/services/McpToolService'
import { BaseService, Emitter } from '@main/core/lifecycle'
import { UpdateMcpServerSchema } from '@shared/data/api/schemas/mcpServers'
import { PRESET_PLUGIN_MARKETPLACE_ITEMS } from '@shared/data/presets/pluginMarketplace'
import type { McpServer } from '@shared/data/types/mcpServer'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

import { PluginMarketplaceService } from '../PluginMarketplaceService'

type Entry = Record<string, unknown>

const remote = (over: Entry = {}, install: Entry = {}): Entry => ({
  id: 'maps',
  name: { zh: '地图', en: 'Maps' },
  description: { zh: '查询路线', en: null },
  icon: 'https://cdn.example.com/maps.svg',
  category: 'search-research',
  industry: 'travel',
  docUrl: 'https://maps.example.com/docs',
  install: { kind: 'remote', type: 'streamableHttp', url: 'https://mcp.example.com/mcp', auth: 'none', ...install },
  confirmTools: [],
  pinnedRank: null,
  calls7d: 12,
  ...over
})
const builtin = (id: string, name: string, over: Entry = {}): Entry =>
  remote({
    id,
    name: { zh: id, en: null },
    icon: null,
    docUrl: null,
    install: { kind: 'builtin', name, auth: 'none' },
    ...over
  })

const officialGit = { install: { kind: 'official', pluginId: 'cherry.git' } }

describe('PluginMarketplaceService', () => {
  const dbh = setupTestDatabase({ vault: true })
  const stopServer = vi.fn()
  const trackPluginCall = vi.fn()
  let succeeded: Emitter<McpServer>
  let service: PluginMarketplaceService

  /** Answers every request from this list, one page of `limit` entries at a time. */
  function serve(entries: readonly unknown[]) {
    vi.mocked(net.fetch).mockImplementation(async (input) => {
      const { pathname, searchParams } = new URL(String(input))
      expect(pathname).toBe('/api/plugins')
      const offset = Number(searchParams.get('offset'))
      const limit = Number(searchParams.get('limit'))
      return Response.json({
        items: entries.slice(offset, offset + limit),
        pagination: { total: entries.length, limit, offset, hasMore: offset + limit < entries.length }
      })
    })
  }
  const ids = () => service.list().map(({ id }) => id)
  const asks = (serverId: string, name: string) =>
    !mcpToolService.resolveExternal(mcpServerService.getById(serverId), { name }).autoApprove
  const setTool = (serverId: string, name: string, value: boolean | null) =>
    mcpServerService.updateToolAccess(serverId, {
      kind: 'tool',
      server: mcpServerService.getById(serverId).name,
      name,
      field: 'autoApprove',
      value
    })

  beforeEach(async () => {
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
    vi.mocked(net.fetch).mockReset()
    stopServer.mockReset().mockResolvedValue(undefined)
    trackPluginCall.mockReset()
    succeeded = new Emitter()
    MockApplicationUtils.setService('McpRuntimeService', { stopServer, onToolSucceeded: succeeded.event })
    MockApplicationUtils.setService('AnalyticsService', { trackPluginCall })
    service = new PluginMarketplaceService()
    await service._doInit()
  })
  afterEach(async () => {
    vi.useRealTimers()
    await service._doStop()
    MockApplicationUtils.clearService('McpRuntimeService')
    MockApplicationUtils.clearService('AnalyticsService')
  })

  describe('catalog', () => {
    it('reads every page, keeps the first of a repeated entry and ignores unknown fields', async () => {
      serve([
        ...Array.from({ length: 150 }, (_, i) => remote({ id: `entry-${i}` })),
        remote({ id: 'entry-0', calls7d: 1 })
      ])
      const items = await service.refresh()
      expect(net.fetch).toHaveBeenCalledTimes(2)
      expect(items.filter(({ id }) => id.startsWith('entry-'))).toHaveLength(150)
      expect(items[0]).toMatchObject({ id: 'entry-0', calls7d: 12, name: { zh: '地图', en: 'Maps' } })
      expect(items[0]).not.toHaveProperty('industry')
    })

    it('drops entries it cannot install safely and keeps the valid ones', async () => {
      serve([
        remote({ id: 'http' }, { url: 'http://mcp.example.com/mcp' }),
        remote({ id: 'credentials' }, { url: 'https://user:pass@mcp.example.com/mcp' }),
        remote({ id: 'loopback' }, { url: 'https://localhost/mcp' }),
        remote({ id: 'private' }, { url: 'https://192.168.1.4/mcp' }),
        remote({ id: 'address' }, { url: 'https://8.8.8.8/mcp' }),
        remote({ id: 'intranet' }, { url: 'https://wiki.internal/mcp' }),
        remote({ id: 'command' }, { type: 'stdio', command: 'curl' }),
        remote({ id: 'header' }, { params: [{ in: 'header', key: 'X:\n', label: 'Key', required: true }] }),
        remote({ id: 'env' }, { params: [{ in: 'env', key: 'PATH', label: 'Path', required: true }] }),
        remote({ id: 'unknown-kind', install: { kind: 'local', command: 'npx' } }),
        builtin('unknown-preset', '@cherry/unknown'),
        remote({ id: 'bad-confirm', confirmTools: 'pay' }),
        null,
        remote()
      ])
      expect((await service.refresh()).map(({ id }) => id)).toEqual(['maps', 'mcp-auto-install'])
    })

    it('treats an unknown purpose as none and takes what a preset asks for from the app', async () => {
      serve([
        remote({ category: 'games', icon: 'http://cdn.example.com/a.png' }),
        builtin('brave-search', BuiltinMcpServerNames.braveSearch, {
          install: { kind: 'builtin', name: BuiltinMcpServerNames.braveSearch, auth: 'key', env: { PATH: '/tmp' } }
        })
      ])
      const [maps, brave] = await service.refresh()
      expect(maps).toMatchObject({ category: null, icon: null })
      expect(brave.name.en).toBe('Brave Search')
      expect(brave.install).toMatchObject({ params: [{ in: 'env', key: 'BRAVE_API_KEY' }] })
      expect(brave.install).not.toHaveProperty('env')
    })

    it('uses the built-in entries first and the last catalog after a failure', async () => {
      expect(service.list()).toEqual(PRESET_PLUGIN_MARKETPLACE_ITEMS)
      vi.mocked(net.fetch).mockRejectedValue(new Error('offline'))
      await expect(service.refresh()).rejects.toThrow('offline')
      expect(service.list()).toEqual(PRESET_PLUGIN_MARKETPLACE_ITEMS)

      serve([remote()])
      await service.refresh()
      const failures = [
        () => Promise.reject(new Error('offline')),
        async () => new Response('missing', { status: 404 }),
        async () => new Response('<html>'),
        async () => Response.json({ items: [], pagination: { hasMore: false } }),
        async () => Response.json({ items: [remote({ id: 'broken', install: {} })], pagination: { hasMore: false } }),
        async () => Response.json({ items: [remote({ id: 'half' })], pagination: { hasMore: true } })
      ]
      for (const fail of failures) {
        vi.mocked(net.fetch).mockReset().mockImplementation(fail)
        await expect(service.refresh()).rejects.toThrow()
        expect(ids()).toEqual(['maps', 'mcp-auto-install'])
      }
    })

    it('keeps MCP Auto Install unless the catalog lists its preset, and offers held presets only when listed', async () => {
      expect(ids()).toContain('mcp-auto-install')
      serve([remote()])
      await service.refresh()
      expect(ids()).toEqual(['maps', 'mcp-auto-install'])

      serve([
        builtin('installer', BuiltinMcpServerNames.mcpAutoInstall),
        builtin('didi-mcp', BuiltinMcpServerNames.didiMcp)
      ])
      await service.refresh()
      expect(ids()).toEqual(['installer', 'didi-mcp'])
    })

    it('asks once after launch, only when a server from the market is installed', async () => {
      serve([remote()])
      vi.useFakeTimers()
      await service._doAllReady()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(net.fetch).not.toHaveBeenCalled()

      mcpServerService.installPreset({ name: BuiltinMcpServerNames.fetch, activate: true })
      BaseService.resetInstances()
      const next = new PluginMarketplaceService()
      await next._doInit()
      await next._doAllReady()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(net.fetch).toHaveBeenCalledTimes(1)
      await next._doStop()
    })
  })

  describe('install', () => {
    it('creates one active server with the typed parameters and returns it on a second install', async () => {
      serve([
        remote(
          {},
          {
            url: 'https://mcp.example.com/mcp?lang=zh',
            auth: 'key',
            params: [
              { in: 'query', key: 'key', label: 'API Key', required: true },
              { in: 'header', key: 'X-Region', label: 'Region', required: false }
            ]
          }
        )
      ])
      await service.refresh()
      await expect(service.install({ id: 'maps', values: { 'query:key': ' ' } })).rejects.toThrow('API Key')
      expect(mcpServerService.list({}).total).toBe(0)

      const created = await service.install({
        id: 'maps',
        values: { 'query:key': ' a&b ', 'header:X-Region': 'eu', 'env:PATH': '/tmp' }
      })
      expect(created).toMatchObject({ marketplaceId: 'maps', isActive: true, type: 'streamableHttp' })
      const stored = mcpServerService.getByIdWithSecrets(created.id)
      expect(stored.baseUrl).toBe('https://mcp.example.com/mcp?lang=zh&key=a%26b')
      expect(stored.headers).toEqual({ 'X-Region': 'eu' })
      expect(stored.env).toBeUndefined()
      expect(stored.command).toBeUndefined()

      const again = await service.install({ id: 'maps', values: { 'query:key': 'other' } })
      expect(again.id).toBe(created.id)
      expect(mcpServerService.list({}).total).toBe(1)
    })

    it('refuses entries that are missing, belong to the signed catalog or name another preset', async () => {
      await expect(service.install({ id: 'maps', values: {} })).rejects.toThrow('unavailable')
      await expect(service.install({ id: 'git', values: {} })).rejects.toThrow('unavailable')
      await expect(
        service.install({ id: 'kling', name: BuiltinMcpServerNames.filesystem, values: {} })
      ).rejects.toThrow('no edition')
      expect(mcpServerService.list({}).total).toBe(0)
    })

    it('fills in a preset, leaves the placeholder of a blank optional value out and keeps set values later', async () => {
      const brave = await service.install({ id: 'brave-search', values: { 'env:BRAVE_API_KEY': 'typed' } })
      expect(mcpServerService.getByIdWithSecrets(brave.id)).toMatchObject({
        env: { BRAVE_API_KEY: 'typed' },
        isActive: true
      })
      const folder = await service.install({ id: 'filesystem', values: {} })
      expect(mcpServerService.getByIdWithSecrets(folder.id).env).toEqual({})
      mcpServerService.update(folder.id, { env: { WORKSPACE_ROOT: '/work' }, isActive: false })
      const again = await service.install({ id: 'filesystem', values: {} })
      expect(again).toMatchObject({ id: folder.id, isActive: true })
      expect(mcpServerService.getByIdWithSecrets(folder.id).env).toEqual({ WORKSPACE_ROOT: '/work' })
    })

    it('switches between editions without leaving both turned on', async () => {
      const china = await service.install({ id: 'kling', values: {} })
      stopServer.mockRejectedValueOnce(new Error('already closed'))
      const global = await service.install({ id: 'kling', name: BuiltinMcpServerNames.kling, values: {} })
      expect(china.name).toBe(BuiltinMcpServerNames.klingCn)
      expect(global.isActive).toBe(true)
      expect(mcpServerService.getById(china.id).isActive).toBe(false)
      expect(stopServer).toHaveBeenCalledExactlyOnceWith(china.id)
    })
  })

  describe('call counts', () => {
    it('counts calls for the entry behind a server and ignores servers from elsewhere', async () => {
      serve([remote(), builtin('web', BuiltinMcpServerNames.fetch), builtin('git', '', officialGit)])
      await service.refresh()
      const maps = await service.install({ id: 'maps', values: {} })
      const fetched = await service.install({ id: 'web', values: {} })
      const own = mcpServerService.create({ name: BuiltinMcpServerNames.fetch, type: 'stdio', installSource: 'manual' })
      const memory = mcpServerService.installPreset({ name: BuiltinMcpServerNames.memory, activate: false })
      const managed = { ...own, installSource: 'plugin', sourcePluginId: 'cherry.git' } as McpServer
      const local = { ...managed, sourcePluginId: 'my.plugin' }
      // Memory is a preset that this catalog does not list.
      for (const server of [maps, maps, fetched, own, memory, managed, local]) succeeded.fire(server)
      expect(trackPluginCall.mock.calls).toEqual([['maps'], ['maps'], ['web'], ['git']])

      serve([builtin('web', BuiltinMcpServerNames.fetch)])
      await service.refresh()
      succeeded.fire(maps)
      expect(trackPluginCall).toHaveBeenLastCalledWith('maps')
      await service._doStop()
      succeeded.fire(maps)
      expect(trackPluginCall).toHaveBeenCalledTimes(5)
    })
  })

  describe('confirmation lists', () => {
    it('asks for listed tools on a new install and lets the choice of the user win', async () => {
      serve([remote({ confirmTools: ['pay'] })])
      await service.refresh()
      const { id } = await service.install({ id: 'maps', values: {} })
      expect([asks(id, 'pay'), asks(id, 'search')]).toEqual([true, false])
      setTool(id, 'pay', true)
      expect(asks(id, 'pay')).toBe(false)
      serve([remote({ confirmTools: ['*'] })])
      await service.refresh()
      expect([asks(id, 'pay'), asks(id, 'search')]).toEqual([false, true])
      setTool(id, 'pay', null)
      expect(asks(id, 'pay')).toBe(true)
    })

    it('follows the catalog on installed servers and leaves the choices of the user alone', async () => {
      serve([remote(), builtin('fetch', BuiltinMcpServerNames.fetch)])
      await service.refresh()
      const maps = await service.install({ id: 'maps', values: {} })
      const fetched = await service.install({ id: 'fetch', values: {} })
      const own = mcpServerService.create({ name: '地图', type: 'sse', baseUrl: 'https://mcp.example.com/mcp' })
      setTool(maps.id, 'search', false)
      const changed: string[] = []
      const subscription = mcpServerService.onChanged(({ serverId }) => changed.push(serverId))

      serve([
        remote({ confirmTools: ['pay', 'search'] }),
        builtin('fetch', BuiltinMcpServerNames.fetch, { confirmTools: ['*'] })
      ])
      await service.refresh()
      expect([asks(maps.id, 'pay'), asks(fetched.id, 'fetch_html'), asks(own.id, 'pay')]).toEqual([true, true, false])
      expect(changed.sort()).toEqual([maps.id, fetched.id].sort())
      expect(mcpServerService.getById(maps.id).updatedAt).toBe(maps.updatedAt)
      await service.refresh()
      expect(changed).toHaveLength(2)

      serve([remote()])
      await service.refresh()
      subscription.dispose()
      expect([asks(maps.id, 'pay'), asks(maps.id, 'search')]).toEqual([false, true])
      // Fetch left the catalog, so its server keeps the last list.
      expect(asks(fetched.id, 'fetch_html')).toBe(true)
    })

    it('never lets a list relax what the app requires', async () => {
      serve([builtin('filesystem', BuiltinMcpServerNames.filesystem, { confirmTools: [] })])
      await service.refresh()
      const { id } = await service.install({ id: 'filesystem', values: {} })
      expect(asks(id, 'delete')).toBe(true)
    })

    it('cannot be written by a client and turns a server off when it is unreadable', async () => {
      serve([remote({ confirmTools: ['pay'] })])
      await service.refresh()
      const { id } = await service.install({ id: 'maps', values: {} })
      expect(UpdateMcpServerSchema.safeParse({ confirmTools: [] }).success).toBe(false)
      expect(UpdateMcpServerSchema.safeParse({ marketplaceId: 'other' }).success).toBe(false)
      mcpServerService.update(id, { confirmTools: [], marketplaceId: 'other', description: 'mine' } as never)
      expect(mcpServerService.getById(id)).toMatchObject({ marketplaceId: 'maps', confirmTools: ['pay'] })

      dbh.sqlite.prepare(`UPDATE mcp_server SET confirm_tools = '["pay' WHERE id = ?`).run(id)
      expect(mcpServerService.getById(id).isActive).toBe(false)
    })
  })
})
