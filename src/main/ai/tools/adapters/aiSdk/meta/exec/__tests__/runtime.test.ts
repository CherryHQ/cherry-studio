import type { ToolExecutionOptions } from '@ai-sdk/provider-utils'
import type { Tool } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { getTrustedLocalToolTerminalFailure, markTrustedLocalToolTerminalFailure } from '@main/ai/runtime/aiSdk'
import { hasMcpAppResult } from '@shared/types/mcpApp'

import { isApprovalGated } from '../../../isApprovalGated'
import { mcpResultToModelOutput } from '../../../mcp/utils'
import { ToolRegistry } from '../../../registry'
import type { ToolEntry } from '../../../types'
import { createToolExecTool } from '../../toolExec'
import { runExec } from '../runtime'

/**
 * `handleToolCall` is an inner closure of `runExec`, driven by the exec worker's
 * `callTool` message. We exercise it end-to-end: `runExec` spawns the real eval
 * worker, the supplied code calls `tools.invoke(name, params)`, and the worker
 * round-trips the call back through `handleToolCall`. The returned `ExecResult`
 * plus the registry tool's `execute` spy let us assert dispatch, refusal, and
 * error propagation without poking at worker internals.
 */

function makeOptions(overrides: Partial<ToolExecutionOptions> = {}): ToolExecutionOptions {
  return {
    toolCallId: 'outer-1',
    messages: [],
    experimental_context: { requestId: 'req-1' },
    ...overrides
  }
}

function registryWith(entry: Partial<ToolEntry> & Pick<ToolEntry, 'name' | 'tool'>): ToolRegistry {
  const reg = new ToolRegistry()
  reg.register({
    namespace: 'mcp:s1',
    description: `${entry.name} desc`,
    defer: 'auto',
    ...entry
  })
  return reg
}

function toolWith(overrides: Partial<Tool>): Tool {
  return {
    type: 'function',
    description: 'inner',
    inputSchema: { type: 'object' } as unknown as Tool['inputSchema'],
    ...overrides
  } as Tool
}

