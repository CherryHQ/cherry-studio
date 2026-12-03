import assert from 'node:assert/strict'
import test from 'node:test'

import { ExtractionQueue, extractAndSave, reviseMemory } from '../dist/index.mjs'
import { fixture } from './host.mjs'

export const model = {
  id: 'fixture',
  countTokens: () => 32,
  contextWindow: 16000,
  async generate() {
    return {
      finishReason: 'stop',
      text: JSON.stringify({
        outcome: 'candidates',
        reason: 'preference',
        candidates: [
          {
            text: 'I prefer tea',
            subject: 'user',
            scope: 'personal',
            kind: 'preference',
            conditions: '',
            time: '',
            usefulness: 'drink recommendation',
            action: 'add',
            reason: 'explicit',
            evidence: [{ messageId: 'u', quote: 'I prefer tea' }],
            existing: []
          }
        ]
      })
    }
  }
}
void test('user quotes must belong to the authorized snapshot', async () => {
  const { store, access, approve } = fixture()
  const message = { id: 'u', version: '1', role: 'user', createdAt: 0, text: 'I prefer tea' }
  const window = { hash: 'v', timeZone: 'UTC', conversationId: 'c', kind: 'chat', messages: [message] }
  const run = () => extractAndSave(store, access, window, model, new AbortController().signal, async () => {}, approve)
  await run()
  assert.match((await store.read(access, 'MEMORY.md')).content, /I prefer tea/)
  message.text = 'Something else'
  await assert.rejects(run, /output/)
})
void test('alternative Markdown list markers preserve exact duplicate detection', async () => {
  for (const marker of ['+', '1.', '2)']) {
    const { store, access, approve } = fixture()
    const { receipt } = await store.read(access, '.memories/topic.md')
    await store.commit(access, [{ kind: 'write', receipt, content: marker + ' I prefer tea' }], 'controlled', approve)
    const messages = [{ id: 'u', version: '1', role: 'user', createdAt: 0, text: 'I prefer tea' }]
    await extractAndSave(
      store,
      access,
      { hash: 'v', timeZone: 'UTC', conversationId: 'c', kind: 'chat', messages },
      model,
      new AbortController().signal,
      async () => {},
      approve
    )
    assert.equal((await store.read(access, 'MEMORY.md')).content, null)
  }
})
for (const action of ['add', 'correct']) {
  void test('retired dated additions do not interfere with a separate ' + action, async () => {
    const { store, access, files, approve } = fixture()
    const text = 'I currently prefer tea'
    const anchored = text + ' (stated: 2025-03-15)'
    const source = { kind: 'chat', conversationId: 'c', messageId: 'u', sourceVersion: '1' }
    const createdAt = Date.UTC(2025, 2, 15)
    const history = reviseMemory(
      '- ' + anchored + '\n- I prefer mornings\n',
      [
        {
          quote: anchored,
          text: 'I prefer water',
          reason: 'changed',
          recordedAt: new Date(createdAt).toISOString(),
          sources: [source]
        }
      ],
      () => 'revision'
    )
    files.set('MEMORY.md', new TextEncoder().encode(history))
    const response = JSON.parse((await model.generate()).text)
    const fresh = response.candidates[0]
    fresh.text = 'I prefer evenings'
    fresh.evidence[0].quote = fresh.text
    response.candidates.unshift({ ...fresh, text, evidence: [{ messageId: 'u', quote: text }] })
    if (action === 'correct') {
      Object.assign(fresh, {
        action,
        correction: 'changed',
        existing: [{ path: 'MEMORY.md', quote: 'I prefer mornings' }]
      })
    }
    const messages = [{ id: 'u', version: '1', role: 'user', createdAt, text: text + '. ' + fresh.text }]
    const { proposal } = await extractAndSave(
      store,
      access,
      { kind: 'chat', conversationId: 'c', hash: 'v', timeZone: 'UTC', messages },
      { ...model, generate: async () => ({ finishReason: 'stop', text: JSON.stringify(response) }) },
      new AbortController().signal,
      async () => {},
      approve
    )
    assert.deepEqual(
      proposal.candidates.map(({ action }) => action),
      ['insufficient', action]
    )
    const { content } = await store.read(access, 'MEMORY.md')
    assert.ok(content.includes('- ' + JSON.stringify(fresh.text)))
    assert.ok(!content.includes('- ' + JSON.stringify(anchored)))
  })
}
void test('ordinary restart resumes registered turns at local 21:00', async () => {
  let saved,
    at = new Date(2025, 0, 1, 20, 59).getTime()
  const states = {
    async update(key, fn) {
      const r = fn(saved ? JSON.parse(saved) : undefined)
      saved = JSON.stringify(r.state)
      return r.value
    }
  }
  const q = new ExtractionQueue(states, () => at)
  await q.recordSubmission('c', 'u', 'v')
  await q.admit(
    'c',
    { userId: 'u', responseId: 'r', createdAt: at, inputVersion: 'v', responseVersion: 'v' },
    new Set(['u'])
  )
  assert.equal(await q.due('c'), undefined)
  at += 60000
  const restarted = new ExtractionQueue(states, () => at)
  const due = await restarted.due('c')
  assert.equal(due.end, 'u')
  await restarted.finish('c', due.generation, due.end)
  assert.equal(await restarted.due('c'), undefined)
})
for (const recover of [false, true]) {
  void test('settlement preserves preview receipts and distinguishes invalid turns, recovery=' + recover, async () => {
    let saved
    const states = {
      async update(_, fn) {
        const next = fn(saved ? JSON.parse(saved) : undefined)
        saved = JSON.stringify(next.state)
        return next.value
      }
    }
    const queue = new ExtractionQueue(states, () => 0)
    const ids = new Set()
    for (let i = 0; i < 16; i++) {
      const id = 'u' + i
      if (i === 8) {
        const first = await queue.due('c')
        await queue.finish('c', first.generation, first.end)
      }
      ids.add(id)
      await queue.recordSubmission('c', id, 'v')
      await queue.admit(
        'c',
        { userId: id, responseId: 'r' + i, inputVersion: 'v', responseVersion: 'v', createdAt: i },
        ids
      )
    }
    const due = await queue.due('c')
    const processed = new Set([...ids].slice(10))
    const valid = new Set([...ids].filter((id) => id !== 'u9'))
    if (recover) {
      await queue.prepare('c', due.generation, 'source', [], processed, valid)
      await new ExtractionQueue(states, () => 0).finish('c', due.generation, due.end)
    } else await queue.finish('c', due.generation, due.end, processed, valid)
    assert.deepEqual(JSON.parse(saved).budgetSkipped, ['u8'])
    assert.deepEqual(
      (await queue.admissions('c')).turns.map((t) => t.userId),
      [...valid]
    )
    assert.equal(await queue.due('c'), undefined)
  })
}
for (const reason of ['changed', 'corrected', 'qualified'])
  void test('correction preserves history and hides duplicates: ' + reason, async () => {
    const { store, access, approve } = fixture()
    for (const path of ['MEMORY.md', '.memories/topic.md']) {
      const { receipt } = await store.read(access, path)
      await store.commit(access, [{ kind: 'write', receipt, content: '- tea\n' }], 'controlled', approve)
    }
    const source = {
      kind: 'chat',
      conversationId: 'c',
      hash: 'v',
      timeZone: 'America/Los_Angeles',
      messages: [{ id: 'u', version: '1', role: 'user', createdAt: Date.UTC(2025, 0, 2), text: 'I prefer water today' }]
    }
    const corrected = {
      ...model,
      async generate() {
        const { text } = await model.generate()
        const output = JSON.parse(text)
        Object.assign(output.candidates[0], {
          action: 'correct',
          correction: reason,
          time: 'today',
          text: 'I prefer water today',
          evidence: [{ messageId: 'u', quote: 'I prefer water today' }],
          existing: [{ path: 'MEMORY.md', quote: 'tea' }]
        })
        return { finishReason: 'stop', text: JSON.stringify(output) }
      }
    }
    const { result } = await extractAndSave(
      store,
      access,
      source,
      corrected,
      new AbortController().signal,
      async () => {},
      approve
    )
    assert.equal(result.files[0].outcome, 'applied')
    assert.doesNotMatch((await store.modelRead(access, '.memories/topic.md')).content, /tea/)
    const [revision] = await store.revisions(access)
    assert.equal(revision.retirement.reason, reason)
    assert.match(revision.retirement.replacement, /2025-01-01/)
    assert.equal(revision.retirement.sources[0].sourceVersion, '1')
  })
