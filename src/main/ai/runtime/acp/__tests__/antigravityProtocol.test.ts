import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

import { mapAcpPermissionOptions } from '@cherrystudio/agent-runtime-acp/v1'
import { antigravityPreset } from '@cherrystudio/agent-runtime-antigravity-acp'

import { readAntigravityCheckpoint } from '../antigravityCheckpoint'

const { describePermissionOption, permissionQuestion } = antigravityPreset.protocol

describe('antigravityProtocol', () => {
  it('waits for a recognized terminal receipt after an unknown compaction status', async () => {
    const session = antigravityPreset.protocol.bind!({
      agent: { request: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }) },
      agentCapabilities: undefined,
      sessionId: 'session',
      currentModel: () => undefined
    })
    session.observeUpdate!({
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'compact', description: 'Compact context' }]
    })
    const compacted = session.compact!()
    session.observeUpdate!({ sessionUpdate: 'compaction_update', compactionId: 'compact-1', status: 'queued' })
    session.observeUpdate!({
      sessionUpdate: 'compaction_update',
      compactionId: 'compact-1',
      status: 'completed',
      summary: [{ type: 'text', text: 'Continuation summary.' }]
    })

    await expect(compacted).resolves.toEqual({ status: 'confirmed', value: { summary: 'Continuation summary.' } })
  })

  it('attributes a native checkpoint only to the new bare /compact in the matching conversation', () => {
    // Uses the Antigravity 1.5 SQLite schema and synthetic conversation payloads.
    const filename = fileURLToPath(new URL('../../__tests__/fixtures/antigravity-checkpoint.sqlite', import.meta.url))
    const sessionId = 'a1234261-e89b-12d3-a456-426614174000'
    expect(readAntigravityCheckpoint(filename, sessionId)).toEqual({ index: 5 })
    expect(readAntigravityCheckpoint(filename, sessionId, 1)).toEqual({ index: 3, summary: 'Continuation fixture.' })
    expect(readAntigravityCheckpoint(filename, sessionId, 3)).toBeUndefined()
    expect(readAntigravityCheckpoint(filename, sessionId, 5)).toBeUndefined()
    expect(readAntigravityCheckpoint(filename, 'another-session', 1)).toBeUndefined()
  })

  it('keeps Antigravity always approval scoped to the current session', () => {
    const withWarning = mapAcpPermissionOptions(
      [
        { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
        {
          optionId: 'always',
          name: 'Always Allow',
          kind: 'allow_always',
          _meta: { 'agy.security.warning': { message: 'Allows shell commands in this thread.' } }
        }
      ],
      describePermissionOption
    )
    expect(withWarning).toEqual([
      { optionId: 'once', decision: 'accept', label: 'allow_once', name: 'Allow once' },
      {
        optionId: 'always',
        decision: 'acceptForSession',
        label: 'allow_session',
        name: 'Always Allow',
        warning: 'Allows shell commands in this thread.'
      }
    ])

    const generic = mapAcpPermissionOptions([
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'session', name: 'Allow for session', kind: 'allow_always' }
    ])
    expect(generic).toEqual([
      { optionId: 'always', decision: 'acceptAlways', label: 'allow_always', name: 'Always allow' },
      { optionId: 'session', decision: 'acceptForSession', label: 'allow_session', name: 'Allow for session' }
    ])
  })

  it('routes interaction_* permission requests as AskUserQuestion and resolves the chosen optionId', () => {
    const request = {
      sessionId: 'session',
      toolCall: { toolCallId: 'interaction_1', title: 'Choose environment', rawInput: { prompt: 'Which target?' } },
      options: [
        { optionId: 'opt-staging', name: 'Staging', kind: 'allow_once' as const },
        { optionId: 'opt-prod', name: 'Production', kind: 'allow_once' as const }
      ]
    }
    const question = permissionQuestion(request)
    expect(question).toMatchObject({
      text: 'Which target?',
      options: [{ label: 'Staging' }, { label: 'Production' }]
    })
    expect(question?.optionIdFor('Production')).toBe('opt-prod')
    expect(question?.optionIdFor('opt-prod')).toBe('opt-prod')
    expect(question?.optionIdFor('other')).toBeUndefined()
  })

  it('bounds long warnings, falls back to title, ignores warnings on non-Antigravity, and handles edge cases', () => {
    const longMessage = 'x'.repeat(600)
    const agyMapped = mapAcpPermissionOptions(
      [
        {
          optionId: 'always-long',
          name: 'Always Allow',
          kind: 'allow_always',
          _meta: { 'agy.security.warning': { message: longMessage } }
        },
        {
          optionId: 'always-title',
          name: 'Allow only /tmp/project',
          kind: 'allow_always',
          _meta: { 'agy.security.warning': { title: 'Title warning', message: '   ' } }
        },
        {
          optionId: 'always-blank',
          name: 'Always Allow',
          kind: 'allow_always',
          _meta: { 'agy.security.warning': { title: '  ' } }
        }
      ],
      describePermissionOption
    )
    expect(agyMapped[0].warning).toHaveLength(512)
    expect(agyMapped[0].warning?.endsWith('...')).toBe(true)
    expect(agyMapped[1]).toMatchObject({ optionId: 'always-title', warning: 'Title warning' })
    expect(agyMapped[2].warning).toBeUndefined()

    const nonAgy = mapAcpPermissionOptions([
      {
        optionId: 'custom',
        name: 'Allow only /tmp/project',
        kind: 'allow_always',
        _meta: { 'agy.security.warning': { message: 'Ignored outside Antigravity' } }
      },
      { optionId: 'deny-only', name: 'Deny', kind: 'reject_once' }
    ])
    expect(nonAgy[0]).toEqual({
      optionId: 'custom',
      decision: 'acceptAlways',
      label: undefined,
      name: 'Allow only /tmp/project'
    })
  })

  it('ignores ordinary tool calls and rejects ambiguous question labels', () => {
    const question = permissionQuestion({
      sessionId: 'session',
      toolCall: { toolCallId: 'interaction_2', title: 'Fallback prompt' },
      options: [
        { optionId: 'a', name: 'Same', kind: 'allow_once' },
        { optionId: 'b', name: 'Same', kind: 'allow_once' }
      ]
    })
    expect(
      permissionQuestion({ sessionId: 'session', toolCall: { toolCallId: 'call_1' }, options: [] })
    ).toBeUndefined()
    expect(question?.text).toBe('Fallback prompt')
    expect(question?.optionIdFor('Same')).toBeUndefined()
  })

  it('assigns structured i18n labels for Yes allow once, Reject once, Cancel, and Never allow ACP options', () => {
    const mapped = mapAcpPermissionOptions([
      { optionId: 'yes-once', name: 'Yes, allow once', kind: 'allow_once' },
      { optionId: 'rej-once', name: 'Reject once', kind: 'reject_once' },
      { optionId: 'rej-cancel', name: 'Cancel', kind: 'reject_once' },
      { optionId: 'rej-always', name: 'No, never allow', kind: 'reject_always' }
    ])

    expect(mapped.map((option) => ({ optionId: option.optionId, label: option.label }))).toEqual([
      { optionId: 'yes-once', label: 'allow_once' },
      { optionId: 'rej-once', label: 'deny' },
      { optionId: 'rej-cancel', label: 'cancel' },
      { optionId: 'rej-always', label: 'deny_always' }
    ])
  })

  it('routes Antigravity built-in task commands as user messages while keeping controls and Skills distinct', () => {
    const session = antigravityPreset.protocol.bind!({
      agent: { request: vi.fn() },
      agentCapabilities: undefined,
      sessionId: 'session',
      currentModel: () => undefined
    })

    for (const name of [
      'agy-customizations',
      'antigravity-guide',
      'boost',
      'browser',
      'btw',
      'goal',
      'grill-me',
      'learn',
      'plugin',
      'run-workflow',
      'schedule',
      'swarm',
      'teamwork'
    ]) {
      expect(session.describeCommand!({ name, description: name })).toEqual({ submitAsMessage: true })
    }
    expect(session.describeCommand!({ name: 'compact', description: 'Compact' })).toEqual({ argsAsMessage: true })
    expect(session.describeCommand!({ name: 'plan', description: 'Plan' })).toBeUndefined()
    expect(session.describeCommand!({ name: 'clear', description: 'Clear' })).toBeUndefined()
    expect(session.describeCommand!({ name: 'poteto-mode', description: 'Skill' })).toEqual({ skill: true })
  })
})
