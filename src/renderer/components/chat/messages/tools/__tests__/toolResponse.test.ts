import { describe, expect, it } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { buildToolResponseFromPart } from '../toolResponse'

describe('toolResponse adapter', () => {
  it('preserves ACP tool identity and details instead of classifying native tools as MCP', () => {
    const input = { localAcpTool: { title: 'Edit example', kind: 'edit', locations: [{ path: '/example', line: 2 }] } }
    const response = buildToolResponseFromPart({
      type: 'dynamic-tool',
      toolCallId: 'acp-edit',
      toolName: 'ACP: Edit example',
      state: 'input-available',
      input
    })
    expect(response).toMatchObject({ tool: { name: 'ACP: Edit example', type: 'provider' }, arguments: input })
  })

  it('keeps preliminary tool output visible as running until the final result arrives', () => {
    const part: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'child-bash',
      toolName: 'bash',
      state: 'output-available',
      preliminary: true,
      input: { command: 'long-running-command' },
      output: { content: [{ type: 'text', text: 'first output' }] },
      callProviderMetadata: { cherry: { transport: 'pi-agent' } }
    }
    expect(buildToolResponseFromPart(part)).toMatchObject({
      status: 'invoking',
      tool: { type: 'provider', name: 'Bash' },
      response: [{ type: 'text', text: 'first output' }]
    })
    expect(buildToolResponseFromPart({ ...part, preliminary: false })).toMatchObject({ status: 'done' })
  })

  it('maps structured dynamic-tool output metadata to MCP tool fields', () => {
    const part = {
      type: 'dynamic-tool',
      toolCallId: 'call-1',
      toolName: 'search_docs',
      state: 'output-available',
      input: { q: 'hello' },
      output: {
        content: 'ok',
        metadata: {
          description: 'Search project documentation',
          name: 'search_docs',
          serverName: 'Docs',
          serverId: 'docs-server',
          type: 'mcp'
        }
      }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response).toBeTruthy()
    if (!response) throw new Error('Expected tool response')
    expect(response.status).toBe('done')
    expect(response.tool.type).toBe('mcp')
    expect(response.tool.name).toBe('search_docs')
    expect((response.tool as any).description).toBe('Search project documentation')
    expect((response.tool as any).serverId).toBe('docs-server')
    expect((response.tool as any).serverName).toBe('Docs')
    expect(response.response).toBe('ok')
  })

  it('uses raw MCP metadata instead of a hashed non-ASCII wire id for display', () => {
    const part = {
      type: 'dynamic-tool',
      toolCallId: 'call-ocr',
      toolName: 'mcp__ocr__tool_1234567890abcdef1234',
      state: 'output-available',
      input: { image: 'invoice.png' },
      output: {
        content: 'ok',
        metadata: {
          description: '识别票据中的结构化字段',
          name: '识别发票',
          serverName: '票据 OCR',
          serverId: 'ocr-server',
          type: 'mcp'
        }
      }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response).toBeTruthy()
    if (!response) throw new Error('Expected tool response')

    expect(response.tool.name).toBe('识别发票')
    expect((response.tool as any).description).toBe('识别票据中的结构化字段')
    expect((response.tool as any).serverName).toBe('票据 OCR')
  })

  it.each([
    {
      state: 'approval-requested',
      approval: { id: 'approval-ocr' }
    },
    {
      state: 'output-error',
      errorText: 'OCR failed'
    }
  ] as const)('uses tool metadata for a hashed non-ASCII MCP id in $state state', (stateFields) => {
    const part: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'call-ocr',
      toolName: 'mcp__ocr__tool_1234567890abcdef1234',
      input: { image: 'invoice.png' },
      toolMetadata: {
        cherry: {
          tool: {
            description: '识别票据中的结构化字段',
            name: '识别发票',
            serverName: '票据 OCR',
            serverId: 'ocr-server',
            type: 'mcp'
          }
        }
      },
      ...stateFields
    }

    const response = buildToolResponseFromPart(part)
    expect(response).toBeTruthy()
    if (!response) throw new Error('Expected tool response')

    expect(response.tool.name).toBe('识别发票')
    expect((response.tool as any).serverName).toBe('票据 OCR')
  })

  it('keeps structured MCP arrays bare for dedicated tool renderers', () => {
    const results = [{ id: 1, title: 'Cherry Studio', url: 'https://example.com', content: 'result' }]
    const part = {
      type: 'dynamic-tool',
      toolCallId: 'call-search',
      toolName: 'web_search',
      state: 'output-available',
      input: { query: 'Cherry Studio' },
      output: {
        content: results,
        metadata: { serverName: 'cherry-tools', serverId: 'cherry-tools', type: 'mcp' }
      }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response?.response).toEqual(results)
  })

  it('preserves MCP content arrays as CallToolResult-shaped responses', () => {
    const content = [
      { type: 'text', text: 'QR code generated' },
      { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }
    ]
    const output = {
      content,
      metadata: { serverName: 'cherry-tools', serverId: 'cherry-tools', type: 'mcp' }
    }
    const part = {
      type: 'dynamic-tool',
      toolCallId: 'call-image',
      toolName: 'config',
      state: 'output-available',
      input: {},
      output
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response?.response).toBe(output)
  })

  it('parses the cherry-tools wire name into server + tool (no metadata path)', () => {
    // Real production shape (from the agent_session_message table): a dynamic-tool part whose
    // toolName is the full `mcp__cherry-tools__web_search`, with NO output metadata. The single-
    // underscore wire name splits cleanly on the last `__` into server `cherry-tools` / tool
    // `web_search`.
    const part = {
      type: 'dynamic-tool',
      toolCallId: 'call-cherry',
      toolName: 'mcp__cherry-tools__web_search',
      state: 'output-available',
      input: { query: 'latest news' },
      output: { content: '[]' }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response).toBeTruthy()
    if (!response) throw new Error('Expected tool response')
    expect(response.tool.type).toBe('mcp')
    expect(response.tool.name).toBe('web_search')
    expect((response.tool as any).serverId).toBe('cherry-tools')
  })

  it('keeps a successful tool_invoke as a meta (non-mcp) tool despite leaked inner result metadata', () => {
    // A completed tool_invoke carries the inner tool's result metadata (`type: 'mcp'`,
    // `serverName`). The outer meta-tool must NOT be reshaped into an MCP response.
    const part = {
      type: 'tool-tool_invoke',
      toolCallId: 'call-meta',
      state: 'output-available',
      input: { name: 'mcp__duckduckgo__search', params: { query: 'latest tech news' } },
      output: {
        content: 'ok',
        metadata: { serverName: 'duckduckgo', serverId: 'dd-server', type: 'mcp' }
      }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response).toBeTruthy()
    if (!response) throw new Error('Expected tool response')
    expect(response.tool.type).not.toBe('mcp')
    expect(response.tool.name).toBe('tool_invoke')
    // Inner arguments stay intact for the meta renderer to unwrap.
    expect(response.arguments).toEqual({ name: 'mcp__duckduckgo__search', params: { query: 'latest tech news' } })
  })

  it('maps output-error to error status and error-shaped response', () => {
    const part = {
      type: 'dynamic-tool',
      toolCallId: 'call-2',
      toolName: 'search_docs',
      state: 'output-error',
      errorText: 'failed'
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response?.status).toBe('error')
    expect(response?.response).toMatchObject({
      isError: true
    })
  })

  it('maps tool-* streaming MCP part to invoking and displays the tool segment', () => {
    const part = {
      type: 'tool-mcp__assistant__read',
      toolCallId: 'call-3',
      state: 'input-available',
      input: { file_path: '/tmp/a.ts' }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response?.status).toBe('invoking')
    expect(response?.toolCallId).toBe('call-3')
    expect(response?.tool.name).toBe('read')
  })

  it('keeps real Claude Code dynamic tool calls on the provider renderer path', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'CustomTool',
      toolCallId: 'call-4',
      state: 'approval-requested',
      input: { command: 'pnpm test' },
      approval: { id: 'approval-4' },
      callProviderMetadata: {
        'claude-code': {
          rawInput: { command: 'pnpm test' },
          parentToolCallId: null
        }
      }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response?.status).toBe('pending')
    expect(response?.tool.type).toBe('provider')
    expect(response?.tool.name).toBe('CustomTool')
  })

  it('projects a persisted denial and its reason into cancelled tool history', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'Bash',
      toolCallId: 'call-denied',
      state: 'approval-responded',
      input: { command: 'rm -rf build' },
      approval: { id: 'approval-denied', approved: false, reason: 'use a copy instead' },
      callProviderMetadata: { cherry: { transport: 'pi', toolName: 'bash' } }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)

    expect(response).toMatchObject({
      status: 'cancelled',
      approval: { approved: false, reason: 'use a copy instead' }
    })
  })

  it('projects a persisted approval into pending tool history', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'Bash',
      toolCallId: 'call-approved',
      state: 'approval-responded',
      input: { command: 'pnpm test' },
      approval: { id: 'approval-approved', approved: true },
      callProviderMetadata: { cherry: { transport: 'pi', toolName: 'bash' } }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)

    expect(response).toMatchObject({
      status: 'pending',
      approval: { approved: true }
    })
  })

  it('projects a persisted denial without a reason into cancelled tool history', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'Bash',
      toolCallId: 'call-denied-without-reason',
      state: 'approval-responded',
      input: { command: 'rm -rf build' },
      approval: { id: 'approval-denied-without-reason', approved: false },
      callProviderMetadata: { cherry: { transport: 'pi', toolName: 'bash' } }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)

    expect(response).toMatchObject({
      status: 'cancelled',
      approval: { approved: false }
    })
    expect(response?.approval?.reason).toBeUndefined()
  })

  it('marks provider-executed Responses tools as provider tools', () => {
    const part = {
      type: 'tool-webSearch',
      toolCallId: 'provider-search',
      state: 'output-available',
      input: {},
      output: { action: { type: 'search' } },
      providerExecuted: true
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response?.tool.type).toBe('provider')
    expect(response?.tool.name).toBe('webSearch')
  })

  it.each([
    ['pi-agent', 'bash', 'Bash'],
    ['dsh-agent', 'bash', 'Bash'],
    ['dsh-agent', 'pwsh', 'Bash'],
    ['dsh-agent', 'read', 'Read'],
    ['dsh-agent', 'write', 'Write'],
    ['dsh-agent', 'edit', 'Edit'],
    ['dsh-agent', 'skill', 'Skill'],
    ['dsh-agent', 'todo_write', 'TodoWrite']
  ])('maps %s builtin %s to the shared %s renderer identity', (transport, toolName, expectedName) => {
    const part = {
      type: 'dynamic-tool',
      toolName,
      toolCallId: `${transport}-${toolName}`,
      state: 'output-available',
      input: { command: 'ls' },
      output: 'ok',
      callProviderMetadata: {
        cherry: { transport, tool: { type: 'builtin', name: toolName } }
      }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response?.status).toBe('done')
    expect(response?.tool.type).toBe('provider')
    expect(response?.tool.name).toBe(expectedName)
  })

  it.each([
    [
      'read',
      { path: '/workspace/input.py', offset: 3, limit: 10 },
      { file_path: '/workspace/input.py', offset: 3, limit: 10 }
    ],
    [
      'write',
      { path: '/workspace/output.py', content: 'hello' },
      { file_path: '/workspace/output.py', content: 'hello' }
    ],
    [
      'edit',
      { path: '/workspace/input.py', oldText: 'before', newText: 'after' },
      { file_path: '/workspace/input.py', old_string: 'before', new_string: 'after' }
    ]
  ])('adapts native Pi %s arguments for file links and diff content', (toolName, input, expected) => {
    const part: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'pi-file',
      toolName,
      state: 'output-available',
      input,
      output: { content: [{ type: 'text', text: 'Success' }] },
      callProviderMetadata: { cherry: { transport: 'pi-agent' } }
    }
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const original = structuredClone(input)
    expect(buildToolResponseFromPart(part)?.arguments).toMatchObject(expected)
    expect(part.input).toEqual(original)
    expect(buildToolResponseFromPart({ ...part, callProviderMetadata: undefined })?.arguments).toEqual(original)
  })

  it('does not reinterpret an untagged lowercase dynamic tool as an agent builtin', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'read',
      toolCallId: 'external-read',
      state: 'output-available',
      input: {},
      output: 'ok'
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response?.tool.type).toBe('mcp')
    expect(response?.tool.name).toBe('read')
  })

  it('renders every native Pi edit hunk without changing the stored arguments', () => {
    const input = {
      path: '/workspace/input.py',
      edits: [
        { oldText: 'before first', newText: 'after first' },
        { oldText: 'before second', newText: 'after second' }
      ]
    }
    const part: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'pi-edits',
      toolName: 'edit',
      state: 'output-available',
      input,
      output: { content: [{ type: 'text', text: 'Success' }] },
      callProviderMetadata: { cherry: { transport: 'pi-agent' } }
    }
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const original = structuredClone(input)
    const response = buildToolResponseFromPart(part)
    expect(response?.tool.name).toBe('MultiEdit')
    expect(response?.arguments).toMatchObject({
      file_path: '/workspace/input.py',
      edits: [
        { old_string: 'before first', new_string: 'after first' },
        { old_string: 'before second', new_string: 'after second' }
      ]
    })
    expect(input).toEqual(original)
    expect(buildToolResponseFromPart({ ...part, callProviderMetadata: undefined })?.arguments).toEqual(original)
  })

  it('keeps migrated agent dynamic-tool calls without metadata on the provider renderer path', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'WebSearch',
      toolCallId: 'legacy-call',
      state: 'output-available',
      input: { query: 'desktop clients' },
      output: 'ok'
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response?.status).toBe('done')
    expect(response?.tool.type).toBe('provider')
    expect(response?.tool.name).toBe('WebSearch')
  })

  it('parses Claude Code MCP tool ids as MCP tools without display metadata', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'mcp__8171b5f3-c666-4ead-b2ab-bb9ac244af57__resolve-library-id',
      toolCallId: 'mcp-call',
      state: 'approval-requested',
      input: { libraryName: 'React' },
      approval: { id: 'approval-mcp' },
      callProviderMetadata: {
        'claude-code': {
          parentToolCallId: null
        }
      }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response).toBeTruthy()
    if (!response) throw new Error('Expected tool response')
    expect(response.tool.type).toBe('mcp')
    expect(response.tool.name).toBe('resolve-library-id')
    expect((response.tool as any).serverId).toBe('8171b5f3-c666-4ead-b2ab-bb9ac244af57')
    expect((response.tool as any).serverName).toBe('8171b5f3-c666-4ead-b2ab-bb9ac244af57')
  })

  it('uses migrated cherry tool metadata from callProviderMetadata before name fallbacks', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'WebSearch',
      toolCallId: 'legacy-mcp-call',
      state: 'output-available',
      input: { query: 'desktop clients' },
      output: 'ok',
      callProviderMetadata: {
        cherry: {
          tool: {
            type: 'mcp',
            name: 'search_docs',
            description: 'Search desktop docs',
            serverId: 'search-server',
            serverName: 'Search'
          }
        }
      }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response).toBeTruthy()
    if (!response) throw new Error('Expected tool response')
    expect(response.tool.type).toBe('mcp')
    expect(response.tool.name).toBe('search_docs')
    expect((response.tool as any).description).toBe('Search desktop docs')
    expect((response.tool as any).serverId).toBe('search-server')
    expect((response.tool as any).serverName).toBe('Search')
  })

  it('extracts parent tool id from Claude Code provider metadata', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'Read',
      toolCallId: 'child-call',
      state: 'output-available',
      input: { file_path: '/tmp/a.ts' },
      output: 'ok',
      callProviderMetadata: {
        'claude-code': {
          parentToolCallId: 'parent-call'
        }
      }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response?.parentToolUseId).toBe('parent-call')
  })

  it('extracts parent tool id from the runtime-neutral cherry metadata (dsh subagents)', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'read',
      toolCallId: 'child-call',
      state: 'output-available',
      input: { file_path: '/tmp/a.ts' },
      output: 'ok',
      callProviderMetadata: {
        cherry: {
          transport: 'dsh-agent',
          parentToolCallId: 'parent-call'
        }
      }
    } as unknown as CherryMessagePart

    const response = buildToolResponseFromPart(part)
    expect(response?.parentToolUseId).toBe('parent-call')
  })

  it('does not synthesize a tool response without an AI SDK toolCallId', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'CustomTool',
      state: 'approval-requested',
      input: { command: 'pnpm test' },
      approval: { id: 'approval-missing-call' }
    } as unknown as CherryMessagePart

    expect(buildToolResponseFromPart(part)).toBeNull()
  })

  it('normalizes persisted ACP AskUserQuestion parts while keeping permission prompts on the ACP envelope', () => {
    const completedAcpAsk = buildToolResponseFromPart({
      type: 'dynamic-tool',
      toolCallId: 'acp-ask-1',
      toolName: 'ACP: AskUserQuestion',
      state: 'output-available',
      input: {
        localAcpTool: {
          title: 'AskUserQuestion',
          name: 'AskUserQuestion',
          status: 'completed',
          rawInput: {
            questions: [{ question: 'Deploy target?', options: [{ label: 'Staging' }, { label: 'Prod' }] }]
          }
        }
      },
      output: { answers: { 'Deploy target?': 'Prod' } }
    } as unknown as CherryMessagePart)

    expect(completedAcpAsk).toMatchObject({
      tool: { name: 'AskUserQuestion', type: 'provider' },
      arguments: {
        questions: [{ question: 'Deploy target?', header: 'Deploy target?', multiSelect: false }]
      },
      response: {
        answers: { 'Deploy target?': 'Prod' }
      }
    })

    const permissionPrompt = buildToolResponseFromPart({
      type: 'dynamic-tool',
      toolCallId: 'acp-ask-perm',
      toolName: 'ACP: AskUserQuestion',
      state: 'approval-requested',
      approval: { id: 'approval-1' },
      input: {
        localAcpTool: {
          title: 'AskUserQuestion',
          name: 'AskUserQuestion',
          rawInput: {
            questions: [{ question: 'Deploy target?', options: [{ label: 'Staging' }, { label: 'Prod' }] }]
          }
        },
        localPermissionOptions: [{ optionId: 'allow', decision: 'accept', label: 'allow', name: 'Allow' }]
      }
    } as unknown as CherryMessagePart)

    expect(permissionPrompt).toMatchObject({
      tool: { name: 'ACP: AskUserQuestion', type: 'provider' },
      arguments: expect.objectContaining({
        localAcpTool: expect.any(Object),
        localPermissionOptions: expect.any(Array)
      })
    })
  })
})
