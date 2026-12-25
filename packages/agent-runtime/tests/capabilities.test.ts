import { describe, expect, expectTypeOf, it } from 'vitest'

import {
  canReuseProcessOnResume,
  compareMcpServerSets,
  findRefusedRuntimeOption,
  hasMcpServerCredentials,
  type AgentRuntime,
  type OperationResult,
  type RuntimeCapabilities,
  type Thread,
  type ThreadHandle
} from '../src'

describe('AgentRuntime generic contract variance', () => {
  it('accepts concrete create/open option types and legacy open-only runtimes as AgentRuntime', () => {
    interface CustomOptions {
      cwd: string
    }
    interface CustomRuntime extends AgentRuntime<CustomOptions, CustomOptions, ThreadHandle> {
      create(options: CustomOptions): Promise<OperationResult<ThreadHandle>>
      open(ref: Thread, options?: CustomOptions): Promise<OperationResult<ThreadHandle>>
    }
    interface LegacyRuntime {
      open(ref: Thread): Promise<OperationResult<ThreadHandle>>
      shutdown(): Promise<OperationResult<void>>
    }
    expectTypeOf<CustomRuntime>().toExtend<AgentRuntime>()
    expectTypeOf<LegacyRuntime>().toExtend<AgentRuntime>()
  })
})

describe('findRefusedRuntimeOption', () => {
  it('rejects declared refused options upfront and ignores absent or empty values', () => {
    const capabilities: RuntimeCapabilities = {
      refusedOptions: {
        systemPrompt: 'Native harness does not accept custom system prompts',
        additionalDirectories: 'Extra directories are unsupported',
        mcpServerCredentials: 'Credentialed MCP servers are unverified for this harness'
      }
    }

    expect(
      findRefusedRuntimeOption(capabilities, 'create', {
        cwd: '/workspace',
        additionalDirectories: [],
        mcpServers: [{ name: 'public', type: 'http', url: 'http://127.0.0.1:8080/mcp' }]
      })
    ).toBeUndefined()

    expect(findRefusedRuntimeOption(capabilities, 'create', { systemPrompt: 'Be concise' })).toEqual({
      operation: 'create',
      code: 'unsupported-option:systemPrompt',
      message: 'Native harness does not accept custom system prompts'
    })

    expect(findRefusedRuntimeOption(capabilities, 'open', { additionalDirectories: ['/extra'] })).toEqual({
      operation: 'open',
      code: 'unsupported-option:additionalDirectories',
      message: 'Extra directories are unsupported'
    })

    expect(
      findRefusedRuntimeOption(capabilities, 'open', {
        mcpServers: [
          {
            name: 'browser',
            type: 'http',
            url: 'http://127.0.0.1:8080/mcp',
            headers: [{ name: 'Authorization', value: 'Bearer token' }]
          }
        ]
      })
    ).toEqual({
      operation: 'open',
      code: 'unsupported-option:mcpServerCredentials',
      message: 'Credentialed MCP servers are unverified for this harness'
    })
  })

  it('detects both array and record credentials on MCP servers', () => {
    expect(hasMcpServerCredentials({ name: 'a', type: 'http', url: 'http://127.0.0.1/mcp' })).toBe(false)
    expect(
      hasMcpServerCredentials({ name: 'b', type: 'http', url: 'http://127.0.0.1/mcp', headers: { Authorization: 'x' } })
    ).toBe(true)
    expect(
      hasMcpServerCredentials({
        name: 'c',
        command: 'node',
        env: [{ name: 'API_KEY', value: 'secret' }]
      })
    ).toBe(true)
  })
})

describe('canReuseProcessOnResume', () => {
  const browserA = {
    name: 'browser',
    type: 'http',
    url: 'http://127.0.0.1:1001/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer a' }]
  }
  const browserB = {
    name: 'browser',
    type: 'http',
    url: 'http://127.0.0.1:1002/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer b' }]
  }
  const browserRenamed = {
    name: 'browser-2',
    type: 'http',
    url: 'http://127.0.0.1:1002/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer b' }]
  }
  const knowledge = { name: 'knowledge', type: 'http', url: 'http://127.0.0.1:2000/mcp' }

  it('always permits reuse when MCP server sets are semantically identical regardless of header order', () => {
    const unorderedA = {
      name: 's',
      type: 'http',
      url: 'http://127.0.0.1/mcp',
      headers: [
        { name: 'X-B', value: '2' },
        { name: 'X-A', value: '1' }
      ]
    }
    const unorderedB = {
      name: 's',
      type: 'http',
      url: 'http://127.0.0.1/mcp',
      headers: { 'X-A': '1', 'X-B': '2' }
    }
    expect(compareMcpServerSets([unorderedA], [unorderedB]).changed).toBe(false)
    expect(canReuseProcessOnResume(undefined, [unorderedA], [unorderedB])).toBe(true)
    expect(canReuseProcessOnResume({ resumeSemantics: { mcpServersMode: 'reuse' } }, [browserA], [browserA])).toBe(true)
  })

  it('allows full replacement (add, update, rename, remove) only when mcpServersMode is replace', () => {
    const caps: RuntimeCapabilities = { resumeSemantics: { mcpServersMode: 'replace' } }
    expect(canReuseProcessOnResume(caps, [browserA], [browserB])).toBe(true)
    expect(canReuseProcessOnResume(caps, [browserA], [browserRenamed])).toBe(true)
    expect(canReuseProcessOnResume(caps, [browserA], [])).toBe(true)
    expect(canReuseProcessOnResume(caps, [], [knowledge])).toBe(true)
  })

  it('allows additions and same-name updates for merge, but requires fresh process on removals or renames', () => {
    const caps: RuntimeCapabilities = { resumeSemantics: { mcpServersMode: 'merge' } }
    expect(canReuseProcessOnResume(caps, [browserA], [browserB])).toBe(true)
    expect(canReuseProcessOnResume(caps, [browserA], [browserA, knowledge])).toBe(true)
    expect(canReuseProcessOnResume(caps, [], [browserA])).toBe(true)
    expect(canReuseProcessOnResume(caps, [browserA], [])).toBe(false)
    expect(canReuseProcessOnResume(caps, [browserA], [browserRenamed])).toBe(false)
    expect(canReuseProcessOnResume(caps, [browserA, knowledge], [knowledge])).toBe(false)
  })

  it('requires fresh process on any MCP change for reuse or undeclared harnesses', () => {
    const reuseCaps: RuntimeCapabilities = { resumeSemantics: { mcpServersMode: 'reuse' } }
    for (const caps of [reuseCaps, undefined, {}]) {
      expect(canReuseProcessOnResume(caps, [browserA], [browserB])).toBe(false)
      expect(canReuseProcessOnResume(caps, [browserA], [])).toBe(false)
      expect(canReuseProcessOnResume(caps, [], [browserA])).toBe(false)
    }
  })
})
