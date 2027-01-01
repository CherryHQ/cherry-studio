import { mockPreferenceState } from '@test-mocks/renderer/PreferenceService'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef } from 'react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { useComposerQuoteInsertion } from '@renderer/components/composer/variants/shared/composerQuote'
import { KeepAliveActivity } from '@renderer/components/layout/KeepAliveActivity'
import i18n from '@renderer/i18n/resolver'
import type * as ipc from '@renderer/ipc'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { EventPayload } from '@shared/ipc/types'

import { PluginPage } from '../PluginPage'

const { request, on } = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn() }))
vi.mock('@renderer/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof ipc>()),
  ipcApi: { request, on }
}))

vi.mock('@renderer/hooks/plugins/agentScope', () => ({
  AgentConversation: ({ toolbar, getContext }: { toolbar: React.ReactNode; getContext?: () => unknown[] }) => (
    <>
      {toolbar}
      <output aria-label="context">{JSON.stringify(getContext?.() ?? [])}</output>
    </>
  )
}))
vi.mock('../cherryPluginWindowCommands', () => ({ createCherryPluginWindowCommands: () => ({}) }))

beforeAll(async () => {
  await i18n.changeLanguage('en-us')
})
afterEach(() => {
  cleanup()
  mockPreferenceState.delete('plugin.official.denied_access')
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

function Composer({ session, save }: { session: string; save: () => boolean }) {
  const editor = useRef({
    getDraft: () => ({ text: 'Draft', tokens: [] }),
    insertToken: vi.fn(),
    replaceDraft: save,
    focus: vi.fn()
  })
  useComposerQuoteInsertion(editor, buildAgentSessionTopicId(session), true)
  return null
}

async function openPage() {
  const user = userEvent.setup()
  const events = new Map<string, (event: unknown) => void>()
  on.mockImplementation((name, listener) => {
    events.set(name, listener)
    return () => events.delete(name)
  })
  let id = 0
  request.mockImplementation(async (name) => {
    if (name === 'plugin.page.open')
      return { id: String(++id), src: 'https://plugin.invalid/', partition: 'plugin-page:0' }
    return undefined
  })
  const save = vi.fn(() => true)
  const connected = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  const page = (session = 's', editor = true, hidden = false) => (
    <KeepAliveActivity mode={hidden ? 'hidden' : 'visible'}>
      <PluginPage
        pluginId="cherry.sample"
        generation={4}
        label="Review"
        route={{
          kind: 'selection',
          token: 'selection',
          scope: { sessionId: session, workspaceId: 'w', workspacePath: '/repo', environmentId: null, locale: 'en-us' }
        }}
      />
      {editor && <Composer session={session} save={save} />}
    </KeepAliveActivity>
  )
  const view = render(page())
  await view.findByLabelText('Review')
  const dispatch = (action: EventPayload<'plugin.page.action'>['action'], token = 'first', owner = String(id)) =>
    act(() => events.get('plugin.page.action')!({ id: owner, token, action }))
  const click = (name: string) => user.click(view.getByRole('button', { name }))
  return { view, page, save, dispatch, click, connected, events }
}

it('retires the failed guest before reopening on explicit retry', async () => {
  const { view, events, click } = await openPage()
  const guest = view.getByLabelText('Review')
  fireEvent(guest, new Event('close'))
  expect(request).toHaveBeenLastCalledWith('plugin.page.close', { id: '1' })
  expect(view.getByRole('alert')).toBeVisible()
  expect(request).not.toHaveBeenCalledWith('plugin.page.open', expect.objectContaining({ force: true }))
  await click('Retry')
  const replacement = await view.findByLabelText('Review')
  fireEvent(guest, new Event('close'))
  act(() => events.get('plugin.page.closed')!({ id: '1' }))
  expect(view.getByLabelText('Review')).toBe(replacement)
  expect(request).toHaveBeenLastCalledWith('plugin.page.open', expect.objectContaining({ force: true }))
})

it('requests fresh data when retrying a closed guest, but shares the cache on first open', async () => {
  const { click, events, view } = await openPage()
  expect(request.mock.calls[0][1].force).toBeFalsy()
  act(() => events.get('plugin.page.closed')!({ id: '1' }))
  await click('Retry')
  await view.findByLabelText('Review')
  expect(request).toHaveBeenLastCalledWith('plugin.page.open', expect.objectContaining({ force: true }))
})

it.each(['accept', 'wrong-session', 'no-composer', 'offline'])(
  'inserts a dispatched quote directly into the original live composer without a confirmation bar (%s)',
  async (reason) => {
    const { view, page, save, dispatch, connected } = await openPage()
    dispatch({ kind: 'quote', sessionId: 's', selectedText: 'Ignored' }, 'other-token', 'other')
    expect(save).not.toHaveBeenCalled()
    if (reason === 'no-composer') view.rerender(page('s', false))
    if (reason === 'offline') connected.mockReturnValue(false)
    dispatch({
      kind: 'quote',
      sessionId: reason === 'wrong-session' ? 's2' : 's',
      selectedText: 'Excerpt first'
    })
    expect(view.queryByRole('button', { name: 'Quote' })).toBeNull()
    expect(view.queryByRole('button', { name: 'Confirm' })).toBeNull()
    if (reason === 'accept') {
      expect(save).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          text: expect.stringMatching(/^Draft\n\n[\s\S]*Excerpt first/),
          tokens: [expect.objectContaining({ kind: 'reply', description: 'Excerpt first' })]
        }),
        { emitUpdate: true }
      )
    } else expect(save).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('plugin.page.complete', {
        id: '1',
        token: 'first',
        status: reason === 'accept' ? 'done' : 'error'
      })
    )
  }
)

