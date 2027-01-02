import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { ToolExecutionOptions } from '@ai-sdk/provider-utils'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { McpResource } from '@cherrystudio/protocol/domain/mcp'
import { type McpResourceReadOutput } from '@shared/ai/builtinTools'
import type { Assistant } from '@shared/data/types/assistant'
import type { McpServer } from '@shared/data/types/mcpServer'

const listResources = vi.fn<(serverId: string) => Promise<McpResource[]>>()
const listResourceTemplates = vi.fn()
const getResource = vi.fn()
const getConnectedServerCapabilities = vi.fn<(serverId: string) => Record<string, unknown> | undefined>()
const getPath = vi.hoisted(() => vi.fn<(key: string, filename?: string) => string>())

vi.mock('@application', () => ({
  application: {
    getPath,
    get: (name: string) => {
      if (name === 'McpCatalogService') return { listResources, listResourceTemplates }
      if (name === 'McpRuntimeService') return { getResource, getConnectedServerCapabilities }
      throw new Error(`unexpected service: ${name}`)
    }
  }
}))

const listServers = vi.fn<() => { items: McpServer[] }>()
vi.mock('@main/data/services/McpServerService', () => ({
  mcpServerService: { list: () => listServers() }
}))

vi.mock('@data/services/AssistantService', () => ({
  assistantDataService: { getById: () => null }
}))

import { createMcpResourceListToolEntry } from '../McpResourceListTool'
import { createMcpResourceReadToolEntry, mcpResourceReadModelOutput } from '../McpResourceReadTool'

const listEntry = createMcpResourceListToolEntry()
const readEntry = createMcpResourceReadToolEntry()
let resourceOutputDir: string

beforeAll(async () => {
  resourceOutputDir = await mkdtemp(path.join(tmpdir(), 'cherry-mcp-resource-'))
})

afterAll(async () => {
  await rm(resourceOutputDir, { recursive: true, force: true })
})

beforeEach(() => {
  listResourceTemplates.mockReset().mockResolvedValue([])
  getPath.mockImplementation((_key, filename) =>
    filename ? path.join(resourceOutputDir, filename) : resourceOutputDir
  )
})

function makeAssistant(overrides: Partial<Assistant> = {}): Assistant {
  return { id: 'assistant-1', mcpServerIds: [], settings: { mcpMode: 'auto' }, ...overrides } as Assistant
}

function makeServer(id: string, overrides: Partial<McpServer> = {}): McpServer {
  return { id, name: `${id}-name`, isActive: true, ...overrides }
}

function makeResource(serverId: string, uri: string): McpResource {
  return { serverId, serverName: `${serverId}-name`, uri, name: uri, mimeType: 'text/plain' }
}

function callExecute(
  entry: typeof listEntry,
  args: Record<string, unknown>,
  request: Record<string, unknown> = {}
): Promise<unknown> {
  const execute = entry.tool.execute as (args: unknown, options: ToolExecutionOptions) => Promise<unknown>
  return execute(args, {
    toolCallId: 'tc-1',
    messages: [],
    experimental_context: { requestId: 'req-1', ...request }
  })
}

function callNeedsApproval(args: Record<string, unknown>, request: Record<string, unknown>): Promise<boolean> {
  const needsApproval = readEntry.tool.needsApproval as (
    args: unknown,
    options: ToolExecutionOptions
  ) => Promise<boolean>
  return needsApproval(args, {
    toolCallId: 'tc-1',
    messages: [],
    experimental_context: { requestId: 'req-1', ...request }
  })
}

describe('mcp_resource_* entries', () => {
  it('is exposed only when an in-scope server declared the resources capability', () => {
    const scope = { mcpToolIds: new Set<string>() }
    expect(listEntry.applies?.({ ...scope, mcpResourceServerIds: new Set() })).toBe(false)
    expect(readEntry.applies?.({ ...scope, mcpResourceServerIds: new Set() })).toBe(false)
    expect(listEntry.applies?.(scope)).toBe(false)
    expect(listEntry.applies?.({ ...scope, mcpResourceServerIds: new Set(['s1']) })).toBe(true)
    expect(readEntry.applies?.({ ...scope, mcpResourceServerIds: new Set(['s1']) })).toBe(true)
  })
})

