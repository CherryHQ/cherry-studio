import { describe, expect, it } from 'vitest'

import type { AiStreamOpenRequest } from '@shared/ai/transport'

import { aiRequestSchemas } from '../ai'

describe('ai.agent.workspace.register schema', () => {
  const schema = aiRequestSchemas['ai.agent.workspace.register'].input
  it('normalizes registration input without accepting relative or invalid paths', () => {
    expect(schema.parse({ path: ' /tmp/workspace ', name: ' Workspace ' })).toEqual({
      path: '/tmp/workspace',
      name: 'Workspace'
    })
    for (const path of ['relative/path', '', '   ', '/tmp/bad\0path'])
      expect(schema.safeParse({ path }).success).toBe(false)
    expect(schema.safeParse({ path: '/tmp/workspace', name: '  ' }).success).toBe(false)
  })
})

describe('ai.agent.workspace.create_empty schema', () => {
  const schema = aiRequestSchemas['ai.agent.workspace.create_empty'].input

  it('accepts valid parent dirs and single-segment project names', () => {
    expect(
      schema.parse({
        parentDir: ' /tmp/projects ',
        name: ' My New Project ',
        icon: 'lucide:rocket',
        initGit: true
      })
    ).toEqual({
      parentDir: '/tmp/projects',
      name: 'My New Project',
      icon: 'lucide:rocket',
      initGit: true
    })
    expect(schema.safeParse({ parentDir: '/tmp/projects', name: '新项目' }).success).toBe(true)
  })

  it('rejects traversal, path separators, trailing dots, Windows reserved names, and relative parents', () => {
    for (const name of ['', '   ', '.', '..', 'a/b', 'a\\b', 'foo:bar', 'foo.', 'CON', 'nul.txt']) {
      expect(schema.safeParse({ parentDir: '/tmp/projects', name }).success).toBe(false)
    }
    expect(schema.safeParse({ parentDir: 'relative/projects', name: 'demo' }).success).toBe(false)
  })
})

// The AI IPC boundary validates `uniqueModelId` with the strict `UniqueModelIdSchema`
// (`providerId::modelId`, separator at a real position, both parts well-formed), so a
// malformed id is rejected here instead of penetrating to `parseUniqueModelId` and
// throwing deeper in the routing code.
describe('ai IPC schemas — uniqueModelId validation', () => {
  const genText = aiRequestSchemas['ai.text.generate'].input
  const genImage = aiRequestSchemas['ai.image.generate'].input

  it('accepts a well-formed providerId::modelId (shared aiBaseRequestShape)', () => {
    expect(genText.safeParse({ uniqueModelId: 'openai::gpt-4o', prompt: 'hi' }).success).toBe(true)
  })

  it('rejects a malformed uniqueModelId (missing/leading separator, empty part, non-string)', () => {
    for (const uniqueModelId of ['no-separator', '::gpt-4o', 'openai::', 42]) {
      expect(genText.safeParse({ uniqueModelId, prompt: 'hi' }).success).toBe(false)
    }
  })

  it('still allows uniqueModelId to be omitted (optional)', () => {
    expect(genText.safeParse({ prompt: 'hi' }).success).toBe(true)
  })

  it('validates the nested payload uniqueModelId for ai.image.generate', () => {
    const input = (uniqueModelId: string) => ({
      requestId: 'r1',
      payload: { uniqueModelId, prompt: 'a fox', paramValues: {}, cleanupPolicy: 'delete_when_unreferenced' }
    })
    expect(genImage.safeParse(input('openai::gpt-image')).success).toBe(true)
    expect(genImage.safeParse(input('bad-id')).success).toBe(false)
  })
})

