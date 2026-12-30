import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'
import { dataApiService } from '@renderer/data/DataApiService'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import type { AssistantEntry, WorkCardData } from '@shared/data/api/schemas/personalAssistant'

import type { PersonalAssistantComposerProps } from '../PersonalAssistantComposer'
import PersonalAssistantPage from '../PersonalAssistantPage'

vi.mock('virtua', () => import('./conversationVirtualizer'))
vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')

vi.mock('../PersonalAssistantComposer', () => ({
  default: ({ onSubmit, topContent, prefill, disabled }: PersonalAssistantComposerProps) => (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        void onSubmit([{ type: 'text', text: String(new FormData(e.currentTarget).get('draft')) }])
      }}>
      {topContent}
      <input key={prefill?.id ?? 'empty'} name="draft" aria-label="Message" defaultValue={prefill?.text ?? ''} />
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

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.restoreAllMocks()
})

async function renderPage({
  entries = [{ id: 'm1', kind: 'answer', text: 'Ready to help', attachments: [], createdAt: 100 }],
  work = [],
  schedulingEnabled
}: {
  entries?: AssistantEntry[]
  work?: WorkCardData[]
  schedulingEnabled?: true
}) {
  MockUsePreferenceUtils.setPreferenceValue('feature.personal_assistant.model_id', 'p::chat')
  MockUsePreferenceUtils.setPreferenceValue('chat.message.style', 'bubble')
  MockUsePreferenceUtils.setPreferenceValue('chat.message.show_header', true)
  MockDataApiUtils.resetMocks()
  MockDataApiUtils.setCustomResponse('/pa/scopes/ensure', 'POST', { agentId: 'pa', mainSessionId: 'root' })

  const reads: Record<string, unknown> = {
    '/pa/conversation': { entries, work, schedulingEnabled },
    '/pa/works': work,
    '/pa/schedules': [],
    '/agents/pa': { id: 'pa', type: 'pi-durable', name: 'Personal Assistant', model: 'p::chat', configuration: {} },
    '/models/p::chat': {
      id: 'p::chat',
      modelId: 'chat',
      name: 'Agent model',
      providerId: 'p',
      isEnabled: true,
      capabilities: []
    },
    '/providers': []
  }

  vi.mocked(dataApiService.get).mockImplementation(async (path) => {
    if (!(path in reads)) throw new Error('Unexpected GET ' + path)
    return reads[path] as never
  })

  vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    if (route === 'ai.personal_assistant.approvals.list') return []
    return { mode: 'accepted' }
  })

  const root = createRootRoute()
  const paRoute = createRoute({
    getParentRoute: () => root,
    path: '/app/personal-assistant',
    component: PersonalAssistantPage,
    validateSearch: (search: Record<string, unknown>) => ({ workRef: search.workRef as string | undefined })
  })
  const router = createRouter({
    routeTree: root.addChildren([paRoute]),
    history: createMemoryHistory({ initialEntries: ['/app/personal-assistant'] })
  })
  await router.load()
  const { Wrapper } = createSWRTestWrapper()
  render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <CodeStyleProvider>
          <RouterProvider router={router} />
        </CodeStyleProvider>
      </Wrapper>
    </I18nextProvider>
  )
  await screen.findByText('Ready to help')
  return { user: userEvent.setup() }
}

it('prefills an ambient topic watch prompt from the Plans tab preset', async () => {
  const { user } = await renderPage({ schedulingEnabled: true })

  await user.click(screen.getByRole('button', { name: en['navbar.show_sidebar'] }))
  const sidebar = await screen.findByRole('complementary')
  await user.click(within(sidebar).getByRole('button', { name: en['personal_assistant.plan.list'] }))
  await user.click(
    await within(sidebar).findByRole('button', { name: en['personal_assistant.plan.ambient_watch.action'] })
  )

  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(
    en['personal_assistant.plan.ambient_watch.prompt']
  )
})
