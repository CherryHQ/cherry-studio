import { describe, expect, it } from 'vitest'

import type { ChatRecordCandidate } from '../chatRecordCollector'
import { createDiagnosticBudgetSelector, toChatBudgetCandidate } from '../sourceSelection'

describe('diagnostic source budget selection', () => {
  it('charges a shared chat context only once while selecting within budget', () => {
    const session = { archiveName: 'chats/agent-sessions.jsonl', bytes: 10, key: 'agent-session:1' } as const
    const newer: ChatRecordCandidate = {
      contextId: '1',
      contextRecord: session,
      id: 'agent-session-message:newer',
      kind: 'chatRecords',
      latestAt: 20,
      messageId: 'newer',
      messageRecord: {
        archiveName: 'chats/agent-session-messages.jsonl',
        bytes: 5,
        key: 'agent-session-message:newer'
      },
      source: 'agent-session'
    }
    const older: ChatRecordCandidate = {
      contextId: '1',
      contextRecord: session,
      id: 'agent-session-message:older',
      kind: 'chatRecords',
      latestAt: 10,
      messageId: 'older',
      messageRecord: {
        archiveName: 'chats/agent-session-messages.jsonl',
        bytes: 5,
        key: 'agent-session-message:older'
      },
      source: 'agent-session'
    }
    const selector = createDiagnosticBudgetSelector(20)

    expect(selector.trySelect(toChatBudgetCandidate(newer))).toBe(true)
    expect(selector.trySelect(toChatBudgetCandidate(older))).toBe(true)
  })
})