describe('ai.stream.open IPC schema', () => {
  const openStream = aiRequestSchemas['ai.stream.open'].input

  it('preserves reserved-branch target intent at the renderer-to-main boundary', () => {
    expect(
      openStream.parse({
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'reserved-user',
        userMessageParts: [{ type: 'text', text: 'continue branch' }],
        targetMode: 'reserved-branch'
      })
    ).toMatchObject({ targetMode: 'reserved-branch' })
  })

  // Zod drops unknown keys, so a missing field would silently turn a follow-up back into a steer.
  it('preserves the agent follow-up intent at the renderer-to-main boundary', () => {
    expect(
      openStream.parse({
        trigger: 'submit-message',
        topicId: 'topic-1',
        userMessageParts: [{ type: 'text', text: 'after this' }],
        followUp: true
      })
    ).toMatchObject({ followUp: true })
  })

  // A comparison stores each model's inherited assistant prompt, which has no length cap, so the
  // resend must replay the snapshot Main saved; only newly submitted overrides are capped.
  it('replays an oversized stored prompt on regenerate while capping new submissions', () => {
    const oversized = 'p'.repeat(100_001)
    expect(
      openStream.safeParse({
        trigger: 'regenerate-message',
        topicId: 'topic-1',
        parentAnchorId: 'user-1',
        mentionedModelIds: ['openai::gpt-4o'],
        modelPrompts: [{ modelId: 'openai::gpt-4o', systemPrompt: oversized }]
      }).success
    ).toBe(true)
    expect(
      openStream.safeParse({
        trigger: 'submit-message',
        topicId: 'topic-1',
        userMessageParts: [],
        mentionedModelIds: ['openai::gpt-4o'],
        modelPrompts: [{ modelId: 'openai::gpt-4o', systemPrompt: oversized }]
      }).success
    ).toBe(false)
  })

  it('rejects an unknown target mode', () => {
    expect(
      openStream.safeParse({
        trigger: 'submit-message',
        topicId: 'topic-1',
        userMessageParts: [],
        targetMode: 'current-stream'
      }).success
    ).toBe(false)
  })

  it('accepts an explicit failed assistant row for in-place retry', () => {
    expect(
      openStream.parse({
        trigger: 'regenerate-message',
        topicId: 'topic-1',
        parentAnchorId: 'user-1',
        retryMessageId: 'assistant-failed',
        mentionedModelIds: ['openai::gpt-4o']
      })
    ).toMatchObject({ retryMessageId: 'assistant-failed' })
  })

  it('preserves an explicit live reply-group append target', () => {
    expect(
      openStream.parse({
        trigger: 'regenerate-message',
        topicId: 'topic-1',
        parentAnchorId: 'user-1',
        appendToLiveGroupMessageId: 'assistant-source',
        mentionedModelIds: ['anthropic::claude-sonnet']
      })
    ).toMatchObject({ appendToLiveGroupMessageId: 'assistant-source' })
  })

  it('rejects duplicate mentioned model ids before dispatch', () => {
    expect(
      openStream.safeParse({
        trigger: 'submit-message',
        topicId: 'topic-1',
        userMessageParts: [],
        mentionedModelIds: ['openai::gpt-4o', 'openai::gpt-4o']
      }).success
    ).toBe(false)
  })

  it('rejects combining in-place retry with live reply-group append', () => {
    const combined = {
      trigger: 'regenerate-message',
      topicId: 'topic-1',
      parentAnchorId: 'user-1',
      retryMessageId: 'assistant-failed',
      appendToLiveGroupMessageId: 'assistant-source'
    } as const

    // @ts-expect-error retry and append are mutually exclusive in the shared request contract
    const invalidRequest: AiStreamOpenRequest = combined

    expect(openStream.safeParse(invalidRequest).success).toBe(false)
  })
})

describe('ai.agent.create IPC schema', () => {
  const createAgent = aiRequestSchemas['ai.agent.create'].input
  const base = {
    type: 'claude-code',
    name: 'Agent',
    model: 'openai::gpt-4'
  }

  it('rejects fields outside the create command contract', () => {
    expect(createAgent.safeParse({ ...base, tagIds: [] }).success).toBe(false)
  })

  it('deduplicates create-only sets at the IPC boundary', () => {
    expect(
      createAgent.parse({
        ...base,
        disabledTools: ['Bash', 'Read', 'Bash'],
        skillIds: ['skill-a', 'skill-b', 'skill-a'],
        knowledgeBaseIds: ['kb-a', 'kb-b', 'kb-a']
      })
    ).toMatchObject({
      disabledTools: ['Bash', 'Read'],
      skillIds: ['skill-a', 'skill-b'],
      knowledgeBaseIds: ['kb-a', 'kb-b']
    })
  })
})

