import { expect, it } from 'vitest'

import { CodexSession } from '../src/session'
import { createPeer } from './peer'

const astra = {
  id: 'gpt-6.3-astra',
  model: 'gpt-6.3-astra',
  displayName: 'GPT-6.3-Astra',
  supportedReasoningEfforts: [
    { reasoningEffort: 'low' },
    { reasoningEffort: 'medium' },
    { reasoningEffort: 'high' },
    { reasoningEffort: 'xhigh' },
    { reasoningEffort: 'max' },
    { reasoningEffort: 'ultra' },
    { reasoningEffort: 'persistent' }
  ]
}

async function open(model: string, modelProvider = 'cherry-studio', models = [astra]) {
  const peer = createPeer()
  const opened = CodexSession.open(
    { cwd: '/workspace', model, modelProvider, headless: false, signal: new AbortController().signal },
    {
      connect: (_args, handlers) => peer.connect(handlers),
      approve: async () => ({ approved: false }),
      emit: () => {}
    }
  )
  await peer.handshake()
  peer.send({ id: (await peer.read()).id, result: { data: models } })
  const request = await peer.read()
  expect(request).toMatchObject({ method: 'thread/start', params: { model, modelProvider } })
  peer.send({ id: request.id, result: { thread: { id: 'thread' }, model, reasoningEffort: 'ultra' } })
  return { peer, session: await opened }
}

it.each(['provider:GPT/gpt-6.3-astra', 'provider:gpt-6.3-astra'])(
  'exposes advertised efforts for %s and sends the chosen effort without rewriting the model',
  async (model) => {
    const { peer, session } = await open(model)
    try {
      expect(session.info.activeModel?.id).toBe(model)
      expect(session.info.thoughtLevel).toMatchObject({ modelId: model, currentValue: 'ultra' })
      expect(session.info.thoughtLevel?.options.map(({ value }) => value)).toContain('persistent')
      session.setThoughtLevel('codex-effort', 'persistent')
      const sent = session.send([{ type: 'text', text: 'hello' }])
      const turn = await peer.read()
      expect(turn).toMatchObject({ method: 'turn/start', params: { effort: 'persistent' } })
      expect(turn.params).not.toHaveProperty('model')
      peer.send({ id: turn.id, result: { turn: { id: 'turn' } } })
      await sent
    } finally {
      peer.close()
    }
  }
)

it('prefers an exact gateway catalog entry over a raw model with the same suffix', async () => {
  const model = 'provider:GPT/gpt-6.3-astra'
  const { peer, session } = await open(model, 'cherry-studio', [
    astra,
    { ...astra, id: model, model, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }
  ])
  try {
    expect(session.info.thoughtLevel?.options.map(({ value }) => value)).toEqual(['default', 'high'])
  } finally {
    peer.close()
  }
})

it.each([
  { model: 'provider:GPT/unknown', provider: 'cherry-studio', models: [astra] },
  { model: 'provider:GPT/gpt-6.3-astra', provider: 'other-provider', models: [astra] },
  { model: 'GPT/gpt-6.3-astra', provider: 'cherry-studio', models: [astra] },
  {
    model: 'provider:GROUP/GPT/gpt-6.3-astra',
    provider: 'cherry-studio',
    models: [astra, { ...astra, id: 'GPT/gpt-6.3-astra', model: 'GPT/gpt-6.3-astra' }]
  },
  {
    model: 'provider:GPT/gpt-6.3-astra',
    provider: 'cherry-studio',
    models: [{ ...astra, model: 'a-different-model' }]
  }
])('does not infer effort for an unknown, ambiguous, or unrelated model: $model / $provider', async (scenario) => {
  const { peer, session } = await open(scenario.model, scenario.provider, scenario.models)
  try {
    expect(session.info.thoughtLevel).toBeUndefined()
    expect(() => session.setThoughtLevel('codex-effort', 'high')).toThrow()
  } finally {
    peer.close()
  }
})