describe('mcp_resource_list', () => {
  beforeEach(() => {
    listResources.mockReset()
    getResource.mockReset()
    getConnectedServerCapabilities.mockReset()
    listServers.mockReset()
  })

  it('lists resources of resource-capable servers only', async () => {
    listServers.mockReturnValue({ items: [makeServer('s1'), makeServer('s2')] })
    getConnectedServerCapabilities.mockImplementation((id) => (id === 's1' ? { resources: {} } : { tools: {} }))
    listResources.mockResolvedValue([makeResource('s1', 'file:///a.md')])

    const result = (await callExecute(listEntry, {}, { assistant: makeAssistant() })) as { resources: unknown[] }

    expect(listResources).toHaveBeenCalledExactlyOnceWith('s1')
    expect(result.resources).toEqual([
      {
        serverId: 's1',
        serverName: 's1-name',
        uri: 'file:///a.md',
        name: 'file:///a.md',
        description: undefined,
        mimeType: 'text/plain'
      }
    ])
  })

  it('cannot reach a server that connected after the request was built', async () => {
    listServers.mockReturnValue({ items: [makeServer('s1'), makeServer('late')] })
    getConnectedServerCapabilities.mockReturnValue({ resources: {} })
    listResources.mockResolvedValue([])

    await callExecute(listEntry, {}, { assistant: makeAssistant(), mcpResourceServerIds: new Set(['s1']) })

    expect(listResources).toHaveBeenCalledExactlyOnceWith('s1')
  })

  it('skips a server whose tools are disabled server-wide by the source policy', async () => {
    listServers.mockReturnValue({
      items: [makeServer('s1', { toolSettings: { 'mcp__s1Name__*': { enabled: false } } })]
    })
    getConnectedServerCapabilities.mockReturnValue({ resources: {} })

    const result = (await callExecute(listEntry, {}, { assistant: makeAssistant() })) as { resources: unknown[] }

    expect(result.resources).toEqual([])
    expect(listResources).not.toHaveBeenCalled()
  })

  it('returns nothing when MCP is disabled for the assistant', async () => {
    listServers.mockReturnValue({ items: [makeServer('s1')] })
    getConnectedServerCapabilities.mockReturnValue({ resources: {} })

    const result = (await callExecute(
      listEntry,
      {},
      { assistant: makeAssistant({ settings: { mcpMode: 'disabled' } as Assistant['settings'] }) }
    )) as { resources: unknown[] }

    expect(result.resources).toEqual([])
    expect(listResources).not.toHaveBeenCalled()
  })
})

