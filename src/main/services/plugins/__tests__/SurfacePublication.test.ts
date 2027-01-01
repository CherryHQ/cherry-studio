import { expect, it, vi } from 'vitest'

import type { SurfaceDeclaration, SurfaceProvider, SurfaceSlot, SurfaceSnapshot } from '@cherrystudio/plugin-sdk/server'
import { surfaceDeclaration, surfaceInvocation, surfaceReading } from '@shared/utils/pluginSurfaces'

import { SurfacePublication } from '../SurfacePublication'

const scope = { sessionId: 's', workspaceId: 'work', environmentId: null, workspacePath: '/repo', locale: 'en-us' }
const windowA = { windowId: 'a', instance: 'one' }
const windowB = { windowId: 'b', instance: 'two' }
const signal = new AbortController().signal

async function select(
  publication: SurfacePublication,
  owner: typeof windowA,
  revision: number,
  ref: string,
  signal: AbortSignal,
  slot: SurfaceSlot = 'summary'
) {
  const result = await publication.invoke(owner, { revision, ref, slot }, signal)
  if (result.kind !== 'page') throw new Error('Not a selection')
  return result.token
}

async function open(
  publication: SurfacePublication,
  owner: typeof windowA,
  revision: number,
  ref: string,
  signal: AbortSignal,
  slot: SurfaceSlot = 'summary'
) {
  const token = await select(publication, owner, revision, ref, signal, slot)
  return (await publication.openPage(owner.windowId, { kind: 'selection', token, scope }, signal)).request
}

function snapshot(...ids: number[]): SurfaceSnapshot {
  return {
    badge: { label: String(ids.length), tone: 'error' },
    summary: {
      elements: ids.map((n) => ({
        id: 'row-' + n,
        type: 'Button',
        props: { label: 'Open ' + n, actionRef: 'pr-' + n }
      }))
    },
    actions: ids.map((n) => ({ ref: 'pr-' + n, route: 'detail', target: { repo: 'demo', number: n } }))
  }
}

function fixture(header?: SurfaceDeclaration['header']) {
  let identity = 'alice'
  const read = vi.fn<SurfaceProvider['read']>(async () => snapshot(42, 13))
  const provider: SurfaceProvider = {
    declaration: {
      header,
      badge: { id: 'count', labelKey: 'Checks' },
      summary: { id: 'list', labelKey: 'Summary' },
      panel: { id: 'page', titleKey: 'Details' }
    },
    identity: async () => identity,
    read
  }
  const publication = new SurfacePublication(provider, '<strong>detail</strong>')
  return {
    provider,
    publication,
    read,
    account: (name: string) => {
      identity = name
    }
  }
}

it('coalesces slot changes and releases observers on replacement, window close and disposal', async () => {
  const { provider, read } = fixture()
  const changed = vi.fn()
  const publication = new SurfacePublication(provider, '<p>Page</p>', undefined, undefined, undefined, changed)
  await publication.read(windowA, scope, signal)
  const first = read.mock.calls[0][2]!
  first.changed()
  first.changed()
  await Promise.resolve()
  expect(changed).toHaveBeenCalledExactlyOnceWith(windowA)
  await publication.read(windowA, scope, signal)
  expect(first.signal.aborted).toBe(true)
  const second = read.mock.calls[1][2]!
  second.changed()
  publication.releaseWindow(windowA.windowId)
  await Promise.resolve()
  expect(second.signal.aborted).toBe(true)
  expect(changed).toHaveBeenCalledOnce()
  await publication.read(windowB, scope, signal)
  const last = read.mock.calls[2][2]!
  publication.dispose()
  expect(last.signal.aborted).toBe(true)
  last.changed()
  await Promise.resolve()
  expect(changed).toHaveBeenCalledOnce()
})

it('binds one revision to the actual window and instance and never addresses a row by its position', async () => {
  const { publication, read } = fixture()
  const first = await publication.read(windowA, scope, signal)
  expect(first).toMatchObject({
    badge: { label: '2' },
    summary: snapshot(42, 13).summary,
    bindings: [
      { kind: 'page', slot: 'summary', ref: 'pr-42' },
      { kind: 'page', slot: 'summary', ref: 'pr-13' }
    ]
  })
  expect(first).not.toHaveProperty('actions')
  await expect(open(publication, { ...windowA, windowId: 'b' }, first.revision, 'pr-42', signal)).rejects.toThrow()
  await expect(open(publication, { ...windowA, instance: 'other' }, first.revision, 'pr-42', signal)).rejects.toThrow()
  read.mockResolvedValueOnce(snapshot(13, 42))
  const next = await publication.read(windowA, scope, signal)
  await expect(open(publication, windowA, first.revision, 'pr-42', signal)).rejects.toThrow()
  await expect(open(publication, windowA, next.revision, 'pr-42', signal)).resolves.toMatchObject({
    target: { number: 42 }
  })
  await expect(open(publication, windowA, next.revision, 'copy', signal)).rejects.toThrow()
  await expect(publication.read(windowA, { ...scope, sessionId: 'other' }, signal)).rejects.toThrow()
  publication.release(windowA)
  await expect(open(publication, windowA, next.revision, 'pr-42', signal)).rejects.toThrow()
})

