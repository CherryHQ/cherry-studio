import { jsonSchema, type Tool, type ToolSet } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import { TOOL_EXEC_TOOL_NAME } from '../../meta/toolExec'
import { TOOL_INSPECT_TOOL_NAME } from '../../meta/toolInspect'
import { TOOL_INVOKE_TOOL_NAME } from '../../meta/toolInvoke'
import { TOOL_SEARCH_TOOL_NAME } from '../../meta/toolSearch'
import { ToolRegistry } from '../../registry'
import type { ToolDefer, ToolEntry } from '../../types'
import { applyDeferExposition } from '../applyDeferExposition'

function makeEntry(name: string, defer: ToolDefer, descriptionChars = 10): ToolEntry {
  return {
    name,
    namespace: name.includes('__') ? `mcp:${name.split('__')[1]}` : 'web',
    description: 'd',
    defer,
    tool: { description: 'x'.repeat(descriptionChars), inputSchema: {} } as unknown as Tool
  }
}

function buildRegistryWith(entries: ToolEntry[]): { registry: ToolRegistry; tools: ToolSet } {
  const registry = new ToolRegistry()
  const tools: ToolSet = {}
  for (const entry of entries) {
    registry.register(entry)
    tools[entry.name] = entry.tool
  }
  return { registry, tools }
}

