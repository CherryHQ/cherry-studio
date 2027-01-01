import { describe, expect, it } from 'vitest'

import type { McpTaskRecord } from '@data/services/McpAutomationReadService'

import { buildTaskWakeupMessage } from '../taskFormatting'

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

function taskRecord(result: McpTaskRecord['result']): McpTaskRecord {
  return {
    id: 'task-1',
    serverId: 'server-1',
    serverName: 'demo',
    serverKey: 'demo',
    remoteTaskId: 'remote-1',
    toolName: 'generate',
    agentId: 'agent-1',
    sessionId: 'session-1',
    topicId: null,
    status: 'completed',
    statusMessage: null,
    pollIntervalMs: null,
    ttlMs: null,
    expiresAt: null,
    pendingInputRequests: null,
    fulfilledInputKeys: null,
    questionDigest: null,
    result,
    errorText: null,
    detached: true,
    inProcess: true,
    cancelRequestedAt: null,
    pendingWakeStatus: null,
    wakeSentAt: null,
    lastWokeStatus: null,
    lastRemoteUpdatedAtMs: null,
    createdAt: 1,
    updatedAt: 2
  }
}

describe('buildTaskWakeupMessage', () => {
  it('keeps an astral character whole when the result preview limit splits a surrogate pair', () => {
    const text = `${'a'.repeat(3964)}😀tail`
    const message = buildTaskWakeupMessage(taskRecord({ content: [{ type: 'text', text }] }))

    expect(message).toContain('Result preview (truncated to 4000 of 4009 chars')
    expect(LONE_SURROGATE.test(message)).toBe(false)
  })
})
