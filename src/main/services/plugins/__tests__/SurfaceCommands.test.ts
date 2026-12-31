import { expect, it, vi } from 'vitest'

import type { SurfaceCommand, SurfaceProvider, SurfaceSnapshot } from '@cherrystudio/plugin-sdk/server'
import { surfaceInvocation, surfaceReading } from '@shared/utils/pluginSurfaces'

import { SurfacePublication } from '../SurfacePublication'

const owner = { windowId: 'a', instance: 'form' }
const scope = { sessionId: 's', workspaceId: 'project', environmentId: null, workspacePath: '/repo', locale: 'en-us' }
const signal = new AbortController().signal
const submission = { id: 'checkout', values: { message: 'Review', files: ['item'] } }

function fixture() {
  let allowed = true
  let identity = 'account-a'
  const write = vi.fn(async () => ({ status: 'success' as const, message: 'Done' }))
  const prepare = vi.fn<SurfaceCommand['prepare']>(async () => write)
  const commit: SurfaceCommand = {
    kind: 'command',
    ref: 'save',
    form: 'checkout',
    fields: ['message', 'files'],
    permission: 'workspace.register',
    prepare
  }
  const snapshot: SurfaceSnapshot = {
    summary: {
      elements: [
        {
          type: 'CheckboxGroup',
          id: 'item',
          props: { name: 'files', options: ['item'], defaultValue: ['item'], required: true }
        },
        { type: 'Input', id: 'subject', props: { name: 'message', required: true } },
        { type: 'Button', id: 'inspect', props: { label: 'Read', actionRef: 'diff' } },
        { type: 'Button', id: 'submit', props: { label: 'Save', actionRef: 'save' } }
      ]
    },
    actions: [
      {
        kind: 'host',
        ref: 'diff',
        request: { type: 'openDiffReview', sourceId: 'example', scopeId: 'work', filePath: 'README.md' }
      },
      commit
    ]
  }
  const read = vi.fn<SurfaceProvider['read']>(async () => snapshot)
  const rememberSelection = vi.fn()
  const publication = new SurfacePublication(
    {
      declaration: {
        summary: { id: 'changes', labelKey: 'Changes' },
        versionControl: { version: 1, diff: { id: 'example' } }
      },
      identity: async () => identity,
      read,
      rememberSelection
    },
    undefined,
    undefined,
    undefined,
    () => allowed
  )
  const load = () => publication.read(owner, scope, signal, ['summary'])
  return {
    publication,
    snapshot,
    read,
    write,
    prepare,
    rememberSelection,
    load,
    revoke: () => {
      allowed = false
    },
    switchAccount: () => {
      identity = 'account-b'
    }
  }
}

it('invokes an issued file or command without a page and never serializes its authority', async () => {
  const { publication, load, prepare, write, rememberSelection } = fixture()
  const reading = surfaceReading.parse(await load())
  expect(JSON.stringify(reading)).not.toContain('README.md')
  expect(JSON.stringify(reading)).not.toContain('workspace.register')
  const { revision } = reading
  await expect(publication.invoke(owner, { slot: 'summary', ref: 'diff', revision }, signal)).resolves.toEqual({
    kind: 'host',
    request: { type: 'openDiffReview', sourceId: 'example', scopeId: 'work', filePath: 'README.md' }
  })
  await expect(
    publication.invoke(owner, { slot: 'summary', ref: 'save', revision, form: submission }, signal)
  ).resolves.toMatchObject({ kind: 'command', result: { status: 'success' } })
  expect(prepare.mock.calls[0][0]).toEqual(submission.values)
  expect(write).toHaveBeenCalledOnce()
  expect(rememberSelection).not.toHaveBeenCalled()
  expect(publication.hasPages).toBe(false)
})