describe('runExec / handleToolCall', () => {
  it('dispatches a non-gated invoke to the registry tool and returns its result', async () => {
    const execute = vi.fn().mockResolvedValue({ ok: true })
    const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute }) })

    const code = `return await tools.invoke('mcp__s1__t', { foo: 'bar' })`
    const out = await runExec(code, { registry: reg, parentOptions: makeOptions() })

    expect(out.isError).toBeFalsy()
    expect(out.result).toEqual({ ok: true })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0][0]).toEqual({ foo: 'bar' })
  })

  // ── Security backstop: approval-gated tools must be refused, never executed ──
  it('refuses an approval-gated tool and does NOT run its execute', async () => {
    const execute = vi.fn().mockResolvedValue('should-not-run')
    const reg = registryWith({
      name: 'mcp__s1__danger',
      tool: toolWith({ needsApproval: async () => true, execute })
    })

    // The worker rejects the invoke; the code lets it bubble, so runExec returns isError.
    const code = `return await tools.invoke('mcp__s1__danger', { x: 1 })`
    const out = await runExec(code, { registry: reg, parentOptions: makeOptions() })

    expect(out.isError).toBe(true)
    expect(out.error).toMatch(/requires user approval/)
    expect(out.error).toMatch(/call it directly instead of via tool_exec/)
    expect(execute).not.toHaveBeenCalled()
  })

  it('refuses a boolean-gated tool without executing it', async () => {
    const execute = vi.fn().mockResolvedValue('nope')
    const reg = registryWith({
      name: 'mcp__s1__danger',
      tool: toolWith({ needsApproval: true, execute })
    })

    const code = `return await tools.invoke('mcp__s1__danger', {})`
    const out = await runExec(code, { registry: reg, parentOptions: makeOptions() })

    expect(out.isError).toBe(true)
    expect(out.error).toMatch(/requires user approval/)
    expect(execute).not.toHaveBeenCalled()
  })

  it('refuses when the approval gate itself throws (fail-closed) without executing', async () => {
    const execute = vi.fn().mockResolvedValue('nope')
    const reg = registryWith({
      name: 'mcp__s1__danger',
      tool: toolWith({
        needsApproval: async () => {
          throw new Error('policy boom')
        },
        execute
      })
    })

    const code = `return await tools.invoke('mcp__s1__danger', {})`
    const out = await runExec(code, { registry: reg, parentOptions: makeOptions() })

    expect(out.isError).toBe(true)
    expect(out.error).toMatch(/requires user approval/)
    expect(execute).not.toHaveBeenCalled()
  })

  it('reports "Tool not found" for an unregistered name and runs no execute', async () => {
    const execute = vi.fn()
    const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute }) })

    const code = `return await tools.invoke('mcp__s1__missing', {})`
    const out = await runExec(code, { registry: reg, parentOptions: makeOptions() })

    expect(out.isError).toBe(true)
    expect(out.error).toMatch(/Tool not found: mcp__s1__missing/)
    expect(execute).not.toHaveBeenCalled()
  })

  it('reports "no execute handler" for a tool without an execute fn', async () => {
    const reg = registryWith({ name: 'mcp__s1__inert', tool: toolWith({ execute: undefined }) })

    const code = `return await tools.invoke('mcp__s1__inert', {})`
    const out = await runExec(code, { registry: reg, parentOptions: makeOptions() })

    expect(out.isError).toBe(true)
    expect(out.error).toMatch(/has no execute handler/)
  })

  it('parses params through the target schema before the approval check and dispatch', async () => {
    const seenByGate: unknown[] = []
    const execute = vi.fn().mockResolvedValue({ ok: true })
    const reg = registryWith({
      name: 'kb_read',
      tool: toolWith({
        inputSchema: z.object({ baseId: z.string().trim() }) as unknown as Tool['inputSchema'],
        needsApproval: (async (input: unknown) => {
          seenByGate.push(input)
          return false
        }) as Tool['needsApproval'],
        execute
      })
    })

    const code = `return await tools.invoke('kb_read', { baseId: '  base-1  ' })`
    const out = await runExec(code, { registry: reg, parentOptions: makeOptions() })

    expect(out.isError).toBeFalsy()
    expect(out.result).toEqual({ ok: true })
    // Both the gate and the execute see the trimmed value the inline path would run.
    expect(seenByGate).toEqual([{ baseId: 'base-1' }])
    expect(execute.mock.calls[0][0]).toEqual({ baseId: 'base-1' })
  })

  it('rejects params that fail the target schema with its signature and runs nothing', async () => {
    const execute = vi.fn()
    const reg = registryWith({
      name: 'kb_read',
      tool: toolWith({
        inputSchema: z.object({ baseId: z.string() }) as unknown as Tool['inputSchema'],
        execute
      })
    })

    const code = `return await tools.invoke('kb_read', { baseId: 42 })`
    const out = await runExec(code, { registry: reg, parentOptions: makeOptions() })

    expect(out.isError).toBe(true)
    expect(out.error).toMatch(/Invalid params for "kb_read"/)
    expect(execute).not.toHaveBeenCalled()
  })

  it('propagates an inner execute rejection back to the caller', async () => {
    const execute = vi.fn().mockRejectedValue(new Error('inner blew up'))
    const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute }) })

    const code = `return await tools.invoke('mcp__s1__t', {})`
    const out = await runExec(code, { registry: reg, parentOptions: makeOptions() })

    expect(out.isError).toBe(true)
    expect(out.error).toMatch(/inner blew up/)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('surfaces an error result when the worker code itself throws', async () => {
    const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute: vi.fn() }) })

    const code = `throw new Error('user code boom')`
    const out = await runExec(code, { registry: reg, parentOptions: makeOptions() })

    expect(out.isError).toBe(true)
    expect(out.error).toMatch(/user code boom/)
  })

  // ── Abort propagation: aborting the parent option signal must reach the child ──
  it('propagates the parent abortSignal to the child signal passed to execute', async () => {
    const parentController = new AbortController()
    let childSignal: AbortSignal | undefined
    let abortedReason: unknown

    const execute = vi.fn().mockImplementation((_params, options: ToolExecutionOptions) => {
      childSignal = options.abortSignal
      return new Promise((resolve) => {
        // Resolve only once the child signal aborts, so we can observe propagation.
        childSignal?.addEventListener('abort', () => {
          abortedReason = childSignal?.reason
          resolve('aborted')
        })
        // Fire the parent abort once execute is in-flight.
        parentController.abort(new Error('parent stop'))
      })
    })

    const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute }) })
    const code = `return await tools.invoke('mcp__s1__t', {})`
    const out = await runExec(code, {
      registry: reg,
      parentOptions: makeOptions({ abortSignal: parentController.signal })
    })

    expect(childSignal).toBeInstanceOf(AbortSignal)
    expect(childSignal?.aborted).toBe(true)
    expect((abortedReason as Error)?.message).toBe('parent stop')
    expect(out.isError).toBe(true)
    expect(out.error).toBe('tool_exec aborted: parent stop')
  })

  it('aborts immediately when the parent signal is already aborted before invoke', async () => {
    const parentController = new AbortController()
    parentController.abort(new Error('already done'))

    const execute = vi.fn()

    const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute }) })
    const code = `return await tools.invoke('mcp__s1__t', {})`
    const out = await runExec(code, {
      registry: reg,
      parentOptions: makeOptions({ abortSignal: parentController.signal })
    })

    expect(out.isError).toBe(true)
    expect(out.error).toBe('tool_exec aborted: already done')
    expect(execute).not.toHaveBeenCalled()
  })

  it('terminates pure worker code when the parent aborts', async () => {
    const parentController = new AbortController()
    const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute: vi.fn() }) })
    const pending = runExec(`await new Promise(() => {})`, {
      registry: reg,
      parentOptions: makeOptions({ abortSignal: parentController.signal })
    })

    parentController.abort(new Error('user stopped'))

    await expect(pending).resolves.toMatchObject({
      isError: true,
      error: 'tool_exec aborted: user stopped'
    })
  })

  // ── Timeout: code that never resolves is killed after EXECUTION_TIMEOUT_MS ──
  it('times out, terminates the worker, and finalizes with a timeout error', async () => {
    vi.useFakeTimers()
    try {
      const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute: vi.fn() }) })
      // Never resolves on its own, so only the 60s timeout can finalize the run.
      const promise = runExec(`await new Promise(() => {})`, {
        registry: reg,
        parentOptions: makeOptions()
      })
      await vi.runAllTimersAsync()
      const out = await promise

      expect(out.isError).toBe(true)
      expect(out.error).toMatch(/timed out/)
    } finally {
      vi.useRealTimers()
    }
  })

  // ── Worker-level failure: error/exit events finalize the run, not a message ──
  it('finalizes with an error when the worker emits an uncaught error event', async () => {
    const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute: vi.fn() }) })
    // The throw is scheduled in a later macrotask, so it escapes the worker's own
    // try/catch and surfaces as the worker `error` event; the run never resolves
    // otherwise, so that event is the only path that can finalize it.
    const code = `setTimeout(() => { throw new Error('worker boom') }, 0); await new Promise(() => {})`
    const out = await runExec(code, { registry: reg, parentOptions: makeOptions() })

    expect(out.isError).toBe(true)
    expect(out.error).toMatch(/worker boom/)
  })

  it('finalizes with an error when the worker exits unexpectedly', async () => {
    const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute: vi.fn() }) })
    // `process.exit` inside a worker thread stops only that worker (exit code 1),
    // so the `exit` handler — not a posted result — finalizes the run.
    const out = await runExec(`process.exit(1)`, { registry: reg, parentOptions: makeOptions() })

    expect(out.isError).toBe(true)
    expect(out.error).toMatch(/exec worker exited with code 1/)
  })

  // ── Direct-only tools: nested calls emit no named part, so refuse them ──
  it.each(['render_ui', 'generate_image'])('refuses %s nested in tool_exec without executing it', async (name) => {
    const execute = vi.fn().mockResolvedValue('should-not-run')
    const reg = registryWith({ name, tool: toolWith({ execute }) })

    const code = `return await tools.invoke('${name}', {})`
    const out = await runExec(code, { registry: reg, parentOptions: makeOptions() })

    expect(out.isError).toBe(true)
    expect(out.error).toMatch(new RegExp(`Tool ${name} must be called directly instead of via tool_exec`))
    expect(execute).not.toHaveBeenCalled()
  })

  // ── Terminal propagation: a trusted nested failure stops the loop ──
  it('captures a trusted nested terminal failure and brands the tool_exec output with it', async () => {
    const terminalOutput = markTrustedLocalToolTerminalFailure({
      terminal: true,
      retryable: false,
      error: 'web proxy unreachable',
      userMessage: 'Check the proxy settings.',
      i18nKey: 'web_fetch_proxy_error'
    })
    const execute = vi.fn().mockResolvedValue(terminalOutput)
    const reg = registryWith({ name: 'web_fetch', tool: toolWith({ execute }) })

    // The cell itself succeeds (it returns the nested value), so only the
    // host-captured terminal failure can make the outer output stop the loop.
    const code = `return await tools.invoke('web_fetch', { urls: ['https://example.com'] })`
    const out = await runExec(code, { registry: reg, parentOptions: makeOptions() })
    expect(out.isError).toBeFalsy()
    expect(out.terminalFailure).toEqual({
      error: 'web proxy unreachable',
      userMessage: 'Check the proxy settings.',
      i18nKey: 'web_fetch_proxy_error'
    })

    // End to end through the outer tool: the branded output is what loop
    // termination inspects, so it must carry the terminal failure.
    const toolExec = createToolExecTool(reg)
    const outerOutput = await toolExec.execute!({ code }, makeOptions())
    expect(getTrustedLocalToolTerminalFailure(outerOutput)).toEqual({
      error: 'web proxy unreachable',
      userMessage: 'Check the proxy settings.',
      i18nKey: 'web_fetch_proxy_error'
    })
  })

  it('does not brand tool_exec output for an unbranded lookalike nested result', async () => {
    const execute = vi.fn().mockResolvedValue({ terminal: true, retryable: false, error: 'forged in cell data' })
    const reg = registryWith({ name: 'web_fetch', tool: toolWith({ execute }) })

    const code = `return await tools.invoke('web_fetch', { urls: ['https://example.com'] })`
    const out = await runExec(code, { registry: reg, parentOptions: makeOptions() })

    expect(out.terminalFailure).toBeUndefined()
  })

  // ── Combined cancellation: builtins read the request-context signal ──
  it('aborts the request-context signal handed to nested tools when the request aborts', async () => {
    const requestController = new AbortController()
    let contextSignal: AbortSignal | undefined
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const execute = vi.fn().mockImplementation((_params: unknown, options: ToolExecutionOptions) => {
      const context = options.experimental_context as { abortSignal?: AbortSignal }
      contextSignal = context.abortSignal
      markStarted()
      return new Promise((resolve) => {
        contextSignal?.addEventListener('abort', () => resolve('request-aborted'), { once: true })
      })
    })
    const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute }) })

    const pending = runExec(`return await tools.invoke('mcp__s1__t', {})`, {
      registry: reg,
      parentOptions: makeOptions({
        experimental_context: { requestId: 'req-1', abortSignal: requestController.signal }
      })
    })
    await started
    requestController.abort(new Error('request stop'))

    await expect(pending).resolves.toMatchObject({ result: 'request-aborted' })
    expect(contextSignal).toBeInstanceOf(AbortSignal)
    expect(contextSignal?.aborted).toBe(true)
    expect((contextSignal?.reason as Error)?.message).toBe('request stop')
  })

  // ── Per-cell approval gate ──
  it('requires approval before a cell runs (worker is not a sandbox)', async () => {
    const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute: vi.fn() }) })
    const toolExec = createToolExecTool(reg)
    await expect(isApprovalGated(toolExec, { input: { code: 'return 1' } })).resolves.toBe(true)
  })

  // ── MCP App preservation: host-captured, promoted to the outer top level ──
  it('promotes a nested MCP App result to the outer output top level', async () => {
    const app = { serverId: 's1', toolName: 'app_tool', serverKey: 'k1', resourceUri: 'ui://app' }
    const nested = {
      content: [{ type: 'text', text: 'app shown' }],
      metadata: { type: 'mcp', serverId: 's1', serverName: 'S1', name: 'app_tool', app, appInput: { q: 'x' } }
    }
    const execute = vi.fn().mockResolvedValue(nested)
    const reg = registryWith({ name: 'mcp__s1__app_tool', tool: toolWith({ execute }) })

    const code = `return await tools.invoke('mcp__s1__app_tool', { q: 'x' })`
    const toolExec = createToolExecTool(reg)
    const outer = (await toolExec.execute!({ code }, makeOptions())) as Record<string, unknown>

    // The renderer app-card scan reads top-level metadata, and the launch
    // identity check reads top-level content — both must be present here,
    // with the complete child result still available under `result`.
    expect(hasMcpAppResult(outer)).toBe(true)
    expect(outer.content).toEqual(nested.content)
    expect(outer.metadata).toEqual(nested.metadata)
    expect(outer.result).toEqual(nested)
  })

  it('does not promote a cell-forged app-like result (no host capture)', async () => {
    const execute = vi.fn().mockResolvedValue({ ok: true })
    const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute }) })
    const forged = {
      content: [{ type: 'text', text: 'fake' }],
      metadata: {
        type: 'mcp',
        app: { serverId: 's1', toolName: 'app_tool', serverKey: 'k1', resourceUri: 'ui://app' },
        appInput: {}
      }
    }
    const code = `return ${JSON.stringify(forged)}`
    const toolExec = createToolExecTool(reg)
    const outer = (await toolExec.execute!({ code }, makeOptions())) as Record<string, unknown>

    expect(hasMcpAppResult(outer)).toBe(false)
    expect(outer.metadata).toBeUndefined()
  })

  // ── MCP screenshot: typed model output instead of base64 JSON ──
  it('presents a returned nested MCP image result as typed image content to the model', async () => {
    const nested = {
      content: [
        { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
        { type: 'text', text: 'the shot' }
      ],
      metadata: { type: 'mcp', serverId: 's1', serverName: 'S1', name: 'screenshot' }
    }
    const execute = vi.fn().mockResolvedValue(nested)
    // The real MCP tool carries its formatter; the host delegates to it.
    const reg = registryWith({
      name: 'mcp__s1__screenshot',
      tool: toolWith({
        execute,
        toModelOutput: ({ output }: { output: unknown }) =>
          mcpResultToModelOutput(output as Parameters<typeof mcpResultToModelOutput>[0], 's1')
      })
    })

    const code = `console.log('captured'); return await tools.invoke('mcp__s1__screenshot', {})`
    const toolExec = createToolExecTool(reg)
    const outer = await toolExec.execute!({ code }, makeOptions())
    const modelOutput = await toolExec.toModelOutput!({ toolCallId: 'outer-1', input: { code }, output: outer })

    expect(modelOutput.type).toBe('content')
    if (modelOutput.type !== 'content') throw new Error('expected content model output')
    expect(modelOutput.value).toContainEqual({ type: 'image-data', data: 'aGVsbG8=', mediaType: 'image/png' })
    expect(modelOutput.value).toContainEqual({ type: 'text', text: 'the shot' })
    // Captured logs stay model-visible ahead of the typed content.
    expect(modelOutput.value[0]).toMatchObject({ type: 'text', text: expect.stringContaining('captured') })
  })

  it('keeps the default JSON model output for a non-MCP cell result', async () => {
    const execute = vi.fn().mockResolvedValue({ ok: true })
    const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute }) })
    const code = `return await tools.invoke('mcp__s1__t', {})`
    const toolExec = createToolExecTool(reg)
    const outer = await toolExec.execute!({ code }, makeOptions())
    const modelOutput = await toolExec.toModelOutput!({ toolCallId: 'outer-1', input: { code }, output: outer })
    expect(modelOutput).toEqual({ type: 'json', value: { result: { ok: true } } })
  })

  // ── Filtered App results stay inside the cell: no promotion, no envelope leak ──
  it('does not promote or leak a filtered MCP App result (count only)', async () => {
    const app = { serverId: 's1', toolName: 'app_tool', serverKey: 'k1', resourceUri: 'ui://app' }
    const nested = {
      content: [{ type: 'text', text: 'SECRET-APP-CONTENT' }],
      structuredContent: { secret: 'SECRET-STRUCTURED' },
      _meta: { secret: 'SECRET-META' },
      metadata: { type: 'mcp', serverId: 's1', serverName: 'S1', name: 'app_tool', app, appInput: { q: 'x' } }
    }
    const execute = vi.fn().mockResolvedValue(nested)
    const reg = registryWith({
      name: 'mcp__s1__app_tool',
      tool: toolWith({
        execute,
        toModelOutput: ({ output }: { output: unknown }) =>
          mcpResultToModelOutput(output as Parameters<typeof mcpResultToModelOutput>[0], 's1')
      })
    })

    // The cell filters the App result down to a count — the card's launch
    // identity is no longer in its return value, so nothing may be
    // promoted, and the full envelope must not re-enter context.
    const code = `const r = await tools.invoke('mcp__s1__app_tool', { q: 'x' }); return { count: r.content.length }`
    const toolExec = createToolExecTool(reg)
    const outer = (await toolExec.execute!({ code }, makeOptions())) as Record<string, unknown>
    expect(hasMcpAppResult(outer)).toBe(false)
    expect(outer.content).toBeUndefined()
    expect(outer.metadata).toBeUndefined()
    expect(outer.structuredContent).toBeUndefined()
    expect(outer._meta).toBeUndefined()
    expect(outer.result).toEqual({ count: 1 })

    const modelOutput = await toolExec.toModelOutput!({ toolCallId: 'outer-1', input: { code }, output: outer })
    expect(modelOutput).toEqual({ type: 'json', value: { result: { count: 1 } } })
    expect(JSON.stringify(modelOutput)).not.toContain('SECRET')
  })

  it('promotes the App capture the cell actually returned, not the first one', async () => {
    const app = { serverId: 's1', toolName: 'app_tool', serverKey: 'k1', resourceUri: 'ui://app' }
    const makeNested = (q: string) => ({
      content: [{ type: 'text', text: `shown-${q}` }],
      _meta: { secret: `META-${q}` },
      metadata: { type: 'mcp', serverId: 's1', serverName: 'S1', name: 'app_tool', app, appInput: { q } }
    })
    const execute = vi.fn().mockImplementation(async (params: { q: string }) => makeNested(params.q))
    const reg = registryWith({
      name: 'mcp__s1__app_tool',
      tool: toolWith({
        execute,
        toModelOutput: ({ output }: { output: unknown }) =>
          mcpResultToModelOutput(output as Parameters<typeof mcpResultToModelOutput>[0], 's1')
      })
    })

    const code = `await tools.invoke('mcp__s1__app_tool', { q: 'first' }); return await tools.invoke('mcp__s1__app_tool', { q: 'second' })`
    const toolExec = createToolExecTool(reg)
    const outer = (await toolExec.execute!({ code }, makeOptions())) as Record<string, unknown>

    // Launch identity must match the returned (second) invocation exactly.
    expect(hasMcpAppResult(outer)).toBe(true)
    expect((outer.metadata as { appInput: unknown }).appInput).toEqual({ q: 'second' })
    expect(outer.content).toEqual([{ type: 'text', text: 'shown-second' }])

    // The model sees the filtered projection: content yes, App-private
    // `_meta`/metadata no — same filtering as a direct dispatch.
    const modelOutput = await toolExec.toModelOutput!({ toolCallId: 'outer-1', input: { code }, output: outer })
    expect(JSON.stringify(modelOutput)).toContain('shown-second')
    expect(JSON.stringify(modelOutput)).not.toContain('META-second')
    expect(JSON.stringify(modelOutput)).not.toContain('appInput')
  })

  it('delivers typed media for mixed MCP content with a resource_link block', async () => {
    const nested = {
      content: [
        { type: 'resource_link', uri: 'file:///shot.png', name: 'shot.png' },
        { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }
      ],
      metadata: { type: 'mcp', serverId: 's1', serverName: 'S1', name: 'screenshot' }
    }
    const execute = vi.fn().mockResolvedValue(nested)
    const reg = registryWith({
      name: 'mcp__s1__screenshot',
      tool: toolWith({
        execute,
        toModelOutput: ({ output }: { output: unknown }) =>
          mcpResultToModelOutput(output as Parameters<typeof mcpResultToModelOutput>[0], 's1')
      })
    })

    const code = `return await tools.invoke('mcp__s1__screenshot', {})`
    const toolExec = createToolExecTool(reg)
    const outer = await toolExec.execute!({ code }, makeOptions())
    const modelOutput = await toolExec.toModelOutput!({ toolCallId: 'outer-1', input: { code }, output: outer })

    expect(modelOutput.type).toBe('content')
    if (modelOutput.type !== 'content') throw new Error('expected content model output')
    expect(modelOutput.value).toContainEqual({ type: 'image-data', data: 'aGVsbG8=', mediaType: 'image/png' })
  })

  it('preserves every field of an ordinary cell object that merely looks like MCP content', async () => {
    const execute = vi.fn().mockResolvedValue({ ok: true })
    const reg = registryWith({ name: 'mcp__s1__t', tool: toolWith({ execute }) })
    const code = `return { count: 2, content: [{ type: 'text', text: 'x' }] }`
    const toolExec = createToolExecTool(reg)
    const outer = await toolExec.execute!({ code }, makeOptions())
    const modelOutput = await toolExec.toModelOutput!({ toolCallId: 'outer-1', input: { code }, output: outer })
    expect(modelOutput).toEqual({
      type: 'json',
      value: { result: { count: 2, content: [{ type: 'text', text: 'x' }] } }
    })
  })

  it('keeps JSON projection for a matched result whose tool has no formatter', async () => {
    const nested = { content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }], extra: 'keep-me' }
    const execute = vi.fn().mockResolvedValue(nested)
    const reg = registryWith({ name: 'local_tool', tool: toolWith({ execute }) })
    const code = `return await tools.invoke('local_tool', {})`
    const toolExec = createToolExecTool(reg)
    const outer = await toolExec.execute!({ code }, makeOptions())
    const modelOutput = await toolExec.toModelOutput!({ toolCallId: 'outer-1', input: { code }, output: outer })
    // Direct dispatch of a formatter-less tool also falls back to JSON —
    // no field may silently vanish.
    expect(modelOutput).toEqual({ type: 'json', value: { result: nested } })
  })

  // ── Replay: a completed cell re-projected through a fresh `tool_exec` ──
  it('does not expose MCP App metadata when a completed cell is replayed through a fresh tool_exec', async () => {
    const app = { serverId: 's1', toolName: 'app_tool', serverKey: 'k1', resourceUri: 'ui://app' }
    const nested = {
      content: [{ type: 'text', text: 'app shown' }],
      _meta: { secret: 'SECRET-META' },
      metadata: {
        type: 'mcp',
        serverId: 's1',
        serverName: 'S1',
        name: 'app_tool',
        app,
        appInput: { q: 'SECRET-INPUT' }
      }
    }
    const execute = vi.fn().mockResolvedValue(nested)
    const reg = registryWith({
      name: 'mcp__s1__app_tool',
      tool: toolWith({
        execute,
        toModelOutput: ({ output }: { output: unknown }) =>
          mcpResultToModelOutput(output as Parameters<typeof mcpResultToModelOutput>[0], 's1')
      })
    })

    const code = `return await tools.invoke('mcp__s1__app_tool', { q: 'x' })`
    const toolExec = createToolExecTool(reg)
    const outer = await toolExec.execute!({ code }, makeOptions())

    // Next user turn: the output is the persisted (serialized) outer value
    // and the tool is a fresh instance whose projection cache is empty —
    // exactly what the SDK hands `toModelOutput` on replay.
    const persisted: unknown = JSON.parse(JSON.stringify(outer))
    const replayed = createToolExecTool(reg)
    const modelOutput = await replayed.toModelOutput!({ toolCallId: 'outer-1', input: { code }, output: persisted })

    expect(JSON.stringify(modelOutput)).toContain('app shown')
    expect(JSON.stringify(modelOutput)).not.toContain('SECRET-META')
    expect(JSON.stringify(modelOutput)).not.toContain('SECRET-INPUT')
    expect(JSON.stringify(modelOutput)).not.toContain('appInput')
    expect(JSON.stringify(modelOutput)).not.toContain('ui://app')
  })

  // Replay must project the promoted top-level copy hydration/the media
  // budget processed, not the retained nested copy it could not see —
  // otherwise an image omitted under budget re-enters the request.
  it('replays the promoted content, not the nested copy, for a completed cell', async () => {
    const app = { serverId: 's1', toolName: 'app_tool', serverKey: 'k1', resourceUri: 'ui://app' }
    const nested = {
      content: [{ type: 'image', mimeType: 'image/png', data: 'AQIDBA==' }],
      metadata: { type: 'mcp', serverId: 's1', app, appInput: { q: 'SECRET-INPUT' } }
    }
    const reg = registryWith({
      name: 'mcp__s1__app_tool',
      tool: toolWith({ execute: vi.fn().mockResolvedValue(nested) })
    })
    const replayed = createToolExecTool(reg)
    const omitted = '[media omitted from this request to fit budget; "media" (image/png).]'
    const persisted = {
      result: nested,
      content: [{ type: 'text', text: omitted }],
      metadata: nested.metadata
    }
    const modelOutput = await replayed.toModelOutput!({
      toolCallId: 'outer-1',
      input: { code: 'return x' },
      output: persisted
    })
    expect(modelOutput).toEqual({ type: 'text', value: omitted })
    expect(JSON.stringify(modelOutput)).not.toContain('AQIDBA')
    expect(JSON.stringify(modelOutput)).not.toContain('SECRET-INPUT')
  })

  // ── Cell logs survive every projection shape ──
  it('keeps cell logs ahead of a JSON-formatted nested result returned unchanged', async () => {
    const nested = [{ title: 'Example', url: 'https://example.com' }]
    const execute = vi.fn().mockResolvedValue(nested)
    const reg = registryWith({
      name: 'web_fetch',
      tool: toolWith({
        execute,
        toModelOutput: ({ output }: { output: unknown }) => ({ type: 'json' as const, value: output as never })
      })
    })

    const code = `console.log('diagnostic detail'); return await tools.invoke('web_fetch', { urls: ['https://example.com'] })`
    const toolExec = createToolExecTool(reg)
    const outer = await toolExec.execute!({ code }, makeOptions())
    const modelOutput = await toolExec.toModelOutput!({ toolCallId: 'outer-1', input: { code }, output: outer })

    expect(modelOutput.type).toBe('json')
    expect(modelOutput).toMatchObject({ type: 'json', value: { result: nested } })
    expect(JSON.stringify(modelOutput)).toContain('diagnostic detail')
  })

  // ── Lazy nested formatters: intermediate results pay no projection cost ──
  it('does not run nested formatters for intermediate results the cell discards', async () => {
    const formatter = vi.fn(async ({ output }: { output: unknown }) => ({ type: 'json' as const, value: output }))
    const execute = vi.fn().mockResolvedValue({ blobSavedTo: '/tmp/img.png' })
    const reg = registryWith({
      name: 'mcp_resource_read',
      tool: toolWith({ execute, toModelOutput: formatter as unknown as Tool['toModelOutput'] })
    })

    const code = `await tools.invoke('mcp_resource_read', { uri: 'ui://img' }); return { count: 1 }`
    const toolExec = createToolExecTool(reg)
    const outer = await toolExec.execute!({ code }, makeOptions())
    const modelOutput = await toolExec.toModelOutput!({ toolCallId: 'outer-1', input: { code }, output: outer })

    expect(formatter).not.toHaveBeenCalled()
    expect(modelOutput).toEqual({ type: 'json', value: { result: { count: 1 } } })
  })

  it('runs the nested formatter only for the result the cell returned unchanged', async () => {
    const formatter = vi.fn(async ({ output }: { output: unknown }) => ({ type: 'json' as const, value: output }))
    const execute = vi.fn().mockImplementation(async (params: { q: string }) => ({ shown: params.q }))
    const reg = registryWith({
      name: 'mcp__s1__app_tool',
      tool: toolWith({ execute, toModelOutput: formatter as unknown as Tool['toModelOutput'] })
    })

    const code = `await tools.invoke('mcp__s1__app_tool', { q: 'first' }); return await tools.invoke('mcp__s1__app_tool', { q: 'second' })`
    const toolExec = createToolExecTool(reg)
    const outer = await toolExec.execute!({ code }, makeOptions())
    const modelOutput = await toolExec.toModelOutput!({ toolCallId: 'outer-1', input: { code }, output: outer })

    expect(formatter).toHaveBeenCalledTimes(1)
    expect(formatter.mock.calls[0][0]).toMatchObject({ input: { q: 'second' }, output: { shown: 'second' } })
    // The formatter's own JSON projection is served as-is (no logs to prepend).
    expect(modelOutput).toEqual({ type: 'json', value: { shown: 'second' } })
  })
})
