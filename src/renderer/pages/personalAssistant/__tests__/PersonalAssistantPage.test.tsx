import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { dataApiService } from '@renderer/data/DataApiService'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { WorkCardData } from '@shared/data/api/schemas/personalAssistant'

import type { PersonalAssistantComposerProps } from '../PersonalAssistantComposer'
import PersonalAssistantPage from '../PersonalAssistantPage'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')
vi.mock('@renderer/components/FilePreview', () => ({
  useOpenFilePreviewTab: () => vi.fn()
}))
// The separate editor suite covers IME, uploads and keyboard submission.
vi.mock('../PersonalAssistantComposer', () => ({
  default: ({ onSubmit, topContent, disabled }: PersonalAssistantComposerProps) => (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        void onSubmit([{ type: 'text', text: String(new FormData(e.currentTarget).get('draft')) }])
      }}>
      {topContent}
      <input name="draft" aria-label="Message" />
      <button type="submit" disabled={disabled}>
        Send
      </button>
    </form>
  )
}))

const i18n = createInstance()
beforeAll(async () => {
  window.scrollTo = vi.fn()
  HTMLElement.prototype.hasPointerCapture ??= () => false
  HTMLElement.prototype.setPointerCapture ??= () => {}
  HTMLElement.prototype.releasePointerCapture ??= () => {}
  HTMLElement.prototype.scrollIntoView ??= () => {}
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})
afterEach(() => vi.restoreAllMocks())

const makeWork = (workRef: string, revision: number): WorkCardData => ({
  workRef,
  revision,
  title: 'Weekly report',
  owner: 'Cherry Assistant',
  status: 'completed',
  createdAt: 500,
  artifacts: []
})
async function openPage(url = '/app/personal-assistant', failAgentOnce = false) {
  MockDataApiUtils.resetMocks()
  MockDataApiUtils.setCustomResponse('/pa/scopes/ensure', 'POST', { agentId: 'pa', mainSessionId: 'root' })
  const conversation = {
    entries: [{ id: 'msg', kind: 'input', text: 'Make the reports', attachments: [], createdAt: 300 }],
    work: [makeWork('first', 1), makeWork('second', 2)]
  }
  const reads: Record<string, unknown> = {
    '/pa/conversation': conversation,
    '/agents/pa': { id: 'pa', type: 'pi-durable', name: 'Personal Assistant', model: 'p::chat', configuration: {} },
    '/models/p::chat': {
      id: 'p::chat',
      modelId: 'chat',
      name: 'Agent model',
      providerId: 'p',
      isEnabled: true,
      capabilities: []
    },
    '/providers': [],
    '/pa/links': [],
    '/agents': {
      items: [
        { id: 'agent', name: 'Reports' },
        { id: 'other', name: 'Editor' }
      ]
    },
    '/agent-sessions': {
      items: [
        {
          id: 'user-chat',
          name: '',
          agentId: 'agent',
          workspace: { type: 'user', name: 'Finance' },
          lastActivityAt: '2026-12-01T12:00:00Z'
        },
        {
          id: 'second-chat',
          name: '',
          agentId: 'other',
          workspace: { type: 'system', name: 'random-internal-directory' },
          lastActivityAt: '2026-12-03T09:00:00Z'
        }
      ]
    }
  }
  vi.mocked(dataApiService.get).mockImplementation(async (path) => {
    if (path === '/agents/pa' && failAgentOnce) {
      failAgentOnce = false
      throw new Error('Temporary agent lookup failure')
    }
    if (!(path in reads)) throw Error('Unexpected request to ' + path)
    return reads[path] as never
  })
  const send = vi
    .spyOn(ipcApi, 'request')
    .mockImplementation(async (route) => (route === 'ai.personal_assistant.approvals.list' ? [] : { mode: 'accepted' }))
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/app/personal-assistant',
    component: PersonalAssistantPage,
    validateSearch: (search: Record<string, unknown>) => ({ workRef: search.workRef as string | undefined })
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [url] })
  })
  await router.load()
  const { Wrapper } = createSWRTestWrapper()
  render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <RouterProvider router={router} />
      </Wrapper>
    </I18nextProvider>
  )
  return { send, conversation, reads }
}