it('binds a composed header and summary to one revision without exposing the navigation target', async () => {
  const plain = fixture()
  const header = snapshot(52).summary
  const result = { ...snapshot(40), header, summaryCount: 1, actions: snapshot(40, 52).actions }
  plain.read.mockResolvedValueOnce(result)
  await expect(plain.publication.read(windowA, scope, signal)).rejects.toThrow(/Undeclared/)
  const { publication, read } = fixture({ id: 'shortcuts', labelKey: 'Shortcuts' })
  read.mockResolvedValueOnce(result)
  const reading = surfaceReading.parse(await publication.read(windowA, scope, signal))
  expect(reading).toMatchObject({
    header,
    summaryCount: 1,
    bindings: [
      { kind: 'page', slot: 'summary', ref: 'pr-40' },
      { kind: 'page', slot: 'header', ref: 'pr-52' }
    ]
  })
  expect(reading).not.toHaveProperty('actions')
  await expect(open(publication, windowA, reading.revision, 'pr-52', signal, 'header')).resolves.toMatchObject({
    target: { number: 52 }
  })
  read.mockResolvedValueOnce({
    ...result,
    header: { elements: [{ type: 'Button', id: 'reply', props: { label: 'Reply', message: 'send' } }] }
  })
  await expect(publication.read(windowA, scope, signal)).rejects.toThrow(/chat message/)
})

it('keeps opaque action references distinct across publication, IPC and resolution', async () => {
  const { publication, read } = fixture()
  read.mockResolvedValueOnce({
    summary: {
      elements: [
        { id: 'a', type: 'Button', props: { label: 'First', actionRef: 'open' } },
        { id: 'b', type: 'Button', props: { label: 'Second', actionRef: ' open ' } }
      ]
    },
    actions: [
      { ref: 'open', route: 'detail', target: { number: 42 } },
      { ref: ' open ', route: 'detail', target: { number: 13 } }
    ]
  })
  const reading = surfaceReading.parse(await publication.read(windowA, scope, signal))
  expect(reading.bindings.map(({ ref }) => ref)).toEqual(['open', ' open '])
  await expect(open(publication, windowA, reading.revision, 'open', signal)).resolves.toMatchObject({
    target: { number: 42 }
  })
  await expect(open(publication, windowA, reading.revision, ' open ', signal)).resolves.toMatchObject({
    target: { number: 13 }
  })
})

it('keeps the displayed action live until a valid replacement arrives, never after an account switch', async () => {
  const { publication, read, account } = fixture()
  const first = await publication.read(windowA, scope, signal)
  const click = () => open(publication, windowA, first.revision, 'pr-42', signal)
  const slow = Promise.withResolvers<SurfaceSnapshot>()
  read.mockImplementationOnce(() => slow.promise)
  const pending = publication.read(windowA, scope, signal)
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  await expect(click()).resolves.toMatchObject({ target: { number: 42 } })
  slow.resolve(snapshot(13))
  const next = await pending
  await expect(click()).rejects.toThrow()

  account('bob')
  const replacement = Promise.withResolvers<SurfaceSnapshot>()
  read.mockImplementationOnce(() => replacement.promise)
  const switching = publication.read(windowA, scope, signal)
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3))
  await expect(open(publication, windowA, next.revision, 'pr-13', signal)).rejects.toThrow()
  replacement.resolve(snapshot(7))
  expect((await switching).bindings.map(({ ref }) => ref)).toEqual(['pr-7'])
})

it('revokes stale actions after a failed refresh but keeps the mounted slot subscribed until release', async () => {
  const { publication, read } = fixture()
  const first = await publication.read(windowA, scope, signal)
  read.mockRejectedValueOnce(new Error('offline'))
  await expect(publication.read(windowA, scope, signal)).rejects.toThrow('offline')
  await expect(open(publication, windowA, first.revision, 'pr-42', signal)).rejects.toThrow()
  const reload = vi.fn()
  const change = () =>
    publication.onEvent(
      {
        pluginId: 'cherry.reviews',
        event: 'review.updated',
        visibility: 'private',
        source: 'mutation',
        payload: {}
      },
      true,
      reload
    )
  change()
  expect(reload).toHaveBeenCalledExactlyOnceWith(windowA)
  publication.release(windowA)
  change()
  expect(reload).toHaveBeenCalledOnce()
})

