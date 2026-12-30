import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { CodeStyleProvider } from '@renderer/components/CodeStyleProvider'
import { dataApiService } from '@renderer/data/DataApiService'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { AgentConfigChangePreview } from '@shared/ai/agentConfigToolOutput'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type {
  AssistantConversation,
  AssistantEntry,
  ProjectScope,
  WorkArtifact,
  WorkCardData
} from '@shared/data/api/schemas/personalAssistant'
import type { PersonalAssistantApproval, PersonalAssistantApprovalPreview } from '@shared/ipc/schemas/ai'

import type { PersonalAssistantComposerProps } from '../PersonalAssistantComposer'
import PersonalAssistantPage from '../PersonalAssistantPage'

vi.mock('virtua', () => import('./conversationVirtualizer'))
vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')
const { openFilePreview } = vi.hoisted(() => ({ openFilePreview: vi.fn() }))
vi.mock('@renderer/components/FilePreview', () => ({
  useOpenFilePreviewTab: () => openFilePreview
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
  // The edit approval preview mounts @pierre/diffs, which adopts a stylesheet in its shadow root.
  CSSStyleSheet.prototype.replaceSync ??= () => {}
  window.scrollTo = vi.fn()
  HTMLElement.prototype.hasPointerCapture ??= () => false
  HTMLElement.prototype.setPointerCapture ??= () => {}
  HTMLElement.prototype.releasePointerCapture ??= () => {}
  HTMLElement.prototype.scrollIntoView ??= () => {}
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})
afterEach(() => {
  window.localStorage.removeItem('pa.onboarding.projects.dismissed')
  vi.restoreAllMocks()
})

const makeWork = (workRef: string, revision: number): WorkCardData => ({
  workRef,
  revision,
  title: 'Weekly report',
  owner: 'Cherry Assistant',
  status: 'completed',
  createdAt: 500,
  artifacts: []
})
async function openPage({
  url = '/app/personal-assistant',
  failAgentOnce = false,
  attachments = [],
  entries = [{ id: 'msg', kind: 'input', text: 'Make the reports', attachments, createdAt: 300 }],
  work = [makeWork('first', 1), makeWork('second', 2)],
  works,
  hasMore,
  nextBefore,
  conversationPages,
  scopes = [],
  workspaces = [],
  approval,
  approvalSource,
  approvals,
  configPreview,
  extraReads
}: {
  url?: string
  failAgentOnce?: boolean
  attachments?: WorkArtifact[]
  entries?: AssistantEntry[]
  work?: WorkCardData[]
  works?: WorkCardData[]
  hasMore?: boolean
  nextBefore?: number
  conversationPages?: Record<number, AssistantConversation>
  scopes?: ProjectScope[]
  workspaces?: AgentWorkspaceEntity[]
  approval?: PersonalAssistantApprovalPreview | Promise<PersonalAssistantApprovalPreview>
  approvalSource?: PersonalAssistantApproval['source']
  approvals?: PersonalAssistantApproval[]
  configPreview?: Promise<AgentConfigChangePreview>
  extraReads?: Record<string, unknown>
} = {}) {
  MockUsePreferenceUtils.setPreferenceValue('feature.personal_assistant.model_id', 'p::chat')
  MockUsePreferenceUtils.setPreferenceValue('chat.message.style', 'bubble')
  MockUsePreferenceUtils.setPreferenceValue('chat.message.show_header', true)
  MockDataApiUtils.resetMocks()
  MockDataApiUtils.setCustomResponse('/pa/scopes/ensure', 'POST', { agentId: 'pa', mainSessionId: 'root' })
  const conversation = {
    entries,
    work,
    ...(hasMore !== undefined ? { hasMore } : {}),
    ...(nextBefore !== undefined ? { nextBefore } : {})
  }
  const knownWorks = works ? [...work, ...works] : work
  const reads: Record<string, unknown> = {
    '/pa/conversation': conversation,
    ...(works !== undefined ? { '/pa/works': works } : {}),
    ...Object.fromEntries(
      knownWorks.map(({ workRef }) => [`/pa/works/${workRef}/process`, { delivered: false, runs: [] }])
    ),
    ...Object.fromEntries(
      knownWorks.map(({ workRef }) => [`/pa/works/${workRef}/model`, { source: 'worker', model: null }])
    ),
    '/pa/scopes': scopes,
    '/pa/settings': {
      mcps: [],
      knowledgeBaseIds: [],
      disabledTools: [],
      permissionMode: 'auto',
      skills: [],
      quietHours: { enabled: false, start: '23:00', end: '08:00' }
    },
    '/agent-channels': [],
    '/agent-workspaces': workspaces,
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
    ...extraReads
  }
  vi.mocked(dataApiService.get).mockImplementation(async (path, options) => {
    if (path === '/agents/pa' && failAgentOnce) {
      failAgentOnce = false
      throw new Error('Temporary agent lookup failure')
    }
    if (path === '/pa/conversation') {
      const before = options?.query && 'before' in options.query ? options.query.before : undefined
      if (typeof before === 'number' && conversationPages && before in conversationPages) {
        return conversationPages[before] as never
      }
    }
    if (!(path in reads)) throw Error('Unexpected request to ' + path)
    return reads[path] as never
  })
  const send = vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    if (route === 'ai.personal_assistant.approvals.list') {
      if (approvals) return approvals
      return approval
        ? [{ approvalId: 'preview', createdAt: 600, preview: await approval, source: approvalSource }]
        : []
    }
    if (route === 'ai.agent.preview_config_change') return configPreview
    if (route === 'ai.personal_assistant.approvals.respond') return { ok: true }
    if (route === 'file.get_physical_path') return '/tmp/selected.pdf'
    return { mode: 'accepted' }
  })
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
        <CodeStyleProvider>
          <RouterProvider router={router} />
        </CodeStyleProvider>
      </Wrapper>
    </I18nextProvider>
  )
  return { send, conversation, reads }
}

it('shows one approval blocker without a second prompt or automatic retry and clears it on a new revision', async () => {
  const user = userEvent.setup()
  const initial = { ...makeWork('first', 1), status: 'running' as const }
  const { reads, conversation, send } = await openPage({ work: [initial] })
  const draft = await screen.findByRole('textbox', { name: 'Message' })
  await user.type(draft, 'Check the draft first')
  const blocker = en['personal_assistant.work.blocker.approval']
  const refresh = (work: WorkCardData) => {
    reads['/pa/conversation'] = { ...conversation, work: [work] }
    act(() => MockDataApiUtils.emitDataChange([{ endpoint: '/pa/conversation' }]))
  }
  refresh({ ...initial, status: 'blocked', blocker: 'approval' })
  expect(await screen.findByText(blocker)).toBeVisible()
  refresh({ ...initial, status: 'completed', blocker: 'approval' })
  expect(await screen.findByText(en['personal_assistant.work.status.completed'])).toBeVisible()
  expect(screen.getAllByText(blocker)).toHaveLength(1)
  expect(screen.queryByRole('region', { name: 'Approval required' })).not.toBeInTheDocument()
  expect(draft).toHaveFocus()
  expect(draft).toHaveValue('Check the draft first')
  expect(send).not.toHaveBeenCalledWith('ai.personal_assistant.submit', expect.anything())
  refresh({ ...initial, revision: 2 })
  await waitFor(() => expect(screen.queryByText(blocker)).not.toBeInTheDocument())
})