it('revises the chosen same-name item and can remove the selection to send independent work', async () => {
  const user = userEvent.setup()
  const { send } = await openPage()
  const cards = await screen.findAllByRole('article', { name: 'Weekly report' })
  expect(cards).toHaveLength(2)
  expect(screen.getAllByRole('textbox')).toHaveLength(1)
  const second = cards.find((card) => within(card).queryByText('Version 2'))!
  await user.click(within(second).getByRole('button', { name: 'Continue Editing' }))
  await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Translate')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  expect(send).toHaveBeenCalledWith('ai.personal_assistant.submit', {
    workRef: 'second',
    expectedRevision: 2,
    userMessageParts: [{ type: 'text', text: 'Translate' }]
  })
  await user.click(within(second).getByRole('button', { name: 'Continue Editing' }))
  await user.click(screen.getByRole('button', { name: 'Remove work reference' }))
  await user.click(screen.getByRole('button', { name: 'Send' }))
  expect(send).toHaveBeenLastCalledWith('ai.personal_assistant.submit', {
    userMessageParts: [{ type: 'text', text: 'Translate' }]
  })
})
it('does not silently retarget a selected version after another window publishes a revision', async () => {
  const user = userEvent.setup()
  const { send, conversation, reads } = await openPage()
  const cards = await screen.findAllByRole('article', { name: 'Weekly report' })
  await user.click(
    within(cards.find((card) => within(card).queryByText('Version 1'))!).getByRole('button', {
      name: 'Continue Editing'
    })
  )
  reads['/pa/conversation'] = { ...conversation, work: [makeWork('first', 3)] }
  act(() => MockDataApiUtils.emitDataChange([{ endpoint: '/pa/conversation' }]))
  expect(await screen.findByText(en['personal_assistant.work.changed'])).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  expect(send).not.toHaveBeenCalledWith('ai.personal_assistant.submit', expect.anything())
})
it('opens a read-only deep link with no extra composer or access to a worker session', async () => {
  await openPage('/app/personal-assistant?workRef=second')
  const dialog = await screen.findByRole('dialog', { name: 'Weekly report' })
  expect(within(dialog).getByText('Version 2')).toBeInTheDocument()
  expect(within(dialog).queryByRole('textbox')).not.toBeInTheDocument()
  expect(vi.mocked(dataApiService.get).mock.calls.some(([path]) => path.startsWith('/agent-sessions/'))).toBe(false)
})
it('retries the agent lookup when configuration failed to load', async () => {
  const user = userEvent.setup()
  await openPage('/app/personal-assistant', true)
  const alert = await screen.findByRole('alert')
  await user.click(within(alert).getByRole('button', { name: en['common.retry'] }))
  expect(await screen.findByRole('textbox', { name: 'Message' })).toBeEnabled()
})

it.each([
  { result: { ok: true }, expired: false },
  { result: { ok: true, approved: false }, expired: true },
  { result: { ok: false, reason: 'rejected' }, expired: true }
] as const)('reports an expired approval only when the approval failed ($result)', async ({ result, expired }) => {
  const user = userEvent.setup()
  const notify = vi.spyOn(toast, 'error').mockReturnValue('approval-toast')
  const { send } = await openPage()
  let pending = true
  const approval = {
    approvalId: 'a',
    preview: {
      kind: 'dispatch-work',
      effect: 'create',
      scope: 'private',
      workTitle: 'Figures',
      agentName: 'Reports',
      excerpts: [],
      attachments: []
    }
  } as const
  send.mockImplementation(async (route) => {
    if (route === 'ai.personal_assistant.approvals.list') return pending ? [approval] : []
    pending = false
    return result
  })
  const button = await screen.findByRole('button', { name: 'Approve' })
  await user.click(button)
  await waitFor(() => expect(button).not.toBeInTheDocument())
  expect(send).toHaveBeenCalledWith('ai.personal_assistant.approvals.respond', { approvalId: 'a', approved: true })
  if (expired) expect(notify).toHaveBeenCalledWith(en['personal_assistant.approval.unavailable'])
  else expect(notify).not.toHaveBeenCalled()
})

it('links an ordinary conversation only after the user selects it', async () => {
  const user = userEvent.setup()
  await openPage()
  await user.click(await screen.findByRole('button', { name: 'Manage linked conversations' }))
  const dialog = await screen.findByRole('dialog', { name: 'Linked conversations' })
  expect(await within(dialog).findByText(/Reports · Finance/)).toBeInTheDocument()
  expect(within(dialog).getByText(/Editor ·/)).toBeInTheDocument()
  expect(within(dialog).queryByText(/random-internal-directory/)).not.toBeInTheDocument()
  await user.type(within(dialog).getByRole('textbox', { name: 'Search conversations' }), 'Finance')
  expect(dataApiService.put).not.toHaveBeenCalled()
  await user.click(within(dialog).getByRole('button', { name: 'Link' }))
  await waitFor(() =>
    expect(dataApiService.put).toHaveBeenCalledWith(
      '/pa/links/user-chat',
      expect.objectContaining({ body: { linked: true } })
    )
  )
})