describe('applyDeferExposition', () => {
  it('returns ToolSet unchanged when no entries are deferred', async () => {
    const { registry, tools } = buildRegistryWith([makeEntry('web_search', 'never'), makeEntry('mcp__a__t', 'auto')])
    const result = await applyDeferExposition(tools, registry, 32_000)
    expect(result.tools).toEqual(tools)
    expect(result.deferredEntries).toEqual([])
  })

  it('returns undefined / empty unchanged', async () => {
    const registry = new ToolRegistry()
    expect(await applyDeferExposition(undefined, registry, 32_000)).toEqual({ tools: undefined, deferredEntries: [] })
    expect(await applyDeferExposition({}, registry, 32_000)).toEqual({ tools: {}, deferredEntries: [] })
  })

  it('strips always-deferred entries and injects meta-tools', async () => {
    const { registry, tools } = buildRegistryWith([
      makeEntry('web_search', 'never'),
      makeEntry('experimental', 'always')
    ])
    const { tools: result, deferredEntries } = await applyDeferExposition(tools, registry, 32_000)
    expect(Object.keys(result!).sort()).toEqual(
      [TOOL_INSPECT_TOOL_NAME, TOOL_INVOKE_TOOL_NAME, TOOL_SEARCH_TOOL_NAME, 'web_search'].sort()
    )
    expect(result!['experimental']).toBeUndefined()
    expect(deferredEntries.map((e) => e.name)).toEqual(['experimental'])
  })

  async function exposeDeferredTool() {
    const execute = vi.fn().mockResolvedValue('ok')
    const registry = new ToolRegistry()
    const entry: ToolEntry = {
      name: 'mcp__s1__t',
      namespace: 'mcp:s1',
      description: 'd',
      defer: 'always',
      tool: {
        type: 'function',
        description: 'inner',
        inputSchema: jsonSchema({ type: 'object' }),
        execute
      } as unknown as Tool
    }
    registry.register(entry)
    const { tools } = await applyDeferExposition({ mcp__s1__t: entry.tool }, registry, 32_000)
    const opts = {
      toolCallId: 'tc-1',
      messages: [],
      experimental_context: { requestId: 'req-1', abortSignal: new AbortController().signal }
    } as Parameters<NonNullable<Tool['execute']>>[1]
    return { execute, inspect: tools![TOOL_INSPECT_TOOL_NAME], invoke: tools![TOOL_INVOKE_TOOL_NAME], opts }
  }

  it('gates the injected tool_invoke on inspection — a deferred tool never runs blind', async () => {
    const { execute, invoke, opts } = await exposeDeferredTool()
    await expect(invoke.execute!({ name: 'mcp__s1__t', params: {} }, opts)).rejects.toThrow(/hasn't been inspected/)
    expect(execute).not.toHaveBeenCalled()
  })

  it('shares one inspect ledger: inspecting via the injected tool_inspect unlocks tool_invoke', async () => {
    const { execute, inspect, invoke, opts } = await exposeDeferredTool()
    await inspect.execute!({ name: 'mcp__s1__t' }, opts)
    const result = await invoke.execute!({ name: 'mcp__s1__t', params: {} }, opts)
    expect(result).toBe('ok')
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('skips entries that have a tool but no registry entry', async () => {
    const registry = new ToolRegistry()
    const tools: ToolSet = {
      orphan: { description: 'o', inputSchema: {} } as unknown as Tool
    }
    const result = await applyDeferExposition(tools, registry, 32_000)
    expect(result.tools).toEqual(tools)
    expect(result.deferredEntries).toEqual([])
  })

  it('does not inject tool_exec by default', async () => {
    const { registry, tools } = buildRegistryWith([
      makeEntry('web_search', 'never'),
      makeEntry('experimental', 'always')
    ])
    const { tools: result } = await applyDeferExposition(tools, registry, 32_000)
    expect(result![TOOL_EXEC_TOOL_NAME]).toBeUndefined()
  })

  it('codeModeEnabled forces defer of a tiny auto pool and injects tool_exec', async () => {
    // A single auto tool is below MIN_AUTO_DEFER_COUNT, so the default path inlines it.
    const { registry, tools } = buildRegistryWith([makeEntry('web_search', 'never'), makeEntry('mcp__a__t', 'auto')])
    const def = await applyDeferExposition(tools, registry, 32_000)
    expect(def.tools).toEqual(tools)
    expect(def.tools![TOOL_EXEC_TOOL_NAME]).toBeUndefined()

    const { registry: registry2, tools: tools2 } = buildRegistryWith([
      makeEntry('web_search', 'never'),
      makeEntry('mcp__a__t', 'auto')
    ])
    const { tools: result, deferredEntries } = await applyDeferExposition(tools2, registry2, 32_000, {
      codeModeEnabled: true
    })
    expect(deferredEntries.map((e) => e.name)).toEqual(['mcp__a__t'])
    expect(Object.keys(result!).sort()).toEqual(
      [TOOL_INSPECT_TOOL_NAME, TOOL_INVOKE_TOOL_NAME, TOOL_SEARCH_TOOL_NAME, TOOL_EXEC_TOOL_NAME, 'web_search'].sort()
    )
    expect(result!['mcp__a__t']).toBeUndefined()
  })

  it('codeModeEnabled injects only tool_exec when nothing is deferred', async () => {
    const { registry, tools } = buildRegistryWith([makeEntry('web_search', 'never')])
    const { tools: result, deferredEntries } = await applyDeferExposition(tools, registry, 32_000, {
      codeModeEnabled: true
    })
    expect(deferredEntries).toEqual([])
    expect(Object.keys(result!).sort()).toEqual(['web_search', TOOL_EXEC_TOOL_NAME].sort())
  })

  // An empty selection has no registry for a cell to call into, so Code Mode
  // keeps the early return: no `tool_exec` is injected into an empty pool.
  it('codeModeEnabled does not inject tool_exec into an empty tool pool', async () => {
    const registry = new ToolRegistry()
    expect(await applyDeferExposition(undefined, registry, 32_000, { codeModeEnabled: true })).toEqual({
      tools: undefined,
      deferredEntries: []
    })
    expect(await applyDeferExposition({}, registry, 32_000, { codeModeEnabled: true })).toEqual({
      tools: {},
      deferredEntries: []
    })
  })

  // Mixed pool: Code Mode forces the MCP tool behind the meta-tools, but the
  // direct-presentation tools stay inline — and `tool_invoke`/`tool_inspect`
  // refuse them (covered in their own suites), so no indirect route can
  // swallow their named part.
  it('codeModeEnabled keeps direct-presentation tools inline in a mixed pool', async () => {
    const { registry, tools } = buildRegistryWith([
      makeEntry('mcp__a__t', 'auto'),
      makeEntry('generate_image', 'auto'),
      makeEntry('render_ui', 'never')
    ])
    const { tools: result, deferredEntries } = await applyDeferExposition(tools, registry, 32_000, {
      codeModeEnabled: true
    })
    expect(deferredEntries.map((e) => e.name)).toEqual(['mcp__a__t'])
    expect(Object.keys(result!).sort()).toEqual(
      [
        'generate_image',
        'render_ui',
        TOOL_INSPECT_TOOL_NAME,
        TOOL_INVOKE_TOOL_NAME,
        TOOL_SEARCH_TOOL_NAME,
        TOOL_EXEC_TOOL_NAME
      ].sort()
    )
  })

  // `generate_image` as the sole auto tool: forced deferral would replace its
  // direct image part with the outer meta-tool part, losing inline preview
  // and Markdown export. It stays inline; only `tool_exec` is added.
  it('codeModeEnabled keeps a sole generate_image inline and adds only tool_exec', async () => {
    const { registry, tools } = buildRegistryWith([makeEntry('generate_image', 'auto')])
    const { tools: result, deferredEntries } = await applyDeferExposition(tools, registry, 32_000, {
      codeModeEnabled: true
    })
    expect(deferredEntries).toEqual([])
    expect(Object.keys(result!).sort()).toEqual(['generate_image', TOOL_EXEC_TOOL_NAME].sort())
  })
})
