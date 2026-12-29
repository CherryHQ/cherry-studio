import { describe, expect, it } from 'vitest'

import {
  getSessionCreateTargetAgentName,
  isDelegationToolCall,
  parseSessionCreateResult,
  parseSessionReadDetail,
  parseSessionReadResult,
  parseSessionSearchResult
} from '../sessionToolResult'

describe('parseSessionSearchResult', () => {
  it('keeps openable matched sessions and drops the current session', () => {
    expect(
      parseSessionSearchResult({
        sessions: [
          { sessionId: 'current-one', sessionName: 'This session', isCurrent: true },
          { sessionId: 'session-a', sessionName: 'Session A', agentName: 'Builder' },
          { sessionId: 'session-b', sessionName: 'Session B' },
          { sessionId: 'not-a-session' }
        ]
      })
    ).toEqual([
      { agentName: 'Builder', sessionId: 'session-a', sessionName: 'Session A' },
      { sessionId: 'session-b', sessionName: 'Session B' }
    ])
  })
})

describe('parseSessionReadResult', () => {
  it('maps a read onto the matching conversation surface with its title', () => {
    expect(
      parseSessionReadResult({
        source: 'agent',
        sessionId: 'agent-session',
        sessionName: 'Agent title',
        messages: []
      })
    ).toEqual({ conversationType: 'agent', sessionId: 'agent-session', sessionName: 'Agent title' })
    expect(
      parseSessionReadResult({
        source: 'topic',
        sessionId: 'chat-topic',
        sessionName: 'Chat title',
        messages: []
      })
    ).toEqual({ conversationType: 'assistant', sessionId: 'chat-topic', sessionName: 'Chat title' })
  })

  it('keeps an untitled read target empty for the localized renderer fallback', () => {
    expect(
      parseSessionReadResult({
        source: 'agent',
        sessionId: 'agent-session',
        sessionName: '  ',
        messages: []
      })
    ).toEqual({ conversationType: 'agent', sessionId: 'agent-session', sessionName: '' })
  })

  it('ignores temporary conversations and malformed payloads', () => {
    expect(parseSessionReadResult({ source: 'temporary', sessionId: 'temp-id', messages: [] })).toBeUndefined()
    expect(parseSessionReadResult({ source: 'unknown', sessionId: 'x' })).toBeUndefined()
    expect(parseSessionReadResult({ sessionId: 'x' })).toBeUndefined()
  })
})

describe('parseSessionReadDetail', () => {
  it('extracts message roles, text and persisted tool results from evidence payloads', () => {
    const detail = parseSessionReadDetail({
      source: 'topic',
      sessionId: 'topic-id',
      sessionName: 'Chat title',
      messages: [
        {
          message: { id: 'm1', role: 'user', data: { parts: [{ type: 'text', text: 'Question' }] } }
        },
        { id: 'm2', role: 'assistant', data: { parts: [{ type: 'text', text: 'Answer' }] } }
      ],
      toolResult: { content: [{ type: 'text', text: 'tool text' }] }
    })

    expect(detail).toEqual({
      conversationType: 'assistant',
      sessionId: 'topic-id',
      sessionName: 'Chat title',
      messages: [
        { id: 'm1', role: 'user', text: 'Question' },
        { id: 'm2', role: 'assistant', text: 'Answer' }
      ],
      toolResult: { content: [{ type: 'text', text: 'tool text' }] }
    })
  })

  it('reads a single exact message response', () => {
    expect(
      parseSessionReadDetail({
        source: 'agent',
        sessionId: 'agent-session',
        sessionName: 'Agent title',
        message: {
          id: 'm1',
          role: 'assistant',
          data: {
            parts: [
              { type: 'text', text: 'Line one' },
              { type: 'text', text: 'Line two' }
            ]
          }
        }
      })
    ).toMatchObject({
      conversationType: 'agent',
      messages: [{ id: 'm1', role: 'assistant', text: 'Line one\nLine two' }]
    })
  })
})

describe('session_create ownership', () => {
  it.each([
    {
      name: 'uses the top-level Agent id when the receiver id is absent',
      delivery: { sender: { agentId: 'agent-a' }, receiverSnapshot: { agentName: 'Various Scripts' } },
      expected: 'Various Scripts'
    },
    {
      name: 'prefers the receiver id over the top-level Agent id',
      delivery: {
        sender: { agentId: 'agent-a' },
        receiver: { agentId: 'agent-a' },
        receiverSnapshot: { agentName: 'Various Scripts' }
      },
      expected: undefined
    },
    {
      name: 'does not infer cross-Agent ownership without a sender id',
      delivery: { receiver: { agentId: 'agent-b' }, receiverSnapshot: { agentName: 'Various Scripts' } },
      expected: undefined
    },
    {
      name: 'does not expose a blank Agent name',
      delivery: {
        sender: { agentId: 'agent-a' },
        receiver: { agentId: 'agent-b' },
        receiverSnapshot: { agentName: '  ' }
      },
      expected: undefined
    }
  ])('$name', ({ delivery, expected }) => {
    const result = parseSessionCreateResult({ ok: true, agentId: 'agent-b', sessionId: 'session-research', delivery })

    expect(getSessionCreateTargetAgentName(result)).toBe(expected)
  })

  it('drops invalid ownership fields while preserving valid create result fields', () => {
    const result = parseSessionCreateResult({
      ok: true,
      sessionId: 'session-research',
      agentId: 42,
      delivery: {
        status: 'delivering',
        sender: { agentId: null },
        receiver: [],
        receiverSnapshot: { agentName: 42, sessionName: 'Research session' }
      }
    })

    expect(result?.sessionId).toBe('session-research')
    expect(result?.delivery?.status).toBe('delivering')
    expect(result?.agentId).toBeUndefined()
    expect(getSessionCreateTargetAgentName(result)).toBeUndefined()
    expect(parseSessionCreateResult('{invalid JSON')).toBeUndefined()
    expect(parseSessionCreateResult({ ok: true })).toBeUndefined()
  })
})

describe('isDelegationToolCall', () => {
  it('recognizes Antigravity lazy-wrapped agent_delegate calls without treating other subagent tools as delegation', () => {
    const view = (toolName: string) => ({
      id: 'tool-1',
      identity: {
        toolCallId: 'call-1',
        wireName: 'call_mcp_tool',
        displayName: 'call_mcp_tool',
        toolType: 'mcp' as const
      },
      input: { ServerName: 'cherry-subagents', ToolName: toolName },
      execution: { phase: 'running' as const },
      turnEnded: false
    })

    expect(isDelegationToolCall(view('agent_delegate'))).toBe(true)
    expect(isDelegationToolCall(view('delegation_respond_approval'))).toBe(false)
  })
})
