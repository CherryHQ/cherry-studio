import { jsonSchema, type Tool } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { createAutomationReplToolEntries } from '../../builtin/AutomationReplTools'
import { ToolRegistry } from '../../registry'
import type { ToolEntry } from '../../types'
import { createToolInvokeTool } from '../toolInvoke'

const innerExecute = vi.fn()
const innerToModelOutput = vi.fn()

function makeRegistry(): ToolRegistry {
  const reg = new ToolRegistry()
  const innerTool: Tool = {
    type: 'function',
    description: 'inner',
    inputSchema: jsonSchema({ type: 'object' }),
    execute: innerExecute
  }
  const entry: ToolEntry = {
    name: 'mcp__s1__t',
    namespace: 'mcp:s1',
    description: 'inner desc',
    defer: 'auto',
    tool: innerTool
  }
  reg.register(entry)
  return reg
}

/** Registry whose inner tool defines `toModelOutput` (e.g. MCP summarising its response to text). */
function makeRegistryWithToModelOutput(): ToolRegistry {
  const reg = new ToolRegistry()
  reg.register({
    name: 'mcp__s1__t',
    namespace: 'mcp:s1',
    description: 'inner desc',
    defer: 'auto',
    tool: {
      type: 'function',
      description: 'inner',
      inputSchema: jsonSchema({ type: 'object' }),
      execute: innerExecute,
      toModelOutput: innerToModelOutput
    }
  })
  return reg
}

/** Allow-all scope: keeps the pre-scope assertions about not-found / no-execute / approval intact. */
function allowAll(name: string): ReadonlySet<string> {
  return new Set([name])
}

/** Already-inspected ledger so a test can exercise the happy path past the inspect gate. */
function inspected(...names: string[]): Set<string> {
  return new Set(names)
}

async function callInvoke(tool: Tool, args: { name: string; params?: unknown }) {
  if (typeof tool.execute !== 'function') throw new Error('not executable')
  return tool.execute(args, {
    toolCallId: 'outer-1',
    messages: [],
    experimental_context: { requestId: 'req-1', abortSignal: new AbortController().signal }
  })
}

