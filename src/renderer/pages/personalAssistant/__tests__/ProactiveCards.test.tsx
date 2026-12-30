import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'
import { dataApiService } from '@renderer/data/DataApiService'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import type {
  AssistantEntry,
  PaCatchUpDigest,
  ProjectOnboardingRecon,
  ProjectScope,
  WorkCardData
} from '@shared/data/api/schemas/personalAssistant'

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
  scopes = [],
  catchUp,
  reconByWorkspaceId = {},
  schedulingEnabled
}: {
  entries?: AssistantEntry[]
  work?: WorkCardData[]
  scopes?: ProjectScope[]
  catchUp?: PaCatchUpDigest
  reconByWorkspaceId?: Record<string, ProjectOnboardingRecon>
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
    '/pa/scopes': scopes,
    '/pa/schedules': [],
    '/pa/catch-up': catchUp ?? {
      generatedAt: Date.now(),
      unmergedWorktrees: [],
      stalledWorks: [],
      projectUpdates: [],
      totalItems: 0
    },
    '/agent-workspaces': scopes.map((scope) => ({ id: scope.workspaceId, name: scope.name, type: 'user' })),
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
    ...Object.fromEntries(
      Object.entries(reconByWorkspaceId).map(([workspaceId, recon]) => [`/pa/projects/${workspaceId}/recon`, recon])
    )
  }

  vi.mocked(dataApiService.get).mockImplementation(async (path) => {
    if (!(path in reads)) throw new Error('Unexpected GET ' + path)
    return reads[path] as never
  })

  const ipcSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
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
  return { user: userEvent.setup(), ipcSpy }
}

it('strictly hides the catch-up banner when totalItems is 0 even after a long absence', async () => {
  window.localStorage.setItem('pa.catch_up.last_seen_at', String(Date.now() - 60 * 60 * 1000))
  await renderPage({
    catchUp: {
      generatedAt: Date.now(),
      unmergedWorktrees: [],
      stalledWorks: [],
      projectUpdates: [],
      totalItems: 0
    }
  })

  await waitFor(() => expect(dataApiService.get).toHaveBeenCalledWith('/pa/catch-up', expect.anything()))
  expect(screen.queryByRole('region', { name: en['personal_assistant.catch_up.title'] })).not.toBeInTheDocument()
})

it('shows the catch-up banner on return with updates, opens workbench, and submits synthesis prompt on Catch me up', async () => {
  const previousSeen = Date.now() - 45 * 60 * 1000
  window.localStorage.setItem('pa.catch_up.last_seen_at', String(previousSeen))
  const { user, ipcSpy } = await renderPage({
    catchUp: {
      generatedAt: Date.now(),
      since: previousSeen,
      unmergedWorktrees: [
        { workRef: 'w-1', workspaceId: 'ws-alpha', title: 'Auth refactor', status: 'completed', createdAt: 100 }
      ],
      stalledWorks: [
        { workRef: 'w-2', workspaceId: 'ws-alpha', title: 'Long build', status: 'running', createdAt: 200 }
      ],
      projectUpdates: [
        { workspaceId: 'ws-alpha', name: 'Alpha', branch: 'main', dirtyFileCount: 2, recentCommits: ['fix: edge case'] }
      ],
      totalItems: 3
    }
  })

  const banner = await screen.findByRole('region', { name: en['personal_assistant.catch_up.title'] })
  expect(banner).toHaveTextContent('1 unmerged worktrees')
  expect(banner).toHaveTextContent('1 stalled')
  expect(banner).toHaveTextContent('1 project updates')

  await user.click(within(banner).getByRole('button', { name: en['personal_assistant.catch_up.open_workbench'] }))
  const panel = await screen.findByRole('complementary', { name: en['personal_assistant.work.list'] })
  await waitFor(() => expect(panel).toBeVisible())

  await user.click(within(banner).getByRole('button', { name: en['personal_assistant.catch_up.action'] }))
  await waitFor(() =>
    expect(ipcSpy).toHaveBeenCalledWith('ai.personal_assistant.submit', {
      userMessageParts: [{ type: 'text', text: en['personal_assistant.catch_up.prompt'] }]
    })
  )
  await waitFor(() =>
    expect(screen.queryByRole('region', { name: en['personal_assistant.catch_up.title'] })).not.toBeInTheDocument()
  )
  expect(Number(window.localStorage.getItem('pa.catch_up.last_seen_at'))).toBeGreaterThan(previousSeen)
})

it('renders the Project Onboarding Recon card for an active project with 0 works, sends chip prompt, and persists dismissal', async () => {
  const scope: ProjectScope = {
    workspaceId: 'ws-recon',
    name: 'Cherry Studio',
    instructions: '',
    state: 'active',
    revision: 1,
    binding: 'bound',
    managed: false
  }
  const recon: ProjectOnboardingRecon = {
    workspaceId: 'ws-recon',
    name: 'Cherry Studio',
    isGitRepo: true,
    branch: 'feat/proactive',
    dirtyFileCount: 3,
    recentCommits: ['feat: add recon'],
    stack: ['TypeScript', 'React', 'Electron'],
    hasAgentInstructions: true,
    openTodos: ['Finish docs', 'Add tests']
  }

  const { user, ipcSpy } = await renderPage({
    scopes: [scope],
    reconByWorkspaceId: { 'ws-recon': recon }
  })

  const card = await screen.findByRole('region', { name: 'Ready to work on Cherry Studio' })
  expect(card).toHaveTextContent('Cherry Studio')
  expect(card).toHaveTextContent('feat/proactive')
  expect(card).toHaveTextContent('TypeScript, React, Electron')
  expect(card).toHaveTextContent('3 uncommitted changes')
  expect(card).toHaveTextContent('2 open TODOs')
  expect(
    within(card).getByRole('button', { name: en['personal_assistant.onboarding.recon_chip_summarize'] })
  ).toBeVisible()
  expect(within(card).getByRole('button', { name: en['personal_assistant.onboarding.recon_chip_watch'] })).toBeVisible()

  await user.click(
    within(card).getByRole('button', { name: en['personal_assistant.onboarding.recon_chip_review_dirty'] })
  )
  await waitFor(() =>
    expect(ipcSpy).toHaveBeenCalledWith('ai.personal_assistant.submit', {
      userMessageParts: [
        {
          type: 'text',
          text: en['personal_assistant.onboarding.recon_prompt_review_dirty']
            .replace('{{count}}', '3')
            .replace('{{name}}', 'Cherry Studio')
        }
      ]
    })
  )
  await waitFor(() =>
    expect(screen.queryByRole('region', { name: 'Ready to work on Cherry Studio' })).not.toBeInTheDocument()
  )
  expect(window.localStorage.getItem('pa.onboarding.recon.dismissed.ws-recon')).toBe('true')
})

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