it('revises the chosen same-name item and can remove the selection to send independent work', async () => {
  const user = userEvent.setup()
  const { send, reads } = await openPage({ work: [makeWork('first-12345678', 1), makeWork('second-12345678', 2)] })
  reads['/pa/works/first-12345678/process'] = { delivered: true, runs: [] }
  const cards = await screen.findAllByRole('article', { name: 'Weekly report' })
  expect(cards).toHaveLength(2)
  expect(cards[0].closest('[data-ui="personal-assistant.work-group"]')).toBe(
    cards[1].closest('[data-ui="personal-assistant.work-group"]')
  )
  expect(screen.getAllByRole('textbox')).toHaveLength(1)
  const [first, second] = cards
  for (const [card, ref, revision, delivery] of [
    [first, 'first-12345678', 1, en['personal_assistant.work.delivered']],
    [second, 'second-12345678', 2, en['personal_assistant.work.not_delivered']]
  ] as const) {
    expect(card).toBeVisible()
    expect(card).not.toHaveTextContent(/#12345678|#first-12345678|#second-12345678|Version/)
    const preview = within(card).getByRole('button', { name: /^Weekly report/ })
    expect(preview).not.toHaveAccessibleName(/#|Version/)
    await user.click(preview)
    const details = await screen.findByRole('complementary', { name: 'Weekly report' })
    await waitFor(() => expect(details).toBeVisible())
    expect(within(details).queryByText(`#${ref}`)).not.toBeInTheDocument()
    expect(within(details).getByText(`Version ${revision}`)).toBeVisible()
    expect(await within(details).findByText(delivery)).toBeVisible()
    expect(preview).toHaveAttribute('aria-pressed', 'true')
  }
  await user.click(screen.getByRole('button', { name: en['common.close_sidebar'] }))
  await user.click(within(second).getByRole('button', { name: 'Continue Editing' }))
  await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Translate')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  expect(send).toHaveBeenCalledWith('ai.personal_assistant.submit', {
    workRef: 'second-12345678',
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
  const [first] = await screen.findAllByRole('article', { name: 'Weekly report' })
  await user.click(within(first).getByRole('button', { name: 'Continue Editing' }))
  expect(screen.getByRole('button', { name: 'Remove work reference' })).toBeEnabled()
  expect(screen.queryByText('Version 1')).not.toBeInTheDocument()
  reads['/pa/conversation'] = { ...conversation, work: [makeWork('first', 3)] }
  act(() => MockDataApiUtils.emitDataChange([{ endpoint: '/pa/conversation' }]))
  expect(await screen.findByText(en['personal_assistant.work.changed'])).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  expect(send).not.toHaveBeenCalledWith('ai.personal_assistant.submit', expect.anything())
})
it('loads the selected work model on demand and confirms a session-only reset', async () => {
  const user = userEvent.setup()
  const { reads } = await openPage({ work: [makeWork('first', 3)] })
  reads['/pa/works/first/model'] = {
    model: 'p::chat',
    recordedModel: 'p::old',
    version: 'v1',
    source: 'worker',
    overridden: true,
    canReset: true
  }
  const card = await screen.findByRole('article', { name: 'Weekly report' })
  expect(vi.mocked(dataApiService.get).mock.calls.some(([path]) => path.startsWith('/pa/works/'))).toBe(false)
  await user.click(within(card).getByRole('button', { name: /^Weekly report/ }))
  const panel = await screen.findByRole('complementary', { name: 'Weekly report' })
  await waitFor(() => expect(panel).toBeVisible())
  expect(within(panel).queryByText('#first')).not.toBeInTheDocument()
  expect(within(panel).getByText('Version 3')).toBeVisible()
  expect(await within(panel).findByText('p::old')).toBeVisible()
  await user.click(within(panel).getByRole('button', { name: en['personal_assistant.model.default'] }))
  expect(dataApiService.put).not.toHaveBeenCalled()
  await user.click(await screen.findByRole('button', { name: en['agent.session.model_switch_confirm.confirm'] }))
  await waitFor(() =>
    expect(dataApiService.put).toHaveBeenCalledWith(
      '/pa/works/first/model',
      expect.objectContaining({
        body: expect.objectContaining({ expectedRevision: 3, expectedVersion: 'v1', model: null })
      })
    )
  )
})

it('opens a read-only deep link with no extra composer or access to a worker session', async () => {
  const user = userEvent.setup()
  const { send } = await openPage({ url: '/app/personal-assistant?workRef=second' })
  const panel = await screen.findByRole('complementary', { name: 'Weekly report' })
  await waitFor(() => expect(panel).toBeVisible())
  expect(within(panel).queryByText('#second')).not.toBeInTheDocument()
  expect(within(panel).getByText('Version 2')).toBeInTheDocument()
  expect(within(panel).queryByRole('textbox')).not.toBeInTheDocument()
  await user.type(screen.getByRole('textbox', { name: 'Message' }), 'New question')
  await user.click(screen.getByRole('button', { name: 'Send' }))
  expect(send).toHaveBeenCalledWith('ai.personal_assistant.submit', {
    userMessageParts: [{ type: 'text', text: 'New question' }]
  })
  expect(vi.mocked(dataApiService.get).mock.calls.some(([path]) => path.startsWith('/agent-sessions/'))).toBe(false)
})
it('retries the agent lookup when configuration failed to load', async () => {
  const user = userEvent.setup()
  await openPage({ failAgentOnce: true })
  const alert = await screen.findByRole('alert')
  await user.click(within(alert).getByRole('button', { name: en['common.retry'] }))
  expect(await screen.findByRole('textbox', { name: 'Message' })).toBeEnabled()
  expect(vi.mocked(dataApiService.get).mock.calls.some(([path]) => path === '/pa/scopes/binding-status')).toBe(false)
})

it('keeps pending worker decisions in conversation order as later messages arrive and decisions settle', async () => {
  const user = userEvent.setup()
  const permission: PersonalAssistantApproval = {
    approvalId: 'export',
    createdAt: 400,
    source: { workTitle: 'Draft export', agentName: 'Writer' },
    preview: {
      kind: 'shell',
      shell: 'bash',
      command: 'pwd',
      cwd: '/tmp',
      scope: 'sandbox',
      risks: []
    }
  }
  const question: PersonalAssistantApproval = {
    approvalId: 'format',
    createdAt: 500,
    source: { workTitle: 'Choose format', agentName: 'Writer' },
    preview: {
      kind: 'question',
      questions: [
        {
          question: 'Which format?',
          header: 'Format',
          multiSelect: false,
          options: [{ label: 'PDF' }, { label: 'HTML' }]
        }
      ]
    }
  }
  let pending = [question, permission]
  const { send, reads, conversation } = await openPage({ work: [makeWork('first', 1)], approvals: pending })
  send.mockImplementation(async (route) => {
    if (route === 'ai.personal_assistant.approvals.list') return pending
    if (route === 'ai.personal_assistant.approvals.respond') {
      pending = [question]
      return { ok: true }
    }
    throw new Error('Unexpected request ' + route)
  })
  const approvalCard = await screen.findByRole('region', { name: en['personal_assistant.approval.title'] })
  const questionCard = await screen.findByRole('region', { name: en['agent.askUserQuestion.title'] })
  const log = screen.getByRole('log')
  expect(log).toContainElement(approvalCard)
  expect(within(approvalCard).getByText('pwd')).toBeVisible()
  expect(approvalCard).not.toHaveTextContent(/seconds/)
  expect(log).toContainElement(questionCard)
  expect(log).toHaveTextContent(/Make the reports.*Draft export.*Weekly report.*Choose format/)

  reads['/pa/conversation'] = {
    ...conversation,
    entries: [
      ...conversation.entries,
      { id: 'later', kind: 'input', text: 'Send another report', attachments: [], createdAt: 700 }
    ]
  }
  act(() => MockDataApiUtils.emitDataChange([{ endpoint: '/pa/conversation' }]))
  expect(await within(log).findByText('Send another report')).toBeVisible()
  expect(log).toHaveTextContent(/Make the reports.*Draft export.*Weekly report.*Choose format.*Send another report/)

  await user.click(within(approvalCard).getByRole('button', { name: 'Approve' }))
  expect(send).toHaveBeenCalledWith('ai.personal_assistant.approvals.respond', {
    approvalId: 'export',
    approved: true
  })
  await waitFor(() => expect(approvalCard).not.toBeInTheDocument())
  expect(log).toHaveTextContent(/Make the reports.*Weekly report.*Choose format.*Send another report/)
  expect(questionCard).toBeVisible()
})

it('shows a pending approval in the conversation when there is no message or work history', async () => {
  await openPage({
    entries: [],
    work: [],
    approval: {
      kind: 'tool',
      toolName: 'read',
      input: { path: '/tmp/report.md' },
      canonicalTool: { kind: 'read', filePath: '/tmp/report.md' }
    }
  })
  const approval = await screen.findByRole('region', { name: en['personal_assistant.approval.title'] })
  expect(screen.getByRole('log')).toContainElement(approval)
  expect(screen.queryByRole('heading', { name: en['personal_assistant.welcome'] })).not.toBeInTheDocument()
})

it.each([
  { result: { ok: true }, expired: false },
  { result: { ok: true, approved: false }, expired: true },
  { result: { ok: false, reason: 'rejected' }, expired: true }
] as const)('reports an expired approval only when the approval failed ($result)', async ({ result, expired }) => {
  const user = userEvent.setup()
  const notify = vi.spyOn(toast, 'error').mockReturnValue('approval-toast')
  let pending = true
  const approval: PersonalAssistantApproval = {
    approvalId: 'a',
    createdAt: 600,
    preview: {
      kind: 'dispatch-work',
      effect: 'create',
      scope: 'private',
      workTitle: 'Figures',
      agentName: 'Reports',
      instructions: [],
      attachments: []
    }
  }
  const { send } = await openPage({ approvals: [approval] })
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

it('allows a second worker decision while the first permission is being delivered', async () => {
  const user = userEvent.setup()
  const permission = (approvalId: string, createdAt: number): PersonalAssistantApproval => ({
    approvalId,
    createdAt,
    source: { workTitle: approvalId, agentName: 'Report writer' },
    preview: {
      kind: 'shell',
      shell: 'bash',
      scope: 'sandbox',
      command: 'pwd',
      cwd: '/tmp',
      timeoutSeconds: 60,
      risks: []
    }
  })
  const response = Promise.withResolvers<{ ok: true }>()
  let requests = [permission('Draft', 600), permission('Review', 700)]
  const { send } = await openPage({ approvals: requests })
  send.mockImplementation(async (route, input) => {
    if (route === 'ai.personal_assistant.approvals.list') return requests
    if (route === 'ai.personal_assistant.approvals.respond') {
      if (input && typeof input === 'object' && 'approvalId' in input && input.approvalId === 'Draft')
        return response.promise
      requests = [permission('Draft', 600)]
      return { ok: true }
    }
    throw new Error('Unexpected request ' + route)
  })
  const regions = await screen.findAllByRole('region', { name: 'Approval required' })
  const draft = within(regions.find((region) => within(region).queryByText('Draft'))!)
  const review = within(regions.find((region) => within(region).queryByText('Review'))!)
  await user.click(draft.getByRole('button', { name: 'Approve' }))
  expect(draft.getByRole('button', { name: 'Deny' })).toBeDisabled()
  expect(review.getByRole('button', { name: 'Deny' })).toBeEnabled()
  await user.click(draft.getByRole('button', { expanded: true }))
  await user.click(review.getByRole('button', { name: 'Deny' }))
  expect(send).toHaveBeenCalledWith('ai.personal_assistant.approvals.respond', {
    approvalId: 'Review',
    approved: false
  })
  await waitFor(() => expect(screen.queryByText('Review')).not.toBeInTheDocument())
  await user.click(draft.getByRole('button', { expanded: false }))
  expect(draft.getByRole('button', { name: 'Approve' })).toBeDisabled()
  requests = []
  await act(async () => response.resolve({ ok: true }))
  await waitFor(() => expect(screen.queryByText('Draft')).not.toBeInTheDocument())
})

it('lists questions for the same work independently and keeps the draft active when they arrive', async () => {
  const user = userEvent.setup()
  let notify!: () => void
  vi.spyOn(window.api.ipcApi, 'on').mockImplementation((name, callback) => {
    if (name === 'ai.personal_assistant.approvals.changed') notify = () => callback(undefined)
    return () => {}
  })
  const question = (approvalId: string, text: string, createdAt: number): PersonalAssistantApproval => ({
    approvalId,
    createdAt,
    source: { workRef: 'first', workTitle: 'Weekly report', agentName: 'Writer' },
    preview: {
      kind: 'question',
      questions: [
        {
          question: text,
          header: approvalId,
          multiSelect: false,
          options: [{ label: `Add ${approvalId}` }, { label: 'Skip' }]
        }
      ]
    }
  })
  const figures = question('Figures', 'Include figures?', 600)
  const sources = question('Sources', 'Include sources?', 650)
  const { send } = await openPage({
    work: [{ ...makeWork('first', 1), status: 'blocked', blocker: 'awaiting_answer' }]
  })
  const composer = await screen.findByRole('textbox', { name: 'Message' })
  await user.type(composer, 'Independent draft')
  let pending = [figures, sources]
  send.mockImplementation(async (route, input) => {
    if (route === 'ai.personal_assistant.approvals.list') return pending
    if (
      route === 'ai.personal_assistant.approvals.respond' &&
      input &&
      typeof input === 'object' &&
      'approvalId' in input
    ) {
      pending = pending.filter((request) => request.approvalId !== input.approvalId)
      return { ok: true }
    }
    throw new Error('Unexpected request ' + route)
  })
  act(notify)
  const log = within(screen.getByRole('log'))
  await log.findByText('Include sources?')
  expect(composer).toHaveFocus()
  await user.click(screen.getByRole('button', { name: en['navbar.show_sidebar'] }))
  const panel = await screen.findByRole('complementary', { name: en['personal_assistant.work.list'] })
  await waitFor(() => expect(panel).toBeVisible())
  const list = within(panel)
  expect(list.getByRole('heading', { name: en['personal_assistant.work.group.awaiting'] })).toBeVisible()
  expect(list.queryByRole('heading', { name: en['personal_assistant.work.group.recent'] })).not.toBeInTheDocument()
  const figuresRow = list.getByRole('button', { name: /Include figures/ })
  expect(figuresRow).toHaveTextContent('Weekly report')
  expect(figuresRow).toHaveTextContent(en['personal_assistant.work.answer_question'])
  expect(list.getByRole('button', { name: /Include sources/ })).toBeVisible()
  expect(list.queryByRole('region', { name: en['agent.askUserQuestion.title'] })).not.toBeInTheDocument()

  await user.click(figuresRow)
  await user.click(log.getByRole('button', { name: /Add Figures/ }))
  await waitFor(() => expect(list.queryByRole('button', { name: /Include figures/ })).not.toBeInTheDocument())
  expect(list.getByRole('button', { name: /Include sources/ })).toBeVisible()
  await user.click(log.getByRole('button', { name: en['agent.askUserQuestion.close'] }))
  await waitFor(() =>
    expect(list.queryByRole('heading', { name: en['personal_assistant.work.group.awaiting'] })).not.toBeInTheDocument()
  )
  expect(composer).toHaveValue('Independent draft')
})

it('keeps a rejected answer editable and dismisses the question without sending the draft', async () => {
  const user = userEvent.setup()
  const notify = vi.spyOn(toast, 'error').mockReturnValue('question-toast')
  const { send } = await openPage({
    work: [],
    approval: {
      kind: 'question',
      questions: [
        {
          question: 'What should we publish?',
          header: 'Scope',
          multiSelect: false,
          options: [{ label: 'All' }, { label: 'Summary' }]
        }
      ]
    }
  })
  const card = within(await screen.findByRole('region', { name: en['agent.askUserQuestion.title'] }))
  await user.click(screen.getByRole('button', { name: en['navbar.show_sidebar'] }))
  const panel = await screen.findByRole('complementary', { name: en['personal_assistant.work.list'] })
  await waitFor(() => expect(panel).toBeVisible())
  const list = within(panel)
  const answer = card.getByRole('textbox')
  await user.type(answer, 'Appendix')
  send.mockResolvedValueOnce({ ok: false, reason: 'rejected' })
  await user.keyboard('{Enter}')
  await waitFor(() => expect(notify).toHaveBeenCalledWith(en['personal_assistant.approval.unavailable']))
  expect(answer).toBeEnabled()
  expect(answer).toHaveValue('Appendix')
  expect(list.getByRole('button', { name: /What should we publish/ })).toBeVisible()
  await user.click(card.getByRole('button', { name: en['agent.askUserQuestion.close'] }))
  expect(send).toHaveBeenCalledWith('ai.personal_assistant.approvals.respond', {
    approvalId: 'preview',
    approved: false
  })
  expect(send).not.toHaveBeenCalledWith('ai.personal_assistant.submit', expect.anything())
})

it('identifies the worker awaiting shell permission and submits its decision from the Personal Assistant', async () => {
  const user = userEvent.setup()
  const { send } = await openPage({
    approvalSource: { workTitle: 'Prepare the report', agentName: 'Report writer' },
    approval: {
      kind: 'shell',
      shell: 'bash',
      command: 'printf hello',
      cwd: '/tmp/report-workspace',
      scope: 'sandbox',
      timeoutSeconds: 60,
      risks: []
    }
  })
  const panel = await screen.findByRole('region', { name: 'Approval required' })
  expect(panel).toHaveTextContent('Report writer')
  expect(panel).toHaveTextContent('Prepare the report')
  expect(panel).toHaveTextContent('printf hello')
  expect(panel).toHaveTextContent('/tmp/report-workspace')
  await user.click(within(panel).getByRole('button', { name: 'Approve' }))
  expect(send).toHaveBeenCalledWith('ai.personal_assistant.approvals.respond', {
    approvalId: 'preview',
    approved: true
  })
})

it('previews the worker’s proposed file contents behind a collapsed disclosure and allows the Personal Assistant to deny the tool', async () => {
  const user = userEvent.setup()
  const { send } = await openPage({
    approvalSource: { workTitle: 'Prepare the report', agentName: 'Report writer' },
    approval: {
      kind: 'tool',
      toolName: 'write',
      input: { path: '/tmp/report.md', content: 'Quarterly findings' },
      canonicalTool: { kind: 'write', filePath: '/tmp/report.md', content: 'Quarterly findings' }
    }
  })
  const panel = await screen.findByRole('region', { name: 'Approval required' })
  expect(panel).toHaveTextContent('Report writer')
  expect(panel).toHaveTextContent('Prepare the report')
  expect(panel).toHaveTextContent('write')
  expect(within(panel).getByText('report.md')).toBeVisible()
  expect(within(panel).getByText('/tmp')).toBeVisible()
  expect(within(panel).getByTitle('/tmp/report.md')).toBeVisible()
  expect(within(panel).queryByText('Quarterly findings')).not.toBeInTheDocument()
  const toggle = within(panel).getByRole('button', { name: en['personal_assistant.approval.view_content'] })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await user.click(toggle)
  expect(within(panel).getByText('Quarterly findings')).toBeVisible()
  expect(within(panel).getByRole('button', { name: en['personal_assistant.approval.hide_content'] })).toHaveAttribute(
    'aria-expanded',
    'true'
  )
  await user.click(within(panel).getByRole('button', { name: 'Deny' }))
  expect(send).toHaveBeenCalledWith('ai.personal_assistant.approvals.respond', {
    approvalId: 'preview',
    approved: false
  })
})

it.each([true, false])('requires a successful Agent settings preview before approval (ok=%s)', async (ok) => {
  const user = userEvent.setup()
  const pending = Promise.withResolvers<AgentConfigChangePreview>()
  const { send } = await openPage({
    approval: {
      kind: 'tool',
      toolName: 'mcp__assistant__update_agent',
      input: { agentId: 'target', name: 'New name' },
      canonicalTool: { kind: 'generic', title: 'update_agent' }
    },
    configPreview: pending.promise
  })
  const panel = await screen.findByRole('region', { name: 'Approval required' })
  const approve = within(panel).getByRole('button', { name: 'Approve' })
  expect(approve).toBeDisabled()
  await user.click(approve)
  expect(send).not.toHaveBeenCalledWith('ai.personal_assistant.approvals.respond', expect.anything())
  expect(send).toHaveBeenCalledWith('ai.agent.preview_config_change', { approvalId: 'preview' })

  await act(async () => pending.resolve(ok ? { ok: true, summary: ['Name: Old name → New name'] } : { ok: false }))
  if (ok) {
    expect(await within(panel).findByText('Name: Old name → New name')).toBeVisible()
    expect(approve).toBeEnabled()
    await user.click(approve)
  } else {
    expect(await within(panel).findByText(en['agent.toolPermission.agent_config.error'])).toBeVisible()
    expect(approve).toBeDisabled()
    await user.click(approve)
    expect(send).not.toHaveBeenCalledWith('ai.personal_assistant.approvals.respond', expect.anything())
    await user.click(within(panel).getByRole('button', { name: 'Deny' }))
  }
  expect(send).toHaveBeenCalledWith('ai.personal_assistant.approvals.respond', {
    approvalId: 'preview',
    approved: ok
  })
})

it('shows the actual read range alongside the worker tool preview', async () => {
  await openPage({
    approval: {
      kind: 'tool',
      toolName: 'read',
      input: { path: '/tmp/report.md', offset: 17, limit: 23 },
      canonicalTool: { kind: 'read', filePath: '/tmp/report.md', offset: 17, limit: 23 }
    }
  })
  const panel = await screen.findByRole('region', { name: 'Approval required' })
  expect(panel).toHaveTextContent('/tmp/report.md')
  expect(panel).toHaveTextContent('read')
  expect(within(panel).getByRole('row', { name: 'offset 17' })).toBeVisible()
  expect(within(panel).getByRole('row', { name: 'limit 23' })).toBeVisible()
})

it('lets the user review a collapsed edit approval and its replacement scope', async () => {
  const user = userEvent.setup()
  await openPage({
    approval: {
      kind: 'tool',
      toolName: 'edit',
      input: { path: '/tmp/report.md', oldText: 'Draft result', newText: 'Reviewed result', replaceAll: true },
      canonicalTool: {
        kind: 'edit',
        filePath: '/tmp/report.md',
        oldString: 'Draft result',
        newString: 'Reviewed result',
        replaceAll: true
      }
    }
  })
  const panel = await screen.findByRole('region', { name: 'Approval required' })
  expect(within(panel).getByText('report.md')).toBeVisible()
  expect(within(panel).getByText('/tmp')).toBeVisible()
  expect(within(panel).getByTitle('/tmp/report.md')).toBeVisible()
  expect(within(panel).getByText('replace_all')).toBeVisible()
  const toggle = within(panel).getByRole('button', { name: en['personal_assistant.approval.view_content'] })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await user.click(toggle)
  expect(within(panel).getByRole('button', { name: en['personal_assistant.approval.hide_content'] })).toHaveAttribute(
    'aria-expanded',
    'true'
  )
  expect(within(panel).getByText('/tmp/report.md')).toBeVisible()
})

it('routes linked worker tool approvals into WorkDetailsPanel without trapping manual close', async () => {
  const user = userEvent.setup()
  let pending: PersonalAssistantApproval[] = [
    {
      approvalId: 'linked-write',
      createdAt: 600,
      source: { workRef: 'first', workTitle: 'Weekly report', agentName: 'Writer' },
      preview: {
        kind: 'tool',
        toolName: 'write',
        input: { path: '/Users/demo/Desktop/weekly.md', content: 'Weekly summary body' },
        canonicalTool: {
          kind: 'write',
          filePath: '/Users/demo/Desktop/weekly.md',
          content: 'Weekly summary body'
        }
      }
    }
  ]
  const { send } = await openPage({
    work: [makeWork('first', 1)],
    approvals: pending
  })
  send.mockImplementation(async (route) => {
    if (route === 'ai.personal_assistant.approvals.list') return pending
    if (route === 'ai.personal_assistant.approvals.respond') {
      pending = []
      return { ok: true }
    }
    throw new Error('Unexpected request ' + route)
  })

  const details = await screen.findByRole('complementary', { name: 'Weekly report' })
  await waitFor(() => expect(details).toBeVisible())
  expect(within(details).queryByRole('button', { name: en['common.maximize'] })).not.toBeInTheDocument()
  const header = details.querySelector<HTMLElement>('[data-right-pane-header]')!
  expect(within(header).getByText(en['personal_assistant.work.needs_confirmation_badge'])).toBeVisible()
  const log = screen.getByRole('log')
  expect(within(log).queryByRole('region', { name: en['personal_assistant.approval.title'] })).not.toBeInTheDocument()
  expect(
    within(details).getByRole('button', { name: en['personal_assistant.work.awaiting_confirmation'] })
  ).toBeVisible()

  const process = within(details).getByRole('region', { name: en['personal_assistant.work.process'] })
  const inlineApproval = within(process).getByRole('region', { name: en['personal_assistant.approval.title'] })
  expect(within(inlineApproval).getByText('weekly.md')).toBeVisible()
  expect(within(inlineApproval).getByText('~/Desktop')).toBeVisible()
  expect(within(inlineApproval).getByTitle('/Users/demo/Desktop/weekly.md')).toBeVisible()
  expect(within(inlineApproval).queryByText('Weekly summary body')).not.toBeInTheDocument()

  await user.click(within(inlineApproval).getByRole('button', { name: en['personal_assistant.approval.view_content'] }))
  expect(within(inlineApproval).getByText('Weekly summary body')).toBeVisible()

  // Closing the right panel manually must not immediately trap/re-open for the same approvalId.
  await user.click(within(details).getByRole('button', { name: en['common.close_sidebar'] }))
  await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Weekly report' })).not.toBeInTheDocument())

  // Re-opening via the WorkCard preview button restores the panel onto the inline approval.
  const card = within(log).getByRole('article', { name: 'Weekly report' })
  expect(within(card).getByText(en['personal_assistant.work.review_approval'])).toBeVisible()
  await user.click(within(card).getByRole('button', { name: /^Weekly report/ }))
  const reopened = await screen.findByRole('complementary', { name: 'Weekly report' })
  await waitFor(() => expect(reopened).toBeVisible())
  const reopenedApproval = within(reopened).getByRole('region', { name: en['personal_assistant.approval.title'] })
  await user.click(within(reopenedApproval).getByRole('button', { name: en['personal_assistant.approval.accept'] }))
  expect(send).toHaveBeenCalledWith('ai.personal_assistant.approvals.respond', {
    approvalId: 'linked-write',
    approved: true
  })
  await waitFor(() =>
    expect(
      within(reopened).queryByRole('region', { name: en['personal_assistant.approval.title'] })
    ).not.toBeInTheDocument()
  )
})

it('shows the docked virtual welcome bubble with live connector setup tiles and starter prompts when conversation is empty', async () => {
  const user = userEvent.setup()
  await openPage({
    entries: [],
    work: [],
    extraReads: {
      '/pa/settings': {
        mcps: ['mcp-1'],
        knowledgeBaseIds: ['kb-1'],
        disabledTools: [],
        permissionMode: 'auto',
        skills: [],
        quietHours: { enabled: true, start: '22:00', end: '08:00' }
      },
      '/agent-channels': [
        {
          id: 'ch-1',
          agentId: 'pa',
          type: 'telegram',
          name: 'My Bot',
          config: { bot_token: 'tok', allowed_chat_ids: [] },
          isActive: true,
          permissionMode: null,
          workspace: { type: 'system' },
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      '/pa/event-subscriptions': [],
      '/mcp-servers': []
    }
  })
  expect(await screen.findByRole('heading', { name: en['personal_assistant.welcome'] })).toBeVisible()
  expect(screen.getByRole('button', { name: en['personal_assistant.suggestion.weekly_summary.label'] })).toBeVisible()
  const channelsTile = screen.getByRole('button', {
    name: new RegExp(en['personal_assistant.onboarding.connector.channels.title'])
  })
  expect(channelsTile).toBeVisible()
  expect(channelsTile).toHaveTextContent('1')

  await user.click(channelsTile)
  expect(await screen.findByRole('dialog', { name: en['personal_assistant.shared_settings.title'] })).toBeVisible()
})

it('renders a floating identity capsule and supports unified right-sidebar master-detail navigation', async () => {
  const user = userEvent.setup()
  await openPage({ work: [{ ...makeWork('first', 1), title: 'Weekly digest' }] })
  const heading = await screen.findByRole('heading', { name: en['title.personal_assistant'] })
  expect(heading.closest('[data-pa-identity-capsule]')).toBeInTheDocument()
  expect(screen.queryByRole('combobox', { name: 'Project scope' })).not.toBeInTheDocument()

  const showSidebar = screen.getByRole('button', { name: en['navbar.show_sidebar'] })
  await user.click(showSidebar)
  const listPanel = await screen.findByRole('complementary', { name: en['personal_assistant.work.list'] })
  await waitFor(() => expect(listPanel).toBeVisible())
  expect(screen.queryByRole('button', { name: en['navbar.show_sidebar'] })).not.toBeInTheDocument()

  await user.click(within(listPanel).getByRole('button', { name: /Weekly digest/ }))
  const detailPanel = await screen.findByRole('complementary', { name: 'Weekly digest' })
  await waitFor(() => expect(detailPanel).toBeVisible())
  expect(within(detailPanel).getByText('Version 1')).toBeVisible()
  expect(within(detailPanel).queryByText('#first')).not.toBeInTheDocument()

  await user.click(within(detailPanel).getByRole('button', { name: en['common.back'] }))
  const backToList = await screen.findByRole('complementary', { name: en['personal_assistant.work.list'] })
  expect(backToList).toBeVisible()

  await user.click(within(backToList).getByRole('button', { name: en['common.close_sidebar'] }))
  await waitFor(() =>
    expect(screen.queryByRole('complementary', { name: en['personal_assistant.work.list'] })).not.toBeInTheDocument()
  )
  expect(screen.getByRole('button', { name: en['navbar.show_sidebar'] })).toBeVisible()
})

it('shows the worker’s MCP tool identity and original arguments', async () => {
  await openPage({
    approval: {
      kind: 'tool',
      toolName: 'mcp__reports__publish',
      input: { destination: 'Draft reports', content: 'Prepared figures' },
      canonicalTool: { kind: 'generic', title: 'publish' }
    }
  })
  const panel = await screen.findByRole('region', { name: 'Approval required' })
  expect(panel).toHaveTextContent('mcp__reports__publish')
  expect(panel).toHaveTextContent('destination')
  expect(panel).toHaveTextContent('Draft reports')
  expect(panel).toHaveTextContent('Prepared figures')
})

it('revalidates an attachment against its visible message when another publication still has that file', async () => {
  const user = userEvent.setup()
  const file = { fileEntryId: 'selected', name: 'Input.csv', mediaType: 'text/csv' }
  const { send, reads } = await openPage({ attachments: [file] })
  const button = await screen.findByRole('button', { name: file.name })
  reads['/pa/conversation'] = {
    entries: [{ id: 'another', kind: 'input', text: 'Other input', attachments: [file], createdAt: 310 }],
    work: []
  }
  await user.click(button)
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(en['personal_assistant.file_unavailable']))
  expect(send).not.toHaveBeenCalledWith('file.get_physical_path', expect.anything())
})

it('matches duplicate attachment positions to the files a user can preview', async () => {
  const user = userEvent.setup()
  const approval = Promise.withResolvers<PersonalAssistantApprovalPreview>()
  const { send } = await openPage({
    attachments: [
      { fileEntryId: 'a', name: 'Report.pdf', mediaType: 'application/pdf', position: 2 },
      { fileEntryId: 'b', name: 'Report.pdf', mediaType: 'application/pdf', position: 4 }
    ],
    approval: approval.promise
  })
  const log = await screen.findByRole('log')
  const secondFile = within(log).getByRole('button', { name: '#2 Report.pdf' })
  expect(within(secondFile).getByText('Report.pdf', { exact: true })).toBeInTheDocument()
  await user.click(secondFile)
  expect(send).toHaveBeenCalledWith('file.get_physical_path', { id: 'a' })
  await waitFor(() => expect(openFilePreview).toHaveBeenCalledWith('/tmp/selected.pdf', 'Report.pdf'))
  expect(within(log).getByRole('button', { name: '#4 Report.pdf' })).toBeVisible()
  await act(async () => {
    approval.resolve({
      kind: 'dispatch-work',
      effect: 'create',
      scope: 'private',
      workTitle: 'Figures',
      agentName: 'Reports',
      instructions: [],
      attachments: [
        { name: 'Report.pdf', position: 2 },
        { name: 'Report.pdf', position: 4 }
      ]
    })
  })
  const region = await screen.findByRole('region', { name: 'Approval required' })
  const files = within(region).getByRole('list', { name: 'Attachments' })
  expect(
    within(files)
      .getAllByRole('listitem')
      .map((item) => item.textContent?.trim())
  ).toEqual(['#2 Report.pdf', '#4 Report.pdf'])
  expect(within(files).getAllByText('Report.pdf', { exact: true })).toHaveLength(2)
})

it.each([
  ['new-worktree', 'Create an isolated Git worktree from this workspace and assign “Figures” to Reports there.'],
  ['coordinate-project', 'Let project “Reports” coordinate “Figures” and assign work within this workspace.'],
  ['transfer', 'Transfer “Figures” from version 2 to the selected conversation with Reports.']
] as const)('makes the effect of %s explicit in the approval', async (effect, text) => {
  await openPage({
    approval: {
      kind: 'dispatch-work',
      effect,
      scope: effect === 'transfer' ? 'ordinary' : 'workspace',
      agentName: 'Reports',
      workTitle: 'Figures',
      revision: 2,
      instructions: [],
      attachments: []
    }
  })
  expect(await screen.findByText(text)).toBeInTheDocument()
})

it('shows both project coordination and the source revision on a continued project decision', async () => {
  await openPage({
    approval: {
      kind: 'dispatch-work',
      effect: 'coordinate-project',
      scope: 'workspace',
      workTitle: 'Keep branches',
      workRef: 'old-item',
      agentName: 'Accounting',
      revision: 15,
      instructions: ['Review previous work'],
      attachments: []
    }
  })
  const panel = await screen.findByRole('region', { name: 'Approval required' })
  expect(within(panel).getByText(/Let project “Accounting” coordinate/)).toBeInTheDocument()
  expect(panel).toHaveTextContent('Version 15')
  expect(within(panel).getByText('Review previous work')).toBeVisible()
})

it.each([undefined, 'Quarterly updates'])(
  'identifies the selected ordinary conversation in the approval (%s)',
  async (conversationName) => {
    await openPage({
      approval: {
        kind: 'dispatch-work',
        effect: 'ordinary-conversation',
        scope: 'ordinary',
        workTitle: 'Figures',
        agentName: 'Reports',
        agentLabel: 'abc123ef',
        conversationName,
        conversationLabel: 'ser-chat',
        instructions: [],
        attachments: []
      }
    })
    const region = await screen.findByRole('region', { name: 'Approval required' })
    expect(within(region).getByText(/Reports #abc123ef/)).toBeVisible()
    expect(within(region).getByText('The selected conversation will receive these instructions.')).toBeVisible()
    expect(within(region).getByText(conversationName ?? 'Untitled conversation')).toBeVisible()
    expect(within(region).getByText('#ser-chat')).toBeVisible()
  }
)

it('opens the exact work named in a revision approval for two same-name, same-version tasks', async () => {
  const user = userEvent.setup()
  const { send } = await openPage({
    work: [makeWork('work-first-accepted', 2), { ...makeWork('work-second-abc123ef', 2), owner: 'Research' }],
    approval: {
      kind: 'dispatch-work',
      effect: 'revise',
      scope: 'private',
      workTitle: 'Weekly report',
      agentName: 'Reports',
      revision: 2,
      workRef: 'work-second-abc123ef',
      instructions: [],
      attachments: []
    }
  })
  const region = await screen.findByRole('region', { name: 'Approval required' })
  await user.click(within(region).getByRole('button', { name: 'Work details #abc123ef' }))
  const panel = await screen.findByRole('complementary', { name: 'Weekly report' })
  await waitFor(() => expect(panel).toBeVisible())
  expect(within(panel).getByText('Research')).toBeVisible()
  expect(within(panel).queryByText('#work-second-abc123ef')).not.toBeInTheDocument()
  expect(within(panel).getByText('Version 2')).toBeVisible()
  expect(within(panel).queryByText('#abc123ef')).not.toBeInTheDocument()
  expect(send).not.toHaveBeenCalledWith('ai.personal_assistant.approvals.respond', expect.anything())
})

it('copies and reads one public reply across a button with the recorded author and model', async () => {
  const user = userEvent.setup()
  const write = vi.spyOn(navigator.clipboard, 'writeText')
  const speak = vi.spyOn(await import('@renderer/services/voice/manualPlayback'), 'readTextAloud').mockResolvedValue()
  const save = vi.spyOn(await import('@renderer/services/ExportService'), 'exportMessageToNotes').mockResolvedValue()
  const answer: AssistantEntry = {
    id: 'intro',
    kind: 'answer',
    replyGroupId: 'intro',
    text: 'Before',
    attachments: [],
    createdAt: 10,
    messageSnapshot: {
      id: 'pa',
      name: 'Earlier coordinator',
      model: { id: 'retired', name: 'Previous model', provider: 'p' }
    }
  }
  await openPage({
    work: [],
    entries: [
      answer,
      {
        ...answer,
        id: 'choice',
        text: '',
        genUi: { elements: [{ id: 'go', type: 'Button', props: { label: 'Continue', message: 'send this' } }] }
      },
      { ...answer, id: 'end', text: 'After' }
    ]
  })
  const log = await screen.findByRole('log')
  expect(log).toHaveTextContent(/Before.*Continue.*After/)
  const row = within(log)
  expect(row.queryByText('Earlier coordinator')).not.toBeInTheDocument()
  expect(row.queryByText('Previous model')).not.toBeInTheDocument()
  expect(row.queryByText('Agent model')).not.toBeInTheDocument()
  await user.click(row.getByRole('button', { name: en['common.copy'] }))
  await waitFor(() => expect(write).toHaveBeenCalledWith('Before\n\nAfter'))
  await user.click(row.getByRole('button', { name: en['chat.message.read_aloud.label'] }))
  await waitFor(() => expect(speak).toHaveBeenCalledWith(expect.objectContaining({ text: 'Before\n\nAfter' })))
  await user.click(row.getByRole('button', { name: en['notes.save'] }))
  await waitFor(() => expect(save).toHaveBeenCalled())
  expect(save.mock.calls[0][1]).toMatch(/Before\s+After/)
  expect(save.mock.calls[0][1]).not.toContain('send this')
  expect(row.queryByRole('button', { name: en['common.regenerate'] })).not.toBeInTheDocument()
  expect(row.queryByRole('button', { name: en['common.delete'] })).not.toBeInTheDocument()
})

it('keeps separate copy targets for replies split by work, different groups and legacy entries', async ({
  onTestFinished
}) => {
  const edition = __APP_EDITION__
  vi.stubGlobal('__APP_EDITION__', 'cn')
  onTestFinished(() => {
    vi.stubGlobal('__APP_EDITION__', edition)
  })
  const user = userEvent.setup()
  const write = vi.spyOn(navigator.clipboard, 'writeText')
  const answer: AssistantEntry = {
    id: 'intro',
    kind: 'answer',
    replyGroupId: 'intro',
    text: 'Before',
    attachments: [],
    createdAt: 100
  }
  await openPage({
    entries: [
      answer,
      { ...answer, id: 'after', text: 'After', createdAt: 600 },
      { ...answer, id: 'next', text: 'Next reply', replyGroupId: 'next', createdAt: 700 },
      { ...answer, id: 'old', text: 'Old reply', replyGroupId: undefined, createdAt: 800 },
      { ...answer, id: 'older', text: 'Older reply', replyGroupId: undefined, createdAt: 900 },
      { id: 'reminder', kind: 'notice', text: 'Due today', attachments: [], createdAt: 1000 }
    ],
    work: [makeWork('first', 1)]
  })
  const log = await screen.findByRole('log')
  expect(log).toHaveTextContent(/Before.*Weekly report.*After.*Next reply.*Old reply.*Older reply/)
  const actions = within(log).getAllByRole('button', { name: en['common.copy'] })
  expect(actions).toHaveLength(6)
  const notice = within(log).getByText(en['chat.input.ai_disclaimer'])
  expect(within(log).getByText('Older reply').closest('[data-ui~="chat.message"]')).toContainElement(notice)
  await user.click(actions[1])
  await waitFor(() => expect(write).toHaveBeenCalledWith('After'))
  expect(within(log).queryByText('Agent model')).not.toBeInTheDocument()
})

it.each(['answer', 'input'] as const)(
  'refuses an attachment when a later revision replaced the public %s',
  async (kind) => {
    const user = userEvent.setup()
    const file = { fileEntryId: 'old', name: 'Forecast.pdf', mediaType: 'application/pdf' }
    const entry: AssistantEntry = {
      id: 'report',
      kind,
      text: '',
      workRef: 'first',
      revision: 1,
      attachments: [file],
      createdAt: 10
    }
    const { send, reads } = await openPage({ entries: [entry], work: [] })
    const preview = await screen.findByRole('button', { name: file.name })
    const log = within(screen.getByRole('log'))
    expect(log.queryByRole('button', { name: en['common.copy'] })).not.toBeInTheDocument()
    expect(log.queryByRole('button', { name: en['chat.message.more'] })).not.toBeInTheDocument()
    reads['/pa/conversation'] = { entries: [{ ...entry, revision: 2 }], work: [] }
    await user.click(preview)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(en['personal_assistant.file_unavailable']))
    expect(send).not.toHaveBeenCalledWith('file.get_physical_path', expect.anything())
  }
)

it('surfaces needs_review work in the pending badge and Needs your attention sidebar group', async () => {
  const user = userEvent.setup()
  await openPage({
    work: [
      {
        ...makeWork('review-1', 1),
        title: 'Audit findings',
        status: 'blocked',
        blocker: 'needs_review'
      }
    ]
  })

  const toggle = await screen.findByRole('button', { name: en['navbar.show_sidebar'] })
  expect(toggle).toHaveTextContent('1 pending')

  await user.click(toggle)
  const detailPanel = await screen.findByRole('complementary', { name: 'Audit findings' })
  await waitFor(() => expect(detailPanel).toBeVisible())
  expect(within(detailPanel).getByText(en['personal_assistant.work.blocker.needs_review'])).toBeVisible()

  await user.click(within(detailPanel).getByRole('button', { name: en['common.back'] }))
  const listPanel = await screen.findByRole('complementary', { name: en['personal_assistant.work.list'] })
  const list = within(listPanel)
  expect(list.getByRole('heading', { name: en['personal_assistant.work.group.awaiting'] })).toBeVisible()
  expect(list.queryByRole('heading', { name: en['personal_assistant.work.group.recent'] })).not.toBeInTheDocument()
  const row = list.getByRole('button', { name: /Audit findings/ })
  expect(row).toBeVisible()
  expect(row).toHaveTextContent(en['personal_assistant.work.review_approval'])
})

it('renders independent /pa/works items in the sidebar and refreshes them on /pa/works updates', async () => {
  const user = userEvent.setup()
  const inPage = makeWork('in-page', 1)
  const offPage: WorkCardData = {
    ...makeWork('off-page', 2),
    title: 'Backfill index',
    status: 'running'
  }
  const { reads } = await openPage({
    work: [inPage],
    works: [inPage, offPage]
  })

  const toggle = await screen.findByRole('button', { name: en['navbar.show_sidebar'] })
  expect(toggle).toHaveTextContent('1 running')

  await user.click(toggle)
  const listPanel = await screen.findByRole('complementary', { name: en['personal_assistant.work.list'] })
  await waitFor(() => expect(listPanel).toBeVisible())
  const list = within(listPanel)
  expect(list.getByRole('heading', { name: en['personal_assistant.work.group.running'] })).toBeVisible()
  await user.click(list.getByRole('button', { name: /Backfill index/ }))

  const detailPanel = await screen.findByRole('complementary', { name: 'Backfill index' })
  await waitFor(() => expect(detailPanel).toBeVisible())
  expect(within(detailPanel).getByText('Version 2')).toBeVisible()
  expect(within(detailPanel).queryByText('#off-page')).not.toBeInTheDocument()

  reads['/pa/works'] = [inPage, { ...offPage, status: 'completed' }]
  act(() => MockDataApiUtils.emitDataChange([{ endpoint: '/pa/works', kind: 'projection' }]))
  expect(await within(detailPanel).findByText(en['personal_assistant.work.status.completed'])).toBeVisible()
})

it('requests cursor-paginated conversation history, merges without duplicates, and preserves live tail updates', async () => {
  const user = userEvent.setup()
  const latestInput: AssistantEntry = {
    id: 'latest-input',
    kind: 'input',
    text: 'Latest message',
    attachments: [],
    createdAt: 500
  }
  const latestProcessing: AssistantEntry = {
    id: 'latest-reply',
    kind: 'answer',
    text: 'Working on it...',
    state: 'processing',
    attachments: [],
    createdAt: 550
  }
  const middleEntry: AssistantEntry = {
    id: 'middle',
    kind: 'input',
    text: 'Middle page message',
    attachments: [],
    createdAt: 300
  }
  const overlappingStaleTail: AssistantEntry = {
    id: 'latest-input',
    kind: 'input',
    text: 'Stale duplicate copy',
    attachments: [],
    createdAt: 500
  }
  const oldestEntry: AssistantEntry = {
    id: 'oldest',
    kind: 'input',
    text: 'Oldest page message',
    attachments: [],
    createdAt: 100
  }
  const { reads } = await openPage({
    entries: [latestInput, latestProcessing],
    work: [],
    hasMore: true,
    nextBefore: 500,
    conversationPages: {
      500: {
        entries: [middleEntry, overlappingStaleTail],
        work: [],
        hasMore: true,
        nextBefore: 300
      },
      300: {
        entries: [oldestEntry],
        work: [],
        hasMore: false
      }
    }
  })

  const loadEarlier = await screen.findByRole('button', { name: en['personal_assistant.load_earlier'] })
  expect(loadEarlier).toBeVisible()
  expect(dataApiService.get).toHaveBeenCalledWith('/pa/conversation', expect.objectContaining({ query: { limit: 50 } }))

  // Load first older page using cursor before=500.
  await user.click(loadEarlier)
  expect(await screen.findByText('Middle page message')).toBeVisible()
  expect(dataApiService.get).toHaveBeenCalledWith(
    '/pa/conversation',
    expect.objectContaining({ query: { limit: 50, before: 500 } })
  )
  // Live tail wins over overlapping older copy and deduplicates by id.
  expect(screen.getAllByText('Latest message')).toHaveLength(1)
  expect(screen.queryByText('Stale duplicate copy')).not.toBeInTheDocument()
  // Second older page is still available.
  const loadEarlierAgain = screen.getByRole('button', { name: en['personal_assistant.load_earlier'] })
  expect(loadEarlierAgain).toBeVisible()

  // Load second older page using cursor before=300.
  await user.click(loadEarlierAgain)
  expect(await screen.findByText('Oldest page message')).toBeVisible()
  expect(dataApiService.get).toHaveBeenCalledWith(
    '/pa/conversation',
    expect.objectContaining({ query: { limit: 50, before: 300 } })
  )
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: en['personal_assistant.load_earlier'] })).not.toBeInTheDocument()
  )

  // Live tail refetch advances (sliding latestInput out of the 50-item tail window) while preserving both boundary and older entries.
  const brandNewEntry: AssistantEntry = {
    id: 'entry-brand-new',
    kind: 'answer',
    text: 'Brand new tail entry',
    createdAt: 700,
    attachments: []
  }
  reads['/pa/conversation'] = {
    entries: [
      {
        ...latestProcessing,
        text: 'Final settled answer',
        state: undefined
      },
      brandNewEntry
    ],
    work: [],
    hasMore: true,
    nextBefore: 600
  }
  act(() => MockDataApiUtils.emitDataChange([{ endpoint: '/pa/conversation' }]))
  expect(await screen.findByText('Brand new tail entry')).toBeVisible()
  expect(screen.getByText('Final settled answer')).toBeVisible()
  expect(screen.getByText('Latest message')).toBeVisible()
  expect(screen.getByText('Middle page message')).toBeVisible()
  expect(screen.getByText('Oldest page message')).toBeVisible()
  expect(screen.queryByRole('button', { name: en['personal_assistant.load_earlier'] })).not.toBeInTheDocument()

  // Verify every /pa/conversation query used limit <= 50 (never exceeding backend's 500 limit).
  const conversationCalls = vi.mocked(dataApiService.get).mock.calls.filter(([path]) => path === '/pa/conversation')
  expect(conversationCalls.length).toBeGreaterThanOrEqual(3)
  for (const [, options] of conversationCalls) {
    const limit = options?.query && 'limit' in options.query ? options.query.limit : undefined
    expect(limit).toBe(50)
  }
})

it('shows the 5-minute stall notice only on stalled running work without a pending approval', async () => {
  await openPage({
    work: [
      { ...makeWork('stalled-run', 1), title: 'Long build', status: 'running', stalled: true },
      { ...makeWork('done-run', 1), title: 'Finished build', status: 'completed', stalled: true }
    ]
  })

  const stalledCard = await screen.findByRole('article', { name: 'Long build' })
  expect(within(stalledCard).getByText(en['personal_assistant.work.stalled'])).toBeVisible()

  const doneCard = screen.getByRole('article', { name: 'Finished build' })
  expect(within(doneCard).queryByText(en['personal_assistant.work.stalled'])).not.toBeInTheDocument()
})

it('shows a skippable project onboarding card on empty state and enables selected workspaces via POST /pa/projects', async () => {
  const user = userEvent.setup()
  const userWorkspace = (id: string, name: string, type: 'user' | 'system' = 'user'): AgentWorkspaceEntity => ({
    id,
    name,
    path: `/tmp/${id}`,
    type,
    orderKey: id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  })
  const { reads } = await openPage({
    entries: [],
    work: [],
    scopes: [],
    workspaces: [
      userWorkspace('ws-alpha', 'Alpha Repo'),
      userWorkspace('ws-beta', 'Beta Repo'),
      userWorkspace('ws-sys', 'System Default', 'system')
    ]
  })

  const card = await screen.findByRole('region', { name: en['personal_assistant.onboarding.projects_title'] })
  expect(within(card).getByText(en['personal_assistant.onboarding.projects_hint'])).toBeVisible()
  expect(within(card).queryByRole('button', { name: 'System Default' })).not.toBeInTheDocument()
  expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled()

  const enableButton = within(card).getByRole('button', { name: en['personal_assistant.onboarding.enable_selected'] })
  expect(enableButton).toBeDisabled()

  const alphaChip = within(card).getByRole('button', { name: 'Alpha Repo' })
  await user.click(alphaChip)
  expect(alphaChip).toHaveAttribute('aria-pressed', 'true')
  expect(enableButton).toBeEnabled()

  const enabledScope: ProjectScope = {
    workspaceId: 'ws-alpha',
    name: 'Alpha Repo',
    instructions: '',
    state: 'active',
    revision: 1,
    binding: 'unbound',
    managed: false
  }
  vi.mocked(dataApiService.post).mockImplementation(async (path, options) => {
    if (path === '/pa/projects') {
      reads['/pa/scopes'] = [enabledScope]
      return enabledScope as never
    }
    throw new Error(`Unexpected POST ${path} ${JSON.stringify(options)}`)
  })

  await user.click(enableButton)
  await waitFor(() =>
    expect(dataApiService.post).toHaveBeenCalledWith('/pa/projects', { body: { workspaceId: 'ws-alpha' } })
  )
  await waitFor(() =>
    expect(
      screen.queryByRole('region', { name: en['personal_assistant.onboarding.projects_title'] })
    ).not.toBeInTheDocument()
  )
})

it('dismisses the project onboarding card when skipped and persists dismissal in localStorage', async () => {
  const user = userEvent.setup()
  await openPage({
    entries: [],
    work: [],
    scopes: [],
    workspaces: [
      {
        id: 'ws-alpha',
        name: 'Alpha Repo',
        path: '/tmp/ws-alpha',
        type: 'user',
        orderKey: 'a',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }
    ]
  })

  const card = await screen.findByRole('region', { name: en['personal_assistant.onboarding.projects_title'] })
  await user.click(within(card).getByRole('button', { name: en['personal_assistant.onboarding.skip'] }))

  await waitFor(() =>
    expect(
      screen.queryByRole('region', { name: en['personal_assistant.onboarding.projects_title'] })
    ).not.toBeInTheDocument()
  )
  expect(window.localStorage.getItem('pa.onboarding.projects.dismissed')).toBe('true')
  expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled()
})

it('opens Shared Assistant Settings and mounts AgentChannels bound to the PA agent when switching to Channels', async () => {
  const user = userEvent.setup()
  await openPage({
    extraReads: {
      '/pa/settings': { mcps: [], knowledgeBaseIds: [], disabledTools: [], permissionMode: 'auto', skills: [] },
      '/mcp-servers': [],
      '/agent-channels': [
        {
          id: 'ch-pa-1',
          agentId: 'pa',
          name: 'PA Telegram',
          type: 'telegram',
          config: { bot_token: 'tok', allowed_chat_ids: [] },
          isActive: true,
          permissionMode: null,
          workspace: { type: 'system' },
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }
      ]
    }
  })

  await user.click(await screen.findByRole('button', { name: en['navbar.show_sidebar'] }))
  const sidebar = await screen.findByRole('complementary', { name: en['personal_assistant.work.list'] })
  await user.click(within(sidebar).getByRole('button', { name: en['personal_assistant.shared_settings.title'] }))

  const dialog = await screen.findByRole('dialog', { name: en['personal_assistant.shared_settings.title'] })
  const channelsTab = await within(dialog).findByRole('tab', { name: en['library.config.dialogs.edit.page.channels'] })
  expect(vi.mocked(dataApiService.get).mock.calls.some(([path]) => path === '/agent-channels')).toBe(false)

  await user.click(channelsTab)
  await waitFor(() =>
    expect(dataApiService.get).toHaveBeenCalledWith(
      '/agent-channels',
      expect.objectContaining({ query: { agentId: 'pa' } })
    )
  )
  expect(await within(dialog).findByText('PA Telegram')).toBeVisible()
})

it('resolves managed PA scope labels from /pa/scopes instead of showing raw workspace ID hashes in the project filter', async () => {
  const user = userEvent.setup()
  await openPage({
    work: [
      { ...makeWork('managed-work', 1), title: 'Managed task', workspaceId: 'ws-managed-2c7fe60b' },
      { ...makeWork('deleted-work', 1), title: 'Orphan task', workspaceId: 'ws-deleted-99aabbcc' }
    ],
    workspaces: [],
    scopes: [
      {
        workspaceId: 'ws-managed-2c7fe60b',
        name: 'Research Notes',
        instructions: '',
        state: 'active',
        revision: 1,
        binding: 'unbound',
        managed: true
      }
    ]
  })

  await user.click(await screen.findByRole('button', { name: en['navbar.show_sidebar'] }))
  const sidebar = await screen.findByRole('complementary', { name: en['personal_assistant.work.list'] })
  expect(await within(sidebar).findByRole('button', { name: 'Research Notes' })).toBeVisible()
  expect(within(sidebar).queryByRole('button', { name: /#2c7fe60b/ })).not.toBeInTheDocument()
  expect(within(sidebar).queryByRole('button', { name: /#99aabbcc/ })).not.toBeInTheDocument()
})

it('keeps the virtual welcome assistant bubbles inline in the conversation stream after the first message while folding starter pills', async () => {
  const user = userEvent.setup()
  const { reads } = await openPage({
    entries: [],
    work: []
  })

  const log = await screen.findByRole('log')
  expect(within(log).getByRole('heading', { name: en['personal_assistant.welcome'] })).toBeVisible()
  expect(
    within(log).getByRole('button', { name: en['personal_assistant.suggestion.weekly_summary.label'] })
  ).toBeVisible()

  vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    if (route === 'ai.personal_assistant.submit') {
      reads['/pa/conversation'] = {
        entries: [
          { id: 'u-1', kind: 'input', text: 'Summarize this week', attachments: [], createdAt: 1000 },
          { id: 'a-1', kind: 'answer', text: 'On it—pulling updates now.', attachments: [], createdAt: 1001 }
        ],
        work: []
      }
      return { mode: 'accepted' }
    }
    if (route === 'ai.personal_assistant.approvals.list') return []
    return { mode: 'accepted' }
  })

  await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Summarize this week')
  await user.click(screen.getByRole('button', { name: 'Send' }))

  expect(await within(log).findByText('Summarize this week')).toBeVisible()
  expect(within(log).getByText('On it—pulling updates now.')).toBeVisible()
  expect(within(log).getByRole('heading', { name: en['personal_assistant.welcome'] })).toBeVisible()
  expect(
    within(log).queryByRole('button', { name: en['personal_assistant.suggestion.weekly_summary.label'] })
  ).not.toBeInTheDocument()
})
