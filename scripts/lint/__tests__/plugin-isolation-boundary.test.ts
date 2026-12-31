import { describe, expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

describe('plugin isolation import boundaries', () => {
  it('routes renderer GenUI documents through the plugin entry while keeping icons and independent views available', () => {
    const direct = "import { GenUiRenderer } from '@cherrystudio/ui/gen-ui'"
    const bypass = {
      'src/renderer/components/plugins/NewBadge.tsx': direct,
      'src/renderer/pages/agents/Shortcut.tsx': direct.replace('GenUiRenderer', 'GenUiRenderer as Render'),
      'src/renderer/services/plugins/Custom.tsx':
        "import * as ui from '@cherrystudio/ui/gen-ui'\nexport const Page = ui.GenUiRenderer"
    }
    const { diagnostics } = lintSources({
      ...bypass,
      'src/renderer/components/plugins/SurfaceDocument.tsx': direct,
      'src/renderer/components/chat/messages/tools/genUi/MessageGenUi.tsx': direct,
      'src/renderer/pages/settings/GenUiSettings.tsx': direct,
      'src/renderer/components/plugins/__tests__/Replay.test.tsx': direct,
      'src/renderer/components/plugins/Artwork.tsx': direct.replace('GenUiRenderer', 'GenUiIcon'),
      'plugins/example/src/ui/main.tsx': "import './page.css'"
    })
    const violations = diagnostics.filter((d) => d.code === 'eslint(no-restricted-imports)')
    expect(violations.map((d) => d.filename).sort()).toEqual(Object.keys(bypass).sort())
    for (const violation of violations) expect(violation.help).toContain('SurfaceDocument')
  })

  it('shares MCP core data types without exposing server factories or transports in the protocol', () => {
    const { diagnostics } = lintSources({
      'packages/protocol/src/domain/mcp.ts': [
        "import type { ToolSchema } from '@modelcontextprotocol/core'",
        "import type { Skill } from '@modelcontextprotocol/core/ext/skills'",
        "import { PromptSchema } from '@modelcontextprotocol/core'",
        "import type { Client } from '@modelcontextprotocol/client'",
        "import type { Server } from '@main/services/private'",
        "import type { Transport } from '@modelcontextprotocol/server/stdio'",
        "import type { McpServerFactory } from '@modelcontextprotocol/server'",
        "import type * as Events from '@modelcontextprotocol/server/ext/events'"
      ].join('\n'),
      'packages/protocol/src/domain/other.ts': "import type { ToolSchema } from '@modelcontextprotocol/core'"
    })
    expect(
      diagnostics
        .filter((d) => d.code === 'eslint(no-restricted-imports)')
        .map((d) => [d.filename, d.labels[0].span.line])
        .sort()
    ).toEqual([
      ['packages/protocol/src/domain/mcp.ts', 3],
      ['packages/protocol/src/domain/mcp.ts', 4],
      ['packages/protocol/src/domain/mcp.ts', 5],
      ['packages/protocol/src/domain/mcp.ts', 6],
      ['packages/protocol/src/domain/mcp.ts', 7],
      ['packages/protocol/src/domain/mcp.ts', 8],
      ['packages/protocol/src/domain/other.ts', 1]
    ])
  })

  it('allows the Vite adapter only in build configuration and keeps sibling implementations private', () => {
    const adapter = "import '@cherrystudio/plugin-cli/vite'"
    const { diagnostics } = lintSources({
      'plugins/demo/vite.config.ts': adapter,
      'plugins/demo/src/server/index.ts': adapter,
      'plugins/demo/src/worker/index.ts': "import '@cherrystudio/plugin-sdk/build'",
      'plugins/bare/vite.config.ts': "import '@cherrystudio/plugin-demo'",
      'plugins/other/vite.config.ts': "import '@cherrystudio/plugin-demo/server'",
      'plugins/third/vite.config.ts': "import '@cherrystudio/plugin-cli/internal'"
    })
    expect(
      diagnostics
        .filter((d) => d.code === 'eslint(no-restricted-imports)')
        .map((d) => d.filename)
        .sort()
    ).toEqual([
      'plugins/bare/vite.config.ts',
      'plugins/demo/src/server/index.ts',
      'plugins/demo/src/worker/index.ts',
      'plugins/other/vite.config.ts',
      'plugins/third/vite.config.ts'
    ])
  })

  it('restricts the window command writer to the window plugin registry', () => {
    const source = "import { pluginCommandHost as writer } from '@renderer/services/command'\nexport const probe=writer"
    const files = {
      'src/renderer/services/plugins/uiPluginRegistry.ts': source,
      'src/renderer/components/Probe.tsx': source,
      'src/renderer/hooks/Probe.ts':
        "import * as kernel from '@renderer/services/command'\nexport const probe=kernel.pluginCommandHost",
      'src/renderer/pages/Probe.tsx': source.replace('@renderer/services/command', '../services/command'),
      'src/renderer/services/command/Probe.ts': source.replace('@renderer/services/command', './contributions'),
      'src/renderer/services/plugins/Probe.ts': source
    }
    const { diagnostics } = lintSources(files)
    expect(
      diagnostics
        .filter((d) => d.code === 'eslint(no-restricted-imports)')
        .map((d) => d.filename)
        .sort()
    ).toEqual(Object.keys(files).slice(1).sort())
  })
  it('keeps command and workspace catalog consumers independent of the plugin bridge', () => {
    const command =
      "import '@renderer/hooks/plugins/pluginScope'\nimport '@renderer/services/plugins/uiPluginRegistry'\nimport '@renderer/utils/agentPluginSlots'\nimport '../../utils/pluginUi'"
    const files = {
      'src/shared/utils/probe.ts': "import '@cherrystudio/plugin-sdk'\nimport '@cherrystudio/plugin-sdk/api'",
      'src/renderer/hooks/command/useProbe.ts': command,
      'src/renderer/components/command/Probe.tsx': command,
      'src/renderer/services/command/Probe.ts': command,
      'src/renderer/services/agents/Probe.ts': command + "\nimport '../command'"
    }
    const { diagnostics } = lintSources(files)
    for (const [filename, source] of Object.entries(files)) {
      expect(
        diagnostics.filter((d) => d.code === 'eslint(no-restricted-imports)' && d.filename === filename),
        filename
      ).toHaveLength(source.split('\n').length)
    }
  })

  it('rejects concrete plugin imports even from the native control adapter and retains main restrictions', () => {
    const files: Record<string, string> = {
      'src/main/services/plugins/registerBuiltinPlugins.ts': [
        "import { demoServer } from '@cherrystudio/plugin-demo/server'",
        "import { unlinkVerifiedStorage } from '@main/ai/runtime/verifiedStorageUnlink'",
        "import { internalServer } from '@cherrystudio/plugin-sdk/src/server'",
        'export const probes = [demoServer, unlinkVerifiedStorage, internalServer]'
      ].join('\n'),
      'src/renderer/components/plugins/versionControl/contract.ts': [
        "export * from '@cherrystudio/plugin-vcs/controls'",
        "import { demoUi } from '@cherrystudio/plugin-demo/ui'",
        "import '@cherrystudio/plugin-vcs/server'",
        "import '@cherrystudio/plugin-vcs/controls/internal'",
        "import { agentSessionContextCheckpointTable } from '@data/db/schemas/agentSessionContextCheckpoint'",
        "import { schema } from '@shared/ipc/schemas'",
        "import { serverHelper } from '@cherrystudio/plugin-sdk/server'",
        'export const probes = [demoUi, agentSessionContextCheckpointTable, schema, serverHelper]'
      ].join('\n'),
      'src/main/data/services/AgentSessionService.ts': [
        "import { demoServer } from '@cherrystudio/plugin-demo/server'",
        "import { agentSessionContextCheckpointTable } from '@data/db/schemas/agentSessionContextCheckpoint'",
        "import { unlinkVerifiedStorage } from '@main/ai/runtime/verifiedStorageUnlink'",
        'export const probes = [demoServer, agentSessionContextCheckpointTable, unlinkVerifiedStorage]'
      ].join('\n'),
      'src/renderer/pages/agents/PluginBoundaryProbe.tsx': [
        "import { demoUi } from '@cherrystudio/plugin-demo/ui'",
        "import { serverHelper } from '@cherrystudio/plugin-sdk/server'",
        "import { agentSessionContextCheckpointTable } from '@data/db/schemas/agentSessionContextCheckpoint'",
        "import { schema } from '@shared/ipc/schemas'",
        'export const probes = [demoUi, serverHelper, agentSessionContextCheckpointTable, schema]'
      ].join('\n')
    }

    const { diagnostics, status } = lintSources(files, { denyWarnings: true })
    const restricted = diagnostics.filter((d) => d.code === 'eslint(no-restricted-imports)')

    expect(restricted.filter((d) => d.filename === 'src/main/services/plugins/registerBuiltinPlugins.ts')).toHaveLength(
      2
    )
    const adapterImports = restricted.filter(
      (d) => d.filename === 'src/renderer/components/plugins/versionControl/contract.ts'
    )
    expect(new Set(adapterImports.map((d) => d.labels[0].span.line))).toEqual(new Set([1, 2, 3, 4, 5, 6, 7]))
    expect(restricted.filter((d) => d.filename === 'src/main/data/services/AgentSessionService.ts')).toHaveLength(3)
    expect(restricted.filter((d) => d.filename === 'src/renderer/pages/agents/PluginBoundaryProbe.tsx')).toHaveLength(4)
    expect(status).toBe(1)
  })

  it('keeps concrete plugin and shared/server/worker subtrees isolated from host internals, sibling code, and window.api', () => {
    const files: Record<string, string> = {
      'plugins/demo/src/contract/probe.ts': [
        "import { PluginError } from '@cherrystudio/plugin-sdk'",
        "import { otherToken } from '@cherrystudio/plugin-other/contract'",
        "import { hostMain } from '@main/foo'",
        "import { directProto } from '@cherrystudio/protocol/domain/foo'",
        "import { siblingServer } from '@cherrystudio/plugin-other/server'",
        "import { readFile } from 'node:fs'",
        'export const probes = [PluginError, otherToken, hostMain, directProto, siblingServer, readFile]'
      ].join('\n'),
      'plugins/demo/src/shared/probe.ts': [
        "import { PluginError } from '@cherrystudio/plugin-sdk'",
        "import { otherToken } from '@cherrystudio/plugin-other/contract'",
        "import { hostMain } from '@main/foo'",
        "import { directProto } from '@cherrystudio/protocol/domain/foo'",
        "import { siblingUi } from '@cherrystudio/plugin-other/ui'",
        "import { useState } from 'react'",
        'export const probes = [PluginError, otherToken, hostMain, directProto, siblingUi, useState]'
      ].join('\n'),
      'plugins/demo/src/server/probe.ts': [
        "import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'",
        "import { otherToken } from '@cherrystudio/plugin-other/contract'",
        "import { hostMain } from '@main/foo'",
        "import { directProto } from '@cherrystudio/protocol/domain/foo'",
        "import { siblingServer } from '@cherrystudio/plugin-other/server'",
        "import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'",
        'export const probes = [defineServerPlugin, otherToken, hostMain, directProto, siblingServer, defineUiPlugin]'
      ].join('\n'),
      'plugins/demo/src/worker/probe.tsx': [
        "import { mountView } from '@cherrystudio/plugin-sdk/gen-ui/worker'",
        "import { otherToken } from '@cherrystudio/plugin-other/contract'",
        "import { useState } from 'react'",
        "import { hostRenderer } from '@renderer/foo'",
        "import { directProto } from '@cherrystudio/protocol/ui/foo'",
        "import { siblingUi } from '@cherrystudio/plugin-other/ui'",
        "import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'",
        'export function Probe() {',
        '  const [v] = useState(0)',
        '  return [mountView, otherToken, v, hostRenderer, directProto, siblingUi, defineServerPlugin, window.api]',
        '}'
      ].join('\n')
    }

    const { diagnostics, status } = lintSources(files, { denyWarnings: true })
    const restrictedImports = diagnostics.filter((d) => d.code === 'eslint(no-restricted-imports)')
    const restrictedProps = diagnostics.filter((d) => d.code === 'eslint(no-restricted-properties)')

    expect(restrictedImports.filter((d) => d.filename === 'plugins/demo/src/contract/probe.ts')).toHaveLength(4)
    expect(restrictedImports.filter((d) => d.filename === 'plugins/demo/src/shared/probe.ts')).toHaveLength(4)
    expect(restrictedImports.filter((d) => d.filename === 'plugins/demo/src/server/probe.ts')).toHaveLength(4)
    expect(restrictedImports.filter((d) => d.filename === 'plugins/demo/src/worker/probe.tsx')).toHaveLength(4)
    expect(restrictedProps.filter((d) => d.filename === 'plugins/demo/src/worker/probe.tsx')).toHaveLength(1)
    expect(status).toBe(1)
  })
})

it('rejects copied protocol shapes, private provider identities and host implementation imports', () => {
  const files = {
    'packages/protocol/src/domain/example.ts': 'export interface Progress {stage:string; done?:number; total?:number}',
    'packages/plugin-sdk/src/worker/example/index.ts':
      'export type CustomProgress = { total?:number; stage:string; done?:number }',
    'plugins/demo/src/worker/Page.tsx':
      "export const target = 'builtin.foreign'\nexport const host = () => import('@renderer/ipc')\nexport const lazy = () => import('../../../../src/renderer/pages/agents/AgentChat')",
    'plugins/demo/src/contract/index.ts':
      "export const id = 'builtin.demo'\nexport interface ProgressOptions {stage:string; count:number}",
    'plugins/demo/src/worker/Changes.tsx': "export { PatchDiff } from '@pierre/diffs/react'",
    'packages/plugin-sdk/src/server/example/index.ts':
      "export type { Progress } from '@cherrystudio/protocol/domain/example'"
  }
  const { diagnostics } = lintSources(files)
  expect(
    diagnostics
      .filter((d) => d.code.includes('contract-owner'))
      .map((d) => d.filename)
      .sort()
  ).toEqual([
    Object.keys(files)[1],
    Object.keys(files)[4],
    Object.keys(files)[2],
    Object.keys(files)[2],
    Object.keys(files)[2]
  ])
})

it('keeps host client contracts independent of React and host implementations', () => {
  const dir = 'packages/plugin-sdk/src/api/agent'
  const { diagnostics } = lintSources({
    [`${dir}/client.ts`]:
      "export type { AgentSummary } from '@cherrystudio/protocol/domain/agent-session'\nexport type { Options } from '../workspace'",
    [`${dir}/component.ts`]: "import type { ReactNode } from 'react'",
    [`${dir}/bridge.ts`]: "export type { AgentClient } from '../../ui/agent'",
    [`${dir}/private.ts`]: "export const load = () => import('@renderer/ipc')",
    [`${dir}/inline.ts`]: "export type Element = import('react').ReactNode",
    [`${dir}/server.ts`]: "export type { Context } from '@cherrystudio/plugin-sdk/server'"
  })
  expect(
    diagnostics
      .filter((d) => d.code.includes('contract-owner'))
      .map((d) => d.filename)
      .sort()
  ).toEqual(['bridge', 'component', 'inline', 'private', 'server'].map((file) => `${dir}/${file}.ts`))
})

it('reserves domain client implementations for the SDK API and rejects legacy client exports', () => {
  const files = {
    'src/shared/ai/commands.ts': 'export function buildCommands(){return {agent:{sessions:{},turns:{}},workspace:{}}}',
    'src/renderer/services/plugins/client.ts': 'export const createPluginCommands = () => ({})',
    'src/main/services/plugins/adapter.ts': 'export const connect = (host, signal) => createPluginApi(host, signal)',
    'packages/plugin-sdk/src/api/index.ts':
      'export function createPluginApi(){return {agent:{sessions:{},turns:{}},workspace:{}}}',
    'packages/plugin-sdk/src/api/agent/index.ts': 'export { useAgent as useAgentClient } from ".."',
    'packages/plugin-sdk/src/api/legacy.ts': 'export interface AgentClient { sessions: unknown }',
    'src/shared/ai/summary.ts': 'export const toSummary = ({id,name}) => ({id,name})',
    'src/shared/ai/transport.ts': 'export interface PluginCommandTransport { getSession(id:string):unknown }'
  }
  const { diagnostics } = lintSources(files)
  expect(
    diagnostics
      .filter((d) => d.code.includes('client-owner'))
      .map((d) => d.filename)
      .sort()
  ).toEqual([0, 1, 4, 5, 7].map((i) => Object.keys(files)[i]).sort())
})

it('enforces domain-agnostic host runtime/transports, forbids IPC-derived domain contracts, and rejects untyped host paths', () => {
  const files = {
    'src/main/services/plugins/host/runtime.ts': [
      "import { agentService } from '@data/services/AgentService'",
      'export const leak: any = agentService'
    ].join('\n'),
    'src/main/services/plugins/host/ipcTransport.ts':
      "import { agentPluginApi } from '@main/ai/agents/agentPluginApi'\nexport const x = agentPluginApi",
    'src/main/services/plugins/host/hostApi.ts':
      "import { agentPluginApi } from '@main/ai/agents/agentPluginApi'\nexport const router = { agent: agentPluginApi }",
    'src/main/services/plugins/serverPluginApi.ts':
      "import { hostApiRuntime } from './host'\nexport const bad = () => hostApiRuntime.invokeWire({})",
    'src/main/ai/agents/agentPluginApi.ts':
      "import { agentRequestSchemas } from '@shared/ipc/schemas/agent'\nexport const schema = agentRequestSchemas",
    'src/renderer/services/plugins/rendererPluginApi.ts': [
      "import { dataApiService } from '@data/DataApiService'",
      "import { ipcApi } from '@renderer/ipc'",
      "export const bad = () => [dataApiService, ipcApi.request('plugin.host.call', {})]"
    ].join('\n'),
    'src/renderer/services/plugins/hostApiTransport.ts':
      "import { ipcApi } from '@renderer/ipc'\nexport const ok = () => ipcApi.request('plugin.host.call', {})",
    'src/renderer/pages/agents/BypassProbe.ts':
      "import { ipcApi } from '@renderer/ipc'\nexport const bypass = () => ipcApi.request('plugin.host.call', {})",
    'packages/plugin-sdk/src/api/index.ts':
      'export function bad(window: { sessions: unknown }) { return window.sessions }',
    'packages/plugin-sdk/src/api/agent/flat.ts': 'export interface AgentHost { listAgents(): Promise<unknown> }',
    'src/main/services/plugins/PluginRegistryService.ts':
      "import { pluginStorageService } from '@data/services/PluginStorageService'\nexport const ok = pluginStorageService"
  }

  const { diagnostics } = lintSources(files)
  const hostBoundary = diagnostics.filter((d) => d.code.includes('host-boundary')).map((d) => d.filename)
  const clientOwner = diagnostics.filter((d) => d.code.includes('client-owner')).map((d) => d.filename)

  expect(hostBoundary.sort()).toEqual(
    [
      'packages/plugin-sdk/src/api/index.ts',
      'src/main/ai/agents/agentPluginApi.ts',
      'src/main/services/plugins/host/ipcTransport.ts',
      'src/main/services/plugins/host/runtime.ts',
      'src/main/services/plugins/host/runtime.ts',
      'src/main/services/plugins/serverPluginApi.ts',
      'src/renderer/pages/agents/BypassProbe.ts',
      'src/renderer/services/plugins/rendererPluginApi.ts',
      'src/renderer/services/plugins/rendererPluginApi.ts'
    ].sort()
  )
  expect(clientOwner).toEqual(['packages/plugin-sdk/src/api/agent/flat.ts'])
})

it('rejects unsafe transport casts and new domain leaks without enumerating domain names', () => {
  const { diagnostics } = lintSources({
    'packages/plugin-sdk/src/api/sample/index.ts': `export const bad = path as unknown as HostOperationPath<Contract>`,
    'src/main/services/plugins/host/runtime.ts': `import { knowledge } from '@main/features/knowledge'
      export const bad = knowledge`,
    'src/main/features/sample/samplePluginApi.ts': `import { schema } from '@shared/ipc/schemas/sample'
      export const bad = schema`,
    'src/main/services/plugins/host/hostApi.ts': `import { knowledge } from '@main/features/knowledge'
      export const domains = { knowledge }`
  })
  expect(
    diagnostics
      .filter((d) => d.code.includes('host-boundary'))
      .map((d) => d.filename)
      .sort()
  ).toEqual([
    'packages/plugin-sdk/src/api/sample/index.ts',
    'src/main/features/sample/samplePluginApi.ts',
    'src/main/services/plugins/host/runtime.ts'
  ])
})

it('blocks raw invokeWire across ordinary Main business files and catches static channel bypasses in Renderer without flagging normal calls', () => {
  const files = {
    'src/main/features/notes/NotesService.ts': [
      'export function bad(runtime: { invokeWire: (p: unknown) => unknown }) {',
      "  const method = 'invokeWire'",
      '  return [',
      '    runtime.invokeWire({}),',
      "    runtime['invokeWire']({}),",
      '    runtime[`invokeWire`]({}),',
      '    runtime[method]({})',
      '  ]',
      '}'
    ].join('\n'),
    'src/main/services/business/DestructureWire.ts': [
      "import { invokeWire } from '@main/services/plugins/host/runtime'",
      'export function bad(runtime: { invokeWire: (p: unknown) => unknown }) {',
      '  const { invokeWire: run } = runtime',
      '  return [invokeWire, run({})]',
      '}'
    ].join('\n'),
    'src/main/services/business/NormalService.ts': [
      "import { createHostLocalTransport } from '@main/services/plugins/host/hostApi'",
      'export function ok(service: { invoke: (p: unknown) => unknown }) {',
      '  return [createHostLocalTransport, service.invoke({})]',
      '}'
    ].join('\n'),
    'src/renderer/pages/agents/ConstantBypass.ts': [
      "import { ipcApi } from '@renderer/ipc'",
      "const HOST_CALL = 'plugin.host.call'",
      "const PREFIX = 'plugin.host'",
      "const CHANNELS = { progress: 'plugin.host.progress' } as const",
      'export function bad() {',
      '  return [',
      '    ipcApi.request(HOST_CALL, {}),',
      '    ipcApi.request(`plugin.host.cancel`, {}),',
      '    ipcApi.on(`${PREFIX}.progress`, () => {}),',
      "    ipcApi.request('plugin.host.' + 'call', {}),",
      '    ipcApi.on(CHANNELS.progress, () => {})',
      '  ]',
      '}'
    ].join('\n'),
    'src/renderer/pages/agents/NormalBusinessCalls.ts': [
      "import { ipcApi } from '@renderer/ipc'",
      "const LIST = 'plugin.list'",
      "const STATE = 'plugin.state_changed'",
      "const OUTER = 'plugin.host.call'",
      'export function shadowed(OUTER: string) { return ipcApi.request(OUTER, {}) }',
      "export function local() { const OUTER = 'plugin.list'; return ipcApi.request(OUTER) }",
      'export function ok(dynamicChannel: string) {',
      '  return [',
      '    ipcApi.request(LIST),',
      '    ipcApi.on(STATE, () => {}),',
      '    ipcApi.request(`plugin.rpc.call`, {}),',
      '    ipcApi.request(dynamicChannel, {})',
      '  ]',
      '}'
    ].join('\n')
  }

  const { diagnostics } = lintSources(files)
  const hostBoundary = diagnostics.filter((d) => d.code.includes('host-boundary')).map((d) => d.filename)

  expect(hostBoundary.sort()).toEqual(
    [
      'src/main/features/notes/NotesService.ts',
      'src/main/features/notes/NotesService.ts',
      'src/main/features/notes/NotesService.ts',
      'src/main/features/notes/NotesService.ts',
      'src/main/services/business/DestructureWire.ts',
      'src/main/services/business/DestructureWire.ts',
      'src/renderer/pages/agents/ConstantBypass.ts',
      'src/renderer/pages/agents/ConstantBypass.ts',
      'src/renderer/pages/agents/ConstantBypass.ts',
      'src/renderer/pages/agents/ConstantBypass.ts',
      'src/renderer/pages/agents/ConstantBypass.ts'
    ].sort()
  )
})

it('keeps renderer providers private and blocks DOM bypasses and retired SDK imports', () => {
  const files = {
    'plugins/demo/src/worker/HostImportProbe.tsx': [
      "import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'",
      "import { useHostActions } from '@cherrystudio/plugin-sdk/ui'",
      'export function Probe(session: { sendAgentPrompt: (p: string) => void }) {',
      "  window.dispatchEvent(new CustomEvent('demo'))",
      "  void window.localStorage.getItem('k')",
      "  session.sendAgentPrompt('hi')",
      '  return [PluginScopeProvider, useHostActions]',
      '}'
    ].join('\n'),
    'plugins/demo/src/worker/HostSymbolProbe.tsx': [
      "import { PluginScopeProvider, useOptionalPluginUiHostBridge } from '@cherrystudio/plugin-sdk/ui'",
      'export const leaked = [PluginScopeProvider, useOptionalPluginUiHostBridge]'
    ].join('\n'),
    'packages/plugin-sdk/src/shared/index.ts': [
      "export { PluginScopeProvider, PluginScopeProvider as Scope, useOptionalPluginUiHostBridge } from './scope'",
      'export function useHostActions() { return null }'
    ].join('\n'),
    'packages/plugin-sdk/src/api/agent/index.ts': ["export { AgentSurfaceProvider as Surface } from './scope'"].join(
      '\n'
    ),
    'src/renderer/components/plugins/Host.tsx':
      "export { PluginScopeProvider, useOptionalPluginUiHostBridge } from '@renderer/hooks/plugins/pluginScope'"
  }

  const { diagnostics } = lintSources(files, { denyWarnings: true })
  const byCodeAndFile = (code: string, filename: string) =>
    diagnostics.filter((d) => d.code === code && d.filename === filename)

  expect(byCodeAndFile('eslint(no-restricted-imports)', 'plugins/demo/src/worker/HostImportProbe.tsx')).toHaveLength(2)
  expect(byCodeAndFile('plugin-contract(contract-owner)', 'plugins/demo/src/worker/HostImportProbe.tsx')).toHaveLength(
    2
  )
  expect(byCodeAndFile('eslint(no-restricted-properties)', 'plugins/demo/src/worker/HostImportProbe.tsx')).toHaveLength(
    2
  )
  expect(byCodeAndFile('plugin-contract(client-owner)', 'plugins/demo/src/worker/HostImportProbe.tsx')).toHaveLength(4)
  expect(byCodeAndFile('plugin-contract(client-owner)', 'plugins/demo/src/worker/HostSymbolProbe.tsx')).toHaveLength(2)
  expect(byCodeAndFile('plugin-contract(client-owner)', 'packages/plugin-sdk/src/shared/index.ts')).toHaveLength(4)
  expect(byCodeAndFile('plugin-contract(client-owner)', 'packages/plugin-sdk/src/api/agent/index.ts')).toHaveLength(1)
  expect(diagnostics.filter((d) => d.filename === 'src/renderer/components/plugins/Host.tsx')).toEqual([])
})

it('allows the bundled GenUI Worker while blocking desktop UI imports and re-exports', () => {
  const { diagnostics } = lintSources({
    'plugins/demo/src/worker/view.tsx': [
      "import { useState } from 'react'",
      "import { mountView, ui } from '@cherrystudio/plugin-sdk/gen-ui/worker'",
      'export const view = [useState, mountView, ui]'
    ].join('\n'),
    'plugins/demo/src/worker/desktop.ts': "import '@cherrystudio/plugin-sdk/ui/agent'",
    'plugins/demo/src/worker/components.ts': "import '@cherrystudio/ui'",
    'plugins/demo/src/worker/dom.ts': "import 'react-dom/client'",
    'plugins/demo/src/shared/local.ts': "export { usePluginApi } from '@renderer/hooks/plugins/pluginScope'",
    'packages/plugin-sdk/src/server/public.ts': "export { PluginScopeProvider } from './bridge'"
  })
  const blocked = new Set(diagnostics.map((d) => d.filename))
  expect(blocked).toEqual(
    new Set([
      'plugins/demo/src/worker/desktop.ts',
      'plugins/demo/src/worker/components.ts',
      'plugins/demo/src/worker/dom.ts',
      'plugins/demo/src/shared/local.ts',
      'packages/plugin-sdk/src/server/public.ts'
    ])
  )
})