it('rejects foreign, stale and malformed form values before preparation', async () => {
  const { publication, load, prepare } = fixture()
  const { revision } = await load()
  const valid = { revision, slot: 'summary' as const, ref: 'save', form: submission }
  expect(surfaceInvocation.safeParse({ ...valid, method: 'commit' }).success).toBe(false)
  for (const values of [
    { files: ['item'] },
    { ...submission.values, message: '  ' },
    { ...submission.values, files: ['other'] },
    { ...submission.values, files: [] },
    { ...submission.values, files: ['item', 'item'] },
    { ...submission.values, path: '/other' }
  ])
    await expect(publication.invoke(owner, { ...valid, form: { id: submission.id, values } }, signal)).rejects.toThrow()
  await expect(publication.invoke(owner, { ...valid, form: { ...submission, id: 'new' } }, signal)).rejects.toThrow()
  await expect(publication.invoke(owner, { ...valid, slot: 'header' }, signal)).rejects.toThrow()
  await expect(publication.invoke({ ...owner, windowId: 'b' }, valid, signal)).rejects.toThrow()
  await expect(publication.invoke({ ...owner, instance: 'another' }, valid, signal)).rejects.toThrow()
  await expect(publication.invoke(owner, { ...valid, ref: 'diff' }, signal)).rejects.toThrow()
  await load()
  await expect(publication.invoke(owner, valid, signal)).rejects.toThrow()
  expect(prepare).not.toHaveBeenCalled()
})

it.each(['revoke', 'release', 'account', 'replace', 'dispose'] as const)(
  'revalidates after preparation on %s',
  async (change) => {
    const { publication, load, prepare, write, revoke, switchAccount } = fixture()
    const { revision } = await load()
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    prepare.mockImplementationOnce(async () => {
      started.resolve()
      await gate.promise
      return write
    })
    const action = publication.invoke(owner, { slot: 'summary', ref: 'save', form: submission, revision }, signal)
    await started.promise
    if (change === 'release') publication.release(owner)
    if (change === 'revoke') revoke()
    if (change === 'account') switchAccount()
    if (change === 'replace') await load()
    if (change === 'dispose') publication.dispose()
    gate.resolve()
    await expect(action).rejects.toThrow()
    expect(write).not.toHaveBeenCalled()
  }
)

it('keeps writes single-flight across reads and drops the bindings of a removed slot immediately', async () => {
  const { publication, load, write, read } = fixture()
  const { revision } = await load()
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  write.mockImplementationOnce(async () => {
    started.resolve()
    await gate.promise
    return { status: 'success', message: 'Done' }
  })
  const gesture = { slot: 'summary' as const, ref: 'save', form: submission, revision }
  const submissionResult = publication.invoke(owner, gesture, signal)
  await started.promise
  const second = await load()
  await expect(publication.invoke(owner, { ...gesture, revision: second.revision }, signal)).rejects.toThrow()
  gate.resolve()
  await expect(submissionResult).resolves.toMatchObject({ result: { status: 'success' } })
  expect(write).toHaveBeenCalledOnce()
  const waiting = Promise.withResolvers<SurfaceSnapshot>()
  read.mockImplementationOnce(() => waiting.promise)
  const shrinking = publication.read(owner, scope, signal, ['badge'])
  await expect(
    publication.invoke(owner, { slot: 'summary', ref: 'diff', revision: second.revision }, signal)
  ).rejects.toThrow()
  waiting.resolve({ actions: [] })
  await expect(shrinking).resolves.not.toHaveProperty('summary')
})

it('rejects a missing action and a native request for another source', async () => {
  const { read, snapshot, load } = fixture()
  read.mockResolvedValueOnce({ ...snapshot, actions: [snapshot.actions[1]] })
  await expect(load()).rejects.toThrow()
  read.mockResolvedValueOnce({
    ...snapshot,
    actions: [
      snapshot.actions[1],
      {
        kind: 'host',
        ref: 'diff',
        request: { type: 'openDiffReview', sourceId: 'other', scopeId: 'work', filePath: 'file' }
      }
    ]
  })
  await expect(load()).rejects.toThrow()
})

it('opens the exact comparison without a file and keeps the preview read-only', async () => {
  const { publication, read, load, snapshot } = fixture()
  const request = { type: 'openDiffReview', sourceId: 'example', scopeId: 'base' } as const
  const hint = { elements: [{ type: 'Text', id: 'total', props: { text: '+3' } }] } satisfies NonNullable<
    SurfaceSnapshot['summary']
  >
  const row = {
    ...snapshot,
    summary: { elements: [{ type: 'Button', id: 'open', props: { label: 'Changes', actionRef: 'open' } }] },
    summaryInline: { hint: { actionRef: 'open', content: hint } },
    actions: [{ kind: 'host', ref: 'open', request }]
  } satisfies SurfaceSnapshot
  read.mockResolvedValue(row)
  const current = await load()
  expect(current.summaryInline?.hint?.content.elements[0]).toMatchObject(hint.elements[0])
  expect(await publication.invoke(owner, { slot: 'summary', ref: 'open', revision: current.revision }, signal)).toEqual(
    { kind: 'host', request }
  )
  read.mockResolvedValue({ ...row, summaryInline: { hint: { actionRef: 'open', content: row.summary } } })
  expect((await load()).summaryInline?.hint).toBeUndefined()
  read.mockResolvedValue({ ...row, summaryInline: { hint: { actionRef: 'missing', content: hint } } })
  await expect(load()).rejects.toThrow()
})

