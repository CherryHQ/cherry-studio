import { describe, expect, it } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { getAgentNavigateResult, isAgentNavigateResultPart } from '../../model/navigateResult'
import { projectToolCall } from '../../model/projectToolCall'
import type { ToolCallIdentity, ToolCallView, ToolExecutionState } from '../../model/toolCallView'

const input = { path: '/settings/provider', query: { id: 'provider-1' } }
const output = 'Navigate link created: /settings/provider?id=provider-1'
const baseIdentity: ToolCallIdentity = {
  toolCallId: 'navigate-1',
  wireName: 'mcp__assistant__navigate',
  displayName: 'navigate',
  toolType: 'mcp',
  mcp: {
    serverId: 'assistant',
    serverName: 'assistant',
    toolName: 'navigate'
  }
}

function view(
  overrides: Partial<ToolCallView> & {
    identity?: Partial<ToolCallIdentity>
    mcp?: ToolCallIdentity['mcp']
    rawOutput?: unknown
  } = {}
): ToolCallView {
  const { identity, mcp, execution, ...rest } = overrides
  const rawOutput = 'rawOutput' in overrides ? overrides.rawOutput : output
  return {
    id: 'navigate-1',
    identity: {
      ...baseIdentity,
      ...identity,
      ...(mcp ? { mcp } : {})
    },
    input,
    execution: execution ?? {
      phase: 'done',
      output: { storage: 'inline', raw: rawOutput, isError: false }
    },
    turnEnded: false,
    ...rest
  }
}

const toolMetadata = {
  id: 'assistant__navigate',
  type: 'mcp' as const,
  serverId: 'assistant',
  serverName: 'assistant',
  name: 'navigate'
}

function part(overrides: Record<string, unknown> = {}): CherryMessagePart {
  return {
    type: 'dynamic-tool',
    toolCallId: 'navigate-1',
    toolName: 'mcp__assistant__navigate',
    providerExecuted: true,
    state: 'output-available',
    input,
    callProviderMetadata: { cherry: { transport: 'claude-agent', tool: toolMetadata } },
    output: { content: output, metadata: toolMetadata },
    ...overrides
  } as unknown as CherryMessagePart
}

function expectRejected(value: CherryMessagePart) {
  expect(isAgentNavigateResultPart(value)).toBe(false)
  const built = projectToolCall(value)
  if (built) expect(getAgentNavigateResult(built)).toBeUndefined()
}

describe('Agent navigate success contract', () => {
  it.each([
    baseIdentity,
    { ...baseIdentity, displayName: 'mcp__assistant__navigate' },
    {
      ...baseIdentity,
      wireName: 'mcp__assistant__navigate',
      displayName: 'alias',
      mcp: { ...baseIdentity.mcp!, toolName: 'mcp__assistant__navigate' }
    }
  ])('accepts assistant MCP identity $displayName / $wireName', (identity) => {
    expect(getAgentNavigateResult(view({ identity }))).toEqual({ input, output })
  })

  it.each(['mcp__assistant__navigate', 'navigate'])('classifies the adapter part with wire name %s', (toolName) => {
    expect(isAgentNavigateResultPart(part({ toolName }))).toBe(true)
  })

  it('accepts prefix fallback without metadata and preserves the argument target', () => {
    expect(isAgentNavigateResultPart(part({ callProviderMetadata: undefined, output }))).toBe(true)
    const target = { path: '/app/agents' }
    expect(getAgentNavigateResult(view({ input: target }))).toEqual({ input: target, output })
    expect(getAgentNavigateResult(view({ input: { path: '/app/agents', query: {} } }))).toEqual({
      input: { path: '/app/agents', query: {} },
      output
    })
  })

  it.each([
    { ...toolMetadata, name: 'nav' },
    { ...toolMetadata, name: 'Navigate' },
    { ...toolMetadata, name: 'navigate_extra' },
    { ...toolMetadata, name: 'assistant__navigate' },
    { ...toolMetadata, name: 'navigate', serverId: 'other' },
    { ...toolMetadata, name: 'mcp__assistant__navigate', serverId: 'other' },
    { ...toolMetadata, id: 'mcp__assistant__navigate', serverId: 'other' },
    { ...toolMetadata, type: 'provider' as const, name: 'mcp__assistant__navigate' }
  ])('rejects non-assistant MCP identity $type / $serverId / $name / $id', (badMeta) => {
    const value = view({
      identity: {
        toolCallId: 'navigate-1',
        wireName: badMeta.id,
        displayName: badMeta.name,
        toolType: badMeta.type,
        mcp:
          badMeta.type === 'mcp'
            ? { serverId: badMeta.serverId, serverName: badMeta.serverName, toolName: badMeta.name }
            : undefined
      }
    })
    expect(getAgentNavigateResult(value)).toBeUndefined()
    expectRejected(
      part({ output: { content: output, metadata: badMeta }, callProviderMetadata: { cherry: { tool: badMeta } } })
    )
  })

  it.each<ToolExecutionState>([
    { phase: 'streaming-input' },
    { phase: 'running' },
    { phase: 'awaiting-approval' },
    { phase: 'error', errorText: 'failed' },
    { phase: 'aborted' }
  ])('rejects execution phase $phase', (execution) => {
    expect(getAgentNavigateResult(view({ execution }))).toBeUndefined()
  })

  it.each([
    'input-streaming',
    'input-available',
    'approval-requested',
    'approval-responded',
    'output-error',
    'output-denied',
    'cancelled'
  ])('does not classify state %s', (state) => {
    expectRejected(part({ state, approval: { id: 'approval-1', approved: false }, errorText: 'Failed' }))
  })

  it('rejects explicit denial even when output is available', () => {
    expect(
      getAgentNavigateResult(
        view({
          execution: { phase: 'denied', output: { storage: 'inline', raw: output, isError: false } },
          approval: { approved: false }
        })
      )
    ).toBeUndefined()
    expectRejected(part({ approval: { id: 'approval-1', approved: false } }))
  })

  it.each([
    undefined,
    null,
    [],
    'partial',
    {},
    { path: '' },
    { path: 1 },
    { path: '/settings/provider', query: { id: 1 } },
    { path: '/settings/provider', query: { id: 'provider-1', invalid: false } },
    { path: '/settings/provider', query: null },
    { path: '/settings/provider', query: [] },
    { path: '/settings/provider', query: 'id=provider-1' },
    { path: '/settings/provider', query: undefined }
  ])('rejects incomplete or lossy arguments %j', (argumentsValue) => {
    expect(getAgentNavigateResult(view({ input: argumentsValue }))).toBeUndefined()
    expectRejected(part({ input: argumentsValue }))
  })

  it.each([
    undefined,
    '',
    'Navigation failed',
    'Navigate link created: ',
    'prefix Navigate link created: /app/agents',
    { isError: true, content: 'Failed' },
    { $deferredToolResult: { topicId: 'session-1', messageId: 'message-1', toolCallId: 'navigate-1' } }
  ])('rejects unsuccessful or unresolved output %j', (value) => {
    expect(getAgentNavigateResult(view({ rawOutput: value }))).toBeUndefined()
    expectRejected(part({ output: value }))
  })

  it('rejects non-tool parts', () => {
    expect(isAgentNavigateResultPart({ type: 'text', text: output })).toBe(false)
  })
})