describe('ai.agent.session.fork IPC schema', () => {
  it('accepts host-controlled fork targets but rejects injected paths and history reconstruction', () => {
    const forkSession = aiRequestSchemas['ai.agent.session.fork'].input
    const input = {
      sourceSessionId: '11111111-1111-4111-8111-111111111111',
      messageId: '22222222-2222-4222-8222-222222222222'
    }

    expect(forkSession.parse(input)).toEqual(input)
    const targetEnvironment = {
      kind: 'provision',
      pluginId: 'fixture.copy',
      provisionerId: 'copy',
      options: { label: 'ref' }
    }
    expect(forkSession.parse({ ...input, targetEnvironment }).targetEnvironment).toEqual(targetEnvironment)
    expect(forkSession.safeParse({ ...input, targetEnvironment: { ...targetEnvironment, path: '/tmp' } }).success).toBe(
      false
    )
    for (const removed of [{ kind: 'workspace-root' }, { kind: 'existing', environmentId: input.messageId }]) {
      expect(forkSession.safeParse({ ...input, targetEnvironment: removed }).success).toBe(false)
    }
    expect(forkSession.safeParse({ ...input, allowHistoryRebuild: true }).success).toBe(false)
  })
})

describe('ai.agent.session.delete IPC schema', () => {
  const deleteSessions = aiRequestSchemas['ai.agent.session.delete'].input

  it('bounds one deletion command to the supported SQLite batch size', () => {
    expect(
      deleteSessions.safeParse({ sessionIds: Array.from({ length: 200 }, (_, i) => `session-${i}`) }).success
    ).toBe(true)
    expect(
      deleteSessions.safeParse({ sessionIds: Array.from({ length: 201 }, (_, i) => `session-${i}`) }).success
    ).toBe(false)
  })
})

it('requires a valid workspace source and session for workspace switching', () => {
  const schema = aiRequestSchemas['ai.agent.session.workspace.set'].input
  expect(schema.safeParse({ sessionId: 'session', workspace: { type: 'system' } }).success).toBe(true)
  expect(schema.safeParse({ sessionId: 'session', workspace: { type: 'user' } }).success).toBe(false)
  expect(schema.safeParse({ sessionId: '', workspace: { type: 'system' } }).success).toBe(false)
})

describe('ai.agent.session.restore IPC schema', () => {
  const restoreSession = aiRequestSchemas['ai.agent.session.restore'].input

  it('requires exactly one non-empty Session id', () => {
    expect(restoreSession.safeParse({ sessionId: 'session-1' }).success).toBe(true)
    expect(restoreSession.safeParse({ sessionId: '' }).success).toBe(false)
    expect(restoreSession.safeParse({ sessionId: 'session-1', extra: true }).success).toBe(false)
  })
})

describe('ai.agent.feedback_session.create IPC schema', () => {
  const createFeedbackSession = aiRequestSchemas['ai.agent.feedback_session.create'].input
  const createFeedbackSessionResult = aiRequestSchemas['ai.agent.feedback_session.create'].output

  it('accepts only a void command payload', () => {
    expect(createFeedbackSession.safeParse(undefined).success).toBe(true)
    expect(createFeedbackSession.safeParse({}).success).toBe(false)
  })

  it('returns only the created session id', () => {
    expect(createFeedbackSessionResult.parse({ sessionId: 'feedback-session' })).toEqual({
      sessionId: 'feedback-session'
    })
    expect(
      createFeedbackSessionResult.safeParse({ sessionId: 'feedback-session', agentId: 'cherry-support' }).success
    ).toBe(false)
  })
})

