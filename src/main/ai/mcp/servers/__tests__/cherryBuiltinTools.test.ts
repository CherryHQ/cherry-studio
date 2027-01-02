import type { Client } from '@modelcontextprotocol/client'
import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as WebSearchModule from '@main/services/webSearch'
import type { WebSearchConfigErrorCode } from '@main/services/webSearch'
import type { ImageGenerationSupport } from '@shared/data/types/model'

const { getImageGenerationSupport, getModelByKey, loggerWarn } = vi.hoisted(() => ({
  getImageGenerationSupport: vi.fn(),
  getModelByKey: vi.fn(),
  loggerWarn: vi.fn()
}))

const {
  searchKeywords,
  fetchUrls,
  kbSearch,
  kbReadConcept,
  kbGrepConcept,
  kbGetOrganizationTree,
  kbAddItems,
  kbDeleteConcepts,
  kbRefreshConcepts,
  kbCreateBase,
  listBasesForDiscovery,
  listRootItems,
  getPreference,
  generateImage,
  fileRead
} = vi.hoisted(() => ({
  searchKeywords: vi.fn(),
  fetchUrls: vi.fn(),
  kbSearch: vi.fn(),
  kbReadConcept: vi.fn(),
  kbGrepConcept: vi.fn(),
  kbGetOrganizationTree: vi.fn(),
  kbAddItems: vi.fn(),
  kbDeleteConcepts: vi.fn(),
  kbRefreshConcepts: vi.fn(),
  kbCreateBase: vi.fn(),
  listBasesForDiscovery: vi.fn(),
  listRootItems: vi.fn(),
  getPreference: vi.fn(),
  generateImage: vi.fn(),
  fileRead: vi.fn()
}))
vi.mock('@data/services/ModelService', () => ({
  modelService: { getByKey: getModelByKey }
}))

vi.mock('@data/services/ProviderRegistryService', () => ({
  providerRegistryService: { getImageGenerationSupport }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: loggerWarn, debug: vi.fn(), silly: vi.fn() })
  }
}))

vi.mock('@main/services/webSearch', async (importOriginal) => {
  const actual = await importOriginal<typeof WebSearchModule>()
  return {
    ...actual,
    webSearchService: { searchKeywords, fetchUrls }
  }
})

vi.mock('@application', async () => {
  const { mockApplicationFactory, MockApplicationUtils } = await import('@test-mocks/main/application')
  MockApplicationUtils.setService('KnowledgeService', {
    search: kbSearch,
    readConcept: kbReadConcept,
    grepConcept: kbGrepConcept,
    getOrganizationTree: kbGetOrganizationTree,
    addItems: kbAddItems,
    deleteConcepts: kbDeleteConcepts,
    refreshConcepts: kbRefreshConcepts,
    createBase: kbCreateBase,
    listBasesForDiscovery,
    listRootItems
  })
  MockApplicationUtils.setService('AiService', { generateImage })
  return mockApplicationFactory({ PreferenceService: { get: getPreference }, FileManager: { read: fileRead } })
})

const { WEB_CONTENT_REJECTED_NOTE, WEB_LOOKUP_ERROR_NOTE } = await import('@main/ai/tools/webLookup')
const { WebSearchConfigError } = await import('@main/services/webSearch')
const { WebSearchError } = await import('@cherrystudio/web-search')
await import('../appServer')
const { createExtensionsServer } = await import('../extensionsServer')
const { createFilesServer } = await import('../filesServer')
const { createGenUiServer } = await import('../genUiServer')
const { createImageGenerationServer } = await import('../imageGenerationServer')
const { createKnowledgeServer } = await import('../knowledgeServer')
const { GENERATED_IMAGES_META_KEY, extractGeneratedImagesMeta } = await import('../registerImageGenerationTools')
const { createSchedulesServer } = await import('../schedulesServer')
const { createWebSearchServer } = await import('../webSearchServer')
const { createWorkspaceServer } = await import('../workspaceServer')

// Test-only shim preserving the historical single-connection assertions across the split domain servers.
async function connectDomainClient(
  name: string,
  options: {
    getKnowledgeAccess?: () => KnowledgeAccess
    genUiEnabled?: boolean
    channelLinked?: boolean
    resourceCreateEnabled?: boolean
    selfConfigEnabled?: boolean
    disabledTools?: readonly string[]
  } = {}
): Promise<Client> {
  const getKnowledgeAccess = options.getKnowledgeAccess ?? (() => ({ allKnowledgeBases: false, baseIds: KB_SCOPE }))
  const makeServer = () => {
    if (name === 'web_search' || name === 'web_fetch') return createWebSearchServer()
    if (name.startsWith('kb_')) return createKnowledgeServer({ getKnowledgeAccess })
    if (name === 'generate_image') return createImageGenerationServer()
    if (name === 'render_ui') return createGenUiServer()
    if (name === 'report_artifacts' || name === 'to_markdown')
      return createFilesServer({
        agentId: agentContext.agentId,
        agentDataPath: agentContext.agentDataPath,
        sessionId: agentContext.sessionId,
        workspacePath: agentContext.workspacePath,
        workspaceType: 'system',
        hostFiles: false
      })
    if (name === 'cron' || name === 'notify') return createSchedulesServer({ ...agentContext })
    if (name.startsWith('mcp_events_') || name.startsWith('mcp_task_') || name.startsWith('cli_'))
      return createExtensionsServer({ ...agentContext, openEnvironment: true })
    return createWorkspaceServer({
      ...agentContext,
      resourceCreateEnabled: options.resourceCreateEnabled,
      selfConfigEnabled: options.selfConfigEnabled,
      disabledTools: options.disabledTools
    })
  }
  const client = await connectMcpTestClient(makeServer)
  clients.push(client)
  return client
}

type KnowledgeAccess = { allKnowledgeBases: boolean; baseIds: readonly string[] }
type Result = {
  isError?: boolean
  _meta?: Record<string, unknown>
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>
}

const KB_SCOPE = ['b1', 'b2']
const agentContext = {
  agentId: 'agent_1',
  agentDataPath: '/tmp/agent-data',
  sessionId: 'session-1',
  workspaceSource: { type: 'system' as const },
  workspacePath: '/tmp/workspace',
  trustedNotifyChannels: [{ id: 'channel-1', type: 'telegram' as const }],
  allowAnyOwnedNotifyChannel: false
}
const clients: Client[] = []

