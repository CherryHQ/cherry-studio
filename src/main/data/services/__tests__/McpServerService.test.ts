import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { mcpServerHandlers } from '@data/api/handlers/mcpServers'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { vaultSecretTable } from '@data/db/schemas/vault'
import { mcpServerService } from '@data/services/McpServerService'
import { mcpToolService } from '@data/services/McpToolService'
import { pluginComponentService } from '@data/services/PluginComponentService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { McpRuntimeService } from '@main/ai/mcp/McpRuntimeService'
import { oauthStorageKey } from '@main/utils/mcpOAuthStorageKey'
import { buildMcpToolWireId } from '@main/utils/mcpToolId'
import { DataApiError, ErrorCode } from '@shared/data/api/errors'
import {
  type CreateMcpServerDto,
  CreateMcpServerSchema,
  UpdateMcpServerSchema
} from '@shared/data/api/schemas/mcpServers'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

describe('McpServerService', () => {
  const dbh = setupTestDatabase({ vault: true })

  async function seedServer(overrides: Partial<typeof mcpServerTable.$inferInsert> = {}) {
    const values: typeof mcpServerTable.$inferInsert = {
      id: 'srv-1',
      name: 'test-server',
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'my-server'],
      env: { API_KEY: 'test' },
      isActive: false,
      installSource: 'manual',
      ...overrides
    }
    await dbh.db.insert(mcpServerTable).values(values)
    return values
  }

  it.each(['accessToken', 'api-key', 'sig', 'signature', 'X-Amz-Signature'])(
    'protects the %s URL query value',
    (key) => {
      const prefix = 'https://example.test/mcp?signal=ok&' + key + '='
      const baseUrl = prefix + 'fixture-token'
      const { id } = mcpServerService.create({ name: 'remote', type: 'sse', baseUrl })
      expect(mcpServerService.getById(id).baseUrl).toBe(prefix + '••••••••')
      expect(dbh.db.select().from(mcpServerTable).where(eq(mcpServerTable.id, id)).get()?.baseUrl).toMatch(
        /^__cherry_vault_v1__:/
      )
      expect(mcpServerService.getByIdWithSecrets(id).baseUrl).toBe(baseUrl)
    }
  )

  it('rejects moving a masked password into the former token slot', () => {
    const server = mcpServerService.create({ name: 'args', command: 'npx', args: ['--token', 'A', '--password', 'B'] })
    const args = mcpServerService.getById(server.id).args!
    mcpServerService.update(server.id, { args })
    expect(() => mcpServerService.update(server.id, { args: args.slice(2) })).toThrow('Re-enter')
    expect(() => mcpServerService.update(server.id, { args: ['--password', args[1]] })).toThrow('Re-enter')
    expect(() => mcpServerService.update(server.id, { args: ['--password', ''] })).toThrow('Re-enter')
    expect(mcpServerService.getByIdWithSecrets(server.id).args).toEqual(['--token', 'A', '--password', 'B'])
    mcpServerService.update(server.id, { args: ['--password', 'replacement'] })
    expect(mcpServerService.getByIdWithSecrets(server.id).args).toEqual(['--password', 'replacement'])
  })
  it('uses the encrypted connection fields to detect a changed credential', async () => {
    const endpoint = mcpServerHandlers['/mcp-servers']
    const result = await endpoint.POST({
      body: { name: 'vault-backed', command: 'npx', isActive: true, env: { TOKEN: 'initial-mcp-credential' } },
      query: undefined,
      params: {} as never
    })
    const server = 'data' in result ? result.data : result
    const other = mcpServerService.create({ name: 'other', command: 'npx' })
    const runtime = new McpRuntimeService()
    MockApplicationUtils.setService('McpCatalogService', { clearSharedToolsCache: vi.fn(), refreshTools: vi.fn() })
    await runtime._doInit()
    const firstIdentity = runtime.getTaskServerIdentity(server.id)
    expect(firstIdentity?.serverKey).toBeTruthy()

    const firstRow = dbh.db.select().from(mcpServerTable).where(eq(mcpServerTable.id, server.id)).get()
    expect(firstRow?.env?.TOKEN).toMatch(/^__cherry_vault_v1__:/)
    expect(JSON.stringify(server)).not.toContain('initial-mcp-credential')
    expect(() => mcpServerService.update(other.id, { env: { TOKEN: firstRow!.env!.TOKEN } })).toThrow()
    expect(mcpServerService.update(server.id, { env: { TOKEN: '' } }).env).toEqual(server.env)
    expect(runtime.getTaskServerIdentity(server.id)).toEqual(firstIdentity)

    const initialConnection = { close: vi.fn(async () => {}) }
    const internals = runtime as unknown as {
      connections: Map<string, typeof initialConnection>
      createConnection: (...args: unknown[]) => Promise<typeof initialConnection & { era: string }>
    }
    internals.connections.set(firstIdentity!.serverKey, initialConnection)
    const createConnection = vi.spyOn(internals, 'createConnection').mockResolvedValue({
      era: 'modern',
      close: vi.fn(async () => {})
    })
    try {
      const updated = mcpServerService.update(server.id, { env: { TOKEN: 'replacement-mcp-credential' } })
      expect(JSON.stringify(updated)).not.toContain('replacement-mcp-credential')
      expect(runtime.getTaskServerIdentity(server.id)?.serverKey).not.toBe(firstIdentity?.serverKey)
      await vi.waitFor(() => {
        expect(initialConnection.close).toHaveBeenCalledOnce()
        expect(createConnection).toHaveBeenCalledWith(
          expect.objectContaining({ env: { TOKEN: 'replacement-mcp-credential' } }),
          null,
          expect.any(AbortSignal)
        )
      })
    } finally {
      await runtime._doStop()
      MockApplicationUtils.clearService('McpCatalogService')
    }
  })

  it('patches one tool without replacing existing server choices or sibling rules', async () => {
    const wireId = buildMcpToolWireId({ serverId: 'srv-1', serverName: 'test-server', toolName: 'write' })
    const row = await seedServer()
    mcpServerService.update(row.id!, {
      toolSettings: {
        old: { enabled: false },
        [wireId]: { enabled: false, autoApprove: false },
        delete: { autoApprove: false }
      }
    })
    const endpoint = mcpServerHandlers['/mcp-servers/:id/tool-access']
    const params = { id: row.id! }
    await endpoint.PATCH({
      params,
      body: { kind: 'tool', server: row.name, name: 'write', field: 'autoApprove', value: true }
    })
    await endpoint.PATCH({
      params,
      body: { kind: 'tool', server: row.name, name: 'new', field: 'enabled', value: false }
    })
    expect(mcpServerService.getById(row.id!).toolSettings).toEqual({
      [wireId]: { enabled: false },
      write: { autoApprove: true },
      old: { enabled: false },
      new: { enabled: false },
      delete: { autoApprove: false }
    })
  })

  it.each(['enabled', 'autoApprove'] as const)(
    'editing %s preserves a sibling restriction on a shared legacy alias',
    (field) => {
      const server = mcpServerService.create({
        name: 'docs',
        command: 'npx',
        toolSettings: { mcp__docs__readFile: { [field]: false } }
      })
      const change = { kind: 'tool', name: 'read_file', server: server.name, field } as const
      for (const value of [false, true, null]) {
        const updated = mcpServerService.updateToolAccess(server.id, { ...change, value })
        expect(mcpToolService.resolveExternal(updated, { name: 'read-file' })[field]).toBe(false)
        expect(mcpToolService.resolveExternal(updated, { name: 'read_file' })[field]).toBe(value === true)
      }
    }
  )

  it('keeps a server wildcard when an exact choice is reset', () => {
    const server = mcpServerService.create({
      name: 'docs',
      command: 'npx',
      toolSettings: { 'mcp__docs__*': { autoApprove: false }, read: { autoApprove: true } }
    })
    const change = { kind: 'tool', name: 'read', server: server.name, field: 'autoApprove' } as const
    expect(() => mcpServerService.updateToolAccess(server.id, { ...change, value: true })).toThrow()
    const updated = mcpServerService.updateToolAccess(server.id, { ...change, value: null })
    expect(updated.toolSettings?.read).toBeUndefined()
    expect(mcpToolService.resolveExternal(updated, { name: 'read' }).autoApprove).toBe(false)
  })

  describe('importMany', () => {
    const server = {
      name: 'qa_json_probe',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-everything'],
      env: { MODE: 'test' }
    }
    it('preserves explicit choices across import and replacement even when both switches default on', () => {
      const toolSettings = { read: { enabled: true, autoApprove: true } }
      const [row] = mcpServerService.importMany([{ ...server, toolSettings }])
      expect(row.toolSettings).toEqual(toolSettings)
      expect(mcpServerService.update(row.id, { toolSettings: { read: { autoApprove: true } } }).toolSettings).toEqual({
        read: { autoApprove: true }
      })
    })

    const remote = {
      name: server.name,
      type: 'sse' as const,
      baseUrl: 'https://example.com/mcp',
      headers: { Accept: 'application/json' }
    }

    it('refuses a repeat import after activation without changing the original row', async () => {
      const submit = (installedAt: number) =>
        mcpServerHandlers['/mcp-servers/import'].POST({
          body: {
            servers: [
              {
                ...server,
                baseUrl: '',
                isActive: false,
                installSource: 'manual',
                isTrusted: true,
                installedAt,
                trustedAt: installedAt
              }
            ]
          },
          query: undefined,
          params: {} as never
        })
      const submitted = await submit(100)
      expect(submitted).toHaveLength(1)
      expect(mcpServerService.getByIdWithSecrets(submitted[0].id)).toMatchObject(server)
      const [created] = mcpServerService.list({}).items
      const active = mcpServerService.update(created.id, { isActive: true })
      await expect(submit(200)).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        details: { resource: 'McpServer', identifiers: [server.name] }
      })
      expect(mcpServerService.list({}).items).toEqual([active])
    })

    it('persists default order and inactive state for a minimal import', () => {
      const [created] = mcpServerService.importMany([{ name: 'minimal', command: 'npx' }])
      expect(mcpServerService.getById(created.id)).toMatchObject({ sortOrder: 0, isActive: false })
    })

    it('replays a committed import through the endpoint only for the same submission', async () => {
      const submit = (idempotencyKey: string) =>
        mcpServerHandlers['/mcp-servers/import'].POST({
          body: { servers: [server], idempotencyKey },
          query: undefined,
          params: {} as never
        })
      const created = await submit('first')
      await expect(submit('first')).resolves.toEqual(created)
      await expect(submit('second')).rejects.toMatchObject({ code: ErrorCode.CONFLICT })
      expect(mcpServerService.list({}).items).toEqual(created)
    })

    it('replays a committed submission without acquiring another write lock', () => {
      const write = vi.spyOn(application.get('DbService'), 'withWriteTx').mockClear()
      try {
        const submit = () => mcpServerService.importMany([server], { idempotencyKey: 'lock' })
        const created = submit()
        expect(submit()).toEqual(created)
        expect(write).toHaveBeenCalledTimes(1)
      } finally {
        write.mockRestore()
      }
    })

    it('expires a committed replay after 60 seconds even when timer delivery is delayed', () => {
      vi.useFakeTimers()
      try {
        const submit = () => mcpServerService.importMany([server], { idempotencyKey: 'expiry' })
        const created = submit()
        vi.advanceTimersByTime(59_999)
        expect(submit()).toEqual(created)
        vi.setSystemTime(Date.now() + 1)
        expect(submit).toThrow(expect.objectContaining({ code: ErrorCode.CONFLICT }))
      } finally {
        vi.useRealTimers()
      }
    })

    it('creates a fresh row instead of replaying a deleted server', () => {
      const submit = () => mcpServerService.importMany([server], { idempotencyKey: 'deleted' })
      const [created] = submit()
      mcpServerService.delete(created.id)
      const [replacement] = submit()
      expect(replacement.id).not.toBe(created.id)
      expect(mcpServerService.getByIdWithSecrets(replacement.id)).toMatchObject(server)
    })

    it('does not replay a different payload or cache a failed import', () => {
      const options = { idempotencyKey: 'retry' }
      const [created] = mcpServerService.importMany([server], options)
      expect(mcpServerService.importMany([server], options)).toEqual([created])
      expect(() => mcpServerService.importMany([server, remote], options)).toThrow(
        expect.objectContaining({ code: ErrorCode.CONFLICT })
      )
      expect(mcpServerService.importMany([server], options)).toEqual([created])
      expect(mcpServerService.list({}).total).toBe(1)
    })

    it('restores a mixed backup with distinct working directories only once', () => {
      const demo = { name: 'demo', type: 'stdio' as const, command: 'node', args: ['server.js'] }
      const backup = [
        { ...demo, cwd: '/work/one' },
        { ...demo, cwd: '/work/two' },
        { name: 'other', command: 'npx', args: ['-y', 'other'] }
      ]
      const created = mcpServerService.importMany(backup)
      expect(created.map(({ id }) => mcpServerService.getById(id))).toMatchObject(backup)
      expect(() => mcpServerService.importMany(backup)).toThrow(expect.objectContaining({ code: ErrorCode.CONFLICT }))
      expect(mcpServerService.list({}).total).toBe(3)
    })

    it('collapses a trailing duplicate in a large same-name batch regardless of record key order', () => {
      const env = { A: '1', B: '2' }
      const batch = Array.from({ length: 500 }, (_, i) => ({
        ...server,
        args: [String(i)],
        env,
        headers: env,
        configSample: { command: 'node', args: [], env }
      }))
      const reversed = { B: '2', A: '1' }
      const duplicate = {
        ...batch[0],
        env: reversed,
        headers: reversed,
        configSample: { env: reversed, args: [], command: 'node' }
      }
      expect(
        mcpServerService.importMany([...batch, duplicate]).map((item) => mcpServerService.getByIdWithSecrets(item.id))
      ).toMatchObject(batch)
      expect(() => mcpServerService.importMany([duplicate])).toThrow(
        expect.objectContaining({ code: ErrorCode.CONFLICT })
      )
      expect(mcpServerService.list({}).total).toBe(500)
    })

    it('distinguishes the winning Windows PATH alias within a batch', () => {
      const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
      try {
        Object.defineProperty(process, 'platform', { value: 'win32' })
        const batch = [
          { ...server, env: { Path: 'one', PATH: 'two' } },
          { ...server, env: { PATH: 'two', Path: 'one' } }
        ]
        expect(
          mcpServerService.importMany(batch).map((item) => mcpServerService.getByIdWithSecrets(item.id))
        ).toMatchObject(batch)
      } finally {
        Object.defineProperty(process, 'platform', descriptor)
      }
    })

    it('restores same-name exports with different timeouts, tool policies or metadata only once', () => {
      const base = { ...server, type: 'stdio' as const, timeout: 30 }
      const backup: CreateMcpServerDto[] = [
        base,
        { ...base, timeout: 120 },
        { ...base, longRunning: true },
        { ...base, toolSettings: { read: { enabled: true } } },
        { ...base, toolSettings: { read: { autoApprove: true } } },
        { ...base, toolSettings: { read: { enabled: false } } },
        { ...base, toolSettings: { write: { autoApprove: false } } },
        { ...base, description: 'Local' }
      ]
      const restored = mcpServerService.importMany(backup)
      expect(restored.map((item) => mcpServerService.getByIdWithSecrets(item.id))).toMatchObject(backup)
      expect(mcpServerService.list({}).items).toEqual(expect.arrayContaining(restored))
      expect(() => mcpServerService.importMany(backup)).toThrow(expect.objectContaining({ code: ErrorCode.CONFLICT }))
      expect(mcpServerService.list({}).total).toBe(backup.length)
    })

    it('ignores tool order and omitted server defaults when checking a saved import', () => {
      mcpServerService.importMany([
        { ...server, toolSettings: { read: { enabled: false }, write: { enabled: false } } }
      ])
      expect(() =>
        mcpServerService.importMany([
          {
            ...server,
            toolSettings: {
              write: { enabled: false },
              read: { enabled: false }
            },
            longRunning: false,
            tags: []
          }
        ])
      ).toThrow(expect.objectContaining({ code: ErrorCode.CONFLICT }))
    })

    it('preserves distinct connections and display names across and within imports', () => {
      mcpServerService.importMany([server, remote])
      const variants = [
        { ...server, command: 'node' },
        { ...server, args: ['other'] },
        { ...server, env: { MODE: 'prod' } },
        { ...server, env: { MODE: 'dev' } },
        { ...server, cwd: '/tmp' },
        { ...server, name: 'other' },
        { ...remote, type: 'streamableHttp' as const },
        { ...remote, baseUrl: 'https://other.example.com' },
        { ...server, headers: { Accept: 'text/plain' } },
        { ...remote, env: { MODE: 'prod' } },
        { ...remote, headers: { Accept: 'text/plain' } }
      ]
      expect(
        mcpServerService.importMany(variants).map((item) => mcpServerService.getByIdWithSecrets(item.id))
      ).toMatchObject(variants)
      expect(mcpServerService.list({}).total).toBe(variants.length + 2)
    })

    it('rejects a mixed batch with a plugin conflict before inserting any rows', async () => {
      await seedServer({ ...server, installSource: 'plugin' })
      dbh.db.transaction((tx) => {
        pluginInstallationService.upsertTx(tx, { id: 'demo', source: 'local', digest: 'digest-demo' })
        pluginComponentService.upsertTx(tx, {
          pluginId: 'demo',
          kind: 'mcp',
          componentKey: 'srv-1',
          targetId: 'srv-1',
          relativePath: '.'
        })
      })
      const before = mcpServerService.list({})
      expect(() => mcpServerService.importMany([{ ...server, name: 'new' }, server])).toThrow(
        expect.objectContaining({ code: ErrorCode.CONFLICT })
      )
      expect(mcpServerService.list({})).toEqual(before)
    })

    const kling = {
      name: '@cherry/kling',
      type: 'streamableHttp' as const,
      baseUrl: 'https://example.test/kling',
      installSource: 'manual' as const,
      isActive: false,
      isTrusted: false
    }
    const control = { ...kling, name: 'control', baseUrl: 'https://example.test/control' }
    const backup = [kling, { ...kling }, control]

    it('restores one copy of each exported configuration and rejects a second import without changing rows', () => {
      expect(mcpServerService.importMany(backup)).toMatchObject([kling, control])
      const before = mcpServerService.list({})
      expect(before.total).toBe(2)
      expect(before.items).toEqual(
        expect.arrayContaining([expect.objectContaining(kling), expect.objectContaining(control)])
      )
      expect(() => mcpServerService.importMany(backup)).toThrow(
        expect.objectContaining({
          code: ErrorCode.CONFLICT,
          message: 'MCP server already exists: @cherry/kling, control',
          details: expect.objectContaining({ identifiers: [kling.name, control.name] })
        })
      )
      expect(mcpServerService.list({})).toEqual(before)
    })

    it('reports only installed conflicts and writes nothing even with repeats in the file', () => {
      mcpServerService.importMany([control])
      const before = mcpServerService.list({})
      expect(() => mcpServerService.importMany(backup)).toThrow(
        expect.objectContaining({
          code: ErrorCode.CONFLICT,
          details: expect.objectContaining({ identifiers: [control.name] })
        })
      )
      expect(mcpServerService.list({})).toEqual(before)
    })

    it('keeps the first copy when every entry has the same configuration', () => {
      const first = { ...kling, installedAt: 100 }
      const created = mcpServerService.importMany([first, { ...kling, installedAt: 200 }])
      expect(created).toMatchObject([first])
      expect(mcpServerService.list({}).items).toEqual(created)
    })
  })

  describe('installPreset', () => {
    it.each(['make_call', 'future_famulor_tool'])(
      'keeps persisted Famulor tool %s disabled after resetting enabled',
      async (name) => {
        const row = await seedServer({
          name: BuiltinMcpServerNames.famulor,
          type: 'streamableHttp',
          baseUrl: 'https://app.famulor.io/mcp',
          command: null,
          args: null,
          env: null,
          isActive: true,
          installSource: 'builtin'
        })
        const created = mcpServerService.getById(row.id!)
        const set = (field: 'enabled' | 'autoApprove', value: boolean | null) => {
          mcpServerService.updateToolAccess(created.id, { kind: 'tool', server: created.name, name, field, value })
          return mcpServerService.getById(created.id)
        }
        const access = (server: ReturnType<typeof mcpServerService.getById>) =>
          mcpToolService.resolveExternal(server, { name })
        expect(access(created)).toEqual({ enabled: false, autoApprove: false })
        expect(access(set('enabled', true))).toEqual({ enabled: true, autoApprove: false })
        expect(access(set('autoApprove', true))).toEqual({ enabled: true, autoApprove: true })
        expect(access(set('enabled', false))).toEqual({ enabled: false, autoApprove: true })
        const reset = set('enabled', null)
        expect(reset.toolSettings?.[name]?.autoApprove).toBe(true)
        expect(access(reset)).toEqual({ enabled: false, autoApprove: true })
        expect(access(set('autoApprove', null))).toEqual({ enabled: false, autoApprove: false })
      }
    )

    it('resets Famulor read-only tool settings independently', async () => {
      const row = await seedServer({
        name: BuiltinMcpServerNames.famulor,
        type: 'streamableHttp',
        baseUrl: 'https://app.famulor.io/mcp',
        command: null,
        args: null,
        env: null,
        isActive: true,
        installSource: 'builtin'
      })
      const created = mcpServerService.getById(row.id!)
      const change = { kind: 'tool', server: created.name, name: 'list_calls', field: 'enabled', value: false } as const
      expect(
        mcpToolService.resolveExternal(mcpServerService.updateToolAccess(created.id, change), { name: 'list_calls' })
      ).toEqual({
        enabled: false,
        autoApprove: true
      })
      expect(
        mcpToolService.resolveExternal(mcpServerService.updateToolAccess(created.id, { ...change, value: null }), {
          name: 'list_calls'
        })
      ).toEqual({ enabled: true, autoApprove: true })
    })

    it('preserves filesystem prompt defaults on first install and respects later user choices', () => {
      const preset = { name: BuiltinMcpServerNames.filesystem, activate: false }
      const created = mcpServerService.installPreset(preset)
      expect(created.toolSettings).toEqual({
        write: { autoApprove: false },
        edit: { autoApprove: false },
        delete: { autoApprove: false }
      })
      const change = { kind: 'tool', server: created.name, name: 'write', field: 'autoApprove', value: true } as const
      const stored = () => mcpToolService.readTx(dbh.db, [created.id]).get(created.id)
      expect(stored()).toBeUndefined()
      mcpServerService.updateToolAccess(created.id, { ...change, value: false })
      mcpServerService.update(created.id, { isActive: true })
      expect(stored()).toEqual({ write: { autoApprove: false } })
      expect(mcpToolService.resolve(stored()?.write, { autoApprove: true }).autoApprove).toBe(false)
      mcpServerService.updateToolAccess(created.id, change)
      expect(mcpServerService.installPreset(preset).toolSettings?.write.autoApprove).toBe(true)
      mcpServerService.updateToolAccess(created.id, { ...change, field: 'enabled', value: false })
      expect(mcpServerService.updateToolAccess(created.id, { ...change, value: null }).toolSettings?.write).toEqual({
        enabled: false,
        autoApprove: false
      })
      expect(stored()).toEqual({ write: { enabled: false } })
      mcpServerService.updateToolAccess(created.id, { ...change, field: 'enabled', value: null })
      expect(stored()).toBeUndefined()
    })

    it('reuses the preset across marketplace and featured install without adopting a same-name custom server', async () => {
      const name = BuiltinMcpServerNames.python
      await seedServer({ name })

      const installed = mcpServerService.installPreset({ name, activate: false })
      expect(installed).toMatchObject({ name, isActive: false, installSource: 'builtin', type: 'inMemory' })
      expect(installed.id).not.toBe('srv-1')

      const active = mcpServerService.installPreset({ name, activate: true })
      expect(active).toMatchObject({ id: installed.id, isActive: true })
      expect(mcpServerService.installPreset({ name, activate: false })).toEqual(active)
      expect(dbh.db.select().from(mcpServerTable).where(eq(mcpServerTable.name, name)).all()).toHaveLength(2)
      expect(mcpServerService.getById('srv-1')).toMatchObject({ isActive: false, installSource: 'manual' })
    })

    it('rejects featured install for a preset that needs an external setup', () => {
      const name = BuiltinMcpServerNames.nowledgeMem
      expect(() => mcpServerService.installPreset({ name, activate: true })).toThrow(DataApiError)
      expect(dbh.db.select().from(mcpServerTable).all()).toEqual([])
    })
  })

  describe('findByConfig', () => {
    const config = {
      name: 'test-server',
      type: 'stdio' as const,
      command: 'npx',
      args: ['-y', 'my-server'],
      env: { API_KEY: 'test', OTHER: 'x' }
    }

    it('matches an existing working directory when the installer omits cwd', async () => {
      await seedServer({ ...config, cwd: '/work/app' })
      expect(mcpServerService.findByConfig(config)).toMatchObject({ id: 'srv-1', cwd: '/work/app' })
      const [created] = mcpServerService.importMany([config])
      expect(created.id).not.toBe('srv-1')
    })

    it('finds an equivalent stdio definition independent of ordinary object key order', async () => {
      await seedServer({ env: { OTHER: 'x', API_KEY: 'test' } })
      const before = dbh.db.select().from(mcpServerTable).all()
      expect(mcpServerService.findByConfig({ ...config, command: ' npx ' })?.id).toBe('srv-1')
      expect(dbh.db.select().from(mcpServerTable).all()).toEqual(before)
    })

    it.each(['sse', 'streamableHttp'] as const)(
      'finds an equivalent remote definition using effective request headers: %s',
      async (type) => {
        await seedServer({ type, baseUrl: 'https://example.com', headers: { Authorization: 'secret' } })
        expect(
          mcpServerService.findByConfig({
            name: 'test-server',
            type,
            baseUrl: 'https://example.com',
            headers: { authorization: 'secret' }
          })?.id
        ).toBe('srv-1')
        dbh.db.update(mcpServerTable).set({ headers: null }).run()
        expect(
          mcpServerService.findByConfig({
            name: 'test-server',
            type,
            baseUrl: 'https://example.com',
            headers: { 'HTTP-Referer': 'https://cherry-ai.com', 'X-Title': 'Cherry Studio' }
          })?.id
        ).toBe('srv-1')
      }
    )

    it('does not merge remote headers with different effective credentials', async () => {
      await seedServer({ type: 'sse', baseUrl: 'https://example.com', headers: { Authorization: 'secret' } })
      for (const headers of [{ authorization: 'other' }, {}, { authorization: '' }] as Record<string, string>[])
        expect(
          mcpServerService.findByConfig({ name: 'test-server', type: 'sse', baseUrl: 'https://example.com', headers })
        ).toBeUndefined()
    })

    it('distinguishes conflicting remote header aliases by their effective winner', async () => {
      await seedServer({
        type: 'sse',
        baseUrl: 'https://example.com',
        headers: { Authorization: 'one', authorization: 'two' }
      })
      expect(
        mcpServerService.findByConfig({
          name: 'test-server',
          type: 'sse',
          baseUrl: 'https://example.com',
          headers: { authorization: 'two', Authorization: 'one' }
        })
      ).toBeUndefined()
    })

    it('does not merge distinct stdio launch inputs or credentials', async () => {
      await seedServer({ env: config.env })
      const changes: Partial<Parameters<typeof mcpServerService.findByConfig>[0]>[] = [
        { name: 'other' },
        { type: 'sse' as const },
        { command: 'other' },
        { args: ['my-server', '-y'] },
        { args: [' -y', 'my-server'] },
        { env: { API_KEY: 'other', OTHER: 'x' } },
        { env: { API_KEY: 'test' } },
        { env: { API_KEY: 'test', OTHER: '' } },
        { registryUrl: 'other' },
        { dxtPath: 'other' }
      ]
      for (const change of changes) expect(mcpServerService.findByConfig({ ...config, ...change })).toBeUndefined()
    })

    it('does not merge distinct remote endpoints or transports', async () => {
      await seedServer({ type: 'sse', baseUrl: 'https://example.com/a?q=1' })
      for (const change of [
        { type: 'streamableHttp' as const, baseUrl: 'https://example.com/a?q=1' },
        { type: 'sse' as const, baseUrl: 'https://example.com/b?q=1' },
        { type: 'sse' as const, baseUrl: 'https://example.com/a?q=2' }
      ])
        expect(mcpServerService.findByConfig({ name: 'test-server', ...change })).toBeUndefined()
    })

    it('ignores fields unused by the selected transport without overwriting them', async () => {
      await seedServer({ type: 'sse', baseUrl: 'https://example.com', registryUrl: 'old', dxtPath: 'old' })
      const before = dbh.db.select().from(mcpServerTable).all()
      expect(
        mcpServerService.findByConfig({
          name: 'test-server',
          type: 'sse',
          baseUrl: 'https://example.com',
          command: 'different'
        })?.id
      ).toBe('srv-1')
      expect(dbh.db.select().from(mcpServerTable).all()).toEqual(before)
      dbh.db
        .update(mcpServerTable)
        .set({ type: 'stdio', baseUrl: null, headers: { Authorization: 'old' }, registryUrl: null, dxtPath: null })
        .run()
      expect(
        mcpServerService.findByConfig({
          name: 'test-server',
          type: 'stdio',
          command: 'npx',
          args: ['-y', 'my-server'],
          env: { API_KEY: 'test' },
          headers: { authorization: 'different' }
        })?.id
      ).toBe('srv-1')
    })

    it('matches absent transport and empty optional values according to runtime defaults', async () => {
      await seedServer({ type: null, args: null, env: null, command: '' })
      expect(
        mcpServerService.findByConfig({ name: 'test-server', type: 'stdio', args: [], env: {}, command: '' })?.id
      ).toBe('srv-1')
      dbh.db.update(mcpServerTable).set({ baseUrl: 'https://example.com' }).run()
      expect(
        mcpServerService.findByConfig({ name: 'test-server', type: 'sse', baseUrl: 'https://example.com' })?.id
      ).toBe('srv-1')
      expect(
        mcpServerService.findByConfig({ name: 'test-server', type: 'streamableHttp', baseUrl: 'https://example.com' })
      ).toBeUndefined()
      expect(mcpServerService.findByConfig({ name: 'test-server', type: 'stdio', baseUrl: '' })).toBeUndefined()
    })

    it('preserves the Windows PATH alias winner when comparing environment records', async () => {
      const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
      try {
        Object.defineProperty(process, 'platform', { value: 'win32' })
        await seedServer({ env: { Path: 'one', PATH: 'two', API_KEY: 'test' } })
        const query = (env: Record<string, string>) =>
          mcpServerService.findByConfig({
            name: 'test-server',
            type: 'stdio',
            command: 'npx',
            args: ['-y', 'my-server'],
            env
          })
        expect(query({ API_KEY: 'test', Path: 'one', PATH: 'two' })?.id).toBe('srv-1')
        expect(query({ API_KEY: 'test', PATH: 'two', Path: 'one' })).toBeUndefined()
      } finally {
        Object.defineProperty(process, 'platform', descriptor)
      }
    })

    it('searches all same-name candidates and chooses the oldest matching definition', async () => {
      await seedServer({ id: 'first', command: 'other' })
      await seedServer({ id: 'second', env: config.env })
      expect(mcpServerService.findByConfig(config)?.id).toBe('second')
      await seedServer({ id: 'a-match', env: config.env, createdAt: 0, sortOrder: 100, isActive: false })
      await seedServer({ id: 'b-match', env: config.env, createdAt: 0, sortOrder: -1, isActive: true })
      expect(mcpServerService.findByConfig(config)?.id).toBe('a-match')
      expect(dbh.db.select().from(mcpServerTable).all()).toHaveLength(4)
    })

    it('reuses ordinary definitions across source and state differences but excludes builtins', async () => {
      await seedServer({ env: config.env, installSource: 'builtin' })
      expect(mcpServerService.findByConfig(config)).toBeUndefined()
      for (const installSource of ['manual', 'protocol', 'ai_assisted', 'unknown', null] as const) {
        dbh.db.update(mcpServerTable).set({ installSource, isActive: true }).run()
        expect(mcpServerService.findByConfig(config)?.id).toBe('srv-1')
      }
      dbh.db.update(mcpServerTable).set({ type: 'inMemory' }).run()
      expect(mcpServerService.findByConfig(config)).toBeUndefined()
    })

    it('returns undefined without writing when no matching definition exists', async () => {
      expect(mcpServerService.findByConfig(config)).toBeUndefined()
      await seedServer({ command: 'other' })
      expect(mcpServerService.findByConfig(config)).toBeUndefined()
      expect(dbh.db.select().from(mcpServerTable).all()).toHaveLength(1)
    })
  })

  describe('getById', () => {
    it('should return a server when found', async () => {
      await seedServer()

      const result = mcpServerService.getById('srv-1')
      expect(result.id).toBe('srv-1')
      expect(result.name).toBe('test-server')
      expect(result.isActive).toBe(false)
      expect(typeof result.createdAt).toBe('string')
    })

    it('should throw NOT_FOUND when server does not exist', () => {
      let err: unknown
      try {
        mcpServerService.getById('non-existent')
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(DataApiError)
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })

  describe('list', () => {
    it('should return all servers when no filters', async () => {
      await seedServer({ id: 'srv-1', name: 'first' })
      await seedServer({ id: 'srv-2', name: 'second' })

      const result = mcpServerService.list({})
      expect(result.items).toHaveLength(2)
      expect(result.total).toBe(2)
    })

    it('should filter by isActive', async () => {
      await seedServer({ id: 'srv-a', isActive: true })
      await seedServer({ id: 'srv-b', isActive: false })

      const result = mcpServerService.list({ isActive: true })
      expect(result.items).toHaveLength(1)
      expect(result.items[0].isActive).toBe(true)
    })

    it('keeps managed MCP servers inactive without an installed owner across reads and writes', async () => {
      await seedServer({ id: 'orphan', installSource: 'plugin', isActive: true })
      const dto = { name: 'unowned', installSource: 'plugin', isActive: true } as const
      const created = mcpServerService.create(dto)
      const [batch] = mcpServerService.createMany([dto])

      expect(mcpServerService.getById('orphan')).toMatchObject({ isActive: false, sourcePluginEnabled: false })
      expect(created.isActive).toBe(false)
      expect(batch.isActive).toBe(false)
      expect(mcpServerService.list({ isActive: true })).toMatchObject({ items: [], total: 0 })
      expect(mcpServerService.list({ isActive: false }).total).toBe(3)
    })

    it('projects the parent gate independently from a disabled child and standalone servers', async () => {
      await seedServer({ id: 'managed', installSource: 'plugin' })
      await seedServer({ id: 'standalone', name: 'standalone', isActive: true })
      dbh.db.transaction((tx) => {
        pluginInstallationService.upsertTx(tx, { id: 'demo', source: 'local', digest: 'digest-demo' })
        pluginComponentService.upsertTx(tx, {
          pluginId: 'demo',
          kind: 'mcp',
          componentKey: 'managed',
          targetId: 'managed',
          relativePath: '.'
        })
        pluginComponentService.setEnabledByTargetTx(tx, 'mcp', 'managed', false)
      })
      expect(mcpServerService.getById('managed')).toMatchObject({ isActive: false, sourcePluginEnabled: true })
      dbh.db.transaction((tx) => pluginInstallationService.setInstallStateTx(tx, 'demo', 'installed-disabled'))
      expect(mcpServerService.list({}).items.find((row) => row.id === 'managed')).toMatchObject({
        isActive: false,
        sourcePluginEnabled: false
      })
      dbh.db.transaction((tx) => pluginInstallationService.setInstallStateTx(tx, 'demo', 'installed-enabled'))
      expect(mcpServerService.getById('managed')).toMatchObject({ isActive: false, sourcePluginEnabled: true })
      expect(mcpServerService.getById('standalone').sourcePluginEnabled).toBeUndefined()
      expect(mcpServerService.update('standalone', { isActive: false }).isActive).toBe(false)
    })

    it('should filter by type', async () => {
      await seedServer({ id: 'srv-stdio', type: 'stdio' })
      await seedServer({ id: 'srv-sse', type: 'sse' })

      const result = mcpServerService.list({ type: 'sse' })
      expect(result.items).toHaveLength(1)
      expect(result.items[0].type).toBe('sse')
    })
  })

  describe('create', () => {
    it('should create and return server', async () => {
      const result = mcpServerService.create({ name: 'test-server', command: 'npx' })
      expect(result.name).toBe('test-server')

      const rows = await dbh.db.select().from(mcpServerTable)
      expect(rows).toHaveLength(1)
    })

    it('should throw validation error when name is empty', () => {
      let err: unknown
      try {
        mcpServerService.create({ name: '' })
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(DataApiError)
      expect(err).toMatchObject({ code: ErrorCode.VALIDATION_ERROR })
    })

    it('should throw validation error when name is whitespace only', () => {
      expect(() => mcpServerService.create({ name: '   ' })).toThrow(DataApiError)
    })

    it('accepts an enabled QVeris server without an API key (OAuth sign-in by default)', () => {
      const created = mcpServerService.create({
        name: '@cherry/qveris',
        type: 'inMemory',
        env: { QVERIS_API_KEY: '' },
        isActive: true
      })
      expect(created.isActive).toBe(true)
    })
  })

  describe('createMany', () => {
    it('creates all servers atomically and preserves request order', () => {
      const result = mcpServerService.createMany([
        { name: 'first', command: 'uvx' },
        { name: 'second', command: 'npx' }
      ])

      expect(result.map((server) => server.name)).toEqual(['first', 'second'])
      expect(dbh.db.select().from(mcpServerTable).all()).toHaveLength(2)
    })

    it('accepts a name that already exists, like create and update do', async () => {
      await seedServer({ name: 'existing' })

      const created = mcpServerService.createMany([
        { name: 'new-server', command: 'uvx' },
        { name: 'existing', command: 'npx' }
      ])

      expect(created.map((server) => server.name)).toEqual(['new-server', 'existing'])
      const rows = dbh.db.select().from(mcpServerTable).all()
      expect(rows.map((row) => row.name).sort()).toEqual(['existing', 'existing', 'new-server'])
    })

    it('accepts duplicate names within the request', () => {
      const created = mcpServerService.createMany([{ name: 'duplicate' }, { name: 'duplicate' }])

      expect(created).toHaveLength(2)
      expect(dbh.db.select().from(mcpServerTable).all()).toHaveLength(2)
    })
  })

  describe('update', () => {
    it('should update and return server', async () => {
      await seedServer()

      const result = mcpServerService.update('srv-1', { name: 'updated-name' })
      expect(result.name).toBe('updated-name')

      const [row] = await dbh.db.select().from(mcpServerTable).where(eq(mcpServerTable.id, 'srv-1'))
      expect(row.name).toBe('updated-name')
    })

    it('should throw NOT_FOUND when updating non-existent server', () => {
      let err: unknown
      try {
        mcpServerService.update('non-existent', { name: 'x' })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })

    it('should throw validation error when name is set to empty', async () => {
      await seedServer()

      let err: unknown
      try {
        mcpServerService.update('srv-1', { name: '' })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.VALIDATION_ERROR })
    })

    it('enables QVeris without an API key since OAuth sign-in is a valid configuration', async () => {
      await seedServer({ name: '@cherry/qveris', type: 'inMemory', env: { QVERIS_API_KEY: '' }, isActive: false })

      expect(mcpServerService.update('srv-1', { isActive: true }).isActive).toBe(true)
    })
  })

  describe('delete', () => {
    it('should delete an existing server', async () => {
      await seedServer()

      expect(mcpServerService.delete('srv-1')).toBeUndefined()

      const rows = await dbh.db.select().from(mcpServerTable)
      expect(rows).toHaveLength(0)
    })

    it('should throw NOT_FOUND when deleting non-existent server', () => {
      let err: unknown
      try {
        mcpServerService.delete('non-existent')
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ code: ErrorCode.NOT_FOUND })
    })
  })

  describe('findByIdOrName', () => {
    it('should return server when found by id', async () => {
      await seedServer()

      const result = mcpServerService.findByIdOrName('srv-1')
      expect(result).toBeDefined()
      expect(result!.id).toBe('srv-1')
    })

    it('should fall back to name lookup when id not found', async () => {
      await seedServer({ id: 'srv-x', name: 'my-server' })

      const result = mcpServerService.findByIdOrName('my-server')
      expect(result).toBeDefined()
      expect(result!.name).toBe('my-server')
    })

    it('should return undefined when not found by id or name', async () => {
      const result = mcpServerService.findByIdOrName('non-existent')
      expect(result).toBeUndefined()
    })

    it('does not guess when several servers share the name', async () => {
      await seedServer({ id: 'srv-a', name: 'github' })
      await seedServer({ id: 'srv-b', name: 'github' })

      expect(mcpServerService.findByIdOrName('github')).toBeUndefined()
      expect(mcpServerService.findByIdOrName('srv-b')!.id).toBe('srv-b')
    })
  })

  describe('reorder', () => {
    it('should update sortOrder for each server in a transaction', async () => {
      await seedServer({ id: 'srv-a', name: 'A', sortOrder: 0 })
      await seedServer({ id: 'srv-b', name: 'B', sortOrder: 0 })
      await seedServer({ id: 'srv-c', name: 'C', sortOrder: 0 })

      mcpServerService.reorder(['srv-c', 'srv-a', 'srv-b'])

      const rows = await dbh.db.select().from(mcpServerTable)
      const byId = new Map(rows.map((r) => [r.id, r]))
      expect(byId.get('srv-c')!.sortOrder).toBe(0)
      expect(byId.get('srv-a')!.sortOrder).toBe(1)
      expect(byId.get('srv-b')!.sortOrder).toBe(2)
    })

    it('should handle empty array', () => {
      expect(mcpServerService.reorder([])).toBeUndefined()
    })
  })

  describe('plugin ownership protection and internal projection updates', () => {
    it('rejects sourcePluginId in CreateMcpServerSchema, UpdateMcpServerSchema, and DataApi handlers', async () => {
      expect(() =>
        CreateMcpServerSchema.parse({
          name: 'Spoofed Server',
          type: 'stdio',
          command: 'node',
          sourcePluginId: 'acme-tools'
        })
      ).toThrow()

      expect(() =>
        UpdateMcpServerSchema.parse({
          name: 'Updated Name',
          sourcePluginId: 'acme-tools'
        })
      ).toThrow()

      await expect(
        mcpServerHandlers['/mcp-servers'].POST({
          body: {
            name: 'Spoofed Handler Server',
            type: 'stdio',
            command: 'node',
            sourcePluginId: 'acme-tools'
          } as never,
          query: undefined,
          params: {} as never
        })
      ).rejects.toThrow()

      const created = mcpServerService.create({ name: 'User Server', type: 'stdio', command: 'node' })
      await expect(
        mcpServerHandlers['/mcp-servers/:id'].PATCH({
          params: { id: created.id },
          body: {
            name: 'Updated User Server',
            sourcePluginId: 'acme-tools'
          } as never,
          query: undefined
        })
      ).rejects.toThrow()
    })

    it('strips plugin projection fields in service create, createMany, and update', () => {
      const created = mcpServerService.create({
        name: 'Direct Service Create',
        type: 'stdio',
        command: 'node',
        sourcePluginId: 'acme-tools',
        sourcePluginEnabled: true
      } as never)
      expect(created.sourcePluginId).toBeUndefined()

      const batch = mcpServerService.createMany([
        {
          name: 'Direct Service Batch',
          type: 'stdio',
          command: 'node',
          sourcePluginId: 'acme-tools',
          sourcePluginEnabled: true
        } as never
      ])
      expect(batch[0].sourcePluginId).toBeUndefined()

      const updated = mcpServerService.update(created.id, {
        name: 'Direct Service Updated',
        sourcePluginId: 'acme-tools',
        sourcePluginEnabled: true
      } as never)
      expect(updated.sourcePluginId).toBeUndefined()

      expect(pluginComponentService.getByTarget('mcp', created.id)).toBeNull()
    })

    it('clears omitted transport and credential fields in updatePluginProjectedTx while keeping server id', () => {
      const dbService = application.get('DbService')
      const created = dbService.withWriteTx((tx) =>
        mcpServerService.createPluginProjectedTx(tx, {
          name: 'Plugin Remote',
          type: 'streamableHttp',
          reference: 'plugin:acme-tools:remote',
          baseUrl: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer secret-token' },
          isActive: true
        })
      )

      const updated = dbService.withWriteTx((tx) =>
        mcpServerService.updatePluginProjectedTx(tx, created.id, {
          name: 'Plugin Local',
          type: 'stdio',
          reference: 'plugin:acme-tools:remote',
          command: 'npx',
          args: ['-y', '@acme/mcp'],
          cwd: '/tmp/plugin-data',
          isActive: false
        })
      )

      expect(updated.id).toBe(created.id)
      expect(updated.baseUrl).toBeUndefined()
      expect(updated.headers).toBeUndefined()
      expect(updated.command).toBe('npx')
      expect(updated.cwd).toBe('/tmp/plugin-data')

      const backToRemote = dbService.withWriteTx((tx) =>
        mcpServerService.updatePluginProjectedTx(tx, created.id, {
          name: 'Plugin Remote No Auth',
          type: 'streamableHttp',
          reference: 'plugin:acme-tools:remote',
          baseUrl: 'https://example.com/v2/mcp',
          isActive: true
        })
      )

      expect(backToRemote.id).toBe(created.id)
      expect(backToRemote.command).toBeUndefined()
      expect(backToRemote.args).toBeUndefined()
      expect(backToRemote.env).toBeUndefined()
      expect(backToRemote.cwd).toBeUndefined()
      expect(backToRemote.headers).toBeUndefined()
      expect(backToRemote.baseUrl).toBe('https://example.com/v2/mcp')
    })

    it('keeps masked OAuth credentials only for the same target and emits the original URL partition', async ({
      onTestFinished
    }) => {
      const baseUrl = 'https://example.test/mcp?token=fixture-url'
      const oauth = { clientId: 'client', clientSecret: 'fixture-client-secret' }
      const { id } = mcpServerService.create({ name: 'remote', type: 'sse', baseUrl, oauth })
      const response = await mcpServerHandlers['/mcp-servers/:id'].GET({
        params: { id },
        query: undefined,
        body: undefined
      })
      const saved = 'data' in response ? response.data : response
      expect(saved.oauth?.clientSecret).toBe('••••••••')
      expect(mcpServerService.list({}).items.find((item) => item.id === id)?.oauth).toEqual(saved.oauth)
      expect(dbh.db.select().from(mcpServerTable).where(eq(mcpServerTable.id, id)).get()?.oauth?.clientSecret).toMatch(
        /^__cherry_vault_v1__:/
      )
      expect(() => application.get('VaultService').revealSecret('mcp', id + '/oauth/clientSecret')).toThrow(
        'cannot be revealed'
      )
      mcpServerService.update(id, { baseUrl: saved.baseUrl, oauth: saved.oauth })
      mcpServerService.update(id, { name: 'renamed' })
      const otherUrl = 'https://other.test/mcp'
      for (const patch of [
        { baseUrl: otherUrl },
        { baseUrl: otherUrl, oauth: saved.oauth },
        { baseUrl: baseUrl.replace('fixture-url', 'different') },
        { baseUrl: otherUrl + '?x=••••••••' },
        { oauth: { ...saved.oauth, clientId: 'different' } },
        { oauth: { ...saved.oauth, authServerMetadataUrl: 'https://other.test/meta' } },
        { oauth: { ...saved.oauth, clientSecret: '••••••••changed' } }
      ])
        expect(() => mcpServerService.update(id, patch)).toThrow()
      expect(() =>
        application.get('DbService').withWriteTx((tx) =>
          mcpServerService.updatePluginProjectedTx(tx, id, {
            name: 'projected',
            type: 'sse',
            reference: 'plugin:sample:remote',
            baseUrl: otherUrl,
            isActive: false
          })
        )
      ).toThrow()
      expect(mcpServerService.getByIdWithSecrets(id)).toMatchObject({ baseUrl, oauth })
      const changed = vi.fn()
      const subscription = mcpServerService.onChanged(changed)
      onTestFinished(() => subscription.dispose())
      mcpServerService.update(id, { baseUrl: otherUrl, oauth: { ...oauth, clientSecret: 'replacement' } })
      expect(changed).toHaveBeenCalledWith({
        serverId: id,
        kind: 'updated',
        reconnect: true,
        previousOAuthStorageKey: oauthStorageKey(baseUrl, oauth)
      })
      expect(mcpServerService.getByIdWithSecrets(id).oauth?.clientSecret).toBe('replacement')
      mcpServerService.update(id, { oauth: { clientId: 'client' } })
      expect(mcpServerService.getByIdWithSecrets(id).oauth).toEqual({ clientId: 'client' })
      expect(
        dbh.db
          .select()
          .from(vaultSecretTable)
          .where(eq(vaultSecretTable.secretKey, id + '/oauth/clientSecret'))
          .get()
      ).toBeUndefined()
      expect(() => mcpServerService.update(id, { oauth: saved.oauth })).toThrow()
    })

    it('creates, updates, compares, and clears per-server oauth configuration in SQLite', () => {
      const created = mcpServerService.create({
        name: 'OAuth MCP',
        type: 'streamableHttp',
        baseUrl: 'https://mcp.example.com/mcp',
        oauth: {
          clientId: 'my-client',
          clientSecret: 'my-secret',
          callbackPort: 8080,
          scopes: 'read write',
          authServerMetadataUrl: 'https://auth.example.com/.well-known/openid-configuration'
        }
      })

      expect(created.oauth).toEqual({
        clientId: 'my-client',
        clientSecret: '••••••••',
        callbackPort: 8080,
        scopes: 'read write',
        authServerMetadataUrl: 'https://auth.example.com/.well-known/openid-configuration'
      })

      expect(
        mcpServerService.findByConfig({
          name: 'OAuth MCP',
          type: 'streamableHttp',
          baseUrl: 'https://mcp.example.com/mcp',
          oauth: { clientId: 'other-client' }
        })
      ).toBeUndefined()

      expect(
        mcpServerService.findByConfig({
          name: 'OAuth MCP',
          type: 'streamableHttp',
          baseUrl: 'https://mcp.example.com/mcp',
          oauth: { ...created.oauth, clientSecret: 'my-secret' }
        })?.id
      ).toBe(created.id)

      const cleared = mcpServerService.update(created.id, { oauth: {} })
      expect(cleared.oauth).toBeUndefined()
      const row = dbh.db.select().from(mcpServerTable).where(eq(mcpServerTable.id, created.id)).get()
      expect(row?.oauth).toBeNull()
    })
  })

  describe('corrupt JSON column tolerance', () => {
    it('does not fail GET /mcp-servers or list() when one row has empty or truncated JSON columns', async () => {
      await seedServer({ id: 'healthy-1', name: 'healthy-server', args: ['-y', 'good'], env: { OK: '1' } })
      await seedServer({ id: 'corrupt-1', name: 'corrupt-server' })

      dbh.sqlite
        .prepare(
          `UPDATE mcp_server
           SET args = '',
               env = '{truncated',
               headers = '   ',
               tags = '[unterminated',
               config_sample = '',
               skill_permissions = '{bad'
           WHERE id = ?`
        )
        .run('corrupt-1')

      const listed = mcpServerService.list({})
      expect(listed.total).toBe(2)
      expect(listed.items.find((s) => s.id === 'healthy-1')).toMatchObject({
        name: 'healthy-server',
        args: ['-y', 'good'],
        env: { OK: '••••••••' }
      })
      const corrupt = listed.items.find((s) => s.id === 'corrupt-1')
      expect(corrupt).toBeDefined()
      expect(corrupt?.args).toBeUndefined()
      expect(corrupt?.env).toBeUndefined()
      expect(corrupt?.headers).toBeUndefined()
      expect(corrupt?.tags).toBeUndefined()
      expect(corrupt?.configSample).toBeUndefined()
      expect(corrupt?.skillPermissions).toBeUndefined()

      const response = await mcpServerHandlers['/mcp-servers'].GET({
        query: {},
        params: {} as never,
        body: undefined
      })
      const payload = 'data' in response ? response.data : response
      expect(payload.total).toBe(2)
      expect(payload.items.map((s) => s.id).sort()).toEqual(['corrupt-1', 'healthy-1'])
    })

    it('allows getById(), update() repair, and delete() on a row with unparseable JSON columns', async () => {
      await seedServer({ id: 'healthy-2', name: 'healthy-server' })
      await seedServer({ id: 'corrupt-2', name: 'corrupt-server' })

      dbh.sqlite
        .prepare(`UPDATE mcp_server SET args = '', env = '{broken', config_sample = '' WHERE id = ?`)
        .run('corrupt-2')

      const read = mcpServerService.getById('corrupt-2')
      expect(read.id).toBe('corrupt-2')
      expect(read.args).toBeUndefined()
      expect(read.env).toBeUndefined()
      expect(read.configSample).toBeUndefined()

      const repaired = mcpServerService.update('corrupt-2', {
        args: ['--repaired'],
        env: { FIXED: 'true' }
      })
      expect(repaired.args).toEqual(['--repaired'])
      expect(repaired.env).toEqual({ FIXED: '••••••••' })
      expect(mcpServerService.getByIdWithSecrets(repaired.id).env).toEqual({ FIXED: 'true' })

      dbh.sqlite.prepare(`UPDATE mcp_server SET headers = '{broken' WHERE id = ?`).run('corrupt-2')
      expect(() => mcpServerService.delete('corrupt-2')).not.toThrow()
      expect(mcpServerService.list({}).items.map((s) => s.id)).toEqual(['healthy-2'])
    })

    it('fails closed (effective isActive=false) when env or skill_permissions is truncated until repaired', async () => {
      await seedServer({
        id: 'fs-1',
        name: '@cherry/filesystem',
        type: 'inMemory',
        isActive: true,
        env: { WORKSPACE_ROOT: '/custom/root' }
      })
      await seedServer({
        id: 'perm-1',
        name: 'remote-skills',
        isActive: true,
        skillPermissions: { 'skill://secret/SKILL.md': 'disabled' }
      })
      await seedServer({
        id: 'healthy-active',
        name: 'healthy-active',
        isActive: true
      })

      dbh.sqlite.prepare(`UPDATE mcp_server SET env = '{"WORKSPACE_ROOT":"/custom' WHERE id = ?`).run('fs-1')
      dbh.sqlite
        .prepare(`UPDATE mcp_server SET skill_permissions = '{"skill://secret/SKILL.md":"dis' WHERE id = ?`)
        .run('perm-1')

      expect(mcpServerService.getById('fs-1').isActive).toBe(false)
      expect(mcpServerService.getById('perm-1').isActive).toBe(false)
      expect(mcpServerService.list({ isActive: true }).items.map((s) => s.id)).toEqual(['healthy-active'])
      expect(
        mcpServerService
          .list({})
          .items.map((s) => s.id)
          .sort()
      ).toEqual(['fs-1', 'healthy-active', 'perm-1'])

      const repairedFs = mcpServerService.update('fs-1', { env: { WORKSPACE_ROOT: '/custom/root' } })
      expect(repairedFs.isActive).toBe(true)
      expect(repairedFs.env).toEqual({ WORKSPACE_ROOT: '••••••••root' })
      expect(mcpServerService.getByIdWithSecrets(repairedFs.id).env).toEqual({ WORKSPACE_ROOT: '/custom/root' })

      const repairedPerm = mcpServerService.update('perm-1', {
        skillPermissions: { 'skill://secret/SKILL.md': 'disabled' }
      })
      expect(repairedPerm.isActive).toBe(true)
      expect(repairedPerm.skillPermissions).toEqual({ 'skill://secret/SKILL.md': 'disabled' })
      expect(
        mcpServerService
          .list({ isActive: true })
          .items.map((s) => s.id)
          .sort()
      ).toEqual(['fs-1', 'healthy-active', 'perm-1'])

      // Embedded NUL after valid JSON passes SQLite json_valid() but fails JS JSON.parse(): must fail closed too.
      dbh.sqlite
        .prepare(`UPDATE mcp_server SET env = ? WHERE id = ?`)
        .run('{"WORKSPACE_ROOT":"/custom/root"}\0', 'fs-1')
      dbh.sqlite
        .prepare(`UPDATE mcp_server SET skill_permissions = ? WHERE id = ?`)
        .run('{"skill://secret/SKILL.md":"disabled"}\0', 'perm-1')
      expect(mcpServerService.getById('fs-1').isActive).toBe(false)
      expect(mcpServerService.getById('perm-1').isActive).toBe(false)
      expect(mcpServerService.list({ isActive: true }).items.map((s) => s.id)).toEqual(['healthy-active'])
    })
  })
})