describe('ai.agent.assistant.add_back IPC schema', () => {
  const { input, output } = aiRequestSchemas['ai.agent.assistant.add_back']

  it('requires the caller to say whether it needs a session, and nothing else', () => {
    expect(input.safeParse({ createSession: true }).success).toBe(true)
    expect(input.safeParse({}).success).toBe(false)
    expect(input.safeParse({ createSession: true, agentId: 'agent-1' }).success).toBe(false)
  })

  it('returns the Agent and how it became active', () => {
    for (const outcome of ['existing', 'restored', 'created']) {
      expect(output.safeParse({ agentId: 'agent-1', outcome }).success).toBe(true)
    }
    expect(output.safeParse({ agentId: 'agent-1', outcome: 'missing' }).success).toBe(false)
  })
})

describe('ai.agent.skill_session.create IPC schema', () => {
  const createSkillSession = aiRequestSchemas['ai.agent.skill_session.create'].input
  const createSkillSessionResult = aiRequestSchemas['ai.agent.skill_session.create'].output

  it('requires one non-empty Skill id and rejects unrelated fields', () => {
    expect(createSkillSession.parse({ skillId: 'skill-1' })).toEqual({ skillId: 'skill-1' })
    expect(createSkillSession.safeParse({ skillId: '' }).success).toBe(false)
    expect(createSkillSession.safeParse({ skillId: 'skill-1', agentId: 'agent-1' }).success).toBe(false)
  })

  it('returns only the prepared Session id', () => {
    expect(createSkillSessionResult.parse({ sessionId: 'session-1' })).toEqual({ sessionId: 'session-1' })
    expect(createSkillSessionResult.safeParse({ sessionId: 'session-1', skillId: 'skill-1' }).success).toBe(false)
  })
})