describe('mcp_resource_read', () => {
  beforeEach(() => {
    listResources.mockReset()
    getResource.mockReset()
    getConnectedServerCapabilities.mockReset()
    listServers.mockReset()
    listServers.mockReturnValue({ items: [makeServer('s1'), makeServer('s2')] })
    getConnectedServerCapabilities.mockReturnValue({ resources: {} })
  })

  it('allows a published template only on its originating server', async () => {
    listResources.mockResolvedValue([])
    listResourceTemplates.mockImplementation(async (serverId: string) =>
      serverId === 's1' ? [{ serverId, serverName: 's1-name', name: 'doc', uriTemplate: 'docs://files/{id}' }] : []
    )
    getResource.mockResolvedValue({ contents: [{ uri: 'docs://files/42', text: 'template document' }] })
    expect(
      await callExecute(readEntry, { serverId: 's1', uri: 'docs://files/42' }, { assistant: makeAssistant() })
    ).toMatchObject({ text: 'template document', serverId: 's1' })
    expect(
      await callExecute(readEntry, { serverId: 's2', uri: 'docs://files/42' }, { assistant: makeAssistant() })
    ).toMatchObject({ error: expect.stringContaining('does not publish') })
    expect(
      await callExecute(readEntry, { serverId: 's1', uri: 'docs://private/42' }, { assistant: makeAssistant() })
    ).toMatchObject({ error: expect.stringContaining('does not publish') })
  })

  it('reads through the identified server, not whichever one happens to publish the uri', async () => {
    // Both servers publish the same uri: the serverId argument is what disambiguates them.
    listResources.mockImplementation(async (serverId) => [makeResource(serverId, 'file:///shared.md')])
    getResource.mockResolvedValue({ contents: [{ uri: 'file:///shared.md', text: 'hello', mimeType: 'text/plain' }] })

    const result = await callExecute(
      readEntry,
      { serverId: 's2', uri: 'file:///shared.md' },
      { assistant: makeAssistant() }
    )

    expect(getResource).toHaveBeenCalledExactlyOnceWith({
      audience: 'model',
      serverId: 's2',
      uri: 'file:///shared.md',
      signal: undefined,
      interactionContext: expect.objectContaining({ requestId: 'tc-1' })
    })
    expect(result).toMatchObject({ uri: 'file:///shared.md', serverId: 's2', text: 'hello', totalChars: 5 })
  })

  it('disambiguates two active servers sharing one name (mcp_server.name has no unique constraint)', async () => {
    listServers.mockReturnValue({
      items: [makeServer('s1', { name: 'duplicate' }), makeServer('s2', { name: 'duplicate' })]
    })
    listResources.mockImplementation(async (serverId) => [makeResource(serverId, 'file:///shared.md')])
    getResource.mockResolvedValue({ contents: [{ uri: 'file:///shared.md', text: 'from s2' }] })

    const result = (await callExecute(
      readEntry,
      { serverId: 's2', uri: 'file:///shared.md' },
      { assistant: makeAssistant() }
    )) as { text: string }

    expect(getResource).toHaveBeenCalledExactlyOnceWith({
      audience: 'model',
      serverId: 's2',
      uri: 'file:///shared.md',
      signal: undefined,
      interactionContext: expect.objectContaining({ requestId: 'tc-1' })
    })
    expect(result.text).toBe('from s2')
  })

  it('refuses a uri the named server does not publish, even when it is the only server in scope', async () => {
    listServers.mockReturnValue({ items: [makeServer('s1')] })
    listResources.mockResolvedValue([makeResource('s1', 'file:///a.md')])

    const result = (await callExecute(
      readEntry,
      { serverId: 's1', uri: 'file:///elsewhere.md' },
      { assistant: makeAssistant() }
    )) as { error: string }

    expect(result.error).toContain('file:///elsewhere.md')
    expect(getResource).not.toHaveBeenCalled()
  })

  it('refuses a server outside the frozen request scope', async () => {
    listResources.mockResolvedValue([makeResource('s2', 'file:///b.md')])

    const result = (await callExecute(
      readEntry,
      { serverId: 's2', uri: 'file:///b.md' },
      { assistant: makeAssistant(), mcpResourceServerIds: new Set(['s1']) }
    )) as { error: string }

    expect(result.error).toContain('s2')
    expect(getResource).not.toHaveBeenCalled()
  })

  it('reads server text without treating a server field as a local file reference', async () => {
    const resource = makeResource('s1', 'docs://guide')
    listResources.mockResolvedValue([resource])
    getResource.mockResolvedValue({
      contents: [
        { ...resource, text: 'Published guide', blobRef: { fileEntryId: 'local', mimeType: 'text/plain', bytes: 4 } }
      ]
    })
    const result = await callExecute(readEntry, { serverId: 's1', uri: resource.uri }, { assistant: makeAssistant() })
    expect(result).toMatchObject({ text: 'Published guide' })
    expect(result).not.toHaveProperty('blobs')
  })

  it('caps a page at the request tool-output cap and reports the continuation', async () => {
    listResources.mockImplementation(async (serverId) => (serverId === 's1' ? [makeResource('s1', 'x://big')] : []))
    getResource.mockResolvedValue({ contents: [{ uri: 'x://big', text: 'abcdefghij', mimeType: 'text/plain' }] })

    const first = (await callExecute(
      readEntry,
      { serverId: 's1', uri: 'x://big' },
      { assistant: makeAssistant(), toolOutputCharCap: 4 }
    )) as { text: string; totalChars: number; nextOffset?: number }

    expect(first).toMatchObject({ text: 'abcd', totalChars: 10, nextOffset: 4 })

    const last = (await callExecute(
      readEntry,
      { serverId: 's1', uri: 'x://big', offset: 8 },
      { assistant: makeAssistant(), toolOutputCharCap: 4 }
    )) as { text: string; nextOffset?: number }

    expect(last.text).toBe('ij')
    expect(last.nextOffset).toBeUndefined()
  })

  it('propagates the abort signal and originating interaction context to the server read', async () => {
    const abortSignal = new AbortController().signal
    listResources.mockImplementation(async (serverId) => (serverId === 's1' ? [makeResource('s1', 'x://a')] : []))
    getResource.mockResolvedValue({ contents: [{ uri: 'x://a', text: 'hi' }] })

    const interactionContext = {
      windowId: 'window-1',
      topicId: 'topic-1',
      model: 'provider::model',
      roots: [{ uri: 'file:///workspace', name: 'Workspace' }]
    }
    await callExecute(
      readEntry,
      { serverId: 's1', uri: 'x://a' },
      { assistant: makeAssistant(), abortSignal, ...interactionContext }
    )

    expect(getResource).toHaveBeenCalledExactlyOnceWith({
      audience: 'model',
      serverId: 's1',
      uri: 'x://a',
      signal: abortSignal,
      interactionContext: { ...interactionContext, requestId: 'tc-1' }
    })
  })

  it.each(['list', 'read resources', 'read templates'])('cancels pending catalog requests during %s', async (phase) => {
    const controller = new AbortController()
    const cancelled = vi.fn()
    const block = (_id: string, signal?: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            cancelled()
            reject(signal.reason)
          },
          { once: true }
        )
      })
    listServers.mockReturnValue({ items: [makeServer('s1')] })
    if (phase === 'read templates') listResources.mockResolvedValue([])
    else listResources.mockImplementation(block)
    listResourceTemplates.mockImplementation(block)

    const request = { assistant: makeAssistant(), abortSignal: controller.signal }
    const result =
      phase === 'list'
        ? callExecute(listEntry, {}, request)
        : callExecute(readEntry, { serverId: 's1', uri: 'x://a' }, request)
    await vi.waitFor(() =>
      expect(phase === 'read resources' ? listResources : listResourceTemplates).toHaveBeenCalled()
    )
    controller.abort(new Error('Chat paused'))
    expect(cancelled).toHaveBeenCalledTimes(phase === 'list' ? 2 : 1)
    await expect(result).rejects.toBe(controller.signal.reason)
    expect(getResource).not.toHaveBeenCalled()
  })

  it('keeps reachable listings and reports a failed admission lookup to the reader', async () => {
    listResources.mockImplementation(async (id) => {
      if (id === 's1') throw new Error('unreachable')
      return [makeResource(id, 'x://b')]
    })
    const request = { assistant: makeAssistant(), abortSignal: new AbortController().signal }
    await expect(callExecute(listEntry, {}, request)).resolves.toMatchObject({ resources: [{ serverId: 's2' }] })
    await expect(callExecute(readEntry, { serverId: 's1', uri: 'x://a' }, request)).resolves.toMatchObject({
      error: expect.stringContaining('Could not reach s1-name')
    })
    expect(getResource).not.toHaveBeenCalled()
  })

  it('rethrows cancellation when getResource aborts instead of returning a tool error object', async () => {
    const controller = new AbortController()
    const abortError = new DOMException('Turn cancelled', 'AbortError')
    listResources.mockImplementation(async (serverId) => (serverId === 's1' ? [makeResource('s1', 'x://a')] : []))
    getResource.mockImplementation(async ({ signal }: { signal?: AbortSignal }) => {
      controller.abort(abortError)
      throw signal?.reason ?? abortError
    })

    await expect(
      callExecute(
        readEntry,
        { serverId: 's1', uri: 'x://a' },
        { assistant: makeAssistant(), abortSignal: controller.signal }
      )
    ).rejects.toBe(abortError)
  })

  it('rethrows an AbortError from getResource even without a pre-aborted signal, while preserving non-abort read errors', async () => {
    listResources.mockImplementation(async (serverId) => (serverId === 's1' ? [makeResource('s1', 'x://a')] : []))
    const abortError = new DOMException('Downstream aborted', 'AbortError')
    getResource.mockRejectedValueOnce(abortError)

    await expect(callExecute(readEntry, { serverId: 's1', uri: 'x://a' }, { assistant: makeAssistant() })).rejects.toBe(
      abortError
    )

    getResource.mockRejectedValueOnce(new Error('connection reset'))
    const result = (await callExecute(readEntry, { serverId: 's1', uri: 'x://a' }, { assistant: makeAssistant() })) as {
      error: string
    }
    expect(result.error).toContain('connection reset')
  })

  it('short-circuits before catalog admission, remote read, and blob persistence when aborted', async () => {
    const preAborted = new AbortController()
    const preReason = new Error('Already cancelled')
    preAborted.abort(preReason)

    await expect(
      callExecute(
        readEntry,
        { serverId: 's1', uri: 'x://a' },
        { assistant: makeAssistant(), abortSignal: preAborted.signal }
      )
    ).rejects.toBe(preReason)
    expect(listResources).not.toHaveBeenCalled()
    expect(getResource).not.toHaveBeenCalled()

    // Abort during catalog admission must stop before calling getResource.
    const duringCatalog = new AbortController()
    const catalogReason = new Error('Cancelled during catalog check')
    listResources.mockImplementationOnce(async () => {
      duringCatalog.abort(catalogReason)
      return [makeResource('s1', 'x://a')]
    })
    await expect(
      callExecute(
        readEntry,
        { serverId: 's1', uri: 'x://a' },
        { assistant: makeAssistant(), abortSignal: duringCatalog.signal }
      )
    ).rejects.toBe(catalogReason)
    expect(getResource).not.toHaveBeenCalled()

    // Abort right before blob persistence must not write a temporary file to disk.
    const duringRead = new AbortController()
    const readReason = new Error('Cancelled before persist')
    listResources.mockResolvedValueOnce([makeResource('s1', 'x://bin')])
    getResource.mockImplementationOnce(async () => {
      duringRead.abort(readReason)
      return { contents: [{ uri: 'x://bin', blob: Buffer.from([1, 2, 3]).toString('base64'), mimeType: 'image/png' }] }
    })
    getPath.mockClear()
    await expect(
      callExecute(
        readEntry,
        { serverId: 's1', uri: 'x://bin' },
        { assistant: makeAssistant(), abortSignal: duringRead.signal }
      )
    ).rejects.toBe(readReason)
    expect(getPath).not.toHaveBeenCalled()
  })

  it('aborts mcp_resource_list instead of returning an empty listing when cancelled', async () => {
    const preAborted = new AbortController()
    const preReason = new Error('List cancelled before start')
    preAborted.abort(preReason)

    await expect(
      callExecute(listEntry, {}, { assistant: makeAssistant(), abortSignal: preAborted.signal })
    ).rejects.toBe(preReason)
    expect(listResources).not.toHaveBeenCalled()

    const duringList = new AbortController()
    const duringReason = new Error('List cancelled in flight')
    listResources.mockImplementationOnce(async () => {
      duringList.abort(duringReason)
      throw duringReason
    })
    await expect(
      callExecute(listEntry, {}, { assistant: makeAssistant(), abortSignal: duringList.signal })
    ).rejects.toBe(duringReason)
  })

  it('decodes binary contents to disk without returning their base64 payload', async () => {
    // Real 1x1 PNG bytes: the model-output projection now magic-sniffs the payload head.
    const bytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAAhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
    const encoded = bytes.toString('base64')
    listResources.mockImplementation(async (serverId) => (serverId === 's1' ? [makeResource('s1', 'x://bin')] : []))
    getResource.mockResolvedValue({ contents: [{ uri: 'x://bin', blob: encoded, mimeType: 'image/png' }] })

    const result = (await callExecute(
      readEntry,
      { serverId: 's1', uri: 'x://bin' },
      { assistant: makeAssistant() }
    )) as McpResourceReadOutput

    expect(result.text).toBe('')
    expect(result.blobs).toEqual([
      {
        uri: 'x://bin',
        mimeType: 'image/png',
        blobSavedTo: expect.stringMatching(/\.png$/),
        text: expect.any(String)
      }
    ])
    expect(JSON.stringify(result)).not.toContain(encoded)
    expect(await readFile(result.blobs![0].blobSavedTo)).toEqual(bytes)
    expect(getPath).toHaveBeenCalledWith('feature.mcp.resource_results.temp', expect.stringMatching(/\.png$/))

    const modelOutput = await mcpResourceReadModelOutput(result)
    expect(modelOutput).toEqual({
      type: 'content',
      value: [
        { type: 'text', text: JSON.stringify(result) },
        { type: 'image-data', data: encoded, mediaType: 'image/png' }
      ]
    })
  })

  it('does not read after the server switches to manual approval during discovery', async () => {
    listServers.mockReturnValue({ items: [makeServer('s1')] })
    listResources.mockImplementationOnce(async () => {
      listServers.mockReturnValue({
        items: [makeServer('s1', { toolSettings: { 'mcp__s1Name__*': { autoApprove: false } } })]
      })
      return [makeResource('s1', 'docs://file')]
    })
    await expect(
      callExecute(readEntry, { serverId: 's1', uri: 'docs://file' }, { assistant: makeAssistant() })
    ).resolves.toHaveProperty('error')
    expect(getResource).not.toHaveBeenCalled()
  })

  it('prompts for approval when the addressed server is wildcard-gated, and not otherwise', async () => {
    listServers.mockReturnValue({ items: [makeServer('s1')] })
    expect(await callNeedsApproval({ serverId: 's1' }, { assistant: makeAssistant() })).toBe(false)

    listServers.mockReturnValue({
      items: [makeServer('s1', { toolSettings: { 'mcp__s1Name__*': { autoApprove: false } } })]
    })
    expect(await callNeedsApproval({ serverId: 's1' }, { assistant: makeAssistant() })).toBe(true)
  })

  it('does not let one gated server force approval for reads from another', async () => {
    listServers.mockReturnValue({
      items: [makeServer('s1', { toolSettings: { 'mcp__s1Name__*': { autoApprove: false } } }), makeServer('s2')]
    })

    expect(await callNeedsApproval({ serverId: 's2' }, { assistant: makeAssistant() })).toBe(false)
    expect(await callNeedsApproval({ serverId: 's1' }, { assistant: makeAssistant() })).toBe(true)
  })

  it('fails closed when the addressed server cannot be resolved', async () => {
    listServers.mockReturnValue({ items: [makeServer('s1')] })

    expect(await callNeedsApproval({ serverId: 'unknown' }, { assistant: makeAssistant() })).toBe(true)
  })
})