/** A fresh connection, i.e. the factory's once-per-connection tool decisions run again. */
async function connectCherryTools(
  getKnowledgeAccess: () => KnowledgeAccess = () => ({ allKnowledgeBases: false, baseIds: KB_SCOPE }),
  serverTool = 'kb_read'
): Promise<Client> {
  return connectDomainClient(serverTool, { getKnowledgeAccess })
}

const restrictedTo = (baseIds: readonly string[]) => () => ({ allKnowledgeBases: false, baseIds })

async function callCherryTool(name: string, args: Record<string, unknown>, baseIds: readonly string[] = KB_SCOPE) {
  return (await (await connectCherryTools(restrictedTo(baseIds), name)).callTool({ name, arguments: args })) as Result
}

async function listCherryTools(baseIds: readonly string[] = KB_SCOPE) {
  const servers = ['web_search', 'kb_list', 'generate_image', 'report_artifacts', 'cron', 'cli_list', 'config']
  const all = await Promise.all(
    servers.map(async (tool) => (await (await connectCherryTools(restrictedTo(baseIds), tool)).listTools()).tools)
  )
  return all.flat()
}

function webResponse() {
  return {
    providerId: 'tavily',
    capability: 'searchKeywords',
    inputs: ['q'],
    results: [{ title: 'A', url: 'https://a.com', content: 'about A', sourceInput: 'q' }]
  }
}

function textOf(result: Result): string {
  const part = result.content[0]
  return part.type === 'text' ? (part.text ?? '') : ''
}

describe('cherry-tools render_ui', () => {
  beforeEach(() => {
    getPreference.mockImplementation((key) => key === 'chat.gen_ui.enabled')
  })

  const connect = async (genUiEnabled: boolean) => {
    if (!genUiEnabled) {
      const client = await connectMcpTestClient(() => createGenUiServer({ allowedTools: new Set() }))
      clients.push(client)
      return client
    }
    const client = await connectMcpTestClient(() => createGenUiServer())
    clients.push(client)
    return client
  }

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()))
  })

  it('rejects plugin-only actions in an Agent conversation', async () => {
    const client = await connect(true)
    const elements = [{ id: 'open', type: 'Button', props: { label: 'Open', actionRef: 'open' } }]
    const result = (await client.callTool({ name: 'render_ui', arguments: { elements } })) as Result
    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/call render_ui again:[\s\S]*open[\s\S]*message/)
  })

  // Catches the session flag being ignored, which would hand render_ui to channel-linked sessions.
  it('registers render_ui, marked always-load, only when the session enables it', async () => {
    const client = await connect(true)
    const tool = (await client.listTools()).tools.find((entry) => entry.name === 'render_ui')
    expect(tool?._meta).toEqual({ 'anthropic/alwaysLoad': true })
    expect((await (await connect(false)).listTools()).tools.map((entry) => entry.name)).not.toContain('render_ui')
    getPreference.mockReturnValue(false)
    expect((await client.listTools()).tools.map((entry) => entry.name)).not.toContain('render_ui')
    const revoked = await client.callTool({ name: 'render_ui', arguments: {} })
    expect(revoked.content).toEqual([expect.objectContaining({ text: expect.stringContaining('Tool disabled') })])
  })

  it('reports missing children and invalid sources in order without rejecting workspace files', async () => {
    const elements = [
      { id: 'local', type: 'Image', props: { src: 'out/map.png', alt: 'Map' } },
      { id: 'file', type: 'Image', props: { src: 'file:///tmp/a.png', alt: 'File' } },
      { id: 'data', type: 'Image', props: { src: 'data:image/png;base64,AAAA', alt: 'Data' } },
      { id: 'network', type: 'Image', props: { src: '\\\\host\\share\\a.png', alt: 'Network' } },
      { id: 'group', type: 'Stack', props: {}, children: ['missing'] }
    ]
    const expected = [
      'The UI was not rendered. Fix these issues and call render_ui again:',
      '- Element "group" lists missing child "missing".',
      '- Image "file" src must be an http(s) URL or the path of a local image file.',
      '- Image "data" src must be an http(s) URL or the path of a local image file.',
      '- Image "network" src must be an http(s) URL or the path of a local image file.'
    ].join('\n')
    const client = await connect(true)
    const result = (await client.callTool({ name: 'render_ui', arguments: { elements } })) as Result
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(expected)
  })

  // Catches a broken structure reported as rendered, which leaves the model unaware that the UI is missing.
  it('returns the structural issues as a tool error', async () => {
    const client = await connect(true)
    const elements = [
      { id: 'a', type: 'Stack', props: {}, children: ['missing'] },
      { id: 'a', type: 'Text', props: { text: 'x' } }
    ]
    const failed = (await client.callTool({ name: 'render_ui', arguments: { elements } })) as Result
    expect(failed.isError).toBe(true)
    // The protocol package owns the issue wording; here each issue only has to name its element.
    expect(textOf(failed)).toContain('"a"')
    expect(textOf(failed)).toContain('"missing"')

    const rendered = (await client.callTool({
      name: 'render_ui',
      arguments: { elements: [{ id: 'p', type: 'Image', props: { src: 'out/chart.png', alt: 'Chart' } }] }
    })) as Result
    expect(rendered.isError).toBeFalsy()
    expect(textOf(rendered)).toContain('The UI is now visible to the user.')
  })
})

