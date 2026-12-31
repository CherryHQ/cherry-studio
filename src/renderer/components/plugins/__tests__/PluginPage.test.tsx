import { mockPreferenceState } from '@test-mocks/renderer/PreferenceService'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef } from 'react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { useComposerQuoteInsertion } from '@renderer/components/composer/variants/shared/composerQuote'
import { KeepAliveActivity } from '@renderer/components/layout/KeepAliveActivity'
import * as agentScope from '@renderer/hooks/plugins/agentScope'
import i18n from '@renderer/i18n/resolver'
import type * as ipc from '@renderer/ipc'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'

import { PluginPage } from '../PluginPage'

const { request, on } = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn() }))
vi.mock('@renderer/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof ipc>()),
  ipcApi: { request, on }
}))

vi.mock('@renderer/hooks/plugins/agentScope', async (importOriginal) => ({
  ...(await importOriginal<typeof agentScope>()),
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
  const first = Promise.withResolvers<unknown>()
  const second = Promise.withResolvers<unknown>()
  request.mockImplementation(async (name, input) => {
    if (name === 'plugin.page.open')
      return { id: String(++id), src: 'https://plugin.invalid/', partition: 'plugin-page:0' }
    if (name === 'plugin.page.decide') return input.token === 'first' ? first.promise : second.promise
    return undefined
  })
  const save = vi.fn(() => true)
  const connected = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  const setTab = vi.fn()
  const page = (session = 's', editor = true, hidden = false) => (
    <KeepAliveActivity mode={hidden ? 'hidden' : 'visible'}>
      <agentScope.PluginPanelTabContext value={setTab}>
        <PluginPage
          pluginId="cherry.sample"
          generation={4}
          label="Review"
          route={{
            kind: 'selection',
            token: 'selection',
            scope: {
              sessionId: session,
              workspaceId: 'w',
              workspacePath: '/repo',
              environmentId: null,
              locale: 'en-us'
            }
          }}
        />
      </agentScope.PluginPanelTabContext>
      {editor && <Composer session={session} save={save} />}
    </KeepAliveActivity>
  )
  const view = render(page())
  await view.findByLabelText('Review')
  const propose = (kind: 'quote' | 'command', token = 'first', owner = String(id)) =>
    act(() => events.get('plugin.page.pending')!({ id: owner, action: { token, kind, preview: 'Excerpt ' + token } }))
  const click = (name: string) => user.click(view.getByRole('button', { name }))
  return { view, page, save, first, second, propose, click, connected, events, setTab }
}

it('clears the tab when switching sessions and ignores events from the previous guest', async () => {
  const { view, page, events, setTab } = await openPage()
  const update = (id: string, label: string) => act(() => events.get('plugin.page.tab')!({ id, tab: { label } }))
  update('1', '#42 · Open')
  expect(setTab).toHaveBeenLastCalledWith({ label: '#42 · Open' })
  view.rerender(page('s', true, true))
  update('1', '#42 · Queued')
  view.rerender(page())
  expect(setTab).toHaveBeenLastCalledWith({ label: '#42 · Queued' })
  view.rerender(page('other'))
  await view.findByLabelText('Review')
  update('1', '#42 · Closed')
  expect(setTab).toHaveBeenLastCalledWith(null)
  update('2', '#43 · Draft')
  expect(setTab).toHaveBeenLastCalledWith({ label: '#43 · Draft' })
  act(() => events.get('plugin.page.closed')!({ id: '2' }))
  expect(setTab).toHaveBeenLastCalledWith(null)
})

it('retires the failed guest and its pending approval before reopening on explicit retry', async () => {
  const { view, propose, events, click } = await openPage()
  const guest = view.getByLabelText('Review')
  propose('command')
  expect(view.getByText('Excerpt first')).toBeVisible()
  fireEvent(guest, new Event('close'))
  expect(request).toHaveBeenLastCalledWith('plugin.page.close', { id: '1' })
  expect(view.queryByText('Excerpt first')).toBeNull()
  expect(view.getByRole('alert')).toBeVisible()
  expect(request).not.toHaveBeenCalledWith('plugin.page.decide', expect.anything())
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

it.each(['accept', 'cancel', 'switched', 'gone', 'failed', 'replaced', 'offline', 'disconnected'])(
  'delivers an approved quote only to its original live composer (%s)',
  async (reason) => {
    const { view, page, save, first, propose, click, connected } = await openPage()
    propose('quote', 'first', 'other')
    expect(view.queryByText('Excerpt first')).toBeNull()
    propose('quote')
    expect(view.getByText('Excerpt first')).toBeVisible()
    expect(save).not.toHaveBeenCalled()
    if (reason === 'offline') connected.mockReturnValue(false)
    await click(reason === 'cancel' ? 'Cancel' : 'Quote')
    const accept = reason !== 'cancel' && reason !== 'offline'
    expect(request).toHaveBeenCalledWith('plugin.page.decide', { id: '1', token: 'first', accept })
    if (reason === 'switched') view.rerender(page('s2'))
    if (reason === 'gone') view.unmount()
    if (reason === 'failed') fireEvent(view.getByLabelText('Review'), new Event('close'))
    if (reason === 'replaced') {
      view.rerender(page('s', false))
      view.rerender(page())
    }
    if (reason === 'disconnected') connected.mockReturnValue(false)
    await act(async () =>
      first.resolve(accept ? { kind: 'quote', sessionId: 's', selectedText: 'Excerpt first' } : { kind: 'done' })
    )
    if (reason === 'accept') {
      expect(save).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          text: expect.stringMatching(/^Draft\n\n[\s\S]*Excerpt first/),
          tokens: [expect.objectContaining({ kind: 'reply', description: 'Excerpt first' })]
        }),
        { emitUpdate: true }
      )
    } else expect(save).not.toHaveBeenCalled()
    if (reason === 'accept' || reason === 'replaced' || reason === 'disconnected')
      expect(request).toHaveBeenCalledWith('plugin.page.complete', {
        id: '1',
        token: 'first',
        status: reason === 'accept' ? 'done' : 'error'
      })
  }
)

it('shows a conversation in the owning window and clears it when the page changes', async () => {
  const { view, page, propose, click, first } = await openPage()
  propose('command')
  await click('Confirm')
  await act(async () =>
    first.resolve({
      kind: 'window',
      action: { kind: 'conversation', sessionId: 's', title: 'Review #42', context: { id: '42', content: 'Review' } }
    })
  )
  expect(view.getByText('Review #42')).toBeVisible()
  expect(view.getByRole('status', { name: 'context' })).toHaveTextContent('Review')
  mockPreferenceState.set('plugin.official.denied_access', { 'cherry.sample': ['agent.context.provide'] })
  view.rerender(page())
  expect(view.getByText('Review #42')).toBeVisible()
  expect(view.getByRole('status', { name: 'context' })).toHaveTextContent('[]')
  expect(request).toHaveBeenCalledWith('plugin.page.complete', { id: '1', token: 'first', status: 'done' })
  view.rerender(page('other'))
  expect(view.queryByText('Review #42')).toBeNull()
})

it('keeps the guest across tab switches but never carries a pending approval across them', async () => {
  const { view, page, propose } = await openPage()
  const guest = view.getByLabelText('Review')
  propose('quote')
  expect(view.getByText('Excerpt first')).toBeVisible()
  view.rerender(page('s', true, true))
  expect(request).not.toHaveBeenCalledWith('plugin.page.close', expect.anything())
  expect(request).toHaveBeenCalledWith('plugin.page.decide', { id: '1', token: 'first', accept: false })
  propose('command', 'hidden')
  expect(request).toHaveBeenCalledWith('plugin.page.decide', { id: '1', token: 'hidden', accept: false })
  view.rerender(page())
  expect(view.getByLabelText('Review')).toBe(guest)
  expect(view.queryByText(/Excerpt/)).toBeNull()
  propose('quote', 'second')
  expect(view.getByText('Excerpt second')).toBeVisible()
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

it('settles a delayed quote without inserting it into a resumed tab', async () => {
  const { view, page, save, first, propose, click } = await openPage()
  propose('quote')
  await click('Quote')
  view.rerender(page('s', true, true))
  view.rerender(page())
  await act(async () => first.resolve({ kind: 'quote', sessionId: 's', selectedText: 'Excerpt first' }))
  expect(save).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledWith('plugin.page.complete', { id: '1', token: 'first', status: 'cancelled' })
})

it('drops a quote when the host revokes the page in the same turn as its approval', async () => {
  const { save, events, first, propose, click } = await openPage()
  propose('quote')
  await click('Quote')
  await act(async () => {
    events.get('plugin.page.closed')!({ id: '1' })
    first.resolve({ kind: 'quote', sessionId: 's', selectedText: 'Excerpt first' })
  })
  expect(save).not.toHaveBeenCalled()
})

it.each([true, false])(
  'keeps the latest command result when an older decision settles last (success = %s)',
  async (success) => {
    const { view, propose, click, first, second } = await openPage()
    propose('command')
    await click('Confirm')
    propose('command', 'second')
    await click('Confirm')
    await act(async () => (success ? second.resolve({ kind: 'done' }) : second.reject(new Error('Failed'))))
    const result = success ? 'Success' : 'Save failed'
    expect(view.getByRole('status')).toHaveTextContent(result)
    await act(async () => (success ? first.reject(new Error('Failed')) : first.resolve({ kind: 'done' })))
    expect(view.getByRole('status')).toHaveTextContent(result)
  }
)
