import { describe, expect, it } from 'vitest'

import type { ToolCallView } from '../../model/toolCallView'
import {
  getSessionCreateTargetAgentName,
  getSessionToolTargets,
  MAX_SESSION_SEARCH_RESULT_CARDS,
  parseSessionCreateResult,
  parseSessionReadResult,
  parseSessionSearchResult
} from '../sessionToolResult'

function toolView(name: string, serverId?: string, rawResponse?: unknown): ToolCallView {
  const raw = rawResponse ?? JSON.stringify({ ok: true, sessionId: 'session-research' })
  return {
    id: `response-${name}`,
    identity: {
      toolCallId: `call-${name}`,
      wireName: serverId ? `mcp__${serverId}__${name}` : name,
      displayName: name,
      toolType: serverId ? 'mcp' : 'provider',
      ...(serverId ? { mcp: { serverId, serverName: serverId, toolName: name } } : {})
    },
    input: { title: 'Research session' },
    execution: {
      phase: 'done',
      output: { storage: 'inline', raw, isError: false }
    },
    turnEnded: false
  }
}

describe('getSessionToolTargets', () => {
  it('matches Cherry Session tools by exact identity', () => {
    expect(getSessionToolTargets(toolView('session_create'))).toMatchObject([
      {
        renderKey: 'call-session_create',
        sessionId: 'session-research',
        sessionName: 'Research session'
      }
    ])
    expect(getSessionToolTargets(toolView('session_create', 'cherry-tools'))).toHaveLength(1)
  })

  it("does not treat another MCP server's same-named tool as a Cherry Session action", () => {
    expect(getSessionToolTargets(toolView('session_create', 'tmux'))).toEqual([])
  })

  it('names the target Agent for a cross-Agent create', () => {
    const view = toolView(
      'session_create',
      undefined,
      JSON.stringify({
        ok: true,
        agentId: 'agent-b',
        sessionId: 'session-research',
        delivery: {
          sender: { agentId: 'agent-a' },
          receiver: { agentId: 'agent-b' },
          receiverSnapshot: { agentName: ' Various Scripts ', sessionName: 'Research session' }
        }
      })
    )

    expect(getSessionToolTargets(view)[0].agentName).toBe('Various Scripts')
  })

  it('omits the Agent name for a same-Agent create even with a snapshot', () => {
    const view = toolView(
      'session_create',
      undefined,
      JSON.stringify({
        ok: true,
        sessionId: 'session-research',
        delivery: {
          sender: { agentId: 'agent-a' },
          receiver: { agentId: 'agent-a' },
          receiverSnapshot: { agentName: 'Various Scripts' }
        }
      })
    )

    expect(getSessionToolTargets(view)[0].agentName).toBeUndefined()
  })

  it('keeps legacy create results openable without an Agent name', () => {
    const view = toolView(
      'session_create',
      undefined,
      JSON.stringify({
        ok: true,
        sessionId: 'session-research',
        delivery: { status: 'delivering' }
      })
    )

    const targets = getSessionToolTargets(view)
    expect(targets[0].sessionId).toBe('session-research')
    expect(targets[0].agentName).toBeUndefined()
  })

  it('leaves an untitled send target empty for the localized renderer fallback', () => {
    const view = toolView(
      'session_send',
      'cherry-tools',
      JSON.stringify({
        ok: true,
        delivery: {
          receiver: { sessionId: 'opaque-id' },
          receiverSnapshot: { sessionName: '' }
        }
      })
    )

    expect(getSessionToolTargets(view)).toMatchObject([{ sessionId: 'opaque-id', sessionName: '' }])
  })

  it('turns session_search results into openable targets, dropping the current session', () => {
    const view = toolView(
      'session_search',
      'cherry-tools',
      JSON.stringify({
        sessions: [
          { sessionId: 'current-one', sessionName: 'This session', isCurrent: true },
          { sessionId: 'session-a', sessionName: 'Session A', agentName: 'Builder' },
          { sessionId: 'session-b', sessionName: 'Session B' },
          { sessionId: 'not-a-session' }
        ]
      })
    )

    expect(getSessionToolTargets(view)).toEqual([
      {
        agentName: 'Builder',
        conversationType: 'agent',
        kind: 'search',
        renderKey: 'call-session_search:session-a',
        sessionId: 'session-a',
        sessionName: 'Session A'
      },
      {
        agentName: undefined,
        conversationType: 'agent',
        kind: 'search',
        renderKey: 'call-session_search:session-b',
        sessionId: 'session-b',
        sessionName: 'Session B'
      }
    ])
  })

  it(`caps session_search cards at ${MAX_SESSION_SEARCH_RESULT_CARDS}`, () => {
    const raw = JSON.stringify({
      sessions: Array.from({ length: 6 }, (_, index) => ({
        sessionId: `session-${index}`,
        sessionName: `Session ${index}`
      }))
    })
    const view = toolView('session_search', 'cherry-tools', raw)

    expect(parseSessionSearchResult(JSON.parse(raw))).toHaveLength(6)
    expect(getSessionToolTargets(view).map((target) => target.sessionId)).toEqual([
      'session-0',
      'session-1',
      'session-2'
    ])
  })

  it('maps session_read onto the matching conversation surface with its title', () => {
    const agentView = toolView(
      'session_read',
      'cherry-tools',
      JSON.stringify({ source: 'agent', sessionId: 'agent-session', sessionName: 'Agent title', messages: [] })
    )
    expect(getSessionToolTargets(agentView)).toEqual([
      {
        conversationType: 'agent',
        kind: 'read',
        renderKey: 'call-session_read',
        sessionId: 'agent-session',
        sessionName: 'Agent title'
      }
    ])

    const topicView = toolView(
      'session_read',
      'cherry-tools',
      JSON.stringify({ source: 'topic', sessionId: 'chat-topic', sessionName: 'Chat title', messages: [] })
    )
    expect(getSessionToolTargets(topicView)).toMatchObject([
      { conversationType: 'assistant', sessionId: 'chat-topic', sessionName: 'Chat title' }
    ])
  })

  it('keeps an untitled read target empty for the localized renderer fallback', () => {
    const view = toolView(
      'session_read',
      'cherry-tools',
      JSON.stringify({ source: 'agent', sessionId: 'agent-session', sessionName: '  ', messages: [] })
    )
    expect(getSessionToolTargets(view)).toMatchObject([{ sessionName: '' }])
  })

  it('renders no read target for temporary conversations', () => {
    expect(parseSessionReadResult({ source: 'temporary', sessionId: 'temp-id', messages: [] })).toBeUndefined()
    expect(parseSessionReadResult({ source: 'unknown', sessionId: 'x' })).toBeUndefined()
    expect(parseSessionReadResult({ sessionId: 'x' })).toBeUndefined()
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