describe('composer follow-up queue IPC schemas', () => {
  const enqueue = aiRequestSchemas['ai.followups.enqueue'].input
  const beginEdit = aiRequestSchemas['ai.followups.begin_edit'].input
  const id = '11111111-1111-4111-8111-111111111111'
  const validDraft = {
    text: 'draft',
    tokens: [{ id: 'token-1', kind: 'file', label: 'file.txt', index: 0, textOffset: 0 }]
  }
  const validPayload = {
    text: 'draft',
    userMessageParts: [{ type: 'text', text: 'draft' }],
    attachments: [
      {
        fileTokenSourceId: 'source-1',
        path: '/tmp/file.txt',
        data: Uint8Array.from([1, 2]),
        name: 'file.txt',
        origin_name: 'file.txt',
        ext: '.txt',
        size: 2,
        type: 'document'
      }
    ],
    mentionedModels: ['openai::gpt-4o'],
    reasoningEffort: 'default',
    serviceTier: 'standard',
    fastMode: false,
    chatTarget: { parentAnchorId: null, mode: 'active-path' }
  }

  it('accepts the clone-safe draft and payload shape main reads', () => {
    expect(enqueue.safeParse({ topicId: 'topic-1', draft: validDraft, payload: validPayload }).success).toBe(true)
  })

  it('accepts an empty or populated comparison prompt list on a queued follow-up', () => {
    expect(
      enqueue.safeParse({ topicId: 'topic-1', draft: validDraft, payload: { ...validPayload, modelPrompts: [] } })
        .success
    ).toBe(true)
    expect(
      enqueue.safeParse({
        topicId: 'topic-1',
        draft: validDraft,
        payload: {
          ...validPayload,
          modelPrompts: [{ modelId: 'openai::gpt-4o', systemPrompt: 'Be brief.' }]
        }
      }).success
    ).toBe(true)
    expect(
      enqueue.safeParse({
        topicId: 'topic-1',
        draft: validDraft,
        payload: { ...validPayload, modelPrompts: [{ modelId: 'openai::gpt-4o', systemPrompt: 'x'.repeat(100_001) }] }
      }).success
    ).toBe(false)
  })

  it.each([
    ['draft text', { draft: { ...validDraft, text: 3 } }],
    ['draft tokens', { draft: { ...validDraft, tokens: {} } }],
    ['payload parts', { payload: { ...validPayload, userMessageParts: {} } }],
    [
      'attachment path',
      { payload: { ...validPayload, attachments: [{ ...validPayload.attachments[0], path: 'relative' }] } }
    ],
    [
      'attachment bytes',
      { payload: { ...validPayload, attachments: [{ ...validPayload.attachments[0], data: 'bytes' }] } }
    ],
    ['mentioned models', { payload: { ...validPayload, mentionedModels: ['bad-id'] } }]
  ])('rejects a malformed enqueue %s before main can store it', (_name, patch) => {
    expect(enqueue.safeParse({ topicId: 'topic-1', draft: validDraft, payload: validPayload, ...patch }).success).toBe(
      false
    )
  })

  it('preserves the original reasoning choice separately from the queued request effort', () => {
    const input = {
      topicId: 'topic-1',
      draft: validDraft,
      payload: { ...validPayload, reasoningEffort: 'low', reasoningEffortSelection: 'default' }
    }
    expect(enqueue.parse(input).payload).toMatchObject({
      reasoningEffort: 'low',
      reasoningEffortSelection: 'default'
    })
    expect(
      enqueue.safeParse({ ...input, payload: { ...input.payload, reasoningEffortSelection: 'turbo' } }).success
    ).toBe(false)
  })

  it('rejects a malformed outgoing edit before main can change the queue', () => {
    const outgoing = { id, draft: validDraft, payload: { ...validPayload, userMessageParts: null } }
    expect(beginEdit.safeParse({ topicId: 'topic-1', id, outgoing }).success).toBe(false)
  })

  it('accepts prePublishedPart on queued attachments and rejects malformed file parts', () => {
    const withPrePublished = {
      topicId: 'topic-1',
      draft: validDraft,
      payload: {
        ...validPayload,
        attachments: [
          {
            fileTokenSourceId: 'remote-1',
            previewUrl: 'file:///internal/remote-1.txt',
            name: 'remote.txt',
            origin_name: 'remote.txt',
            ext: '.txt',
            size: 10,
            type: 'document',
            prePublishedPart: {
              type: 'file',
              url: 'file:///internal/remote-1.txt',
              mediaType: 'text/plain',
              filename: 'remote.txt'
            }
          }
        ]
      }
    }
    expect(enqueue.safeParse(withPrePublished).success).toBe(true)

    const withBadPrePublished = {
      ...withPrePublished,
      payload: {
        ...withPrePublished.payload,
        attachments: [{ ...withPrePublished.payload.attachments[0], prePublishedPart: { type: 'text', text: 'bad' } }]
      }
    }
    expect(enqueue.safeParse(withBadPrePublished).success).toBe(false)

    // Reject non-file:// URLs, empty media types, and malformed fileEntryId metadata.
    const withHttpUrl = {
      ...withPrePublished,
      payload: {
        ...withPrePublished.payload,
        attachments: [
          {
            ...withPrePublished.payload.attachments[0],
            prePublishedPart: {
              type: 'file',
              url: 'https://evil.example/payload.txt',
              mediaType: 'text/plain',
              filename: 'remote.txt'
            }
          }
        ]
      }
    }
    expect(enqueue.safeParse(withHttpUrl).success).toBe(false)

    const withBadFileEntryId = {
      ...withPrePublished,
      payload: {
        ...withPrePublished.payload,
        attachments: [
          {
            ...withPrePublished.payload.attachments[0],
            prePublishedPart: {
              type: 'file',
              url: 'file:///internal/remote-1.txt',
              mediaType: 'text/plain',
              filename: 'remote.txt',
              providerMetadata: { cherry: { fileEntryId: '../escape' } }
            }
          }
        ]
      }
    }
    expect(enqueue.safeParse(withBadFileEntryId).success).toBe(false)
  })
})