it('does not let a superseded read replace or retire a newer binding', async () => {
  const { publication, read } = fixture()
  const late = Promise.withResolvers<SurfaceSnapshot>()
  read.mockImplementationOnce(() => late.promise)
  const pending = publication.read(windowA, scope, signal)
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
  const current = await publication.read(windowA, scope, signal)
  late.resolve(snapshot(9))
  await expect(pending).rejects.toThrow()
  await expect(open(publication, windowA, current.revision, 'pr-42', signal)).resolves.toMatchObject({
    target: { number: 42 }
  })
})

it('refuses incomplete replacement groups and pauses actions while disconnected', async () => {
  const { publication, read } = fixture()
  const first = await publication.read(windowA, scope, signal)
  read.mockResolvedValueOnce({ ...snapshot(1), actions: [{ ref: 'pr-1', route: '../other', target: {} }] })
  await expect(publication.read(windowA, scope, signal)).rejects.toThrow()
  await expect(open(publication, windowA, first.revision, 'pr-42', signal)).rejects.toThrow()
  read.mockResolvedValueOnce(snapshot(1))
  const next = await publication.read(windowA, scope, signal)
  expect(next.badge?.label).toBe('1')
  await expect(open(publication, windowA, next.revision, 'pr-1', signal)).resolves.toMatchObject({
    target: { number: 1 }
  })
})

it('rejects a single-window read when the account changes while the provider is pending', async () => {
  const { publication, read, account } = fixture()
  const slow = Promise.withResolvers<SurfaceSnapshot>()
  read.mockImplementationOnce(() => slow.promise)
  const pending = publication.read(windowA, scope, signal)
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
  account('bob')
  slow.resolve(snapshot(9))
  await expect(pending).rejects.toThrow()
  read.mockResolvedValueOnce(snapshot(7))
  expect((await publication.read(windowA, scope, signal)).bindings.map(({ ref }) => ref)).toEqual(['pr-7'])
})

it('drops late reads and clicks after an account switch, including other windows', async () => {
  const { publication, read, account } = fixture()
  const first = await publication.read(windowA, scope, signal)
  const slow = Promise.withResolvers<SurfaceSnapshot>()
  read.mockImplementationOnce(() => slow.promise)
  const pending = publication.read(windowA, scope, signal)
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  account('bob')
  const current = await publication.read(windowB, scope, signal)
  slow.resolve(snapshot(9))
  await expect(pending).rejects.toThrow()
  await expect(open(publication, windowA, first.revision, 'pr-42', signal)).rejects.toThrow()
  await expect(open(publication, windowB, current.revision, 'pr-42', signal)).resolves.toMatchObject({
    target: { number: 42 }
  })
  publication.dispose()
  await expect(open(publication, windowB, current.revision, 'pr-42', signal)).rejects.toThrow()
  await expect(publication.read(windowB, scope, signal)).rejects.toThrow()
})

it('cancels in-flight reads on release and rejects mixed or malformed action documents', async () => {
  const { publication, read } = fixture()
  const entered = Promise.withResolvers<AbortSignal>()
  const late = Promise.withResolvers<SurfaceSnapshot>()
  read.mockImplementationOnce((_scope, signal) => {
    entered.resolve(signal)
    return late.promise
  })
  const loading = publication.read(windowA, scope, signal)
  const attempt = await entered.promise
  publication.releaseWindow(windowA.windowId)
  expect(attempt.aborted).toBe(true)
  late.resolve(snapshot(42))
  await expect(loading).rejects.toThrow()
  read.mockResolvedValueOnce({
    summary: { elements: [{ id: 'send', type: 'Button', props: { label: 'Send', message: 'hello' } }] },
    actions: []
  })
  await expect(publication.read(windowA, scope, signal)).rejects.toThrow(/chat message/)
  read.mockResolvedValueOnce({ ...snapshot(42), actions: [...snapshot(42).actions, ...snapshot(42).actions] })
  await expect(publication.read(windowA, scope, signal)).rejects.toThrow(/Invalid surface action/)
  read.mockResolvedValueOnce({
    ...snapshot(42),
    summary: { elements: [{ id: 'list', type: 'List', props: {}, children: ['missing'] }] }
  })
  await expect(publication.read(windowA, scope, signal)).rejects.toThrow(/Invalid summary/)
})

