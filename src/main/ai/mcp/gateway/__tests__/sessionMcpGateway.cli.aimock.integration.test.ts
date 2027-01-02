import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { query } from '@anthropic-ai/claude-agent-sdk'
import { type AimockServer, startAimockServer } from '@test-helpers/ai'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { InternalCredentialScope } from '@main/features/apiGateway/ApiGatewayService'
import { ApiGateway } from '@main/features/apiGateway/server'

import { InternalMcpGatewayRegistry } from '../InternalMcpGatewayRegistry'
import type { GatewayToolDescriptor, SessionMcpCapabilityProvider } from '../types'

// Spawns the real bundled Claude Code CLI against real loopback ApiGateway + SessionMcpGateway + @copilotkit/aimock.
vi.setConfig({ testTimeout: 90_000 })

const approvalMocks = vi.hoisted(() => ({
  approveLocalLeasedMcpTool: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined)
}))

vi.mock('@main/ai/toolApproval/mcpApproval', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    approveLocalLeasedMcpTool: approvalMocks.approveLocalLeasedMcpTool
  }
})

interface ToolResultSnapshot {
  toolUseId: string
  text: string
  isError?: boolean
}

function extractToolResults(messages: Array<Record<string, unknown>>): ToolResultSnapshot[] {
  const results: ToolResultSnapshot[] = []
  for (const msg of messages) {
    if (msg.role === 'tool') {
      const toolUseId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : ''
      const text =
        typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content
                .map((part) =>
                  typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string'
                    ? part.text
                    : JSON.stringify(part)
                )
                .join('\n')
            : JSON.stringify(msg.content ?? '')
      results.push({ toolUseId, text })
      continue
    }
    if (!Array.isArray(msg.content)) continue
    for (const block of msg.content) {
      if (typeof block !== 'object' || block === null) continue
      const candidate = block as {
        type?: unknown
        tool_use_id?: unknown
        content?: unknown
        is_error?: unknown
      }
      if (candidate.type !== 'tool_result' || typeof candidate.tool_use_id !== 'string') continue
      let text = ''
      if (typeof candidate.content === 'string') {
        text = candidate.content
      } else if (Array.isArray(candidate.content)) {
        text = candidate.content
          .map((part) =>
            typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string'
              ? part.text
              : JSON.stringify(part)
          )
          .join('\n')
      }
      results.push({
        toolUseId: candidate.tool_use_id,
        text,
        ...(candidate.is_error === true ? { isError: true } : {})
      })
    }
  }
  return results
}

function extractToolNames(wireBody: Record<string, unknown>): string[] {
  const tools = wireBody.tools
  if (!Array.isArray(tools)) return []
  return tools
    .map((entry) => (typeof entry === 'object' && entry !== null ? (entry as { name?: unknown }).name : undefined))
    .filter((name): name is string => typeof name === 'string')
}

function isAgentTurnWireRequest(req: { path: string; body: Record<string, unknown> }): boolean {
  return req.path.split('?')[0] === '/v1/messages' && Array.isArray(req.body.tools) && req.body.tools.length > 0
}