describe('tool_invoke meta-tool', () => {
  it('forwards params to the inner tool execute', async () => {
    innerExecute.mockReset().mockResolvedValue({ ok: true })
    const reg = makeRegistry()
    const tool = createToolInvokeTool(reg, allowAll('mcp__s1__t'), inspected('mcp__s1__t'))

    const result = await callInvoke(tool, { name: 'mcp__s1__t', params: { foo: 'bar' } })
    expect(result).toEqual({ ok: true })
    expect(innerExecute).toHaveBeenCalledTimes(1)
    expect(innerExecute.mock.calls[0][0]).toEqual({ foo: 'bar' })
  })

  it('passes empty object when params omitted', async () => {
    innerExecute.mockReset().mockResolvedValue('ok')
    const reg = makeRegistry()
    const tool = createToolInvokeTool(reg, allowAll('mcp__s1__t'), inspected('mcp__s1__t'))
    await callInvoke(tool, { name: 'mcp__s1__t' })
    expect(innerExecute.mock.calls[0][0]).toEqual({})
  })

  it('throws when target tool not registered', async () => {
    const reg = makeRegistry()
    const tool = createToolInvokeTool(reg, allowAll('unknown'), inspected('unknown'))
    await expect(callInvoke(tool, { name: 'unknown' })).rejects.toThrow(/Tool not found/)
  })

  it('throws when target tool has no execute handler', async () => {
    const reg = new ToolRegistry()
    reg.register({
      name: 'inert',
      namespace: 'meta',
      description: '',
      defer: 'auto',
      tool: { type: 'function', description: 'inert', inputSchema: {} } as unknown as Tool
    })
    const tool = createToolInvokeTool(reg, allowAll('inert'), inspected('inert'))
    await expect(callInvoke(tool, { name: 'inert' })).rejects.toThrow(/no execute handler/)
  })

  it('refuses an approval-gated tool and does not run its execute', async () => {
    innerExecute.mockReset().mockResolvedValue('ok')
    const reg = new ToolRegistry()
    reg.register({
      name: 'mcp__s1__danger',
      namespace: 'mcp:s1',
      description: 'gated',
      defer: 'auto',
      tool: {
        type: 'function',
        description: 'gated',
        inputSchema: jsonSchema({ type: 'object' }),
        needsApproval: async () => true,
        execute: innerExecute
      }
    })
    const tool = createToolInvokeTool(reg, allowAll('mcp__s1__danger'), inspected('mcp__s1__danger'))
    await expect(callInvoke(tool, { name: 'mcp__s1__danger', params: {} })).rejects.toThrow(/requires user approval/)
    expect(innerExecute).not.toHaveBeenCalled()
  })

  it.each(['render_ui', 'generate_image'])(
    'refuses direct-presentation tool %s via tool_invoke without executing it',
    async (name) => {
      innerExecute.mockReset().mockResolvedValue({ rendered: true })
      const reg = new ToolRegistry()
      reg.register({
        name,
        namespace: 'ui',
        description: 'direct only',
        defer: 'never',
        tool: {
          type: 'function',
          description: 'direct only',
          inputSchema: jsonSchema({ type: 'object' }),
          execute: innerExecute
        }
      })
      const tool = createToolInvokeTool(reg, allowAll(name), inspected(name))
      await expect(callInvoke(tool, { name, params: {} })).rejects.toThrow(
        new RegExp(`Tool ${name} must be called directly instead of via tool_invoke`)
      )
      expect(innerExecute).not.toHaveBeenCalled()
    }
  )

  it('refuses a tool outside the per-request allowed set without touching the registry', async () => {
    innerExecute.mockReset().mockResolvedValue('ok')
    const reg = makeRegistry()
    // `mcp__s1__t` IS registered process-wide, but this request did not expose it.
    const tool = createToolInvokeTool(reg, new Set(['mcp__other__allowed']), inspected('mcp__s1__t'))
    await expect(callInvoke(tool, { name: 'mcp__s1__t', params: {} })).rejects.toThrow(/not available in this request/)
    expect(innerExecute).not.toHaveBeenCalled()
  })

  describe('Guard A: unseen-schema guard', () => {
    it('rejects an un-inspected tool with its signature and does not run execute', async () => {
      innerExecute.mockReset().mockResolvedValue('ok')
      const reg = makeRegistry()
      // Fresh ledger per call: the gate auto-records on rejection, so a second call on the same
      // ledger would pass — each assertion must be a first-time invoke.
      await expect(
        callInvoke(createToolInvokeTool(reg, allowAll('mcp__s1__t'), inspected()), {
          name: 'mcp__s1__t',
          params: {}
        })
      ).rejects.toThrow(/hasn't been inspected yet/)
      // The rejection carries the JSDoc signature so the model can retry without a separate inspect.
      await expect(
        callInvoke(createToolInvokeTool(reg, allowAll('mcp__s1__t'), inspected()), {
          name: 'mcp__s1__t',
          params: {}
        })
      ).rejects.toThrow(/function mcp__s1__t/)
      expect(innerExecute).not.toHaveBeenCalled()
    })

    it('records the name on rejection so the corrected retry runs', async () => {
      innerExecute.mockReset().mockResolvedValue('ok')
      const reg = makeRegistry()
      const ledger = inspected()
      const tool = createToolInvokeTool(reg, allowAll('mcp__s1__t'), ledger)

      await expect(callInvoke(tool, { name: 'mcp__s1__t', params: {} })).rejects.toThrow(/hasn't been inspected/)
      expect(ledger.has('mcp__s1__t')).toBe(true)

      const result = await callInvoke(tool, { name: 'mcp__s1__t', params: { foo: 'bar' } })
      expect(result).toBe('ok')
      expect(innerExecute).toHaveBeenCalledTimes(1)
      expect(innerExecute.mock.calls[0][0]).toEqual({ foo: 'bar' })
    })
  })

  describe('Guard B: param validation', () => {
    function zodRegistry(): ToolRegistry {
      const reg = new ToolRegistry()
      reg.register({
        name: 'web_search',
        namespace: 'web',
        description: 'search',
        defer: 'auto',
        tool: {
          type: 'function',
          description: 'search',
          inputSchema: z.object({ query: z.string(), limit: z.number().default(10) }),
          execute: innerExecute
        } as unknown as Tool
      })
      return reg
    }

    it('rejects params that do not match the schema, with the signature, and skips execute', async () => {
      innerExecute.mockReset().mockResolvedValue('ok')
      const reg = zodRegistry()
      const tool = createToolInvokeTool(reg, allowAll('web_search'), inspected('web_search'))
      // `query` is required and must be a string.
      await expect(callInvoke(tool, { name: 'web_search', params: { query: 123 } })).rejects.toThrow(
        /Invalid params for "web_search"/
      )
      await expect(callInvoke(tool, { name: 'web_search', params: {} })).rejects.toThrow(/function web_search/)
      expect(innerExecute).not.toHaveBeenCalled()
    })

    it('passes the parsed value (schema defaults applied) to execute on valid params', async () => {
      innerExecute.mockReset().mockResolvedValue('ok')
      const reg = zodRegistry()
      const tool = createToolInvokeTool(reg, allowAll('web_search'), inspected('web_search'))
      await callInvoke(tool, { name: 'web_search', params: { query: 'mcp' } })
      expect(innerExecute).toHaveBeenCalledTimes(1)
      expect(innerExecute.mock.calls[0][0]).toEqual({ query: 'mcp', limit: 10 })
    })
  })

  describe('toModelOutput + inputExamples', () => {
    it('delegates to the inner tool toModelOutput so the model sees its formatted result', () => {
      innerToModelOutput.mockReset().mockReturnValue({ type: 'text', value: 'SUMMARY' })
      const reg = makeRegistryWithToModelOutput()
      const tool = createToolInvokeTool(reg, allowAll('mcp__s1__t'), inspected('mcp__s1__t'))
      const out = tool.toModelOutput!({
        toolCallId: 'outer-1',
        input: { name: 'mcp__s1__t', params: { a: 1 } },
        output: { ok: true }
      })
      expect(out).toEqual({ type: 'text', value: 'SUMMARY' })
      expect(innerToModelOutput).toHaveBeenCalledTimes(1)
      expect(innerToModelOutput.mock.calls[0][0]).toMatchObject({
        toolCallId: 'outer-1::mcp__s1__t',
        input: { a: 1 },
        output: { ok: true }
      })
    })

    it('feeds the inner toModelOutput the parsed params from execute (defaults applied), not the raw input', async () => {
      innerExecute.mockReset().mockResolvedValue('ok')
      innerToModelOutput.mockReset().mockReturnValue({ type: 'text', value: 'SUMMARY' })
      const reg = new ToolRegistry()
      reg.register({
        name: 'web_search',
        namespace: 'web',
        description: 'search',
        defer: 'auto',
        tool: {
          type: 'function',
          description: 'search',
          inputSchema: z.object({ query: z.string(), limit: z.number().default(10) }),
          execute: innerExecute,
          toModelOutput: innerToModelOutput
        } as unknown as Tool
      })
      const tool = createToolInvokeTool(reg, allowAll('web_search'), inspected('web_search'))

      // execute runs first on raw params (no `limit`) — the parsed value (limit defaulted to 10) is
      // cached under the outer toolCallId.
      await callInvoke(tool, { name: 'web_search', params: { query: 'mcp' } })

      // toModelOutput on the SAME toolCallId must feed the inner formatter the cached PARSED params,
      // not the raw `input.params`, so its view matches a native dispatch.
      tool.toModelOutput!({
        toolCallId: 'outer-1',
        input: { name: 'web_search', params: { query: 'mcp' } },
        output: { ok: true }
      })
      expect(innerToModelOutput).toHaveBeenCalledTimes(1)
      expect(innerToModelOutput.mock.calls[0][0].input).toEqual({ query: 'mcp', limit: 10 })
    })

    it('falls back to json output when the inner tool has no toModelOutput', () => {
      const reg = makeRegistry()
      const tool = createToolInvokeTool(reg, allowAll('mcp__s1__t'), inspected('mcp__s1__t'))
      const out = tool.toModelOutput!({
        toolCallId: 'outer-1',
        input: { name: 'mcp__s1__t', params: {} },
        output: { ok: true }
      })
      expect(out).toEqual({ type: 'json', value: { ok: true } })
    })

    it('falls back to json for a name outside the allowed set', () => {
      innerToModelOutput.mockReset()
      const reg = makeRegistryWithToModelOutput()
      const tool = createToolInvokeTool(reg, new Set(['mcp__other']), inspected('mcp__s1__t'))
      const out = tool.toModelOutput!({
        toolCallId: 'outer-1',
        input: { name: 'mcp__s1__t', params: {} },
        output: { ok: 1 }
      })
      expect(out).toEqual({ type: 'json', value: { ok: 1 } })
      expect(innerToModelOutput).not.toHaveBeenCalled()
    })

    it('serializes params as an open object — the wire schema must accept the inputExample', async () => {
      // Regression pin: the SDK's zod conversion force-sets
      // additionalProperties:false on every object node, which turned `params`
      // into a dead schema (Anthropic validates input_examples against
      // input_schema and 400s the whole request when defer exposes this tool).
      // The hand-written jsonSchema() bypasses that post-processing.
      const reg = makeRegistry()
      const tool = createToolInvokeTool(reg, allowAll('mcp__s1__t'), inspected('mcp__s1__t'))
      const { asSchema } = await import('ai')
      const wire = asSchema(tool.inputSchema).jsonSchema as {
        properties: { params: { additionalProperties?: unknown } }
      }
      expect(wire.properties.params.additionalProperties).toBe(true)
    })

    it('validate still rejects malformed input at runtime', async () => {
      const reg = makeRegistry()
      const tool = createToolInvokeTool(reg, allowAll('mcp__s1__t'), inspected('mcp__s1__t'))
      const { asSchema } = await import('ai')
      const schema = asSchema(tool.inputSchema)
      expect(await schema.validate!({ name: 'x', params: { a: 1 } })).toMatchObject({ success: true })
      expect(await schema.validate!({ params: {} })).toMatchObject({ success: false })
      expect(await schema.validate!({ name: 1 })).toMatchObject({ success: false })
    })
  })
})

describe('tool_invoke automation output projection (#23303)', () => {
  const NOTE =
    'This automation tool result could not be read back from the conversation history. Ignore it and observe the current state again before acting.'

  describe.each(['automation_repl', 'automation_repl_reset'])('%s', (name) => {
    function format(output: unknown) {
      const registry = new ToolRegistry()
      createAutomationReplToolEntries().forEach((entry) => registry.register(entry))
      const invoke = createToolInvokeTool(registry, allowAll(name), inspected(name))
      return invoke.toModelOutput!({
        toolCallId: 'outer-automation',
        input: { name, params: name === 'automation_repl' ? { code: '1' } : {} },
        output
      })
    }

    it.each([
      ['empty object', {}],
      ['top-level marker', '<persisted-output>…</persisted-output>'],
      ['missing text', { content: [{ type: 'text' }] }]
    ])('delegates unreadable %s to the automation note', async (_label, output) => {
      expect(await format(output)).toEqual({ type: 'text', value: NOTE })
    })

    it('delegates valid text and image output without changing bytes or order', async () => {
      expect(
        await format({
          content: [
            { type: 'text', text: 'good' },
            { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }
          ]
        })
      ).toEqual({
        type: 'content',
        value: [
          { type: 'text', text: 'good' },
          { type: 'image-data', data: 'aGVsbG8=', mediaType: 'image/png' }
        ]
      })
    })
  })
})

describe('tool_invoke protocol-name aliases (#24583)', () => {
  function makeMcpRegistry(): ToolRegistry {
    const reg = new ToolRegistry()
    reg.register({
      name: 'mcp__s1__nmap_scan_a1b2c3',
      namespace: 'mcp:s1',
      description: 'scan',
      defer: 'auto',
      tool: {
        type: 'function',
        description: 'scan',
        inputSchema: jsonSchema({ type: 'object' }),
        execute: innerExecute,
        metadata: { cherry: { tool: { name: 'nmap_scan', serverId: 's1', serverName: 'S1', type: 'mcp' } } }
      }
    })
    return reg
  }

  it('invokes a tool addressed by its MCP protocol name', async () => {
    innerExecute.mockReset().mockResolvedValue({ ok: true })
    const reg = makeMcpRegistry()
    const tool = createToolInvokeTool(
      reg,
      allowAll('mcp__s1__nmap_scan_a1b2c3'),
      inspected('mcp__s1__nmap_scan_a1b2c3')
    )

    const result = await callInvoke(tool, { name: 'nmap_scan', params: { target: '10.0.0.1' } })
    expect(result).toEqual({ ok: true })
    expect(innerExecute).toHaveBeenCalledTimes(1)
    expect(innerExecute.mock.calls[0][0]).toEqual({ target: '10.0.0.1' })
  })

  it('rejects an unknown name with the reason, without touching the registry entry', async () => {
    innerExecute.mockReset().mockResolvedValue('ok')
    const reg = makeMcpRegistry()
    const tool = createToolInvokeTool(
      reg,
      allowAll('mcp__s1__nmap_scan_a1b2c3'),
      inspected('mcp__s1__nmap_scan_a1b2c3')
    )

    await expect(callInvoke(tool, { name: 'fofa_search', params: {} })).rejects.toThrow(
      /not available in this request: fofa_search \(no enabled tool exposes this name/
    )
    expect(innerExecute).not.toHaveBeenCalled()
  })

  it('never resolves an alias outside the per-request allowed set', async () => {
    innerExecute.mockReset().mockResolvedValue('ok')
    const reg = makeMcpRegistry()
    // The protocol name IS registered process-wide, but the request exposed nothing.
    const tool = createToolInvokeTool(reg, new Set(['web_search']), inspected('mcp__s1__nmap_scan_a1b2c3'))

    await expect(callInvoke(tool, { name: 'nmap_scan', params: {} })).rejects.toThrow(/not available in this request/)
    expect(innerExecute).not.toHaveBeenCalled()
  })
})