it('validates structured summaryRow bindings, drops invalid hints without breaking controls, and rejects undeclared refs', async () => {
  const { publication, read, load, snapshot } = fixture()
  const request = { type: 'openDiffReview', sourceId: 'example', scopeId: 'base' } as const
  const hint = { elements: [{ type: 'Text', id: 'total', props: { text: 'Total +3' } }] } satisfies NonNullable<
    SurfaceSnapshot['summary']
  >
  const run = vi.fn(async () => ({ status: 'success' as const, message: 'Pushed' }))
  const rowSnapshot = {
    actions: [
      { kind: 'host', ref: 'open', request },
      { kind: 'command', ref: 'push', form: 'rev-1', fields: [], prepare: async () => run }
    ],
    summaryRow: {
      icon: { symbol: 'file-diff', tone: 'muted' },
      title: 'Changes',
      subtitle: 'vs main',
      trailing: [{ text: '+3', tone: 'success' }],
      actionRef: 'open',
      hint,
      menu: { label: 'Git actions', items: [{ id: 'push', label: 'Push', actionRef: 'push' }] }
    }
  } satisfies SurfaceSnapshot

  read.mockResolvedValue(rowSnapshot)
  const current = await load()
  expect(current.summaryRow?.title).toBe('Changes')
  expect(current.summaryRow?.hint?.elements[0]).toMatchObject(hint.elements[0])
  expect(await publication.invoke(owner, { slot: 'summary', ref: 'open', revision: current.revision }, signal)).toEqual(
    { kind: 'host', request }
  )
  expect(
    await publication.invoke(
      owner,
      { slot: 'summary', ref: 'push', revision: current.revision, form: { id: 'rev-1', values: {} } },
      signal
    )
  ).toEqual({ kind: 'command', result: { status: 'success', message: 'Pushed' } })
  expect(run).toHaveBeenCalledOnce()

  // Invalid interactive hint is dropped cleanly while keeping the structured row and bindings usable.
  read.mockResolvedValue({
    ...rowSnapshot,
    summaryRow: {
      ...rowSnapshot.summaryRow,
      hint: { elements: [{ type: 'Button', id: 'bad', props: { label: 'Bad', actionRef: 'open' } }] }
    }
  })
  const degraded = await load()
  expect(degraded.summaryRow?.hint).toBeUndefined()
  expect(degraded.summaryRow?.actionRef).toBe('open')

  // Reject mutually exclusive summary + summaryRow and undeclared executable actions.
  read.mockResolvedValue({ ...snapshot, summaryRow: rowSnapshot.summaryRow })
  await expect(load()).rejects.toThrow()
  read.mockResolvedValue({
    ...rowSnapshot,
    actions: [...rowSnapshot.actions, { kind: 'host', ref: 'undeclared', request }]
  })
  await expect(load()).rejects.toThrow('Invalid surface action')

  // Unbound row menu items degrade individually without breaking valid primary row bindings.
  read.mockResolvedValue({
    ...rowSnapshot,
    actions: [rowSnapshot.actions[0]]
  })
  const partialRow = await load()
  expect(partialRow.bindings).toEqual([{ kind: 'host', slot: 'summary', ref: 'open' }])
  expect(
    await publication.invoke(owner, { slot: 'summary', ref: 'open', revision: partialRow.revision }, signal)
  ).toEqual({ kind: 'host', request })
  await expect(
    publication.invoke(
      owner,
      { slot: 'summary', ref: 'push', revision: partialRow.revision, form: { id: 'rev-1', values: {} } },
      signal
    )
  ).rejects.toThrow('Unknown surface action')
})
