import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { dataApiService } from '@renderer/data/DataApiService'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import type { PlanCardData } from '@shared/data/api/schemas/paSchedules'
import type { WorkCardData } from '@shared/data/api/schemas/personalAssistant'
import type { PersonalAssistantApproval } from '@shared/ipc/schemas/ai'

import { groupSidebarWork, type SidebarTab, WorkDetailsPanel } from '../WorkDetailsPanel'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')

const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const alphaWork: WorkCardData = {
  workRef: 'work-alpha',
  workspaceId: 'ws-alpha',
  revision: 1,
  title: 'Audit Alpha API',
  owner: 'Coder',
  status: 'running',
  artifacts: [],
  createdAt: 100
}

const betaWork: WorkCardData = {
  workRef: 'work-beta',
  workspaceId: 'ws-beta',
  revision: 1,
  title: 'Ship Beta Docs',
  owner: 'Writer',
  status: 'completed',
  artifacts: [],
  createdAt: 200
}

const alphaQuestionWork: WorkCardData = {
  workRef: 'work-alpha-q',
  workspaceId: 'ws-alpha',
  revision: 1,
  title: 'Alpha migration',
  owner: 'Coder',
  status: 'blocked',
  artifacts: [],
  createdAt: 140
}

const alphaQuestion: PersonalAssistantApproval = {
  approvalId: 'q-alpha',
  createdAt: 150,
  source: { workRef: 'work-alpha-q', workTitle: 'Alpha migration', agentName: 'Coder' },
  preview: {
    kind: 'question',
    questions: [{ id: 'q1', header: 'Database', question: 'Confirm Alpha schema?', options: [], multiSelect: false }]
  }
}

const plansFixture: PlanCardData[] = [
  {
    id: 'plan-alpha',
    workspaceId: 'ws-alpha',
    projectName: 'Alpha',
    revision: 1,
    owner: 'project',
    execution: 'coordinate',
    timezone: 'UTC',
    awareness: 'wake',
    delivery: 'conditional',
    condition: 'When tests fail',
    instruction: 'Check Alpha nightly CI',
    sources: [],
    trigger: { kind: 'cron', expr: '0 9 * * *', timezone: 'UTC' },
    nextRun: '2027-01-20T09:00:00.000Z',
    state: 'active',
    queuedCount: 0,
    runningCount: 0,
    missedCount: 0,
    actions: []
  },
  {
    id: 'plan-beta',
    workspaceId: 'ws-beta',
    projectName: 'Beta',
    revision: 1,
    owner: 'project',
    execution: 'coordinate',
    timezone: 'UTC',
    awareness: 'wake',
    delivery: 'conditional',
    condition: 'When docs drift',
    instruction: 'Check Beta release notes',
    sources: [],
    trigger: { kind: 'cron', expr: '0 10 * * *', timezone: 'UTC' },
    nextRun: '2027-01-20T10:00:00.000Z',
    state: 'active',
    queuedCount: 0,
    runningCount: 0,
    missedCount: 0,
    actions: []
  }
]

function Harness({
  workspaceLabels,
  onCreateAmbientWatch
}: {
  workspaceLabels: ReadonlyMap<string, string>
  onCreateAmbientWatch?: (workspaceId?: string) => void
}) {
  const [tab, setTab] = useState<SidebarTab>('work')
  const groups = groupSidebarWork([alphaWork, alphaQuestionWork, betaWork], new Set(), [alphaQuestion])
  return (
    <WorkDetailsPanel
      open
      tab={tab}
      onTabChange={setTab}
      schedulingEnabled
      onOpenSettings={() => {}}
      groups={groups}
      workspaceLabels={workspaceLabels}
      onShowQuestion={() => {}}
      onBackToList={() => {}}
      onCreateAmbientWatch={onCreateAmbientWatch}
      onClose={() => {}}>
      <div>Stage</div>
    </WorkDetailsPanel>
  )
}