it('keeps the chosen target across unmount and reconnect, and forgets it on account change', async () => {
  const { publication, account } = fixture()
  const reading = await publication.read(windowA, scope, signal)
  const token = await select(publication, windowA, reading.revision, 'pr-42', signal)
  publication.release(windowA)
  const route = { kind: 'selection' as const, token, scope }
  await expect(publication.openPage('b', route, signal)).rejects.toThrow()
  await expect(
    publication.openPage('a', { ...route, scope: { ...scope, sessionId: 'other' } }, signal)
  ).rejects.toThrow()
  const first = await publication.openPage('a', route, signal)
  expect(first.html).toBe('<strong>detail</strong>')
  expect(first.request.target).toEqual({ number: 42, repo: 'demo' })
  await publication.read(windowA, scope, signal)
  const next = await publication.openPage('a', route, signal)
  expect(next.request.target).toEqual(first.request.target)
  await expect(
    publication.openPage('a', { kind: 'launchpad', route: 'detail', locale: 'en-us' }, signal)
  ).rejects.toThrow()
  account('bob')
  await expect(publication.openPage('a', route, signal)).rejects.toThrow()
  expect(first.lifetime.aborted).toBe(true)
})

it('uses one verified document for distinct destinations and keeps the selected target private', async () => {
  const { provider } = fixture({ id: 'new', labelKey: 'New', route: 'create' })
  const declaration = {
    ...provider.declaration,
    launchpad: [{ id: 'queue', route: 'inbox', titleKey: 'Inbox' }]
  }
  const html = '<main>shared</main>'
  const publication = new SurfacePublication({ ...provider, declaration }, html)
  const reading = await publication.read(windowA, scope, signal)
  const token = await select(publication, windowA, reading.revision, 'pr-42', signal)
  const detail = await publication.openPage('a', { kind: 'selection', scope, token }, signal)
  const header = await publication.openPage('a', { kind: 'header', scope }, signal)
  const inbox = await publication.openPage('a', { kind: 'launchpad', route: 'inbox', locale: 'en-us' }, signal)
  expect([detail.html, header.html, inbox.html]).toEqual([html, html, html])
  expect(detail.request).toEqual({ route: 'detail', target: { repo: 'demo', number: 42 }, scope, locale: 'en-us' })
  expect(header.request).toEqual({ route: 'create', target: {}, scope, locale: 'en-us' })
  expect(inbox.request).toEqual({ route: 'inbox', target: {}, locale: 'en-us' })
  await expect(
    publication.openPage('a', { kind: 'launchpad', route: 'create', locale: 'en-us' }, signal)
  ).rejects.toThrow(/Unknown launchpad/)
})

it('refuses panels and standalone launchers without a packaged page', () => {
  const { provider } = fixture()
  const declaration = { launchpad: [{ id: 'queue', route: 'inbox', titleKey: 'Inbox' }] }
  expect(() => new SurfacePublication(provider)).toThrow(/Missing packaged page/)
  expect(() => new SurfacePublication({ ...provider, declaration })).toThrow(/Missing packaged page/)
  expect(() => new SurfacePublication({ ...provider, declaration }, '  ')).toThrow(/Missing packaged page/)
})

it('refreshes the account before saving and never saves again when reopening', async () => {
  const { provider, publication } = fixture()
  const save = vi.fn()
  provider.rememberSelection = save
  const reading = await publication.read(windowA, scope, signal)
  await expect(select(publication, windowB, reading.revision, 'pr-42', signal)).rejects.toThrow()
  expect(save).not.toHaveBeenCalled()
  const token = await select(publication, windowA, reading.revision, 'pr-42', signal)
  expect(save).toHaveBeenCalledWith(scope.sessionId, snapshot(42).actions[0], expect.any(AbortSignal))
  await publication.openPage('a', { kind: 'selection', scope, token }, signal)
  provider.identity = async (_, refresh) => (refresh ? 'bob' : 'alice')
  await expect(select(publication, windowA, reading.revision, 'pr-42', signal)).rejects.toThrow()
  expect(save).toHaveBeenCalledOnce()
})

it('saves and opens only the latest click when the earlier account check finishes last', async () => {
  const { provider, publication } = fixture()
  const save = vi.fn()
  provider.rememberSelection = save
  const { revision } = await publication.read(windowA, scope, signal)
  const slow = Promise.withResolvers<string>()
  vi.spyOn(provider, 'identity').mockImplementationOnce(() => slow.promise)
  const older = select(publication, windowA, revision, 'pr-42', signal)
  const token = await select(publication, windowA, revision, 'pr-13', signal)
  slow.resolve('alice')
  await expect(older).rejects.toThrow()
  expect(save).toHaveBeenCalledExactlyOnceWith(scope.sessionId, snapshot(13).actions[0], expect.any(AbortSignal))
  const page = await publication.openPage('a', { kind: 'selection', scope, token }, signal)
  expect(page.request.target).toEqual({ repo: 'demo', number: 13 })
})

