import { describe, expect, it } from 'vitest'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import type { CherryMessagePart } from '@shared/data/types/message'

import { projectToolCall } from '../model/projectToolCall'
import { getToolCallRawOutput } from '../model/toolCallView'
import { isSubagentCanonicalTool, isSubagentToolCall } from '../toolResponse'

describe('projectToolCall & subagent classification', () => {
  it('preserves canonical ACP tool identity and details instead of classifying native tools as MCP', () => {
    const view = projectToolCall({
      type: 'dynamic-tool',
      toolCallId: 'acp-edit',
      toolName: 'Edit example',
      state: 'input-available',
      input: {},
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'generic',
            title: 'Edit example',
            category: 'file',
            locations: [{ path: '/example', line: 2 }]
          }
        }
      }
    } as unknown as CherryMessagePart)
    expect(view).toMatchObject({
      identity: { displayName: 'Edit example', toolType: 'provider' },
      canonical: { kind: 'generic', title: 'Edit example', locations: [{ path: '/example', line: 2 }] },
      input: {}
    })
  })

  it('keeps preliminary tool output visible as running until the final result arrives', () => {
    const part = {
      type: 'dynamic-tool' as const,
      toolCallId: 'child-bash',
      toolName: 'bash',
      state: 'output-available' as const,
      preliminary: true,
      input: { command: 'long-running-command' },
      output: { content: [{ type: 'text', text: 'first output' }] },
      callProviderMetadata: {
        cherry: {
          transport: 'pi-agent',
          canonicalTool: { kind: 'shell', rawName: 'bash', command: 'long-running-command' }
        }
      }
    } as unknown as CherryMessagePart

    const running = projectToolCall(part)!
    expect(running.execution.phase).toBe('running')
    expect(running.identity).toMatchObject({ toolType: 'provider', displayName: 'Bash' })
    expect(getToolCallRawOutput(running)).toEqual([{ type: 'text', text: 'first output' }])

    const done = projectToolCall({ ...(part as Record<string, unknown>), preliminary: false } as CherryMessagePart)!
    expect(done.execution.phase).toBe('done')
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

    const view = projectToolCall(part)
    expect(view).toBeTruthy()
    if (!view) throw new Error('Expected ToolCallView')
    expect(view.execution.phase).toBe('done')
    expect(view.identity).toMatchObject({
      toolType: 'mcp',
      displayName: 'search_docs',
      mcp: {
        serverId: 'docs-server',
        serverName: 'Docs',
        toolName: 'search_docs',
        description: 'Search project documentation'
      }
    })
    expect(getToolCallRawOutput(view)).toBe('ok')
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

    const view = projectToolCall(part)
    expect(view).toBeTruthy()
    if (!view) throw new Error('Expected ToolCallView')

    expect(view.identity).toMatchObject({
      displayName: '识别发票',
      mcp: {
        serverName: '票据 OCR',
        description: '识别票据中的结构化字段'
      }
    })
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

    const view = projectToolCall(part)
    expect(view).toBeTruthy()
    if (!view) throw new Error('Expected ToolCallView')

    expect(view.identity.displayName).toBe('识别发票')
    expect(view.identity.mcp?.serverName).toBe('票据 OCR')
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

    const view = projectToolCall(part)
    expect(view ? getToolCallRawOutput(view) : undefined).toEqual(results)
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

    const view = projectToolCall(part)
    expect(view ? getToolCallRawOutput(view) : undefined).toEqual(output)
  })

  it('parses the cherry-tools wire name into server + tool (no metadata path)', () => {
    const part = {
      type: 'dynamic-tool',
      toolCallId: 'call-cherry',
      toolName: 'mcp__cherry-tools__web_search',
      state: 'output-available',
      input: { query: 'latest news' },
      output: { content: '[]' }
    } as unknown as CherryMessagePart

    const view = projectToolCall(part)
    expect(view).toBeTruthy()
    if (!view) throw new Error('Expected ToolCallView')
    expect(view.identity).toMatchObject({
      toolType: 'mcp',
      displayName: 'web_search',
      mcp: { serverId: 'cherry-tools', toolName: 'web_search' }
    })
  })

  it('keeps a successful tool_invoke as a meta (non-mcp) tool despite leaked inner result metadata', () => {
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

    const view = projectToolCall(part)
    expect(view).toBeTruthy()
    if (!view) throw new Error('Expected ToolCallView')
    expect(view.identity.toolType).not.toBe('mcp')
    expect(view.identity.displayName).toBe('tool_invoke')
    expect(view.input).toEqual({ name: 'mcp__duckduckgo__search', params: { query: 'latest tech news' } })
  })

  it('maps output-error to error phase and error-shaped output', () => {
    const part = {
      type: 'dynamic-tool',
      toolCallId: 'call-2',
      toolName: 'search_docs',
      state: 'output-error',
      errorText: 'failed'
    } as unknown as CherryMessagePart

    const view = projectToolCall(part)
    expect(view?.execution.phase).toBe('error')
    expect(view ? getToolCallRawOutput(view) : undefined).toMatchObject({
      isError: true
    })
  })

  it('maps tool-* streaming MCP part to running and displays the tool segment', () => {
    const part = {
      type: 'tool-mcp__assistant__read',
      toolCallId: 'call-3',
      state: 'input-available',
      input: { file_path: '/tmp/a.ts' }
    } as unknown as CherryMessagePart

    const view = projectToolCall(part)
    expect(view?.execution.phase).toBe('running')
    expect(view?.identity.toolCallId).toBe('call-3')
    expect(view?.identity.displayName).toBe('read')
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

    const view = projectToolCall(part)
    expect(view?.execution.phase).toBe('awaiting-approval')
    expect(view?.identity.toolType).toBe('provider')
    expect(view?.identity.displayName).toBe('CustomTool')
  })

  it('projects a persisted denial and its reason into denied tool history', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'Bash',
      toolCallId: 'call-denied',
      state: 'approval-responded',
      input: { command: 'rm -rf build' },
      approval: { id: 'approval-denied', approved: false, reason: 'use a copy instead' },
      callProviderMetadata: { cherry: { transport: 'pi', toolName: 'bash' } }
    } as unknown as CherryMessagePart

    const view = projectToolCall(part)

    expect(view).toMatchObject({
      execution: { phase: 'denied', reason: 'use a copy instead' },
      approval: { approved: false, reason: 'use a copy instead' }
    })
  })

  it('projects a persisted approval into running tool history', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'Bash',
      toolCallId: 'call-approved',
      state: 'approval-responded',
      input: { command: 'pnpm test' },
      approval: { id: 'approval-approved', approved: true },
      callProviderMetadata: { cherry: { transport: 'pi', toolName: 'bash' } }
    } as unknown as CherryMessagePart

    const view = projectToolCall(part)

    expect(view).toMatchObject({
      execution: { phase: 'running' },
      approval: { approved: true }
    })
  })

  it('projects a persisted denial without a reason into denied tool history', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'Bash',
      toolCallId: 'call-denied-without-reason',
      state: 'approval-responded',
      input: { command: 'rm -rf build' },
      approval: { id: 'approval-denied-without-reason', approved: false },
      callProviderMetadata: { cherry: { transport: 'pi', toolName: 'bash' } }
    } as unknown as CherryMessagePart

    const view = projectToolCall(part)

    expect(view).toMatchObject({
      execution: { phase: 'denied' },
      approval: { approved: false }
    })
    expect(view?.approval?.reason).toBeUndefined()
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

    const view = projectToolCall(part)
    expect(view?.identity.toolType).toBe('provider')
    expect(view?.identity.displayName).toBe('webSearch')
  })

  it.each<[string, string, string, CanonicalToolCall]>([
    ['pi-agent', 'bash', 'Bash', { kind: 'shell', rawName: 'bash', command: 'ls' }],
    ['dsh-agent', 'bash', 'Bash', { kind: 'shell', rawName: 'bash', command: 'ls' }],
    ['dsh-agent', 'pwsh', 'Bash', { kind: 'shell', rawName: 'pwsh', command: 'ls' }],
    ['dsh-agent', 'read', 'Read', { kind: 'read', rawName: 'read', filePath: 'a.ts' }],
    ['dsh-agent', 'write', 'Write', { kind: 'write', rawName: 'write', filePath: 'a.ts', content: '' }],
    ['dsh-agent', 'edit', 'Edit', { kind: 'edit', rawName: 'edit', filePath: 'a.ts', oldString: 'a', newString: 'b' }],
    ['dsh-agent', 'skill', 'Skill', { kind: 'skill', rawName: 'skill', name: 'test' }],
    ['dsh-agent', 'todo_write', 'TodoWrite', { kind: 'todo_write', rawName: 'todo_write', todos: [] }]
  ])('maps %s builtin %s to the shared %s renderer identity', (transport, toolName, expectedName, canonicalTool) => {
    const part = {
      type: 'dynamic-tool',
      toolName,
      toolCallId: `${transport}-${toolName}`,
      state: 'output-available',
      input: { command: 'ls' },
      output: 'ok',
      callProviderMetadata: {
        cherry: { transport, canonicalTool, tool: { type: 'builtin', name: toolName } }
      }
    } as unknown as CherryMessagePart

    const view = projectToolCall(part)
    expect(view?.execution.phase).toBe('done')
    expect(view?.identity.toolType).toBe('provider')
    expect(view?.identity.displayName).toBe(expectedName)
    expect(view?.canonical).toBeDefined()
  })

  it.each([
    [
      'read',
      { path: '/workspace/input.py', offset: 3, limit: 10 },
      { kind: 'read', rawName: 'read', filePath: '/workspace/input.py', offset: 3, limit: 10 }
    ],
    [
      'write',
      { path: '/workspace/output.py', content: 'hello' },
      { kind: 'write', rawName: 'write', filePath: '/workspace/output.py', content: 'hello' }
    ],
    [
      'edit',
      { path: '/workspace/input.py', oldText: 'before', newText: 'after' },
      { kind: 'edit', rawName: 'edit', filePath: '/workspace/input.py', oldString: 'before', newString: 'after' }
    ]
  ])('preserves native Pi %s canonicalTool without mutating raw arguments', (toolName, input, expectedCanonical) => {
    const part: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'pi-file',
      toolName,
      state: 'output-available',
      input,
      output: { content: [{ type: 'text', text: 'Success' }] },
      callProviderMetadata: { cherry: { transport: 'pi-agent', canonicalTool: expectedCanonical } }
    }
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const original = structuredClone(input)
    const normalized = projectToolCall(part)
    expect(normalized?.canonical).toMatchObject(expectedCanonical)
    expect(normalized?.input).toEqual(original)
    expect(part.input).toEqual(original)
    expect(projectToolCall({ ...part, callProviderMetadata: undefined })?.canonical).toBeUndefined()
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

    const view = projectToolCall(part)
    expect(view?.identity.toolType).toBe('mcp')
    expect(view?.identity.displayName).toBe('read')
  })

  it('renders every native Pi multi_edit hunk without changing the stored arguments', () => {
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
      callProviderMetadata: {
        cherry: {
          transport: 'pi-agent',
          canonicalTool: {
            kind: 'multi_edit',
            rawName: 'edit',
            filePath: '/workspace/input.py',
            edits: [
              { oldString: 'before first', newString: 'after first' },
              { oldString: 'before second', newString: 'after second' }
            ]
          }
        }
      }
    }
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
    const original = structuredClone(input)
    const view = projectToolCall(part)
    expect(view?.identity.displayName).toBe('MultiEdit')
    expect(view?.canonical).toMatchObject({
      kind: 'multi_edit',
      filePath: '/workspace/input.py',
      edits: [
        { oldString: 'before first', newString: 'after first' },
        { oldString: 'before second', newString: 'after second' }
      ]
    })
    expect(view?.input).toEqual(original)
    expect(input).toEqual(original)
    expect(projectToolCall({ ...part, callProviderMetadata: undefined })?.canonical).toBeUndefined()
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

    const view = projectToolCall(part)
    expect(view?.execution.phase).toBe('done')
    expect(view?.identity.toolType).toBe('provider')
    expect(view?.identity.displayName).toBe('WebSearch')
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

    const view = projectToolCall(part)
    expect(view).toBeTruthy()
    if (!view) throw new Error('Expected ToolCallView')
    expect(view.identity).toMatchObject({
      toolType: 'mcp',
      displayName: 'resolve-library-id',
      mcp: {
        serverId: '8171b5f3-c666-4ead-b2ab-bb9ac244af57',
        serverName: '8171b5f3-c666-4ead-b2ab-bb9ac244af57'
      }
    })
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

    const view = projectToolCall(part)
    expect(view).toBeTruthy()
    if (!view) throw new Error('Expected ToolCallView')
    expect(view.identity).toMatchObject({
      toolType: 'mcp',
      displayName: 'search_docs',
      mcp: {
        description: 'Search desktop docs',
        serverId: 'search-server',
        serverName: 'Search'
      }
    })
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

    const view = projectToolCall(part)
    expect(view?.identity.parentToolCallId).toBe('parent-call')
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

    const view = projectToolCall(part)
    expect(view?.identity.parentToolCallId).toBe('parent-call')
  })

  it('does not synthesize a ToolCallView without an AI SDK toolCallId', () => {
    const part = {
      type: 'dynamic-tool',
      toolName: 'CustomTool',
      state: 'approval-requested',
      input: { command: 'pnpm test' },
      approval: { id: 'approval-missing-call' }
    } as unknown as CherryMessagePart

    expect(projectToolCall(part)).toBeNull()
  })

  it('maps canonical ACP AskUserQuestion parts and extracts approval options separately from input', () => {
    const questions = [
      {
        header: 'Deploy target?',
        multiSelect: false,
        question: 'Deploy target?',
        options: [{ label: 'Staging' }, { label: 'Prod' }]
      }
    ]
    const completedAcpAsk = projectToolCall({
      type: 'dynamic-tool',
      toolCallId: 'acp-ask-1',
      toolName: 'AskUserQuestion',
      state: 'output-available',
      input: { questions },
      output: { answers: { 'Deploy target?': 'Prod' } },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'ask_user_question',
            rawName: 'AskUserQuestion',
            title: 'AskUserQuestion',
            status: 'completed',
            questions,
            answers: { 'Deploy target?': 'Prod' }
          }
        }
      }
    } as unknown as CherryMessagePart)

    expect(completedAcpAsk).toMatchObject({
      identity: { displayName: 'AskUserQuestion', toolType: 'provider' },
      canonical: { kind: 'ask_user_question' },
      input: {
        questions: [{ question: 'Deploy target?', header: 'Deploy target?', multiSelect: false }]
      }
    })
    expect(completedAcpAsk ? getToolCallRawOutput(completedAcpAsk) : undefined).toEqual({
      answers: { 'Deploy target?': 'Prod' }
    })

    const permissionPrompt = projectToolCall({
      type: 'dynamic-tool',
      toolCallId: 'acp-ask-perm',
      toolName: 'AskUserQuestion',
      state: 'approval-requested',
      approval: { id: 'approval-1' },
      input: { questions },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'ask_user_question',
            rawName: 'AskUserQuestion',
            title: 'AskUserQuestion',
            questions
          },
          approval: {
            options: [{ optionId: 'allow', decision: 'accept', label: 'allow', name: 'Allow' }]
          }
        }
      }
    } as unknown as CherryMessagePart)

    expect(permissionPrompt).toMatchObject({
      identity: { displayName: 'AskUserQuestion', toolType: 'provider' },
      canonical: { kind: 'ask_user_question' },
      approvalPrompt: {
        options: [{ optionId: 'allow', decision: 'accept', label: 'allow', name: 'Allow' }]
      }
    })
    expect((permissionPrompt?.input as Record<string, unknown>)?.localPermissionOptions).toBeUndefined()
  })

  it('classifies only canonical kind subagent (or legacy Agent/Task without canonicalTool) as subagent tasks', () => {
    const projectedSubagent = projectToolCall({
      type: 'dynamic-tool',
      toolCallId: 'subagent-1',
      toolName: 'Tool',
      state: 'output-available',
      input: { prompt: 'Inspect module A' },
      output: 'done',
      callProviderMetadata: {
        cherry: {
          transport: 'acp',
          canonicalTool: {
            kind: 'subagent',
            rawName: 'Agent',
            description: 'Inspect module A'
          }
        }
      }
    } as unknown as CherryMessagePart)

    expect(projectedSubagent?.identity.displayName).toBe('Task')
    expect(isSubagentCanonicalTool(projectedSubagent?.canonical)).toBe(true)
    expect(isSubagentToolCall(projectedSubagent)).toBe(true)

    const auxiliaryMessageTool = projectToolCall({
      type: 'dynamic-tool',
      toolCallId: 'msg-sub-1',
      toolName: 'message_subagent',
      state: 'output-available',
      input: { id: 'child-1', message: 'ping' },
      output: 'sent',
      callProviderMetadata: {
        cherry: {
          transport: 'pi-agent',
          canonicalTool: {
            kind: 'generic',
            name: 'message_subagent',
            title: 'Message Subagent',
            category: 'subagent',
            blocks: [{ type: 'subagent_link', sessionId: 'child-1' }]
          }
        }
      }
    } as unknown as CherryMessagePart)

    expect(auxiliaryMessageTool?.identity.displayName).toBe('message_subagent')
    expect(isSubagentCanonicalTool(auxiliaryMessageTool?.canonical)).toBe(false)
    expect(isSubagentToolCall(auxiliaryMessageTool)).toBe(false)

    const workflowTool = projectToolCall({
      type: 'dynamic-tool',
      toolCallId: 'wf-1',
      toolName: 'Workflow',
      state: 'output-available',
      input: { name: 'deploy' },
      output: 'ok',
      callProviderMetadata: {
        cherry: {
          transport: 'claude-code',
          canonicalTool: {
            kind: 'custom',
            customType: 'claude:workflow',
            payload: { name: 'deploy' },
            fallback: {
              kind: 'generic',
              name: 'Workflow',
              title: 'deploy',
              category: 'subagent'
            }
          }
        }
      }
    } as unknown as CherryMessagePart)

    expect(workflowTool?.identity.displayName).toBe('Workflow')
    expect(isSubagentCanonicalTool(workflowTool?.canonical)).toBe(false)
    expect(isSubagentToolCall(workflowTool)).toBe(false)

    const legacyAgent = projectToolCall({
      type: 'dynamic-tool',
      toolCallId: 'legacy-agent-1',
      toolName: 'Agent',
      state: 'output-available',
      input: { prompt: 'Legacy subagent' },
      output: 'ok'
    } as unknown as CherryMessagePart)

    expect(legacyAgent?.canonical).toBeUndefined()
    expect(isSubagentToolCall(legacyAgent)).toBe(true)

    const subagentControlTool = projectToolCall({
      type: 'dynamic-tool',
      toolCallId: 'sub-ctrl-1',
      toolName: 'SendMessage',
      state: 'output-available',
      input: { to: 'worker-1', message: 'Check status' },
      output: 'ok',
      callProviderMetadata: {
        cherry: {
          transport: 'claude-code',
          canonicalTool: {
            kind: 'subagent_control',
            rawName: 'SendMessage',
            action: 'message',
            targetIds: ['worker-1'],
            targetLabel: 'worker-1',
            message: 'Check status'
          }
        }
      }
    } as unknown as CherryMessagePart)

    expect(subagentControlTool?.identity.displayName).toBe('SendMessage')
    expect(isSubagentCanonicalTool(subagentControlTool?.canonical)).toBe(false)
    expect(isSubagentToolCall(subagentControlTool)).toBe(false)
  })
})