it('filters work groups by workspaceId, resets to All, and auto-resets when selected workspace disappears', async () => {
  const user = userEvent.setup()
  const { Wrapper } = createSWRTestWrapper()
  const twoProjects = new Map([
    ['ws-alpha', 'Alpha'],
    ['ws-beta', 'Beta']
  ])
  const { rerender } = render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <Harness workspaceLabels={twoProjects} />
      </Wrapper>
    </I18nextProvider>
  )

  const sidebar = screen.getByRole('complementary', { name: en['personal_assistant.work.list'] })
  const filterGroup = within(sidebar).getByRole('group', { name: en['personal_assistant.work.filter_projects_label'] })
  const allChip = within(filterGroup).getByRole('button', { name: en['personal_assistant.work.filter_all_projects'] })
  const alphaChip = within(filterGroup).getByRole('button', { name: 'Alpha' })
  const betaChip = within(filterGroup).getByRole('button', { name: 'Beta' })

  expect(allChip).toHaveAttribute('aria-pressed', 'true')
  expect(within(sidebar).getByText('Confirm Alpha schema?')).toBeVisible()
  expect(within(sidebar).getByText('Audit Alpha API')).toBeVisible()
  expect(within(sidebar).getByText('Ship Beta Docs')).toBeVisible()

  await user.click(alphaChip)
  expect(alphaChip).toHaveAttribute('aria-pressed', 'true')
  expect(within(sidebar).getByText('Confirm Alpha schema?')).toBeVisible()
  expect(within(sidebar).getByText('Audit Alpha API')).toBeVisible()
  expect(within(sidebar).queryByText('Ship Beta Docs')).not.toBeInTheDocument()

  await user.click(betaChip)
  expect(betaChip).toHaveAttribute('aria-pressed', 'true')
  expect(within(sidebar).queryByText('Confirm Alpha schema?')).not.toBeInTheDocument()
  expect(within(sidebar).queryByText('Audit Alpha API')).not.toBeInTheDocument()
  expect(within(sidebar).getByText('Ship Beta Docs')).toBeVisible()

  // Removing the selected project from workspaceLabels resets the filter to All projects.
  rerender(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <Harness workspaceLabels={new Map([['ws-alpha', 'Alpha']])} />
      </Wrapper>
    </I18nextProvider>
  )
  expect(
    within(sidebar).getByRole('button', { name: en['personal_assistant.work.filter_all_projects'] })
  ).toHaveAttribute('aria-pressed', 'true')
  expect(within(sidebar).getByText('Audit Alpha API')).toBeVisible()
  expect(within(sidebar).getByText('Ship Beta Docs')).toBeVisible()

  await user.click(within(sidebar).getByRole('button', { name: 'Alpha' }))
  expect(within(sidebar).queryByText('Ship Beta Docs')).not.toBeInTheDocument()
  await user.click(within(sidebar).getByRole('button', { name: en['personal_assistant.work.filter_all_projects'] }))
  expect(within(sidebar).getByText('Ship Beta Docs')).toBeVisible()
})

it('filters plans by selected project and invokes ambient watch callback with active workspaceId', async () => {
  const user = userEvent.setup()
  MockDataApiUtils.resetMocks()
  vi.mocked(dataApiService.get).mockImplementation(async (path) => {
    if (path === '/pa/schedules') return plansFixture as never
    throw new Error('Unexpected GET ' + path)
  })
  const onCreateAmbientWatch = vi.fn()
  const { Wrapper } = createSWRTestWrapper()
  render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <Harness
          workspaceLabels={
            new Map([
              ['ws-alpha', 'Alpha'],
              ['ws-beta', 'Beta']
            ])
          }
          onCreateAmbientWatch={onCreateAmbientWatch}
        />
      </Wrapper>
    </I18nextProvider>
  )

  const sidebar = screen.getByRole('complementary')
  await user.click(within(sidebar).getByRole('button', { name: en['personal_assistant.plan.list'] }))
  expect(await within(sidebar).findByText('Check Alpha nightly CI')).toBeVisible()
  expect(within(sidebar).getByText('Check Beta release notes')).toBeVisible()

  await user.click(within(sidebar).getByRole('button', { name: 'Alpha' }))
  expect(within(sidebar).getByText('Check Alpha nightly CI')).toBeVisible()
  expect(within(sidebar).queryByText('Check Beta release notes')).not.toBeInTheDocument()

  await user.click(within(sidebar).getByRole('button', { name: en['personal_assistant.plan.ambient_watch.action'] }))
  expect(onCreateAmbientWatch).toHaveBeenCalledWith('ws-alpha')
})