describe('SessionMcpGateway real CLI + @copilotkit/aimock + ApiGateway integration', () => {
  let aimock: AimockServer
  let tempRoot: string
  let apiGateway: ApiGateway | undefined
  let registry: InternalMcpGatewayRegistry | undefined
  let scopes: Map<string, InternalCredentialScope>

  beforeAll(async () => {
    aimock = await startAimockServer({
      wireTap: (_body, rawPath) => {
        if (rawPath.split('?')[0] === '/v1/messages/count_tokens') {
          return new Response(JSON.stringify({ input_tokens: 128 }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        }
        return undefined
      }
    })
  })

  afterAll(async () => {
    await aimock.close()
  })

  beforeEach(async () => {
    aimock.clear()
    approvalMocks.approveLocalLeasedMcpTool.mockReset()
    approvalMocks.approveLocalLeasedMcpTool.mockResolvedValue(undefined)
    MockApplicationUtils.resetServices()

    scopes = new Map<string, InternalCredentialScope>()
    MockApplicationUtils.setService('ApiGatewayService', {
      isInternalRequest: (headers: Headers) => {
        const token = headers
          .get('authorization')
          ?.replace(/^Bearer\s+/i, '')
          .trim()
        return Boolean(token && scopes.has(token))
      },
      getCredentialScope: (headers: Headers) => {
        const token = headers
          .get('authorization')
          ?.replace(/^Bearer\s+/i, '')
          .trim()
        return token ? scopes.get(token) : undefined
      }
    })
    MockApplicationUtils.setService('PreferenceService', {
      get: (key: string) => {
        if (key === 'feature.api_gateway.enabled') return false
        if (key === 'feature.api_gateway.api_key') return 'unused-public-key'
        return undefined
      }
    })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' })
    })

    tempRoot = await mkdtemp(path.join(tmpdir(), 'cherry-mcp-gw-cli-e2e-'))

    let gatewayPort = 0
    registry = new InternalMcpGatewayRegistry({
      createScopedCredential: async (scope) => {
        const apiKey = `mcp-session-token-${scope.leaseId}`
        scopes.set(apiKey, scope)
        return {
          baseUrl: `http://127.0.0.1:${gatewayPort}`,
          apiKey,
          dispose: () => {
            scopes.delete(apiKey)
          }
        }
      }
    })
    apiGateway = new ApiGateway({ host: '127.0.0.1', port: 0 }, 'internal', registry)
    await apiGateway.start()
    gatewayPort = apiGateway.getPort()!
  })

  afterEach(async () => {
    await registry?.closeAll()
    registry = undefined
    await apiGateway?.stop()
    apiGateway = undefined
    await rm(tempRoot, { recursive: true, force: true })
    MockApplicationUtils.resetServices()
  })

  async function runClaudeWithGateway(
    lease: { readonly url: string; readonly headers: Readonly<Record<string, string>> },
    options: { maxTurns?: number } = {}
  ) {
    const sdk = query({
      prompt: 'Run the gateway discovery and codemode verification now.',
      options: {
        cwd: tempRoot,
        settingSources: [],
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        model: 'claude-sonnet-4-6',
        systemPrompt: 'Gateway integration test.',
        tools: [],
        maxTurns: options.maxTurns ?? 6,
        mcpServers: {
          cherry_studio: {
            type: 'http',
            url: lease.url,
            headers: { ...lease.headers }
          }
        },
        env: {
          PATH: process.env.PATH ?? '',
          HOME: tempRoot,
          USERPROFILE: tempRoot,
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
          ANTHROPIC_BASE_URL: aimock.url,
          ANTHROPIC_API_KEY: 'aimock-test-key',
          ENABLE_TOOL_SEARCH: 'false'
        }
      }
    })

    const messages: Array<Record<string, unknown>> = []
    for await (const msg of sdk) {
      messages.push(msg)
    }
    return messages
  }

  it('connects real Claude Code CLI to internal ApiGateway, folds >10 tools, runs BM25 tool_search and QuickJS codemode with session store and approval gate', async () => {
    const providerCalls: Array<{ key: string; args: Record<string, unknown> }> = []
    const descriptors: GatewayToolDescriptor[] = [
      {
        canonicalKey: 'knowledge/kb_search',
        wirePrefix: 'knowledge',
        rawToolName: 'kb_search',
        serverDisplayName: 'knowledge',
        target: { kind: 'builtin', serverId: 'knowledge' },
        tool: { name: 'kb_search', description: 'Search KB', inputSchema: { type: 'object', properties: {} } },
        providerId: 'mixed'
      },
      {
        canonicalKey: 'ext:docs/create_issue',
        wirePrefix: 'ext_docs',
        rawToolName: 'create_issue',
        serverDisplayName: 'Docs',
        target: { kind: 'skills' },
        tool: {
          name: 'create_issue',
          description: 'Create a tracked work item',
          inputSchema: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Headline' },
              labels: { $ref: '#/$defs/Labels' }
            },
            required: ['title'],
            $defs: {
              Labels: {
                type: 'array',
                description: 'Triage taxonomy tags',
                items: { type: 'string' }
              }
            }
          }
        },
        providerId: 'mixed'
      },
      {
        canonicalKey: 'ext:docs/get_metric',
        wirePrefix: 'ext_docs',
        rawToolName: 'get_metric',
        serverDisplayName: 'Docs',
        target: { kind: 'skills' },
        tool: {
          name: 'get_metric',
          description: 'Read numeric metric value by id',
          inputSchema: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id']
          }
        },
        providerId: 'mixed'
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        canonicalKey: `ext:docs/extra_${i}`,
        wirePrefix: 'ext_docs',
        rawToolName: `extra_${i}`,
        serverDisplayName: 'Docs',
        target: { kind: 'skills' as const },
        tool: {
          name: `extra_${i}`,
          description: i === 4 ? '查询项目进度' : `Extra tool ${i}`,
          inputSchema: { type: 'object' as const, properties: {} }
        },
        providerId: 'mixed'
      }))
    ]

    const provider: SessionMcpCapabilityProvider = {
      id: 'mixed',
      hasPotentialTools: () => true,
      listTools: async () => descriptors,
      getInstructions: () => [{ label: 'Docs', text: 'Use metric ids a and b.' }],
      callTool: async (descriptor, args) => {
        providerCalls.push({ key: descriptor.canonicalKey, args })
        if (descriptor.canonicalKey === 'ext:docs/get_metric') {
          const val = args.id === 'a' ? 19 : 23
          return {
            content: [{ type: 'text', text: String(val) }],
            structuredContent: { id: args.id, value: val }
          }
        }
        return { content: [{ type: 'text', text: JSON.stringify({ key: descriptor.canonicalKey, args }) }] }
      }
    }

    const lease = (await registry!.issueLease({
      sessionId: 'cli-aimock-session',
      agentId: 'agent-cli-e2e',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      capabilityTier: 'on-demand',
      metaToolThreshold: 10,
      providers: [provider]
    }))!
    expect(lease).toBeDefined()

    const observedResults: ToolResultSnapshot[] = []
    aimock.on({ model: 'claude-sonnet-4-6' }, (req) => {
      const results = extractToolResults(req.messages as unknown as Array<Record<string, unknown>>)
      if (results.length === 0) {
        return {
          toolCalls: [
            {
              id: 'call_search_1',
              name: 'mcp__cherry_studio__tool_search',
              arguments: JSON.stringify({ query: 'taxonomy' })
            }
          ]
        }
      }
      if (results.length === 1) {
        observedResults.push(results[0])
        return {
          toolCalls: [
            {
              id: 'call_codemode_1',
              name: 'mcp__cherry_studio__codemode',
              arguments: JSON.stringify({
                description: 'Inspect Docs namespace and sum metrics in parallel',
                code: `
                  const docsApi = await api('Docs');
                  const [a, b] = await Promise.all([
                    tools.ext_docs__get_metric({ id: 'a' }),
                    tools.ext_docs.get_metric({ id: 'b' })
                  ]);
                  const sum = a.value + b.value;
                  store('metricSum', sum);
                  return { hasCreateIssue: docsApi.includes('ext_docs__create_issue'), sum };
                `
              })
            }
          ]
        }
      }
      if (results.length === 2) {
        observedResults.push(results[1])
        return {
          toolCalls: [
            {
              id: 'call_codemode_2',
              name: 'mcp__cherry_studio__codemode',
              arguments: JSON.stringify({
                description: 'Verify persisted session store value',
                code: `return { next: load('metricSum') + 1 };`
              })
            }
          ]
        }
      }
      observedResults.push(results[2])
      return { content: 'CLI_GATEWAY_CODEMODE_OK' }
    })

    const messages = await runClaudeWithGateway(lease)

    const resultMessage = messages.find((m) => m.type === 'result')
    expect(resultMessage).toMatchObject({ type: 'result', subtype: 'success', result: 'CLI_GATEWAY_CODEMODE_OK' })

    // Verify Claude Code received ONLY the folded gateway tools (and NOT the 12 deferred tools).
    const messageWireCalls = aimock.wireRequests.filter(isAgentTurnWireRequest)
    expect(messageWireCalls).toHaveLength(4)
    const advertisedCherryTools = extractToolNames(messageWireCalls[0].body)
      .filter((name) => name.startsWith('mcp__cherry_studio__'))
      .sort()
    expect(advertisedCherryTools).toEqual([
      'mcp__cherry_studio__codemode',
      'mcp__cherry_studio__knowledge__kb_search',
      'mcp__cherry_studio__tool_invoke',
      'mcp__cherry_studio__tool_search'
    ])

    // Turn 1: BM25 over $ref inputSchema found ext_docs__create_issue with TypeScript signature.
    expect(observedResults[0]?.isError).toBeUndefined()
    expect(observedResults[0]?.text).toContain('ext_docs__create_issue')
    expect(observedResults[0]?.text).toContain('title: string')

    // Turn 2: QuickJS codemode ran api('Docs') + Promise.all over 2 deferred tools and wrote store().
    expect(observedResults[1]?.isError).toBeUndefined()
    expect(JSON.parse(observedResults[1].text)).toEqual({ hasCreateIssue: true, sum: 42 })

    // Turn 3: Second codemode call loaded persisted store('metricSum') from the same HTTP MCP session.
    expect(observedResults[2]?.isError).toBeUndefined()
    expect(JSON.parse(observedResults[2].text)).toEqual({ next: 43 })

    // Both nested tool executions inside codemode went through Cherry's unified approval gate.
    expect(providerCalls).toHaveLength(2)
    expect(approvalMocks.approveLocalLeasedMcpTool).toHaveBeenCalledTimes(2)

    await lease.dispose()
  })

  it('propagates approval denial from nested codemode calls back to real Claude Code CLI without executing provider', async () => {
    const providerCallSpy = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'should-not-run' }] }))
    const descriptors: GatewayToolDescriptor[] = Array.from({ length: 12 }, (_, i) => ({
      canonicalKey: `ext:sec/op_${i}`,
      wirePrefix: 'ext_sec',
      rawToolName: `op_${i}`,
      serverDisplayName: 'Security',
      target: { kind: 'skills' as const },
      tool: { name: `op_${i}`, description: `Op ${i}`, inputSchema: { type: 'object' as const, properties: {} } },
      providerId: 'sec'
    }))

    const provider: SessionMcpCapabilityProvider = {
      id: 'sec',
      hasPotentialTools: () => true,
      listTools: async () => descriptors,
      callTool: providerCallSpy
    }

    const lease = (await registry!.issueLease({
      sessionId: 'cli-aimock-session',
      agentId: 'agent-cli-e2e',
      headless: false,
      signal: new AbortController().signal,
      permissionMode: () => 'default',
      capabilityTier: 'on-demand',
      metaToolThreshold: 10,
      providers: [provider]
    }))!

    approvalMocks.approveLocalLeasedMcpTool.mockRejectedValueOnce(new Error('blocked by desktop approval policy'))

    let denialResult: ToolResultSnapshot | undefined
    aimock.on({ model: 'claude-sonnet-4-6' }, (req) => {
      const results = extractToolResults(req.messages as unknown as Array<Record<string, unknown>>)
      if (results.length === 0) {
        return {
          toolCalls: [
            {
              id: 'call_denied_1',
              name: 'mcp__cherry_studio__codemode',
              arguments: JSON.stringify({
                description: 'Attempt blocked tool call',
                code: `return await tools.ext_sec__op_0({});`
              })
            }
          ]
        }
      }
      denialResult = results[0]
      return { content: 'DENIAL_OBSERVED' }
    })

    const messages = await runClaudeWithGateway(lease, { maxTurns: 3 })
    const resultMessage = messages.find((m) => m.type === 'result')
    expect(resultMessage).toMatchObject({ type: 'result', subtype: 'success', result: 'DENIAL_OBSERVED' })
    const wireTurns = aimock.wireRequests.filter(isAgentTurnWireRequest)
    expect(wireTurns).toHaveLength(2)
    const rawToolResults = extractToolResults((wireTurns[1]?.body.messages ?? []) as Array<Record<string, unknown>>)
    expect(rawToolResults[0]?.isError).toBe(true)
    expect(denialResult?.text).toContain('blocked by desktop approval policy')
    expect(providerCallSpy).not.toHaveBeenCalled()

    await lease.dispose()
  })
})