it('keeps the last selection across locale changes even if an older request finishes later', async () => {
  const { publication, provider } = fixture()
  const localized = { ...scope, locale: 'zh-cn' }
  const second = { ...windowA, instance: 'translated' }
  const en = await publication.read(windowA, scope, signal)
  const zh = await publication.read(second, localized, signal)
  const first = await select(publication, windowA, en.revision, 'pr-42', signal)
  const delay = Promise.withResolvers<string>()
  vi.spyOn(provider, 'identity').mockImplementationOnce(() => delay.promise)
  const late = select(publication, windowA, en.revision, 'pr-42', signal)
  const latest = await select(publication, second, zh.revision, 'pr-13', signal)
  delay.resolve('alice')
  await expect(late).rejects.toThrow()
  await expect(publication.openPage('a', { kind: 'selection', token: first, scope }, signal)).rejects.toThrow()
  const page = await publication.openPage('a', { kind: 'selection', token: latest, scope }, signal)
  expect(page.request).toMatchObject({ locale: 'en-us', target: { number: 13 } })
})

it('reuses the selection token across slots for the same target, projects selectedTab on read, and resets on target or account change', async () => {
  const { publication, read, account } = fixture()
  let pr42Tab: { label: string; icon: { symbol: string; tone: 'success' | 'warning' } } = {
    label: '#42 · Open',
    icon: { symbol: 'git-pull-request', tone: 'success' }
  }
  const makeSnapshot = () => {
    const base = snapshot(42, 13)
    return {
      ...base,
      badge: { label: '#42', tone: 'neutral' as const, actionRef: 'pr-42' },
      actions: [
        { ...base.actions[0], tab: pr42Tab },
        {
          ...base.actions[1],
          tab: { label: '#13 · Draft', icon: { symbol: 'git-pull-request-draft', tone: 'muted' as const } }
        }
      ]
    }
  }
  read.mockImplementation(async () => makeSnapshot())

  const firstRead = await publication.read(windowA, scope, signal, ['badge', 'summary'])
  const firstResult = await publication.invoke(
    windowA,
    { slot: 'summary', revision: firstRead.revision, ref: 'pr-42' },
    signal
  )
  expect(firstResult).toEqual({ kind: 'page', token: expect.any(String), tab: pr42Tab })
  const firstToken = firstResult.kind === 'page' ? firstResult.token : ''

  // Re-activating the same target via the sidebar badge (sharing the same page actionRef) reuses the token.
  const badgeResult = await publication.invoke(
    windowA,
    { slot: 'badge', revision: firstRead.revision, ref: 'pr-42' },
    signal
  )
  expect(badgeResult).toEqual({ kind: 'page', token: firstToken, tab: pr42Tab })

  // A background badge-only read still projects updated selectedTab for the active selection.
  pr42Tab = { label: '#42 · Queued', icon: { symbol: 'git-merge-queue', tone: 'warning' as const } }
  const backgroundRead = await publication.read(windowA, scope, signal, ['badge'])
  expect(backgroundRead.selectedTab).toEqual({ token: firstToken, tab: pr42Tab })

  // Selecting a different target mints a fresh token and projects its tab.
  const fullRead = await publication.read(windowA, scope, signal, ['badge', 'summary'])
  const otherResult = await publication.invoke(
    windowA,
    { slot: 'summary', revision: fullRead.revision, ref: 'pr-13' },
    signal
  )
  expect(otherResult).toEqual({
    kind: 'page',
    token: expect.any(String),
    tab: { label: '#13 · Draft', icon: { symbol: 'git-pull-request-draft', tone: 'muted' } }
  })
  const otherToken = otherResult.kind === 'page' ? otherResult.token : ''
  expect(otherToken).not.toBe(firstToken)

  // Account reset clears the selection so a subsequent invoke mints a fresh token.
  account('bob')
  const afterResetRead = await publication.read(windowA, scope, signal, ['badge', 'summary'])
  expect(afterResetRead.selectedTab).toBeUndefined()
  const afterResetResult = await publication.invoke(
    windowA,
    { slot: 'summary', revision: afterResetRead.revision, ref: 'pr-13' },
    signal
  )
  expect(afterResetResult.kind === 'page' ? afterResetResult.token : '').not.toBe(otherToken)
})