describe('cherry-tools builtin tools', () => {
  beforeEach(() => {
    searchKeywords.mockReset()
    fetchUrls.mockReset()
    kbSearch.mockReset()
    kbReadConcept.mockReset()
    kbGrepConcept.mockReset()
    kbGetOrganizationTree.mockReset()
    kbAddItems.mockReset()
    kbDeleteConcepts.mockReset()
    kbRefreshConcepts.mockReset()
    kbCreateBase.mockReset()
    listBasesForDiscovery.mockReset()
    listRootItems.mockReset()
    getPreference.mockReset()
    generateImage.mockReset()
    fileRead.mockReset()
    getImageGenerationSupport.mockReset()
    getModelByKey.mockReset()
    getModelByKey.mockReturnValue({})
    getImageGenerationSupport.mockReturnValue(null)
    loggerWarn.mockReset()
  })

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()))
  })

  it('exposes every kb_* tool for unrestricted built-in Assistant access', async () => {
    const client = await connectCherryTools(() => ({ allKnowledgeBases: true, baseIds: [] }))
    const { tools } = await client.listTools()
    expect(tools.find((tool) => tool.name === 'kb_list')?.title).toBe('Browse knowledge bases')
    expect(tools.filter((tool) => !tool.title?.trim()).map((tool) => tool.name)).toEqual([])
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['kb_search', 'kb_read', 'kb_list', 'kb_manage'])
    )

    listBasesForDiscovery.mockResolvedValue({ items: [], total: 0 })
    await client.callTool({ name: 'kb_list', arguments: {} })

    expect(listBasesForDiscovery).toHaveBeenCalledWith({ limit: 20, scope: { kind: 'unrestricted' } })
  })

  it('routes web_search through WebSearchService and returns mapped json content', async () => {
    searchKeywords.mockResolvedValue(webResponse())

    const result = await callCherryTool('web_search', { query: 'hello' })

    expect(searchKeywords).toHaveBeenCalledWith({ keywords: ['hello'] }, { signal: expect.any(AbortSignal) })
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(textOf(result))).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{8}-1$/),
        webProviderId: 'tavily',
        title: 'A',
        url: 'https://a.com',
        content: 'about A'
      }
    ])
  })

  it('routes web_fetch through WebSearchService', async () => {
    fetchUrls.mockResolvedValue(webResponse())

    const result = await callCherryTool('web_fetch', { urls: ['https://a.com'] })

    expect(fetchUrls).toHaveBeenCalledWith({ urls: ['https://a.com'] }, { signal: expect.any(AbortSignal) })
    expect(JSON.parse(textOf(result))).toHaveLength(1)
  })

  it('cancels the web lookup when the caller aborts the call', async () => {
    let received: AbortSignal | undefined
    searchKeywords.mockImplementation((_input: unknown, options: { signal: AbortSignal }) => {
      received = options.signal
      return new Promise(() => {})
    })
    const controller = new AbortController()
    const pending = (await connectCherryTools(undefined, 'web_search')).callTool(
      { name: 'web_search', arguments: { query: 'hello' } },
      { signal: controller.signal }
    )
    await vi.waitFor(() => expect(received).toBeDefined())

    controller.abort()

    await expect(pending).rejects.toThrow()
    await vi.waitFor(() => expect(received?.aborted).toBe(true))
  })

  it('keeps transient web_search failures unflagged so the model can retry', async () => {
    searchKeywords.mockRejectedValue(new Error('upstream 503'))

    const result = await callCherryTool('web_search', { query: 'hello' })

    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toBe(WEB_LOOKUP_ERROR_NOTE)
  })

  it('marks web_search as failed when the provider refuses the content', async () => {
    searchKeywords.mockRejectedValue(
      new WebSearchError({
        kind: 'provider',
        code: 'content_rejected',
        message: "Sorry, we've detected unsafe content and can't process your request.",
        providerId: 'exa-mcp',
        capability: 'searchKeywords'
      })
    )

    const result = await callCherryTool('web_search', { query: 'hello' })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(WEB_CONTENT_REJECTED_NOTE)
  })

  it('marks web_search as failed for terminal provider configuration errors', async () => {
    for (const [code, message, expectedSnippet] of [
      [
        'provider_not_configured',
        'Default web search provider is not configured for capability searchKeywords',
        'No usable web search provider'
      ],
      [
        'capability_unsupported',
        'Web search provider tavily does not support capability searchKeywords',
        'No usable web search provider'
      ],
      ['provider_unknown', 'Unknown web search provider: stale-id', 'No usable web search provider'],
      ['api_key_missing', 'API key is required for provider tavily', 'missing API key or a missing/invalid API host'],
      [
        'api_host_missing',
        'API host is required for provider searxng',
        'missing API key or a missing/invalid API host'
      ],
      ['api_host_invalid', 'Invalid API host for provider searxng', 'missing API key or a missing/invalid API host']
    ] satisfies Array<[WebSearchConfigErrorCode, string, string]>) {
      searchKeywords.mockReset()
      searchKeywords.mockRejectedValue(new WebSearchConfigError(code, message))

      const result = await callCherryTool('web_search', { query: 'hello' })

      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain(expectedSnippet)
      expect(textOf(result)).toContain('do not retry')
    }
  })

  it('marks web_fetch as failed when no provider is configured for fetching', async () => {
    fetchUrls.mockRejectedValue(
      new WebSearchConfigError(
        'provider_not_configured',
        'Default web search provider is not configured for capability fetchUrls'
      )
    )

    const result = await callCherryTool('web_fetch', { urls: ['https://a.com'] })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('No usable web search provider')
    expect(textOf(result)).toContain('do not retry')
  })

  it('marks web_search as failed when the network environment blocks web access', async () => {
    searchKeywords.mockRejectedValue(
      new Error('Unsafe remote url: DNS resolved to local or private address 198.18.0.1')
    )

    const result = await callCherryTool('web_search', { query: 'hello' })

    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('Web access failed because of the current network environment')
  })

  it('runs kb_search over the model-provided baseIds that fall within the bound scope', async () => {
    kbSearch.mockResolvedValue([{ pageContent: 'doc', score: 0.9 }])

    const result = await callCherryTool('kb_search', { query: 'topic', baseIds: ['b1', 'b2'] })

    expect(kbSearch).toHaveBeenCalledWith('b1', 'topic')
    expect(kbSearch).toHaveBeenCalledWith('b2', 'topic')
    expect(JSON.parse(textOf(result))[0]).toMatchObject({
      id: expect.stringMatching(/^[0-9a-f]{8}-1$/),
      content: 'doc'
    })
  })

  it('scopes kb_search to the bound bases, dropping model-provided baseIds outside the binding', async () => {
    kbSearch.mockResolvedValue([{ pageContent: 'doc', score: 0.9 }])

    // Binding = ['b1'] only; the model asks for b1 + b2 → b2 is out of scope and must not be searched.
    await callCherryTool('kb_search', { query: 'topic', baseIds: ['b1', 'b2'] }, ['b1'])

    expect(kbSearch).toHaveBeenCalledWith('b1', 'topic')
    expect(kbSearch).not.toHaveBeenCalledWith('b2', 'topic')
  })

  it('rejects a kb_* call once the effective knowledge scope has emptied', async () => {
    let baseIds: readonly string[] = KB_SCOPE
    const client = await connectCherryTools(() => ({ allKnowledgeBases: false, baseIds }))
    baseIds = []

    const result = (await client.callTool({
      name: 'kb_search',
      arguments: { query: 'topic', baseIds: ['b1'] }
    })) as Result

    expect(result.isError).toBe(true)
    // "in scope", not "bound": an empty scope means no binding AND no composer selection, so naming
    // only the binding would send the model after the wrong remedy.
    expect(textOf(result)).toContain('no knowledge base in scope')
    expect(kbSearch).not.toHaveBeenCalled()
  })

  it('does not serve kb_* calls on a connection opened with an empty knowledge scope', async () => {
    await expect(callCherryTool('kb_search', { query: 'topic', baseIds: ['b1'] }, [])).rejects.toThrow('kb_search')
    expect(kbSearch).not.toHaveBeenCalled()
  })

  it('elevates a session-created base into the creating connection for its lifetime', async () => {
    kbCreateBase.mockResolvedValue({ id: 'kb-new', name: 'Research' })
    // One connection, several calls: the elevation lives per connection, not per call.
    const client = await connectCherryTools(restrictedTo(['b1']))

    const created = await client.callTool({ name: 'kb_manage', arguments: { action: 'create', name: 'Research' } })
    expect(kbCreateBase).toHaveBeenCalledWith({ name: 'Research' })
    expect(JSON.parse(textOf(created))).toEqual({
      action: 'create',
      created: { baseId: 'kb-new', name: 'Research' }
    })

    // kb_search reaches the created base even though the binding is ['b1']…
    kbSearch.mockResolvedValue([{ pageContent: 'hit', score: 0.9 }])
    await client.callTool({ name: 'kb_search', arguments: { query: 'topic', baseIds: ['kb-new'] } })
    expect(kbSearch).toHaveBeenCalledWith('kb-new', 'topic')

    // …and so does kb_manage add — the agent can fill in the base it just created.
    kbAddItems.mockResolvedValueOnce({ status: 'added' })
    await client.callTool({
      name: 'kb_manage',
      arguments: { baseId: 'kb-new', action: 'add', type: 'note', content: 'insight' }
    })
    expect(kbAddItems).toHaveBeenCalledWith('kb-new', [
      { type: 'note', data: { source: 'insight', content: 'insight' } }
    ])
  })

  it('does not leak a session-created base into a fresh connection', async () => {
    kbCreateBase.mockResolvedValue({ id: 'kb-new', name: 'Research' })
    const first = await connectCherryTools(restrictedTo(['b1']))
    await first.callTool({ name: 'kb_manage', arguments: { action: 'create', name: 'Research' } })

    // A new connection with the same binding must not inherit the elevation: the set is
    // connection-scoped and never persisted.
    const second = await connectCherryTools(restrictedTo(['b1']))
    await second.callTool({ name: 'kb_search', arguments: { query: 'topic', baseIds: ['kb-new'] } })
    expect(kbSearch).not.toHaveBeenCalled()
  })

  it('fails closed even for session-created bases once the effective scope empties', async () => {
    kbCreateBase.mockResolvedValue({ id: 'kb-new', name: 'Research' })
    let baseIds: readonly string[] = ['b1']
    const client = await connectCherryTools(() => ({ allKnowledgeBases: false, baseIds }))
    await client.callTool({ name: 'kb_manage', arguments: { action: 'create', name: 'Research' } })

    baseIds = []
    const result = (await client.callTool({
      name: 'kb_search',
      arguments: { query: 'topic', baseIds: ['kb-new'] }
    })) as Result

    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('no knowledge base in scope')
  })

  it('clamps kb_search scores into the [0,1] contract range', async () => {
    // Providers can return out-of-range scores; this clamp is the ONLY enforcement of the schema's
    // [0,1] bound — ai@6.0.143 does not validate a tool outputSchema on the execute path.
    kbSearch.mockResolvedValue([
      { pageContent: 'hi', score: 1.7 },
      { pageContent: 'lo', score: -0.4 }
    ])

    const result = await callCherryTool('kb_search', { query: 'topic', baseIds: ['b1'] })

    expect(JSON.parse(textOf(result)).map((r: { score: number }) => r.score)).toEqual([1, 0])
  })

  it.each(['fails too', 'has no matches'])('reports the search failure when the other base %s', async (otherBase) => {
    kbSearch.mockRejectedValueOnce(new Error('embedding key revoked'))
    if (otherBase === 'fails too') {
      kbSearch.mockRejectedValueOnce(new Error('vector store down'))
    } else {
      kbSearch.mockResolvedValueOnce([])
    }

    const result = await callCherryTool('kb_search', { query: 'topic', baseIds: ['b1', 'b2'] })

    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('Knowledge base search failed')
  })

  it('runs kb_read within the bound scope and returns the document json with itemType mapped to type', async () => {
    kbReadConcept.mockResolvedValue({
      conceptId: 'docs/intro.md',
      title: 'intro.md',
      itemType: 'file',
      totalChars: 11,
      charStart: 0,
      charEnd: 11,
      content: 'hello world',
      truncated: false
    })

    const result = await callCherryTool('kb_read', {
      baseId: 'b1',
      conceptId: 'docs/intro.md',
      charStart: 0,
      charEnd: 11
    })

    expect(kbReadConcept).toHaveBeenCalledWith('b1', 'docs/intro.md', { charStart: 0, charEnd: 11 })
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(textOf(result))).toMatchObject({
      id: expect.stringMatching(/^[0-9a-f]{8}-1$/),
      conceptId: 'docs/intro.md',
      type: 'file',
      content: 'hello world'
    })
  })

  it('rejects kb_read outside the bound scope without reading the document', async () => {
    const result = await callCherryTool('kb_read', { baseId: 'b2', conceptId: 'docs/intro.md' }, ['b1'])

    expect(textOf(result)).toContain('not available')
    expect(kbReadConcept).not.toHaveBeenCalled()
  })

  it('steers kb_read to re-check the conceptId when the document is not found', async () => {
    const { DataApiErrorFactory } = await import('@shared/data/api/errors')
    kbReadConcept.mockRejectedValue(DataApiErrorFactory.notFound('Knowledge concept', 'docs/gone.md'))

    const result = await callCherryTool('kb_read', { baseId: 'b1', conceptId: 'docs/gone.md' })

    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('docs/gone.md')
    expect(textOf(result)).toContain('conceptId')
  })

  it('runs kb_read in grep mode (pattern) within the bound scope and returns matches json', async () => {
    kbGrepConcept.mockResolvedValue({
      conceptId: 'docs/intro.md',
      title: 'intro.md',
      itemType: 'note',
      totalMatches: 1,
      matches: [{ line: 2, charStart: 9, charEnd: 14, snippet: 'match' }]
    })

    const result = await callCherryTool('kb_read', { baseId: 'b1', conceptId: 'docs/intro.md', pattern: 'match' })

    expect(kbGrepConcept).toHaveBeenCalledWith('b1', 'docs/intro.md', {
      pattern: 'match',
      ignoreCase: undefined,
      maxMatches: undefined
    })
    // read mode must NOT run when a pattern is present.
    expect(kbReadConcept).not.toHaveBeenCalled()
    expect(JSON.parse(textOf(result))).toMatchObject({
      id: expect.stringMatching(/^[0-9a-f]{8}-1$/),
      conceptId: 'docs/intro.md',
      type: 'note',
      totalMatches: 1
    })
  })

  it('runs kb_list in outline mode (baseId) and returns the outline json with itemType mapped to type', async () => {
    kbGetOrganizationTree.mockReturnValue({
      baseId: 'b1',
      totalItems: 2,
      truncated: false,
      nodes: [
        { depth: 0, title: 'docs', itemType: 'directory', status: 'completed', conceptId: undefined },
        { depth: 1, title: 'report.pdf', itemType: 'file', status: 'completed', conceptId: 'report.pdf' }
      ]
    })

    const result = await callCherryTool('kb_list', { baseId: 'b1', maxDepth: 2 })

    expect(kbGetOrganizationTree).toHaveBeenCalledWith('b1', { maxDepth: 2 })
    // list mode must NOT run when a baseId is present.
    expect(listBasesForDiscovery).not.toHaveBeenCalled()
    const json = JSON.parse(textOf(result))
    expect(json.totalItems).toBe(2)
    expect(json.nodes[1]).toMatchObject({ type: 'file', conceptId: 'report.pdf' })
  })

  it('rejects kb_list outline outside the bound scope without reading the tree', async () => {
    const result = await callCherryTool('kb_list', { baseId: 'b2' }, ['b1'])

    expect(textOf(result)).toContain('not available')
    expect(kbGetOrganizationTree).not.toHaveBeenCalled()
  })

  it('runs kb_manage add within the bound scope, storing the full path as source (REGRESSION #19954)', async () => {
    kbAddItems.mockResolvedValue({ status: 'added' })

    const result = await callCherryTool('kb_manage', {
      baseId: 'b1',
      action: 'add',
      type: 'file',
      path: '/Users/me/docs/report.pdf'
    })

    expect(kbAddItems).toHaveBeenCalledWith('b1', [
      { type: 'file', data: { source: '/Users/me/docs/report.pdf', path: '/Users/me/docs/report.pdf' } }
    ])
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(textOf(result))).toEqual({ action: 'add', added: ['/Users/me/docs/report.pdf'] })
  })

  it('runs kb_manage delete within the bound scope, forwarding conceptIds and the applied/notFound split', async () => {
    kbDeleteConcepts.mockResolvedValue({ applied: ['docs/a.md'], notFound: ['docs/gone.md'] })

    const result = await callCherryTool('kb_manage', {
      baseId: 'b1',
      action: 'delete',
      conceptIds: ['docs/a.md', 'docs/gone.md']
    })

    expect(kbDeleteConcepts).toHaveBeenCalledWith('b1', ['docs/a.md', 'docs/gone.md'])
    expect(JSON.parse(textOf(result))).toEqual({
      action: 'delete',
      deleted: ['docs/a.md'],
      notFound: ['docs/gone.md']
    })
  })

  it('rejects kb_manage outside the bound scope without mutating the base', async () => {
    const result = await callCherryTool('kb_manage', { baseId: 'b2', action: 'delete', conceptIds: ['docs/a.md'] }, [
      'b1'
    ])

    expect(textOf(result)).toContain('not available')
    expect(kbDeleteConcepts).not.toHaveBeenCalled()
  })

  it('steers kb_manage (not an error) when a required add field is missing', async () => {
    const result = await callCherryTool('kb_manage', { baseId: 'b1', action: 'add', type: 'note' })

    expect(result.isError).toBeFalsy()
    expect(kbAddItems).not.toHaveBeenCalled()
    expect(textOf(result)).toContain('content')
  })

  it('routes a bounded kb_list page through KnowledgeService with filters and cursor', async () => {
    listBasesForDiscovery.mockReturnValue({
      items: [{ id: 'b2', name: 'Invoices', groupId: 'g2', status: 'completed', documentCount: 1 }],
      total: 21,
      nextCursor: 'cursor-2'
    })
    listRootItems.mockReturnValue([{ type: 'note', status: 'completed', data: { content: 'Soup' } }])

    const result = await callCherryTool('kb_list', { query: 'invoice', groupId: 'g2', limit: 10, cursor: 'cursor-1' })

    const json = JSON.parse(textOf(result))
    expect(json).toMatchObject({ total: 21, nextCursor: 'cursor-2' })
    expect(json.items).toHaveLength(1)
    expect(json.items[0]).toMatchObject({
      id: 'b2',
      name: 'Invoices',
      groupId: 'g2',
      itemCount: 1,
      sampleSources: ['Soup']
    })
    expect(listBasesForDiscovery).toHaveBeenCalledWith({
      limit: 10,
      cursor: 'cursor-1',
      query: 'invoice',
      groupId: 'g2',
      scope: { kind: 'restricted', baseIds: ['b1', 'b2'] }
    })
    expect(listRootItems).toHaveBeenCalledWith('b2')
    expect(listRootItems).not.toHaveBeenCalledWith('b1')
  })

  it('omits the misleading documentCount from kb_list output, exposing only itemCount', async () => {
    // base.documentCount is the configured retrieval top-K (search results to return), not a count of
    // stored documents — it is usually null. Exposing it made the agent report "0 documents" for a
    // populated base. itemCount (root items) is the real count the agent should see.
    listBasesForDiscovery.mockReturnValue({
      items: [{ id: 'b1', name: 'Recipes', groupId: 'g1', status: 'completed', documentCount: 5 }],
      total: 1
    })
    listRootItems.mockReturnValue([
      { type: 'note', status: 'completed', data: { content: 'Soup' } },
      { type: 'note', status: 'completed', data: { content: 'Stew' } }
    ])

    const json = JSON.parse(textOf(await callCherryTool('kb_list', {})))

    expect(json.items[0]).not.toHaveProperty('documentCount')
    expect(json.items[0].itemCount).toBe(2)
  })

  it('returns a fixed note (not a raw error) when listing the knowledge bases fails', async () => {
    listBasesForDiscovery.mockImplementation(() => {
      throw new Error('sqlite gone')
    })

    const result = await callCherryTool('kb_list', {})

    // Infra failure → fixed note, not 'Error: sqlite gone' leaked through the MCP catch-all.
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('Listing the knowledge bases failed')
    expect(textOf(result)).not.toContain('sqlite gone')
  })

  it('rejects invalid report_artifacts declarations', async () => {
    const result = await callCherryTool('report_artifacts', { artifacts: [] })

    expect(result.isError).toBe(true)
  })

  it('routes generate_image through AiService, summarizes it, and attaches the image inline', async () => {
    getPreference.mockReturnValue('openai::dall-e-3')
    generateImage.mockResolvedValue({ files: [{ id: 'f1', name: 'image-1.png' }] })
    fileRead.mockResolvedValue({ content: 'BASE64DATA', mime: 'image/png', version: 1 })

    const result = await callCherryTool('generate_image', { prompt: 'a cat' })

    expect(result.isError).toBeFalsy()
    expect(generateImage).toHaveBeenCalledWith(
      expect.objectContaining({ uniqueModelId: 'openai::dall-e-3', prompt: 'a cat' })
    )
    // Model-facing text summary comes first…

    expect(textOf(result)).toContain('image-1.png')
    // …followed by the base64 image content block the agent renderer shows inline.
    expect(fileRead).toHaveBeenCalledWith('f1', { encoding: 'base64' })
    expect(result.content[1]).toEqual({ type: 'image', data: 'BASE64DATA', mimeType: 'image/png' })
    expect(result._meta).toEqual({
      [GENERATED_IMAGES_META_KEY]: [expect.objectContaining({ id: 'f1', name: 'image-1.png' })]
    })
    expect(extractGeneratedImagesMeta(result._meta)).toEqual([
      expect.objectContaining({ id: 'f1', name: 'image-1.png' })
    ])
  })

  it('omits generated image _meta when generation fails or produces no files', async () => {
    getPreference.mockReturnValue(null)
    const failed = await callCherryTool('generate_image', { prompt: 'a cat' })
    expect(textOf(failed)).toContain('No painting model is configured')
    expect(failed._meta?.[GENERATED_IMAGES_META_KEY]).toBeUndefined()
    expect(extractGeneratedImagesMeta(failed._meta)).toBeUndefined()

    getPreference.mockReturnValue('openai::dall-e-3')
    generateImage.mockResolvedValue({ files: [] })
    const empty = await callCherryTool('generate_image', { prompt: 'a cat' })
    expect(empty.isError).toBeFalsy()
    expect(empty._meta?.[GENERATED_IMAGES_META_KEY]).toBeUndefined()
    expect(extractGeneratedImagesMeta(empty._meta)).toBeUndefined()
  })

  it('rejects incomplete animation parameters over MCP with an actionable note before generation', async () => {
    getPreference.mockReturnValue('openai::gpt-image-2.6-sunburst')
    getImageGenerationSupport.mockReturnValue({
      modes: {
        generate: {
          supports: {
            outputFormat: { type: 'enum', options: ['png', 'gif'] },
            frameCount: { type: 'range', min: 2, max: 16 },
            frameDurationMs: { type: 'range', min: 20, max: 2000 }
          }
        }
      }
    } satisfies ImageGenerationSupport)
    const result = await callCherryTool('generate_image', { prompt: 'a panda', frameCount: 8, frameDurationMs: 200 })
    expect(textOf(result)).toContain('outputFormat="gif"')
    expect(textOf(result)).toContain('do not retry unchanged')
    expect(generateImage).not.toHaveBeenCalled()
  })

  it('returns actual GIF timing and unchanged inline bytes over MCP', async () => {
    const raw = Buffer.concat([Buffer.alloc(4 * 4 * 3, 40), Buffer.alloc(4 * 4 * 3, 200)])
    const bytes = await sharp(raw, { raw: { width: 4, height: 8, channels: 3, pageHeight: 4 } })
      .gif({ delay: [100, 200] })
      .toBuffer()
    getPreference.mockReturnValue('openai::gpt-image-2.6-sunburst')
    getImageGenerationSupport.mockReturnValue({
      modes: {
        generate: {
          supports: {
            outputFormat: { type: 'enum', options: ['png', 'gif'] }
          }
        }
      }
    } satisfies ImageGenerationSupport)
    generateImage.mockResolvedValue({ files: [{ id: 'f1', name: 'animation.gif' }] })
    fileRead.mockResolvedValue({ content: bytes.toString('base64'), mime: 'image/gif' })
    const result = await callCherryTool('generate_image', { prompt: 'a panda', outputFormat: 'gif' })
    expect(textOf(result)).toContain('gif, 2 frame(s), frame durations (ms): 100, 200')
    expect(result.content[1]).toEqual({ type: 'image', data: bytes.toString('base64'), mimeType: 'image/gif' })
  })

  it('advertises provider-accurate generate_image params from the configured model', async () => {
    const support = {
      modes: {
        generate: {
          supports: {
            size: { type: 'enum', options: ['1024x1024', '1792x1024'] },
            numImages: { type: 'range', min: 1, max: 3 }
          }
        }
      }
    } satisfies ImageGenerationSupport
    getPreference.mockReturnValue('openai::dall-e-3')
    getImageGenerationSupport.mockReturnValue(support)

    const tool = (await listCherryTools(['kb-1'])).find(({ name }) => name === 'generate_image')!
    const schema = tool.inputSchema as {
      properties: Record<string, { enum?: string[]; maximum?: number }>
    }

    expect(schema.properties.size.enum).toEqual(['1024x1024', '1792x1024'])
    expect(schema.properties.numImages.maximum).toBe(3)
    expect(schema.properties.image_ids).toBeUndefined()
  })

  it('passes multiple edit references to the painting model and enforces its input limit', async () => {
    const support = {
      modes: {
        generate: { supports: { size: { type: 'enum', options: ['1024x1024'] } } },
        edit: { maxInputImages: 2, supports: { quality: { type: 'enum', options: ['low', 'high'] } } }
      }
    } satisfies ImageGenerationSupport
    getPreference.mockReturnValue('openai::gpt-image-1')
    getImageGenerationSupport.mockReturnValue(support)
    fileRead.mockImplementation(async (id: string) => ({
      content: id === 'f1' ? 'AAAA' : 'BBBB',
      mime: 'image/png'
    }))
    generateImage.mockResolvedValue({ files: [] })

    const result = await callCherryTool('generate_image', {
      prompt: 'make it blue',
      image_ids: ['f1', 'f2'],
      quality: 'high'
    })

    expect(result.isError).toBeFalsy()
    expect(fileRead).toHaveBeenCalledWith('f1', { encoding: 'base64' })
    expect(generateImage).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'edit',
        inputImages: ['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB'],
        paramValues: { quality: 'high' }
      })
    )

    const overflow = await callCherryTool('generate_image', {
      prompt: 'make it blue',
      image_ids: ['f1', 'f2', 'f3']
    })
    expect(overflow.isError).toBe(true)
    expect(generateImage).toHaveBeenCalledTimes(1)
  })

  it('still summarizes generate_image when reading the file back for inline rendering fails', async () => {
    getPreference.mockReturnValue('openai::dall-e-3')
    generateImage.mockResolvedValue({ files: [{ id: 'f1', name: 'image-1.png' }] })
    fileRead.mockRejectedValue(new Error('file gone'))

    const result = await callCherryTool('generate_image', { prompt: 'a cat' })

    // A failed read drops the inline image but must not fail the generation.
    expect(result.isError).toBeFalsy()

    expect(result.content).toHaveLength(1)
  })

  it('honors a painting model configured after the session started', async () => {
    // One connection: the factory's once-per-connection tool decisions must not pin the model.
    getPreference.mockReturnValue(null)
    const client = await connectCherryTools(undefined, 'generate_image')

    const before = (await client.callTool({ name: 'generate_image', arguments: { prompt: 'a cat' } })) as Result
    expect(textOf(before)).toContain('No painting model is configured')

    getPreference.mockReturnValue('openai::dall-e-3')
    generateImage.mockResolvedValue({ files: [{ id: 'f1', name: 'image-1.png' }] })
    fileRead.mockResolvedValue({ content: 'BASE64DATA', mime: 'image/png', version: 1 })

    const after = (await client.callTool({ name: 'generate_image', arguments: { prompt: 'a cat' } })) as Result
    expect(after.isError).toBeFalsy()
    expect(generateImage).toHaveBeenCalledWith(expect.objectContaining({ uniqueModelId: 'openai::dall-e-3' }))
    expect(textOf(after)).toContain('image-1.png')
  })

  it('generates after switching from an edit-only model to a generation model mid-session', async () => {
    const editOnly = {
      modes: { edit: { supports: { quality: { type: 'enum', options: ['low', 'high'] } } } }
    } satisfies ImageGenerationSupport
    const generateOnly = {
      modes: { generate: { supports: { size: { type: 'enum', options: ['1024x1024'] } } } }
    } satisfies ImageGenerationSupport
    getPreference.mockReturnValue('dashscope::qwen-image-edit')
    getImageGenerationSupport.mockReturnValue(editOnly)
    const client = await connectCherryTools(undefined, 'generate_image')

    // The schema is registered once for the edit-only model, so it must not require `image_ids`.
    const tool = (await client.listTools()).tools.find(({ name }) => name === 'generate_image')!
    expect((tool.inputSchema as { required?: string[] }).required ?? []).not.toContain('image_ids')

    getPreference.mockReturnValue('dashscope::qwen-image')
    getImageGenerationSupport.mockReturnValue(generateOnly)
    generateImage.mockResolvedValue({ files: [{ id: 'f1', name: 'image-1.png' }] })
    fileRead.mockResolvedValue({ content: 'BASE64DATA', mime: 'image/png', version: 1 })

    const result = (await client.callTool({ name: 'generate_image', arguments: { prompt: 'a cat' } })) as Result
    expect(result.isError).toBeFalsy()
    expect(generateImage).toHaveBeenCalledWith(
      expect.objectContaining({ uniqueModelId: 'dashscope::qwen-image', mode: 'generate' })
    )
    expect(textOf(result)).toContain('image-1.png')
  })

  it('steers the model to configure a painting model when none is set', async () => {
    getPreference.mockReturnValue(null)

    const result = await callCherryTool('generate_image', { prompt: 'a cat' })

    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('No painting model is configured')

    expect(generateImage).not.toHaveBeenCalled()
  })

  it('rejects an unknown tool', async () => {
    await expect(callCherryTool('nope', {})).rejects.toThrow('nope')
  })
})