it('opens a conversation directly in the owning window and clears it when the page changes', async () => {
  const { view, page, dispatch } = await openPage()
  dispatch({
    kind: 'window',
    action: { kind: 'conversation', sessionId: 's', title: 'Review #42', context: { id: '42', content: 'Review' } }
  })
  expect(view.queryByRole('button', { name: 'Confirm' })).toBeNull()
  expect(await view.findByText('Review #42')).toBeVisible()
  expect(view.getByRole('status', { name: 'context' })).toHaveTextContent('Review')
  mockPreferenceState.set('plugin.official.denied_access', { 'cherry.sample': ['agent.context.provide'] })
  view.rerender(page())
  expect(view.getByText('Review #42')).toBeVisible()
  expect(view.getByRole('status', { name: 'context' })).toHaveTextContent('[]')
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('plugin.page.complete', { id: '1', token: 'first', status: 'done' })
  )
  view.rerender(page('other'))
  expect(view.queryByText('Review #42')).toBeNull()
})

it('keeps the guest across tab switches and cancels host actions dispatched while hidden', async () => {
  const { view, page, save, dispatch } = await openPage()
  const guest = view.getByLabelText('Review')
  view.rerender(page('s', true, true))
  expect(request).not.toHaveBeenCalledWith('plugin.page.close', expect.anything())
  dispatch({ kind: 'quote', sessionId: 's', selectedText: 'Hidden excerpt' }, 'hidden')
  expect(save).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledWith('plugin.page.complete', { id: '1', token: 'hidden', status: 'cancelled' })
  view.rerender(page())
  expect(view.getByLabelText('Review')).toBe(guest)
  dispatch({ kind: 'quote', sessionId: 's', selectedText: 'Visible excerpt' }, 'visible')
  expect(save).toHaveBeenCalledOnce()
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('plugin.page.complete', { id: '1', token: 'visible', status: 'done' })
  )
  view.rerender(page('s', true, true))
  view.unmount()
  expect(request.mock.calls.filter(([name]) => name === 'plugin.page.close')).toEqual([
    ['plugin.page.close', { id: '1' }]
  ])
})

it('honors a host revocation while the tab is hidden and opens a new guest only on retry', async () => {
  const { view, page, events, click } = await openPage()
  view.rerender(page('s', true, true))
  act(() => events.get('plugin.page.closed')?.({ id: '1' }))
  view.rerender(page())
  expect(view.getByRole('alert')).toBeVisible()
  expect(view.queryByLabelText('Review')).toBeNull()
  await click('Retry')
  expect(await view.findByLabelText('Review')).toBeVisible()
})

it('cancels an in-flight workspace picker if the tab hides before it resolves', async () => {
  const picker = Promise.withResolvers<string | null>()
  request.mockImplementation(async (name) => {
    if (name === 'plugin.page.open') return { id: '1', src: 'https://plugin.invalid/', partition: 'plugin-page:0' }
    if (name === 'file.select_folder') return picker.promise
    return undefined
  })
  const { view, page, dispatch } = await openPage()
  dispatch({ kind: 'window', action: { kind: 'workspace' } })
  view.rerender(page('s', true, true))
  await act(async () => {
    picker.resolve('/repo')
  })
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('plugin.page.complete', { id: '1', token: 'first', status: 'cancelled' })
  )
})