it('limits display props to the declared Worker contribution and requires a matching fallback in the same reading', async () => {
  const { provider, read } = fixture()
  const html = 'page'
  const declaration = { ...provider.declaration, header: { id: 'current', labelKey: 'Current' } }
  const workers = { protocol: 1 as const, digest: 'b'.repeat(128), header: { id: 'current', source: 'code' } }
  const publication = new SurfacePublication({ ...provider, declaration }, html, workers)
  expect(() => new SurfacePublication(provider, html, workers)).toThrow(/contribution/)
  expect(
    () =>
      new SurfacePublication(
        {
          ...provider,
          declaration: {
            ...declaration,
            header: { ...declaration.header, route: 'detail' }
          }
        },
        html,
        workers
      )
  ).toThrow(/contribution/)
  const viewProps = { header: { number: 42 }, summary: { number: 17 } }
  const source = { ...snapshot(17), header: snapshot(42).summary, actions: snapshot(42, 17).actions, viewProps }
  read.mockResolvedValueOnce(source)
  const first = await publication.read(windowA, scope, signal)
  expect(first.viewProps?.header).toEqual({ number: 42 })
  expect(first.viewProps?.summary).toBeUndefined()
  expect(read).toHaveBeenCalledOnce()
  read.mockResolvedValueOnce({ ...snapshot(17), viewProps })
  await expect(publication.read(windowA, scope, signal)).rejects.toThrow(/fallback/)
  await expect(select(publication, windowA, first.revision, 'pr-42', signal)).rejects.toThrow()
  const invalid: Array<Record<string, string | number | string[]>> = [
    { key: 'replace' },
    { ref: 'replace' },
    { children: ['other'] },
    { title: 'x'.repeat(65536) },
    { n: NaN }
  ]
  for (const header of invalid) {
    read.mockResolvedValueOnce({ ...source, viewProps: { header } })
    await expect(publication.read(windowA, scope, signal)).rejects.toThrow()
  }
})

it.each([
  { summary: { id: 'log', label: 'Build log' } },
  { summary: { id: 'log', labelKey: 'Summary' }, routes: [{ id: 'detail' }] },
  { header: { id: 'new', labelKey: 'New', route: 'create' } },
  { panel: { id: 'page', titleKey: 'Details' } }
])('rejects legacy fields and incomplete placements %j', (declaration) => {
  expect(surfaceDeclaration.safeParse(declaration).success).toBe(false)
})

it('publishes standalone contributions without HTML and refuses navigation outside the declared package', async () => {
  const { provider } = fixture()
  for (const declaration of [
    { badge: { id: 'build', labelKey: 'Build' } },
    { summary: { id: 'log', labelKey: 'Build log' } },
    { settings: { titleKey: 'Build settings', schema: [] } },
    { workspace: { id: 'source', labelKey: 'Source', search: 'Search', empty: 'Empty', more: 'More' } }
  ]) {
    const publication = new SurfacePublication({
      ...provider,
      declaration,
      workspace: declaration.workspace ? { list: async () => ({ items: [] }) } : undefined,
      read: async () => ({ actions: [], ...(declaration.badge && { badge: { label: 'Passing', tone: 'success' } }) })
    })
    expect(publication.declaration.panel).toBeUndefined()
    if (declaration.badge) expect((await publication.read(windowA, scope, signal)).badge?.label).toBe('Passing')
    await expect(
      publication.openPage(windowA.windowId, { kind: 'launchpad', route: 'build', locale: 'en-us' }, signal)
    ).rejects.toThrow()
    publication.dispose()
  }
  const standalone = { summary: { id: 'log', labelKey: 'Summary' } }
  const summary = new SurfacePublication(
    { ...provider, declaration: standalone, read: async () => ({ ...snapshot(42), badge: undefined }) },
    '<p>Success</p>'
  )
  expect(summary.declaration.panel).toBeUndefined()
  expect(summary.declaration.launchpad).toEqual([])
  await expect(summary.read(windowA, scope, signal)).rejects.toThrow(/action/i)
})

it('allows a badge to select only its own page without mounting the summary', async () => {
  const { publication, read } = fixture()
  const badge = { label: '#42', tone: 'success', actionRef: 'pr-42' } as const
  read.mockResolvedValueOnce({ ...snapshot(13), badge, actions: snapshot(13, 42).actions })
  const reading = surfaceReading.parse(await publication.read(windowA, scope, signal, ['badge']))
  expect(read.mock.calls[0][2]?.supportsBadgeAction).toBe(true)
  expect(reading.summary).toBeUndefined()
  expect(reading.bindings).toEqual([{ kind: 'page', slot: 'badge', ref: 'pr-42' }])
  const gesture = surfaceInvocation.parse({ revision: reading.revision, slot: 'badge', ref: 'pr-42' })
  await expect(publication.invoke(windowA, { ...gesture, ref: 'pr-13' }, signal)).rejects.toThrow()
  await expect(open(publication, windowA, reading.revision, gesture.ref, signal, gesture.slot)).resolves.toMatchObject({
    route: 'detail',
    target: { number: 42 }
  })
  await publication.read(windowA, scope, signal, ['summary'])
  expect(read.mock.calls[1][2]?.supportsBadgeAction).toBe(false)
  await expect(publication.invoke(windowA, gesture, signal)).rejects.toThrow()
  read.mockResolvedValueOnce({
    badge,
    actions: [{ kind: 'command', ref: 'pr-42', form: 'save', fields: [], prepare: vi.fn() }]
  })
  await expect(publication.read(windowA, scope, signal, ['badge'])).rejects.toThrow(/page/i)
})

