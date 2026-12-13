import { describe, expect, it } from 'vitest'

import {
  agentAuthorizationSchema,
  agentAvatarSchema,
  agentEventSchema,
  agentMethods,
  encodeAgentCommand,
  interactionFormSchema,
  interactionResponseSchema,
  messageSchema
} from '../src/agent'
import { checkpointItemSchema } from '../src/agent/checkpoints'
import {
  connectionMethods,
  jsonRpcNotificationSchema,
  jsonRpcRequestSchema,
  negotiateProtocol,
  p2pMethods
} from '../src/index'

describe('remote contracts', () => {
  it('advertises optional, positive integer avatar support', () => {
    const hello = connectionMethods(agentAuthorizationSchema)['connection.hello'].result
    const legacy = { protocolVersion: 1, limits: {}, heartbeatMs: 20_000 }
    expect(hello.parse(legacy)).not.toHaveProperty('agentAvatarsVersion')
    expect(hello.parse({ ...legacy, agentAvatarsVersion: 1 }).agentAvatarsVersion).toBe(1)
    for (const agentAvatarsVersion of [0, 1.5, '1']) {
      expect(hello.safeParse({ ...legacy, agentAvatarsVersion }).success).toBe(false)
    }
  })

  it('validates optional theme-specific avatar digests in the Agent catalog', () => {
    const lightDigest = 'a'.repeat(64)
    const darkDigest = 'b'.repeat(64)
    const avatar = { mediaType: 'image/webp', lightDigest, darkDigest }
    expect(agentAvatarSchema.parse(avatar)).toEqual(avatar)
    expect(agentAvatarSchema.parse({ mediaType: 'image/png', lightDigest })).not.toHaveProperty('darkDigest')
    expect(agentAvatarSchema.safeParse({ ...avatar, mediaType: 'image/svg+xml' }).success).toBe(false)
    expect(agentAvatarSchema.safeParse({ ...avatar, darkDigest: 'logo.webp' }).success).toBe(false)

    const result = agentMethods['agent.agents.list'].result
    const agent = { agentId: 'local', name: 'Local Agent', emoji: '🤖' }
    expect(result.parse({ items: [agent, { ...agent, avatar }], nextCursor: null }).items).toEqual([
      agent,
      { ...agent, avatar }
    ])
    expect(
      result.safeParse({ items: [{ ...agent, avatar: { ...avatar, lightDigest: 'A'.repeat(64) } }], nextCursor: null })
        .success
    ).toBe(false)
  })

  it('bounds avatar reads and only accepts a digest as input', () => {
    const { params, result } = agentMethods['agent.avatars.read']
    const digest = 'a'.repeat(64)
    expect(params.parse({ digest })).toEqual({ digest })
    expect(params.safeParse({ digest, path: 'avatar.webp' }).success).toBe(false)
    expect(params.safeParse({ digest: '../avatar.webp' }).success).toBe(false)
    const payload = { digest, mediaType: 'image/webp', dataBase64: 'a'.repeat(60_000), byteLength: 45_000 }
    expect(result.parse(payload)).toEqual(payload)
    for (const invalid of [
      { dataBase64: '' },
      { dataBase64: 'a'.repeat(60_001) },
      { byteLength: 45_001 },
      { byteLength: 0 },
      { byteLength: 1.5 },
      { mediaType: 'image/jpeg' },
      { digest: 'a'.repeat(63) }
    ]) {
      expect(result.safeParse({ ...payload, ...invalid }).success).toBe(false)
    }
  })

  it('accepts an optional nonnegative integer user turn count', () => {
    const result = agentMethods['agent.messages.list'].result
    const page = { items: [], nextCursor: null }
    expect(result.parse(page)).not.toHaveProperty('userTurnCount')
    for (const userTurnCount of [0, 128]) {
      expect(result.parse({ ...page, userTurnCount }).userTurnCount).toBe(userTurnCount)
    }
    for (const userTurnCount of [-1, 0.5, '1']) {
      expect(result.safeParse({ ...page, userTurnCount }).success).toBe(false)
    }
  })

  it('bounds P2P signaling and restricts it to direct ICE and one data channel', () => {
    const offer = p2pMethods['p2p.offer'].params
    const sdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'
    expect(offer.safeParse({ sdp }).success).toBe(true)
    expect(offer.safeParse({ sdp: sdp + 'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' }).success).toBe(false)
    expect(offer.safeParse({ sdp: sdp + 'a=candidate:1 1 UDP 1 192.0.2.1 9 typ host\r\n' }).success).toBe(false)
    expect(offer.safeParse({ sdp: sdp + 'a=' + '中'.repeat(12_000) }).success).toBe(false)

    const exchange = p2pMethods['p2p.exchange'].result
    const candidate = { candidate: 'candidate:1 1 UDP 1 192.0.2.1 9 typ host', sdpMid: '0', sdpMLineIndex: 0 }
    expect(exchange.safeParse({ candidates: [candidate, null] }).success).toBe(true)
    expect(exchange.safeParse({ candidates: Array(9).fill(candidate) }).success).toBe(false)
    expect(
      exchange.safeParse({ candidates: [{ ...candidate, candidate: candidate.candidate.replace('host', 'relay') }] })
        .success
    ).toBe(false)
  })

  it('accepts explicit paged message summaries without admitting partial messages into recovery', () => {
    const method = agentMethods['agent.messages.list']
    const params = { sessionId: 's', historyRevision: '1', partsMode: 'paged' }
    expect(method.params.parse(params)).toEqual(params)
    expect(method.params.safeParse({ ...params, partsMode: 'truncated' }).success).toBe(false)
    const summary = { messageId: 'm', revision: '1', role: 'assistant', status: 'success', partsMode: 'paged' }
    expect(method.result.parse({ items: [summary], nextCursor: null }).items).toEqual([summary])
    expect(method.result.safeParse({ items: [{ ...summary, partIds: [] }], nextCursor: null }).success).toBe(false)
    expect(method.result.safeParse({ items: [{ ...summary, status: 'error' }], nextCursor: null }).success).toBe(false)
    expect(messageSchema.safeParse(summary).success).toBe(false)
    expect(checkpointItemSchema.safeParse({ kind: 'message', value: summary }).success).toBe(false)
    const legacy = { messageId: 'm', revision: '1', role: 'assistant', status: 'success', partIds: ['p'] }
    expect(method.result.parse({ items: [legacy], nextCursor: null }).items).toEqual([legacy])
    expect(method.params.parse({ sessionId: 's', historyRevision: '1' })).toEqual({
      sessionId: 's',
      historyRevision: '1'
    })
    const hello = connectionMethods(agentAuthorizationSchema)['connection.hello'].result
    expect(
      hello.parse({ protocolVersion: 1, limits: {}, heartbeatMs: 20000 }).agentMessageSummariesVersion
    ).toBeUndefined()
    expect(
      hello.parse({ protocolVersion: 1, limits: {}, heartbeatMs: 20000, agentMessageSummariesVersion: 1 })
        .agentMessageSummariesVersion
    ).toBe(1)
    expect(
      hello.safeParse({ protocolVersion: 1, limits: {}, heartbeatMs: 20000, agentMessageSummariesVersion: 0 }).success
    ).toBe(false)
  })

  it('keeps old hello replies compatible and bounds address handoff to approved domains and valid endpoints', () => {
    const methods = connectionMethods(agentAuthorizationSchema)
    expect(
      methods['connection.hello'].result.parse({ protocolVersion: 1, limits: {}, heartbeatMs: 20000 })
        .connectionEndpointsVersion
    ).toBeUndefined()
    const handoff = methods['connection.endpoints']
    expect(handoff.params.safeParse({ domain: 'admin' }).success).toBe(false)
    const endpoint = { host: 'desktop.example.com', port: 23333, security: 'ws' }
    expect(handoff.result.parse({ desktopIdentity: 'desktop', endpoints: [endpoint] }).endpoints).toEqual([endpoint])
    expect(handoff.result.safeParse({ desktopIdentity: 'desktop', endpoints: Array(33).fill(endpoint) }).success).toBe(
      false
    )
    expect(
      handoff.result.safeParse({
        desktopIdentity: 'desktop',
        endpoints: [{ ...endpoint, host: 'user:secret@desktop.example.com' }]
      }).success
    ).toBe(false)
  })
  it('preserves null request IDs without treating a missing ID as a request', () => {
    const envelope = { jsonrpc: '2.0', method: 'connection.ping', params: { nonce: 'a' } }
    expect(jsonRpcRequestSchema.safeParse(envelope).success).toBe(false)
    expect(jsonRpcNotificationSchema.safeParse(envelope).success).toBe(true)
    expect(jsonRpcRequestSchema.parse({ ...envelope, id: null }).id).toBeNull()
    expect(jsonRpcNotificationSchema.safeParse({ ...envelope, id: null }).success).toBe(false)
  })

  it('accepts old catalogs and preserves bounded Unicode avatar text', () => {
    const result = agentMethods['agent.agents.list'].result
    expect(result.parse({ items: [{ agentId: 'a', name: 'Agent' }], nextCursor: null }).items[0].emoji).toBeUndefined()
    expect(
      result.parse({ items: [{ agentId: 'a', name: 'Agent', emoji: '🧑🏽‍💻' }], nextCursor: null }).items[0].emoji
    ).toBe('🧑🏽‍💻')
    for (const emoji of ['', ' ', 'x'.repeat(65), '\ud800']) {
      expect(result.safeParse({ items: [{ agentId: 'a', name: 'Agent', emoji }], nextCursor: null }).success).toBe(
        false
      )
    }
  })

  it('selects only an explicitly offered and implemented whole protocol', () => {
    expect(negotiateProtocol({ protocolVersions: [1, 3] }, { protocolVersions: [1, 2] })).toEqual({
      ok: true,
      selection: { protocolVersion: 1 }
    })
    expect(negotiateProtocol({ protocolVersions: [3] }, { protocolVersions: [1, 2] }).ok).toBe(false)
    expect(() => negotiateProtocol({ protocolVersions: [] }, { protocolVersions: [1] })).toThrow()
  })

  it('rejects unknown mutation fields and noncanonical revisions', () => {
    const params = { commandId: 'c1', sessionId: 's1', text: 'hello', expectedIdleRevision: '7' }
    expect(agentMethods['agent.messages.send'].params.parse(params)).toEqual(params)
    expect(agentMethods['agent.messages.send'].params.safeParse({ ...params, steer: true }).success).toBe(false)
    expect(
      agentMethods['agent.messages.send'].params.safeParse({ ...params, expectedIdleRevision: '07' }).success
    ).toBe(false)
  })

  it('canonicalizes command identity without losing execution preconditions or Unicode', () => {
    const input = { commandId: 'c1', sessionId: 's1', text: '你好🌍', expectedIdleRevision: '7' }
    const encoded = encodeAgentCommand('agent.messages.send', input)
    expect(new TextDecoder().decode(encoded)).toBe(
      '{"method":"agent.messages.send","params":{"expectedIdleRevision":"7","sessionId":"s1","text":"你好🌍"}}'
    )
    expect(encodeAgentCommand('agent.messages.send', { ...input, commandId: 'other' })).toEqual(encoded)
    expect(encodeAgentCommand('agent.messages.send', { ...input, expectedIdleRevision: '8' })).not.toEqual(encoded)
    expect(() => encodeAgentCommand('agent.messages.send', { ...input, text: '\ud800' })).toThrow()
  })

  it('validates authorization results instead of accepting an arbitrary peer object', () => {
    const methods = connectionMethods(agentAuthorizationSchema)
    expect(
      methods['connection.authenticate'].result.safeParse({
        deviceId: 'd1',
        authorization: { domain: 'agent' },
        accessToken: 't',
        expiresAt: '2026-09-21T08:00:00Z'
      }).success
    ).toBe(false)
  })
})