// The server hosts the stateless builtin tools plus the autonomy tools acting on the session's agent.
describe('createCherryToolsServer tool registration', () => {
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()))
  })

  it('omits the config_update recommendation when the user disables that operation', async () => {
    mockBuiltinPlugins([], { 'builtin.workspace': { tools: { mcp: { config_update: { enabled: false } } } } })
    const client = await connectMcpTestClient(() => createWorkspaceServer({ ...agentContext, selfConfigEnabled: true }))
    clients.push(client)
    const tools = (await client.listTools()).tools
    expect(tools.map((tool) => tool.name)).not.toContain('config_update')
    expect(tools.find((tool) => tool.name === 'config')!.description).not.toContain('config_update')
  })

  it('revokes one lookup on an existing connection and filters new guidance without removing sibling tools', async () => {
    try {
      const old = await connectDomainClient('web_search')
      const disabledServers: string[] = []
      mockBuiltinPlugins([], {
        'builtin.web-search': { disabledServers, tools: { mcp: { web_fetch: { enabled: false } } } }
      })
      const next = await connectDomainClient('web_search')
      const names = (await next.listTools()).tools.map((t) => t.name)
      expect(names).toContain('web_search')
      expect(names).not.toContain('web_fetch')
      expect((await old.callTool({ name: 'web_fetch', arguments: { urls: ['https://example.org'] } })).isError).toBe(
        true
      )
      disabledServers.push('mcp')
      expect((await next.listTools()).tools.some((t) => t.name === 'web_search')).toBe(false)
      disabledServers.pop()
      expect((await next.listTools()).tools.some((t) => t.name === 'web_fetch')).toBe(false)
    } finally {
      getPreference.mockReset()
    }
  })

  it('returns only the guidance applicable to the connected session during initialization', async () => {
    mockBuiltinPlugins([])
    const { buildAgentPrompt } = await import('@main/ai/agents/prompt/buildAgentPrompt')
    const os = await import('node:os')
    const render = async (channelLinked: boolean) => {
      const prompt = await buildAgentPrompt({
        workspacePath: os.tmpdir(),
        agentDataPath: os.tmpdir(),
        agent: { name: 'Agent', instructions: '', configuration: { bootstrap_completed: true }, modelName: null },
        channelLinked,
        includeKnowledgeCitations: false,
        genUiTool: channelLinked ? undefined : '`mcp__gen-ui__render_ui`',
        referenceTool: (server, tool) =>
          server === 'workspace' && tool === 'create_assistant' ? undefined : `\`mcp__${server}__${tool}\``,
        pluginContext: null,
        effectiveLanguage: null
      })
      return prompt.mcpInstructions
    }
    const instructions = await render(false)
    expect(instructions.match(/## Citations/g)).toHaveLength(1)
    expect(instructions).toContain('`mcp__web-search__web_search` / `mcp__web-search__web_fetch`')
    expect(instructions).not.toContain('kb_search')
    expect(instructions).toContain('## Pictures')
    expect(instructions).toContain('## Inline UI')
    expect(instructions).toContain('create_agent')
    expect(instructions).not.toContain('create_assistant')
    expect(instructions.match(/## Reporting deliverables/g)).toHaveLength(1)
    const linked = await render(true)
    expect(linked).not.toContain('## Pictures')
    expect(linked).not.toContain('## Inline UI')
  })

  it('keeps config actions unified on builtin.workspace and rejects calls when disabled', async () => {
    const disabled: string[] = []
    mockBuiltinPlugins(disabled)
    try {
      const active = await connectDomainClient('config')
      const before = (await active.listTools()).tools.find((tool) => tool.name === 'config')
      expect(before?.inputSchema.properties?.action).toMatchObject({
        enum: [
          'status',
          'rename',
          'add_channel',
          'update_channel',
          'remove_channel',
          'reconnect_channel',
          'complete_bootstrap',
          'reset_bootstrap'
        ]
      })
      disabled.push('builtin.workspace')
      expect(await active.callTool({ name: 'config', arguments: { action: 'status' } })).toMatchObject({
        isError: true,
        content: [expect.objectContaining({ text: expect.stringContaining('disabled') })]
      })
      const next = await connectDomainClient('config')
      expect((await next.listTools()).tools.map((t) => t.name)).not.toContain('config')
    } finally {
      getPreference.mockReset()
    }
  })

  it.each([
    [
      'builtin.files',
      'report_artifacts',
      ['report_artifacts', 'to_markdown'],
      { artifacts: [{ path: 'report.md', description: 'Report' }], summary: 'Done' }
    ],
    [
      'builtin.extensions',
      'mcp_events_list',
      ['mcp_events_list', 'mcp_events_watch', 'mcp_events_unwatch', 'cli_list', 'cli_search', 'cli_install'],
      {}
    ],
    ['builtin.schedules', 'notify', ['notify', 'cron'], { message: 'test' }],
    [
      'builtin.workspace',
      'session_list',
      [
        'session_list',
        'agent_list',
        'session_search',
        'session_read',
        'session_rename',
        'session_create',
        'delegation_cancel',
        'agent_delegate',
        'session_deliveries',
        'session_send'
      ],
      {}
    ],
    ['builtin.image-generation', 'generate_image', ['generate_image'], { prompt: 'cat' }],
    ['builtin.web-search', 'web_search', ['web_search', 'web_fetch'], { query: 'cats' }],
    ['builtin.knowledge', 'kb_list', ['kb_list', 'kb_read', 'kb_search', 'kb_manage'], {}]
  ] as const)('withdraws only %s and rejects calls from existing connections', async (id, target, tools, args) => {
    const disabled: string[] = []
    mockBuiltinPlugins(disabled)
    try {
      const active = await connectDomainClient(target)
      const before = (await active.listTools()).tools.map((t) => t.name)
      expect(before).toEqual(expect.arrayContaining([...tools]))
      disabled.push(id)
      const stale = await active.callTool({ name: target, arguments: args })
      expect(stale).toMatchObject({
        isError: true,
        content: [expect.objectContaining({ text: expect.stringContaining('disabled') })]
      })
      const next = await connectDomainClient(target)
      expect((await next.listTools()).tools.map((t) => t.name)).not.toEqual(expect.arrayContaining([target]))
      for (const tool of tools) {
        expect((await next.listTools()).tools.map((t) => t.name)).not.toContain(tool)
      }
    } finally {
      getPreference.mockReset()
    }
  })

  it('withdraws schedule guidance and blocks stale cron calls when Schedules is disabled', async () => {
    mockBuiltinPlugins()
    try {
      const active = await connectDomainClient('cron')
      const kb = await connectDomainClient('kb_read')
      expect(active.getInstructions()).toContain('Use cron only when the user asks for scheduled or recurring work')
      expect((await active.listTools()).tools.some((tool) => tool.name === 'cron')).toBe(true)
      mockBuiltinPlugins(['builtin.schedules'])
      const stale = await active.callTool({ name: 'cron', arguments: { action: 'list' } })
      expect(stale).toMatchObject({
        isError: true,
        content: [expect.objectContaining({ text: expect.stringContaining('disabled') })]
      })
      const disabled = await connectDomainClient('cron')
      expect((await disabled.listTools()).tools.map((tool) => tool.name)).not.toContain('cron')
      expect((await kb.listTools()).tools.map((tool) => tool.name)).toContain('kb_read')
    } finally {
      getPreference.mockReset()
    }
  })

  it('advertises cron timeout_minutes as a concrete number for Gemini-compatible runtimes', async () => {
    const cron = (await listCherryTools(['kb-1'])).find(({ name }) => name === 'cron')!
    const properties = cron.inputSchema.properties as Record<string, Record<string, unknown>>

    expect(properties.timeout_minutes).toMatchObject({ type: 'number' })
    expect(properties.timeout_minutes).not.toHaveProperty('anyOf')
  })

  it('rejects a previously bound base after the live scope narrows', async () => {
    let knowledgeBaseIds = [...KB_SCOPE]
    const client = await connectCherryTools(() => ({ allKnowledgeBases: false, baseIds: knowledgeBaseIds }))
    const request = { name: 'kb_read', arguments: { baseId: 'b2', conceptId: 'docs/intro.md' } }
    kbReadConcept.mockResolvedValue({
      conceptId: 'docs/intro.md',
      title: 'intro.md',
      itemType: 'file',
      totalChars: 11,
      charStart: 0,
      charEnd: 11,
      content: 'hello world',
      truncated: false
    })

    await client.callTool(request)
    expect(kbReadConcept).toHaveBeenCalledTimes(1)

    knowledgeBaseIds = ['b1']
    kbReadConcept.mockClear()
    const result = (await client.callTool(request)) as Result

    expect(textOf(result)).toContain('not available')
    expect(kbReadConcept).not.toHaveBeenCalled()
  })
})
