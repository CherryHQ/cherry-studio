import { beforeEach, describe, expect, it, vi } from 'vitest'

import { buildSkillCommandPrompt } from '@cherrystudio/agent-runtime'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { ComposerMessageToken } from '@shared/data/types/uiParts'

import { runtimeDriverRegistry } from '../registry'
import { expandComposerSkillChips, withRuntimeSkillPrompt } from '../skillCommands'

const sessionId = 'skill-session'
const agentId = 'skill-agent'
const prompt = 'Use the ask-matt skill. Help with this type.'

function chip(name: string, textOffset = 0, index = 0) {
  return {
    id: `skill:${name}`,
    kind: 'skill',
    label: 'Display name',
    promptText: `Use the ${name} skill.`,
    index,
    textOffset
  } satisfies ComposerMessageToken
}

function textPart(text: string, ...tokens: ReturnType<typeof chip>[]): CherryMessagePart {
  return tokens.length
    ? { type: 'text', text, providerMetadata: { cherry: { composer: { version: 1, tokens } } } }
    : { type: 'text', text }
}

function userMessage(...parts: CherryMessagePart[]): AgentSessionMessageEntity {
  return {
    id: 'msg-1',
    sessionId,
    role: 'user',
    status: 'success',
    createdAt: new Date().toISOString(),
    data: { parts }
  } as AgentSessionMessageEntity
}

function textOf(message: AgentSessionMessageEntity, index = 0) {
  const part = message.data.parts?.[index]
  expect(part?.type).toBe('text')
  return part?.type === 'text' ? part.text : undefined
}

describe('expandComposerSkillChips', () => {
  it('expands skill chips in offset order while preserving whitespace, attachments, and input', async () => {
    const first = '/skills/ask-matt/SKILL.md'
    const second = '/skills/ordinary/SKILL.md'
    const text = 'Lead\n Use the ask-matt skill.  Then Use the ordinary skill.\nEnd '
    const selection = textPart(text, chip('ordinary', text.indexOf('Use the ordinary'), 1), chip('ask-matt', 6))
    const attachment = {
      type: 'file',
      url: 'file:///tmp/report.txt',
      mediaType: 'text/plain',
      filename: 'report.txt'
    } as const
    const input = userMessage(selection, attachment)
    const original = JSON.stringify(input)

    const result = await expandComposerSkillChips(input, async () => async (name) => {
      if (name === 'ask-matt') return first
      if (name === 'ordinary') return second
      return undefined
    })

    expect(textOf(result)).toBe(
      `Lead\n ${buildSkillCommandPrompt(first, '')}  Then ${buildSkillCommandPrompt(second, '')}\nEnd `
    )
    expect(result.data.parts?.[1]).toEqual(attachment)
    expect(JSON.stringify(input)).toBe(original)
  })

  it('skips resolver setup when no eligible list chips are present', async () => {
    const createResolver = vi.fn(async () => async () => '/skills/ask-matt/SKILL.md')
    const plain = userMessage(textPart(prompt))
    const slashToken = userMessage(
      textPart('/skill:ask-matt Explain this.', { ...chip('ask-matt'), id: 'skill:/ask-matt', promptText: '/ask-matt' })
    )

    expect(await expandComposerSkillChips(plain, createResolver)).toBe(plain)
    expect(await expandComposerSkillChips(slashToken, createResolver)).toBe(slashToken)
    expect(createResolver).not.toHaveBeenCalled()
  })

  it('preserves delivery, mismatched offsets, slash tokens, unresolved chips, and skips overlaps', async () => {
    const descriptor = '/skills/ask-matt/SKILL.md'
    const resolver = async (name: string) =>
      name === 'ask-matt' ? descriptor : name === 'overlap' ? '/skills/overlap/SKILL.md' : undefined

    const invalid = userMessage(
      textPart(prompt, chip('ask-matt', 1), { ...chip('ask-matt'), id: 'skill:/ask-matt' }),
      textPart('Use the unknown skill.', chip('unknown'))
    )
    expect(await expandComposerSkillChips(invalid, async () => resolver)).toBe(invalid)

    const selected = userMessage(textPart(prompt, { ...chip('overlap', 0, 1), promptText: prompt }, chip('ask-matt')))
    const result = await expandComposerSkillChips(selected, async () => resolver)
    expect(textOf(result)).toBe(`${buildSkillCommandPrompt(descriptor, '')} Help with this type.`)

    const delivery: AgentSessionMessageEntity = {
      ...selected,
      delivery: {
        version: 1,
        sender: { agentId: 'sender-agent', sessionId: 'sender-session' },
        receiver: { agentId, sessionId },
        replyPolicy: 'none',
        sourceMessageId: null,
        outcome: null,
        error: null,
        statusAt: new Date().toISOString(),
        status: 'accepted',
        inReplyTo: null,
        turnRef: null
      }
    }
    expect(await expandComposerSkillChips(delivery, async () => resolver)).toBe(delivery)
  })
})

describe('withRuntimeSkillPrompt', () => {
  beforeEach(() => {
    runtimeDriverRegistry.clearForTest()
    vi.restoreAllMocks()
  })

  it('expands a leading /skill:<name> command via the runtime driver offline catalog', async () => {
    const session = { id: sessionId, agentId, workspaceId: 'workspace' } as unknown as AgentSessionEntity
    const agent = { id: agentId, type: 'pi-durable' } as unknown as AgentEntity
    vi.spyOn(agentSessionService, 'getById').mockReturnValue(session)
    vi.spyOn(agentService, 'getAgent').mockReturnValue(agent)
    runtimeDriverRegistry.register({
      type: 'pi-durable',
      validateSession: vi.fn(),
      connect: vi.fn(),
      commands: async () => ({
        listOffline: async () => [
          {
            name: 'skill:review',
            description: 'Review skill',
            argumentHint: '',
            builtin: false,
            skill: true,
            skillPath: '/workspace/.claude/skills/review/SKILL.md'
          }
        ]
      })
    })

    const input = userMessage(textPart('/skill:review staged changes'))
    expect(textOf(await withRuntimeSkillPrompt(sessionId, input))).toBe(
      buildSkillCommandPrompt('/workspace/.claude/skills/review/SKILL.md', 'staged changes')
    )

    const plain = userMessage(textPart('plain text'))
    const nonSkillCommand = userMessage(textPart('/compact keep summary'))
    expect(await withRuntimeSkillPrompt(sessionId, plain)).toBe(plain)
    expect(await withRuntimeSkillPrompt(sessionId, nonSkillCommand)).toBe(nonSkillCommand)
  })
})
