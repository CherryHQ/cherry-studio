import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { McpServer } from '@modelcontextprotocol/server'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { CLI_INSTALL_TOOL_NAME, registerCliTools } from '@main/ai/mcp/servers/cherryCliTools'
import { BaseService } from '@main/core/lifecycle'
import type * as ShellEnvModule from '@main/utils/shellEnv'
import { LOCAL_CLI_AGENT_PRESETS } from '@shared/ai/localAgent'

import { BinaryManager } from '../BinaryManager'

const { shellEnvRef } = vi.hoisted(() => ({
  shellEnvRef: { current: {} }
}))

vi.mock('@main/utils/shellEnv', async (importOriginal) => {
  const actual = await importOriginal<typeof ShellEnvModule>()
  const getSandboxEnv = async () => ({ ...shellEnvRef.current })
  return {
    ...actual,
    getInteractiveShellEnv: vi.fn(getSandboxEnv),
    getRawShellEnv: vi.fn(getSandboxEnv),
    getShellEnv: vi.fn(getSandboxEnv),
    refreshShellEnv: vi.fn(getSandboxEnv)
  }
})

const describeFakeMise = process.platform === 'win32' ? describe.skip : describe

describeFakeMise('BinaryManager fake-mise integration', () => {
  let tempDir: string
  let misePath: string

  beforeEach(() => {
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-fake-mise-'))
    misePath = path.join(tempDir, 'mise')
    const binDir = path.join(tempDir, 'bin')
    fs.mkdirSync(binDir)
    fs.symlinkSync(process.execPath, path.join(binDir, 'node'))
    shellEnvRef.current = {
      HOME: tempDir,
      PATH: binDir,
      TMPDIR: tempDir,
      FAKE_MISE_ROOT: tempDir
    }
    vi.mocked(application.getPath).mockImplementation((key: string, filename?: string) => {
      const base =
        key === 'feature.binary.data' ? tempDir : key === 'cherry.bin' ? path.join(tempDir, 'bundled') : `/mock/${key}`
      return filename ? path.join(base, filename) : base
    })

    const script = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const root = ${JSON.stringify('${FAKE_MISE_ROOT}')}
const actualRoot = process.env.FAKE_MISE_ROOT || root
const statePath = path.join(actualRoot, 'fake-installed-tools.json')
const shimsDir = path.join(actualRoot, 'shims')
const readState = () => fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {}
const writeState = (state) => fs.writeFileSync(statePath, JSON.stringify(state))
const [command, ...args] = process.argv.slice(2)
const state = readState()
if (command === 'use') {
  const spec = args.at(-1)
  const at = spec.lastIndexOf('@')
  const tool = at > 0 ? spec.slice(0, at) : spec
  const version = at > 0 && spec.slice(at + 1) !== 'latest' ? spec.slice(at + 1) : '1.2.3'
  state[tool] = [
    ...(state[tool] ?? []).filter((entry) => entry.version !== version).map((entry) => ({ ...entry, active: false })),
    { version, active: true }
  ]
  fs.mkdirSync(shimsDir, { recursive: true })
  const name = tool.replace(/^core:/, '').split(':').at(-1)
  const shim = path.join(shimsDir, name)
  fs.writeFileSync(shim, '#!/bin/sh\\nexit 0\\n')
  fs.chmodSync(shim, 0o755)
  writeState(state)
} else if (command === 'ls') {
  // Match real mise: no-arg 'ls --json' returns an object keyed by spec, while
  // 'ls --json <spec>' returns a bare array of that spec's installs ([] if none).
  const tool = args.at(-1) === '--json' ? undefined : args.at(-1)
  process.stdout.write(JSON.stringify(tool === undefined ? state : (state[tool] ?? [])))
} else if (command === 'which') {
  const tool = args[0]
  const key = Object.keys(state).find((candidate) => candidate.replace(/^core:/, '').split(':').at(-1) === tool)
  if (!key) process.exit(1)
  process.stdout.write(path.join(shimsDir, tool) + '\\n')
} else if (command === 'uninstall') {
  const tool = args.at(-1)
  const name = tool.replace(/^core:/, '').split(':').at(-1)
  delete state[tool]
  fs.rmSync(path.join(shimsDir, name), { force: true })
  writeState(state)
} else if (command === 'prune') {
  const tool = args[0]
  state[tool] = (state[tool] ?? []).filter((entry) => entry.active)
  writeState(state)
} else if (command !== 'reshim' && command !== 'unuse') {
  process.stderr.write('unsupported command: ' + command)
  process.exit(2)
}
`.replace(JSON.stringify('${FAKE_MISE_ROOT}'), JSON.stringify(tempDir))

    fs.writeFileSync(misePath, script, { mode: 0o755 })
  })

  afterEach(() => {
    MockApplicationUtils.resetServices()
    shellEnvRef.current = {}
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  const createService = () => {
    const service = new BinaryManager()
    ;(service as any).miseBin = misePath
    ;(service as any).isolatedEnv = { env: { ...shellEnvRef.current }, usesDefaultChinaPipIndex: false }
    return service
  }

  it('skips a PATH symlink into the old managed installation and finds the next system command', async () => {
    const legacy = path.join(tempDir, 'legacy')
    const aliasDir = path.join(tempDir, 'bin')
    const systemDir = path.join(tempDir, 'system')
    fs.mkdirSync(legacy)
    fs.mkdirSync(systemDir)
    const commands = LOCAL_CLI_AGENT_PRESETS.map((preset) => preset.executable)
    for (const name of commands) {
      const managed = path.join(legacy, name)
      fs.writeFileSync(managed, '', { mode: 0o755 })
      fs.writeFileSync(path.join(systemDir, name), '', { mode: 0o755 })
      fs.symlinkSync(managed, path.join(aliasDir, name))
    }
    shellEnvRef.current = { PATH: [`${aliasDir}${path.sep}`, systemDir].join(path.delimiter) }
    vi.mocked(application.getPath).mockImplementation((key, filename) =>
      path.join(key === 'feature.binary.data' ? legacy : path.join(tempDir, key), filename ?? '')
    )
    const service = new BinaryManager()
    const installed = await service.getToolSnapshots(commands)
    for (const name of commands) {
      expect(installed[name].availability).toEqual({ source: 'system', path: path.join(systemDir, name) })
    }
    fs.rmSync(systemDir, { recursive: true })
    const removed = await service.getToolSnapshots(commands)
    for (const name of commands) expect(removed[name].availability).toEqual({ source: 'none' })
  })

  it('returns a real MCP tool error for an unmet bundled target and recovers on a name-only request', async () => {
    const bundledDir = path.join(tempDir, 'bundled')
    fs.mkdirSync(bundledDir)
    fs.writeFileSync(path.join(bundledDir, 'uv'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    fs.writeFileSync(path.join(bundledDir, '.uv-version'), '0.11.16')
    const service = createService()
    MockApplicationUtils.setService('BinaryManager', service)
    const preferenceSet = vi.mocked(application.get('PreferenceService').set)
    preferenceSet.mockClear()
    const client = await connectMcpTestClient(() => {
      const server = new McpServer({ name: 'bundled-version-test', version: '1.0.0' })
      registerCliTools(server)
      return server
    })
    try {
      const result = await client.callTool({
        name: CLI_INSTALL_TOOL_NAME,
        arguments: { name: 'uv', tool: 'uv', requestedVersion: '0.13.4' }
      })
      const error =
        'Cannot satisfy uv@0.13.4: source=bundled; bundled version=0.11.16. The requested version could not be verified as an exact semantic-version match. Omit the version target (requestedVersion in cli_install) to use the bundled copy, or update/reinstall Cherry Studio; bundled tools cannot be updated independently.'
      expect(result.isError).toBe(true)
      expect(result.content).toContainEqual(
        expect.objectContaining({ type: 'text', text: expect.stringContaining(error) })
      )
      // A failed record carries its monotonic seq stamp, so a consumer holding
      // one failure's diagnostic can tell it from a later failure of the tool.
      expect((await service.getToolSnapshots(['uv'])).uv.operation).toEqual({
        status: 'failed',
        action: 'install',
        error,
        targetVersion: '0.13.4',
        seq: expect.any(Number)
      })
      await expect(service.getToolInventory()).resolves.toContainEqual({
        name: 'uv',
        recipe: 'uv',
        status: 'failed',
        version: '0.11.16'
      })

      const recovered = await client.callTool({ name: CLI_INSTALL_TOOL_NAME, arguments: { name: 'uv', tool: 'uv' } })
      expect(recovered.isError).toBeFalsy()
      expect(recovered.content).toContainEqual(
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('"ready"')
        })
      )
      expect((await service.getToolSnapshots(['uv'])).uv.operation).toBeUndefined()
      expect(fs.existsSync(path.join(tempDir, 'fake-installed-tools.json'))).toBe(false)
      expect(fs.existsSync(path.join(tempDir, 'shims', 'uv'))).toBe(false)
      expect(preferenceSet).not.toHaveBeenCalled()
    } finally {
      await client.close()
    }
  })

  it('installs, snapshots, and removes through the production process runner', async () => {
    const service = createService()

    await expect(service.installByName({ name: 'fd' })).resolves.toBeUndefined()
    expect(MockMainPreferenceServiceUtils.getPreferenceValue('feature.binary.tools')).toEqual([])
    await expect(service.getToolSnapshots(['fd'])).resolves.toEqual({
      fd: {
        name: 'fd',
        availability: {
          source: 'mise',
          path: path.join(tempDir, 'shims', 'fd'),
          version: '1.2.3'
        },
        application: { status: 'applied', version: '1.2.3' }
      }
    })

    await expect(service.installByName({ name: 'fd', targetVersion: '2.0.0' })).resolves.toBeUndefined()
    expect(JSON.parse(fs.readFileSync(path.join(tempDir, 'fake-installed-tools.json'), 'utf8'))).toEqual({
      fd: [{ version: '2.0.0', active: true }]
    })

    await expect(service.removeTool({ name: 'fd' })).resolves.toEqual({ status: 'removed' })
    expect(MockMainPreferenceServiceUtils.getPreferenceValue('feature.binary.tools')).toEqual([])
    expect(fs.existsSync(path.join(tempDir, 'shims', 'fd'))).toBe(false)

    const shimsDir = path.join(tempDir, 'shims')
    fs.mkdirSync(shimsDir, { recursive: true })
    fs.writeFileSync(
      path.join(tempDir, 'fake-installed-tools.json'),
      JSON.stringify({
        'core:node': [{ version: '22.23.1', active: true }]
      })
    )
    fs.writeFileSync(path.join(shimsDir, 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })

    // node is a custom runtime (not in the fixed catalog). Custom Add persists the
    // definition and adopts the already-applied runtime without rewriting the
    // persisted definition with the resolved version, so no requestedVersion is stored.
    await expect(service.addCustomTool({ name: 'node', tool: 'core:node' })).resolves.toBeUndefined()
    expect(MockMainPreferenceServiceUtils.getPreferenceValue('feature.binary.tools')).toEqual([
      { name: 'node', tool: 'core:node' }
    ])
    await expect(service.getToolSnapshots(['node'])).resolves.toMatchObject({
      node: { application: { status: 'applied', version: '22.23.1' } }
    })

    // Custom Add commits the portable definition before probing the backend. A
    // malformed listing therefore becomes a retryable failed operation, not a
    // rolled-back Add.
    fs.writeFileSync(path.join(tempDir, 'fake-installed-tools.json'), 'not json')
    await expect(service.addCustomTool({ name: 'mytool', tool: 'mytool' })).resolves.toBeUndefined()
    expect(MockMainPreferenceServiceUtils.getPreferenceValue('feature.binary.tools')).toEqual([
      { name: 'node', tool: 'core:node' },
      { name: 'mytool', tool: 'mytool' }
    ])
    expect(MockMainCacheServiceUtils.getCacheValue('feature.binary.install_states')).toMatchObject({
      mytool: { status: 'failed', action: 'install' }
    })

    fs.writeFileSync(
      path.join(tempDir, 'fake-installed-tools.json'),
      JSON.stringify({ 'core:node': [{ version: '22.23.1', active: true }] })
    )
    await expect(service.installByName({ name: 'mytool' })).resolves.toBeUndefined()
    await expect(service.removeTool({ name: 'mytool' })).resolves.toEqual({ status: 'removed' })
    expect(MockMainPreferenceServiceUtils.getPreferenceValue('feature.binary.tools')).toEqual([
      { name: 'node', tool: 'core:node' }
    ])
    expect(fs.existsSync(path.join(tempDir, 'shims', 'mytool'))).toBe(false)
  })
})