it('binds summary badges to clear the active selection and rejects ambiguous or undeclared summary badges', async () => {
  const { provider, publication, read } = fixture()
  const badge = { label: '#42 · +1', tone: 'neutral', opensSummary: true } as const
  read.mockResolvedValueOnce({ ...snapshot(13), badge })
  const initial = surfaceReading.parse(await publication.read(windowA, scope, signal, ['badge', 'summary']))
  expect(read.mock.calls[0][2]?.supportsBadgeSummary).toBe(true)
  expect(initial.bindings).toContainEqual({ kind: 'summary', slot: 'badge', ref: 'summary' })

  // Select a PR detail first, then activate the summary badge to clear the selection.
  const first = await publication.invoke(windowA, { slot: 'summary', revision: initial.revision, ref: 'pr-13' }, signal)
  expect(first).toEqual({ kind: 'page', token: expect.any(String) })
  const firstToken = first.kind === 'page' ? first.token : ''

  await expect(
    publication.invoke(windowA, { slot: 'badge', revision: initial.revision, ref: 'summary' }, signal)
  ).resolves.toEqual({ kind: 'summary' })

  // Re-selecting PR #13 mints a fresh token because the previous selection was cleared.
  const second = await publication.invoke(
    windowA,
    { slot: 'summary', revision: initial.revision, ref: 'pr-13' },
    signal
  )
  expect(second.kind === 'page' ? second.token : '').not.toBe(firstToken)

  // Ambiguous badge declaring both actionRef and opensSummary is rejected.
  read.mockResolvedValueOnce({ ...snapshot(13), badge: { ...badge, actionRef: 'pr-13' } })
  await expect(publication.read(windowA, scope, signal, ['badge'])).rejects.toThrow(/ambiguous/i)

  // A plugin without a summary slot cannot advertise supportsBadgeSummary or bind opensSummary.
  const noSummary = new SurfacePublication(
    {
      ...provider,
      declaration: {
        badge: { id: 'checks', labelKey: 'Checks' },
        header: { id: 'new', labelKey: 'New', route: 'new' },
        panel: { id: 'page', titleKey: 'Details' }
      },
      read: async (_scope, _signal, reader) => {
        expect(reader?.supportsBadgeAction).toBe(true)
        expect(reader?.supportsBadgeSummary).toBe(false)
        return { badge, actions: [] }
      }
    },
    '<p>Detail</p>'
  )
  await expect(noSummary.read(windowA, scope, signal, ['badge'])).rejects.toThrow(/summary/i)
  noSummary.dispose()
})

it('keeps read-only slot text and drops unsupported controls without issuing action references', async () => {
  const { provider } = fixture()
  const content = snapshot(42).summary
  const publication = new SurfacePublication({
    ...provider,
    declaration: {
      badge: { id: 'build', labelKey: 'Build' },
      settings: { titleKey: 'Build settings', schema: [] },
      setup: { titleKey: 'Status', recheckKey: 'Check' }
    },
    read: async () => ({ badge: { label: 'Passed', tone: 'success', content }, actions: [] }),
    readStatus: async () => ({ ready: false, label: 'Install the CLI', content })
  })
  const reading = await publication.read(windowA, scope, signal)
  expect(reading.badge).toEqual({ label: 'Passed', tone: 'success' })
  expect(reading.bindings.map(({ ref }) => ref)).toEqual([])
  await expect(open(publication, windowA, reading.revision, 'pr-42', signal)).rejects.toThrow()
  await expect(publication.readStatus('en-us', signal)).resolves.toEqual({ ready: false, label: 'Install the CLI' })
  publication.dispose()
  await expect(publication.readStatus('en-us', signal)).rejects.toThrow()
})