describe('question and workspace command contracts', () => {
  const target = {
    commandId: 'c',
    sessionId: 's',
    interactionId: 'i',
    expectedRevision: '1',
    expectedExecutionId: 'e',
    inputDigest: 'a'.repeat(64)
  }
  it('keeps answers in command identity and rejects mixed or oversized response shapes', () => {
    const params = { ...target, response: { kind: 'answer' as const, answers: { '目录？': '项目🌍' } } }
    const schema = agentMethods['agent.interactions.respond'].params
    expect(schema.parse(params)).toEqual(params)
    expect(schema.safeParse({ ...params, decision: 'approve' }).success).toBe(false)
    expect(schema.safeParse({ ...target, response: { kind: 'approve', answers: { q: 'x' } } }).success).toBe(false)
    expect(schema.safeParse({ ...target, response: { kind: 'answer', answers: {} } }).success).toBe(false)
    expect(
      schema.safeParse({ ...target, response: { kind: 'answer', answers: { q: 'x'.repeat(8193) } } }).success
    ).toBe(false)
    expect(encodeAgentCommand('agent.interactions.respond', params)).not.toEqual(
      encodeAgentCommand('agent.interactions.respond', {
        ...params,
        response: { kind: 'answer', answers: { '目录？': 'different' } }
      })
    )
    expect(schema.parse({ ...target, decision: 'approve' })).toEqual({ ...target, decision: 'approve' })
  })

  it('advertises forms additively and decodes inline or referenced details with lightweight summaries', () => {
    const hello = connectionMethods(agentAuthorizationSchema)['connection.hello'].result
    const base = { protocolVersion: 1, limits: {}, heartbeatMs: 20_000 }
    expect(hello.parse(base).agentInteractionFormsVersion).toBeUndefined()
    expect(hello.parse({ ...base, agentInteractionFormsVersion: 1 }).agentInteractionFormsVersion).toBe(1)
    expect(hello.safeParse({ ...base, agentInteractionFormsVersion: '1' }).success).toBe(false)
    expect(hello.safeParse({ ...base, agentInteractionFormsVersion: 0 }).success).toBe(false)

    const summary = {
      interactionId: 'i',
      revision: '1',
      executionId: 'e',
      toolCallId: 't',
      inputDigest: 'a'.repeat(64),
      status: 'pending',
      summary: 'AskUserQuestion',
      toolName: 'AskUserQuestion',
      hasForm: true
    }
    const form = interactionFormSchema.parse({
      version: 1,
      formType: 'question',
      title: 'Questions',
      presentation: 'stepper',
      steps: [{ id: 'one', title: 'Details', fieldIds: ['email', 'items'] }],
      notices: [{ tone: 'warning', text: 'Required for delivery' }],
      blocks: [
        { kind: 'text', text: 'Text' },
        { kind: 'markdown', text: '## Notes' },
        { kind: 'code', language: 'sh', text: 'pwd' },
        { kind: 'json', value: { before: null, after: true } },
        { kind: 'kv', entries: [{ label: 'from', value: 'Agent' }] }
      ],
      fields: [
        { id: 'email', label: 'Email', kind: 'text', format: 'email', minLength: 2, maxLength: 64 },
        { id: 'note', label: 'Note', kind: 'text', multiline: true, collapsible: true },
        { id: 'count', label: 'Count', kind: 'integer', minimum: 1, maximum: 4, defaultValue: 2 },
        { id: 'ratio', label: 'Ratio', kind: 'number', defaultValue: 0.5 },
        { id: 'enabled', label: 'Enabled', kind: 'boolean', defaultValue: false },
        {
          id: 'items',
          label: 'Items',
          kind: 'select',
          multiple: true,
          options: [{ value: 'a', label: 'A' }],
          customText: { mode: 'note' }
        }
      ],
      actions: [
        { id: 'cancel', label: 'Cancel', labelKey: 'cancel', tone: 'secondary', submitMode: 'always', isDismiss: true },
        { id: 'submit', label: 'Submit', labelKey: 'submit', tone: 'primary', submitMode: 'validate-required' }
      ],
      dismissActionId: 'cancel'
    })
    const ref = {
      contentId: 'm:approval:i:form',
      revision: '1',
      byteLength: '5000',
      mediaType: 'application/json',
      sha256: 'b'.repeat(64)
    }
    const get = agentMethods['agent.interactions.get'].result
    const input = { text: '{}' }
    expect(get.parse({ interaction: { ...summary, input, form } }).interaction.form).toEqual(form)
    expect(get.parse({ interaction: { ...summary, input, form: { ref } } }).interaction.form).toEqual({ ref })
    expect(get.parse({ interaction: { ...summary, input } }).interaction.form).toBeUndefined()
    expect(get.safeParse({ interaction: { ...summary, input, form: { ...form, version: 2 } } }).success).toBe(false)
    expect(get.safeParse({ interaction: { ...summary, input, form: { ...form, actions: [] } } }).success).toBe(false)
    expect(
      get.safeParse({ interaction: { ...summary, input, form: { ref: { ...ref, sha256: 'invalid' } } } }).success
    ).toBe(false)
    expect(agentEventSchema.parse({ seq: '1', kind: 'interaction.updated', payload: summary }).payload).toEqual(summary)
    expect(checkpointItemSchema.parse({ kind: 'interaction', value: summary }).value).toEqual(summary)
  })

  it('validates submission values and binds both values and action to a durable command', () => {
    const response = {
      kind: 'submit' as const,
      actionId: 'custom-option',
      values: { note: 'more', ratio: 0.25, enabled: false, tags: ['one'], choice: { selected: ['a'], text: 'extra' } }
    }
    const schema = agentMethods['agent.interactions.respond'].params
    expect(schema.parse({ ...target, response })).toEqual({ ...target, response })
    expect(interactionResponseSchema.parse({ kind: 'submit', actionId: 'cancel' })).toEqual({
      kind: 'submit',
      actionId: 'cancel'
    })
    for (const invalid of [
      { ...response, actionId: '' },
      { ...response, values: { note: null } },
      { ...response, values: { tags: ['one', 2] } },
      { ...response, values: { choice: { selected: ['a'], text: 'extra', injected: true } } },
      { ...response, values: { note: '\ud800' } },
      { ...response, reason: 'legacy' }
    ]) {
      expect(interactionResponseSchema.safeParse(invalid).success).toBe(false)
    }
    const original = encodeAgentCommand('agent.interactions.respond', { ...target, response })
    const encode = (next: typeof response) =>
      encodeAgentCommand('agent.interactions.respond', { ...target, response: next })
    expect(encode({ ...response, actionId: 'another-option' })).not.toEqual(original)
    expect(encode({ ...response, values: { ...response.values, enabled: true } })).not.toEqual(original)
  })
  it('binds creation retries to the selected provider as well as the model', () => {
    const create = { commandId: 'c', agentId: 'a', workspaceId: 'w' }
    const encode = (providerId: string) =>
      encodeAgentCommand('agent.sessions.create', { ...create, model: { providerId, modelId: 'same-name' } })
    expect(encode('first')).not.toEqual(encode('second'))
    expect(encode('first')).not.toEqual(encodeAgentCommand('agent.sessions.create', create))
  })

  it('separates registered and system creation without accepting paths or ambiguous destinations', () => {
    const schema = agentMethods['agent.sessions.create'].params
    const base = { commandId: 'c', agentId: 'a' }
    for (const destination of [
      { workspace: { kind: 'system' } },
      { workspace: { kind: 'registered', id: 'w' } },
      { workspaceId: 'w' }
    ])
      expect(schema.parse({ ...base, ...destination })).toEqual({ ...base, ...destination })
    for (const destination of [
      {},
      { workspace: { kind: 'system', path: '/tmp' } },
      { workspace: { kind: 'registered' } },
      { workspaceId: 'w', workspace: { kind: 'system' } }
    ])
      expect(schema.safeParse({ ...base, ...destination }).success).toBe(false)
    expect(
      agentMethods['agent.workspaces.list'].result.parse({ items: [], nextCursor: null }).systemWorkspace
    ).toBeUndefined()
  })
})