it('retires setup guidance with the account that requested it', async () => {
  const { provider, account } = fixture()
  const declaration = {
    settings: { titleKey: 'Options', schema: [] },
    setup: { titleKey: 'Status', recheckKey: 'Check' }
  }
  expect(() => new SurfacePublication({ ...provider, declaration })).toThrow(/setup/i)
  const publication = new SurfacePublication({
    ...provider,
    declaration,
    readStatus: async () => {
      account('bob')
      return { ready: true, label: 'alice' }
    }
  })
  await expect(publication.readStatus('en-us', signal)).rejects.toThrow()
})

it('admits a subset of owner-provided version controls and rejects ambiguous or unbound controls', () => {
  const versionControl = { version: 1, branch: { id: 'current' }, diff: { id: 'example.changes', order: 3 } }
  expect(surfaceDeclaration.parse({ versionControl }).versionControl).toEqual(versionControl)
  const summary = { id: 'files', labelKey: 'changes' }
  for (const invalid of [
    { versionControl: { version: 1 } },
    { versionControl: { version: 1, changeEvent: 'change' } },
    { versionControl: { ...versionControl, changeEvent: ' invalid' } },
    { versionControl: { ...versionControl, diff: { id: 'changes', events: [''] } } },
    { versionControl: { ...versionControl, version: 2 } },
    { versionControl: { ...versionControl, branch: { id: 'current', component: 'entry.js' } } },
    { versionControl: { ...versionControl, options: { id: 'options' } } },
    { versionControl: { ...versionControl, statusTitleKey: 'status' } },
    { summary, versionControl: { ...versionControl, summary } }
  ])
    expect(surfaceDeclaration.safeParse(invalid).success).toBe(false)
})

it('keeps compact badges single-line and binds a composed row only to its current revision', async () => {
  const { publication, read } = fixture()
  const data = snapshot(42)
  const title = { type: 'Text' as const, id: 'title', props: { text: 'Report', lineClamp: 2 as const } }
  read.mockResolvedValueOnce({
    ...data,
    badge: { label: 'Ready', tone: 'success', content: { elements: [title] } },
    summary: {
      elements: [
        { type: 'Button', id: 'row-42', children: ['row'], props: { label: 'Report ready', actionRef: 'pr-42' } },
        { type: 'Grid', id: 'row', props: { columns: 1 }, children: ['title'] },
        title
      ]
    }
  })
  const first = await publication.read(windowA, scope, signal)
  expect(first.badge).toEqual({ label: 'Ready', tone: 'success' })
  await expect(open(publication, windowA, first.revision, 'pr-42', signal)).resolves.toMatchObject({
    target: { number: 42 }
  })
  await publication.read(windowA, scope, signal)
  await expect(open(publication, windowA, first.revision, 'pr-42', signal)).rejects.toThrow()
  publication.dispose()
})

function topicsFixture(
  readTopics: SurfaceProvider['readTopics'],
  topics = [{ id: 'text', titleKey: 'Text', icon: 'type' }]
) {
  let identity = 'alice'
  const publication = new SurfacePublication({
    declaration: { settings: { titleKey: 'Reader', topics, schema: [] } },
    identity: async () => identity,
    read: async () => ({ actions: [] }),
    readTopics
  })
  return { publication, account: (name: string) => (identity = name) }
}

it('publishes the values of declared topics only', async () => {
  const { publication } = topicsFixture(async (locale) => ({
    text: { label: `Dark (${locale})`, attention: 'Choose a font' },
    voice: { label: 'Not declared' }
  }))
  await expect(publication.readTopics('en-us', signal)).resolves.toEqual({
    text: { label: 'Dark (en-us)', attention: 'Choose a font' }
  })
  await expect(topicsFixture(undefined).publication.readTopics('en-us', signal)).resolves.toEqual({})
})

it('refuses topic values that are not plain text', async () => {
  const { publication } = topicsFixture(async () => ({ text: { label: 'Dark', action: 'open' } }) as never)
  await expect(publication.readTopics('en-us', signal)).rejects.toThrow()
})

it('retires topic values with the account and the activation they were read for', async () => {
  const switched = topicsFixture(async () => {
    switched.account('bob')
    return { text: { label: "Alice's choice" } }
  })
  await expect(switched.publication.readTopics('en-us', signal)).rejects.toThrow()

  const stopped = topicsFixture(async () => {
    stopped.publication.dispose()
    return { text: { label: 'Dark' } }
  })
  await expect(stopped.publication.readTopics('en-us', signal)).rejects.toThrow()
})

it('refuses a provider of topic values without declared topics', () => {
  expect(
    () =>
      new SurfacePublication({
        declaration: { settings: { titleKey: 'Reader', schema: [] } },
        identity: async () => 'alice',
        read: async () => ({ actions: [] }),
        readTopics: async () => ({})
      })
  ).toThrow(/topics/)
})
