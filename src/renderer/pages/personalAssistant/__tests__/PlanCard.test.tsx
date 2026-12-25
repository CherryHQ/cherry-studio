import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import en from '@renderer/i18n/locales/en-us.json'
import { type PlanCardData, PlanChangeInputSchema } from '@shared/data/api/schemas/paSchedules'
import type { InputFor } from '@shared/ipc/types'

import { PlanCardsDialog } from '../PlanCard'
import {
  commandReply,
  commandRequest,
  dataCalls,
  dataReply,
  dataRequest,
  emitDataChange,
  missingFixture
} from './personalAssistantTransport'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')
vi.mock('@data/DataApiService', async (importActual) => {
  const { installPersonalAssistantTransport } = await import('./personalAssistantTransport')
  installPersonalAssistantTransport()
  return importActual()
})

const i18n = createInstance()
beforeAll(async () => {
  HTMLElement.prototype.hasPointerCapture ??= () => false
  HTMLElement.prototype.releasePointerCapture ??= () => {}
  HTMLElement.prototype.setPointerCapture ??= () => {}
  HTMLElement.prototype.scrollIntoView ??= () => {}
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})
afterEach(() => {
  cleanup()
  commandRequest.mockReset()
  dataRequest.mockReset()
})

type Change = InputFor<'ai.pa.schedule.change'>

const saved: PlanCardData = {
  id: 'saved-f8901234',
  owner: 'project',
  workspaceId: 'reports-id',
  revision: 1,
  execution: 'work',
  target: { ref: 'work-anchor', name: 'Weekly digest' },
  sources: [{ ref: 'source-secret-id', name: 'Report draft.md' }],
  timezone: 'America/New_York',
  trigger: { kind: 'cron', expr: '0 9 * * 1', timezone: 'America/New_York', limit: 4 },
  awareness: 'next_turn',
  delivery: 'conditional',
  condition: 'Only when figures change',
  instruction: 'Check the figures on Mondays',
  nextRun: '2027-01-18T14:00:00.000Z',
  initialCheckFinishedAt: Date.parse('2027-01-11T14:00:00.000Z'),
  queuedCount: 1,
  runningCount: 0,
  missedCount: 2,
  state: 'active',
  actions: ['edit', 'pause', 'run', 'remove']
}

function setup(initial: PlanCardData[] = [saved], workspaceId: string | null | undefined = saved.workspaceId) {
  const current = { plans: initial }
  dataRequest.mockImplementation(async (req) =>
    req.method === 'GET' && req.path === '/pa/schedules' ? dataReply(req.id, current.plans) : missingFixture(req)
  )
  let onChange: (request: Change) => Promise<unknown> = async (request) =>
    commandReply(current.plans.find((plan) => plan.id === request.id) ?? null)
  commandRequest.mockImplementation(async (route, input) => {
    if (route !== 'ai.pa.schedule.change') throw new Error('Unexpected route ' + route)
    return onChange(PlanChangeInputSchema.parse(input))
  })

  function Host() {
    const [open, setOpen] = useState(false)
    return (
      <PlanCardsDialog
        workspaceId={workspaceId ?? undefined}
        open={open}
        onOpenChange={setOpen}
        trigger={<button type="button">Plans</button>}
      />
    )
  }
  const { Wrapper } = createSWRTestWrapper()
  render(
    <I18nextProvider i18n={i18n}>
      <Wrapper>
        <Host />
      </Wrapper>
    </I18nextProvider>
  )
  const user = userEvent.setup()
  return {
    current,
    user,
    whenChanged: (handler: typeof onChange) => {
      onChange = handler
    },
    open: async () => {
      await user.click(screen.getByRole('button', { name: 'Plans' }))
      return screen.findByRole('dialog', { name: 'Plans' })
    }
  }
}

it('reads scoped plans on request and displays only the projected target, sources and run facts', async () => {
  const pa = setup()
  expect(dataCalls('GET')).toEqual([])
  const panel = await pa.open()
  const card = await within(panel).findByRole('article', { name: 'Scheduled work' })
  expect(dataCalls('GET')).toEqual([
    expect.objectContaining({ path: '/pa/schedules', params: { workspaceId: 'reports-id' } })
  ])
  expect(card).toHaveAccessibleDescription(saved.instruction)
  expect(within(card).getByRole('definition', { name: 'Running' })).toHaveTextContent(/^0$/)
  expect(card).toHaveTextContent('Weekly digest')
  expect(card).toHaveTextContent('Report draft.md')
  expect(card).not.toHaveTextContent('source-secret-id')
  expect(card).toHaveTextContent('Only when figures change')
  expect(card).toHaveTextContent('On the next relevant turn')
  expect(within(card).getByRole('definition', { name: 'Queued runs' })).toHaveTextContent(/^1$/)
  expect(within(card).getByRole('definition', { name: 'Missed runs' })).toHaveTextContent(/^2$/)
  expect(within(card).getByRole('definition', { name: 'Initial check finished' })).toHaveTextContent(
    /Jan 11, 2027.*9:00 AM/i
  )
  expect(commandRequest).not.toHaveBeenCalled()

  pa.current.plans = [{ ...saved, state: 'paused', runningCount: 1, queuedCount: 0, actions: ['remove'] }]
  act(() => emitDataChange({ endpoint: '/pa/schedules', kind: 'projection' }))
  expect(await within(card).findByText('Paused')).toBeVisible()
  expect(within(card).getByRole('definition', { name: 'Running' })).toHaveTextContent(/^1$/)
  expect(within(card).getByRole('definition', { name: 'Queued runs' })).toHaveTextContent(/^0$/)
  expect(within(card).queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument()
  expect(within(card).queryByRole('button', { name: 'Run now' })).not.toBeInTheDocument()
  expect(within(card).getByRole('definition', { name: 'Next Run' })).toHaveTextContent('None')
})

it('identifies same-instruction plans by the owning project and updates only the selected plan', async () => {
  const first = { ...saved, projectName: 'Alpha' }
  const second = { ...saved, id: 'another-plan', workspaceId: 'another-project', projectName: 'Bravo' }
  const pa = setup([first, second], null)
  pa.whenChanged(async () => {
    const paused = { ...first, state: 'paused' as const, actions: ['resume' as const] }
    pa.current.plans = [paused, second]
    return commandReply(paused)
  })
  const panel = await pa.open()
  const cards = await within(panel).findAllByRole('article')
  const alpha = cards.find((card) => within(card).queryByText('Alpha'))
  const bravo = cards.find((card) => within(card).queryByText('Bravo'))
  expect(alpha).toBeDefined()
  expect(bravo).toBeDefined()
  await pa.user.click(within(alpha!).getByRole('button', { name: 'Pause' }))
  expect(commandRequest).toHaveBeenCalledWith(
    'ai.pa.schedule.change',
    expect.objectContaining({ id: first.id, action: 'pause' })
  )
  expect(await within(alpha!).findByText('Paused')).toBeVisible()
  expect(within(bravo!).getByText('Active')).toBeVisible()
})

it('distinguishes same-instruction plans when their short references collide', async () => {
  const first = { ...saved, id: 'first-f8901234' }
  const second = { ...saved, id: 'second-f8901234' }
  const third = { ...saved, id: 'third-01234567' }
  const separate = { ...saved, id: 'separate-f8901234', instruction: 'Other figures' }
  const pa = setup([first, second, third, separate])
  pa.whenChanged(async () => {
    const paused = { ...second, state: 'paused' as const, actions: ['resume' as const] }
    pa.current.plans = [first, paused, third, separate]
    return commandReply(paused)
  })
  const panel = await pa.open()
  const card = await within(panel).findByRole('article', { name: /#second-f8901234/ })
  expect(within(panel).getByRole('article', { name: /#first-f8901234/ })).toBeVisible()
  expect(within(panel).getByRole('article', { name: /#01234567/ })).toBeVisible()
  expect(within(panel).getByRole('article', { name: 'Scheduled work' })).toHaveAccessibleDescription(
    separate.instruction
  )
  await pa.user.click(within(card).getByRole('button', { name: 'Pause' }))
  expect(commandRequest).toHaveBeenCalledWith(
    'ai.pa.schedule.change',
    expect.objectContaining({ id: second.id, action: 'pause' })
  )
  expect(await within(card).findByText('Paused')).toBeVisible()
  expect(within(within(panel).getByRole('article', { name: /#first-f8901234/ })).getByText('Active')).toBeVisible()
})

it('retries the scoped list after a load error and shows the empty result', async () => {
  const pa = setup([])
  let failed = true
  dataRequest.mockImplementation(async (req) =>
    req.method === 'GET' && req.path === '/pa/schedules' && !failed
      ? dataReply(req.id, pa.current.plans)
      : missingFixture(req)
  )
  const panel = await pa.open()
  expect(await within(panel).findByText(en['personal_assistant.plan.load_error'])).toBeVisible()
  failed = false
  await pa.user.click(within(panel).getByRole('button', { name: en['common.retry'] }))
  expect(await within(panel).findByText(en['personal_assistant.plan.empty'])).toBeVisible()
  expect(dataCalls('GET').every((call) => call.params?.workspaceId === saved.workspaceId)).toBe(true)
})

it('rechecks target availability when reopening plans', async () => {
  const pa = setup()
  const dialog = await pa.open()
  expect(await within(dialog).findByRole('button', { name: 'Run now' })).toBeEnabled()
  await pa.user.click(within(dialog).getByRole('button', { name: 'Close' }))
  pa.current.plans = [{ ...saved, target: undefined, sources: [], state: 'blocked', actions: ['pause', 'remove'] }]
  const reopened = await pa.open()
  expect(await within(reopened).findByText('Blocked')).toBeVisible()
  expect(within(reopened).queryByRole('button', { name: 'Run now' })).not.toBeInTheDocument()
  expect(within(reopened).queryByText('Weekly digest')).not.toBeInTheDocument()
})

it('updates the time zone without writing an unchanged trigger and restores the saved zone on reopening', async () => {
  const pa = setup()
  pa.whenChanged(async (change) => {
    if (change.action !== 'edit') throw new Error('Unexpected change ' + change.action)
    pa.current.plans = [{ ...saved, ...change.patch, revision: 2 }]
    return commandReply(pa.current.plans[0])
  })
  const panel = await pa.open()
  await pa.user.click(await within(panel).findByRole('button', { name: 'Edit' }))
  const editor = await screen.findByRole('dialog', { name: 'Edit plan' })
  const zone = within(editor).getByRole('textbox', { name: 'Time zone' })
  expect(zone).toHaveValue('America/New_York')
  await pa.user.clear(zone)
  await pa.user.type(zone, 'Asia/Shanghai')
  await pa.user.click(within(editor).getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(editor).not.toBeInTheDocument())
  expect(commandRequest).toHaveBeenCalledExactlyOnceWith('ai.pa.schedule.change', {
    id: saved.id,
    expectedRevision: 1,
    action: 'edit',
    patch: { timezone: 'Asia/Shanghai' }
  })
  expect(within(panel).getByRole('definition', { name: 'Next Run' })).toHaveTextContent(/Jan 18, 2027.*10:00 PM/i)
  await pa.user.click(within(panel).getByRole('button', { name: 'Close' }))
  await pa.open()
  await pa.user.click(await screen.findByRole('button', { name: 'Edit' }))
  expect(
    within(await screen.findByRole('dialog', { name: 'Edit plan' })).getByRole('textbox', { name: 'Time zone' })
  ).toHaveValue('Asia/Shanghai')
})

it('edits plan instructions and conditional delivery, rejects blank input, and clears the condition when switching away', async () => {
  const initial = { ...saved, delivery: 'always' as const, condition: undefined }
  const pa = setup([initial])
  pa.whenChanged(async (change) => {
    if (change.action !== 'edit') throw new Error('Unexpected change ' + change.action)
    const next = { ...pa.current.plans[0], ...change.patch, revision: change.expectedRevision + 1 }
    if (next.delivery !== 'conditional') next.condition = undefined
    pa.current.plans = [next]
    return commandReply(next)
  })
  const panel = await pa.open()
  await pa.user.click(await within(panel).findByRole('button', { name: 'Edit' }))
  let editor = await screen.findByRole('dialog', { name: 'Edit plan' })
  const instruction = within(editor).getByRole('textbox', { name: 'Instruction' })
  const button = within(editor).getByRole('button', { name: 'Save' })
  expect(instruction).toHaveValue(saved.instruction)
  await pa.user.clear(instruction)
  await pa.user.type(instruction, ' ')
  await pa.user.click(button)
  expect(instruction).toHaveAccessibleDescription('Required field')
  expect(commandRequest).not.toHaveBeenCalled()

  await pa.user.clear(instruction)
  await pa.user.type(instruction, 'Check the weekly revenue')
  await pa.user.click(within(editor).getByRole('combobox', { name: 'Delivery' }))
  await pa.user.click(await screen.findByRole('option', { name: 'Report when the condition is met' }))
  const condition = within(editor).getByRole('textbox', { name: 'Condition' })
  await pa.user.type(condition, ' ')
  await pa.user.click(button)
  expect(condition).toHaveAccessibleDescription('Required field')
  expect(commandRequest).not.toHaveBeenCalled()

  await pa.user.clear(condition)
  await pa.user.type(condition, 'Revenue declines')
  await pa.user.click(button)
  await waitFor(() => expect(editor).not.toBeInTheDocument())
  expect(commandRequest).toHaveBeenCalledExactlyOnceWith('ai.pa.schedule.change', {
    id: saved.id,
    expectedRevision: 1,
    action: 'edit',
    patch: {
      instruction: 'Check the weekly revenue',
      delivery: 'conditional',
      condition: 'Revenue declines'
    }
  })
  expect(within(panel).getByRole('article')).toHaveAccessibleDescription('Check the weekly revenue')
  expect(within(panel).getByText('Revenue declines')).toBeVisible()

  await pa.user.click(within(panel).getByRole('button', { name: 'Edit' }))
  editor = await screen.findByRole('dialog', { name: 'Edit plan' })
  expect(within(editor).getByRole('textbox', { name: 'Condition' })).toHaveValue('Revenue declines')
  await pa.user.click(within(editor).getByRole('combobox', { name: 'Delivery' }))
  await pa.user.click(await screen.findByRole('option', { name: 'Keep a record only' }))
  expect(within(editor).queryByRole('textbox', { name: 'Condition' })).not.toBeInTheDocument()
  await pa.user.click(within(editor).getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(editor).not.toBeInTheDocument())
  expect(commandRequest).toHaveBeenLastCalledWith('ai.pa.schedule.change', {
    id: saved.id,
    expectedRevision: 2,
    action: 'edit',
    patch: { delivery: 'silent' }
  })
  expect(within(panel).getByText('Keep a record only')).toBeVisible()
  expect(within(panel).queryByText('Revenue declines')).not.toBeInTheDocument()
})

it('does not offer conditional delivery for a reminder', async () => {
  const pa = setup([{ ...saved, execution: 'remind', target: undefined, delivery: 'always', condition: undefined }])
  const panel = await pa.open()
  await pa.user.click(await within(panel).findByRole('button', { name: 'Edit' }))
  const editor = await screen.findByRole('dialog', { name: 'Edit plan' })
  await pa.user.click(within(editor).getByRole('combobox', { name: 'Delivery' }))
  expect(await screen.findByRole('option', { name: 'Report after each run' })).toBeVisible()
  expect(screen.getByRole('option', { name: 'Keep a record only' })).toBeVisible()
  expect(screen.queryByRole('option', { name: 'Report when the condition is met' })).not.toBeInTheDocument()
})

it('blocks a stale edit until explicit review and retains cron limits when changing the rule', async () => {
  const pa = setup()
  pa.whenChanged(async (change) => {
    if (change.action !== 'edit') throw new Error('Unexpected change ' + change.action)
    if (change.expectedRevision === 1) {
      pa.current.plans = [
        {
          ...saved,
          revision: 2,
          timezone: 'Europe/Paris',
          instruction: 'Check updated figures',
          delivery: 'silent',
          condition: undefined
        }
      ]
      return { ok: false, error: { code: 'CONFLICT', message: 'Stale plan' } }
    }
    pa.current.plans = [{ ...pa.current.plans[0], ...change.patch, revision: 3 }]
    return commandReply(pa.current.plans[0])
  })
  const panel = await pa.open()
  await pa.user.click(await within(panel).findByRole('button', { name: 'Edit' }))
  const editor = await screen.findByRole('dialog', { name: 'Edit plan' })
  const time = within(editor).getByRole('textbox', { name: 'Time' })
  await pa.user.clear(time)
  await pa.user.type(time, '10:15')
  const button = within(editor).getByRole('button', { name: 'Save' })
  await pa.user.click(button)
  const alert = await within(editor).findByRole('alert')
  expect(await within(alert).findByText(/Europe\/Paris/)).toBeVisible()
  expect(within(alert).getByText('Check updated figures')).toBeVisible()
  expect(within(alert).getByText('Keep a record only')).toBeVisible()
  expect(time).toHaveValue('10:15')
  expect(button).toBeDisabled()
  expect(commandRequest).toHaveBeenCalledTimes(1)

  await pa.user.click(within(alert).getByRole('button', { name: 'Keep my edits' }))
  expect(within(editor).getByRole('textbox', { name: 'Time zone' })).toHaveValue('Europe/Paris')
  expect(within(editor).getByRole('textbox', { name: 'Instruction' })).toHaveValue('Check updated figures')
  expect(within(editor).getByRole('combobox', { name: 'Delivery' })).toHaveTextContent('Keep a record only')
  await pa.user.click(button)
  expect(commandRequest).toHaveBeenLastCalledWith('ai.pa.schedule.change', {
    id: saved.id,
    expectedRevision: 2,
    action: 'edit',
    patch: { trigger: { kind: 'cron', expr: '15 10 * * 1', timezone: 'Europe/Paris', limit: 4 } }
  })
})

it('keeps an edited condition when reviewing a newer instruction and sends only the condition change', async () => {
  const pa = setup()
  const panel = await pa.open()
  await pa.user.click(await within(panel).findByRole('button', { name: 'Edit' }))
  const editor = await screen.findByRole('dialog', { name: 'Edit plan' })
  const condition = within(editor).getByRole('textbox', { name: 'Condition' })
  await pa.user.clear(condition)
  await pa.user.type(condition, 'Only if revenue declines')
  pa.current.plans = [{ ...saved, revision: 2, instruction: 'Check the revenue' }]
  act(() => emitDataChange({ endpoint: '/pa/schedules', kind: 'projection' }))
  const alert = await within(editor).findByRole('alert')
  expect(within(editor).getByRole('button', { name: 'Save' })).toBeDisabled()
  await pa.user.click(within(alert).getByRole('button', { name: 'Keep my edits' }))
  expect(within(editor).getByRole('textbox', { name: 'Instruction' })).toHaveValue('Check the revenue')
  expect(condition).toHaveValue('Only if revenue declines')
  await pa.user.click(within(editor).getByRole('button', { name: 'Save' }))
  expect(commandRequest).toHaveBeenCalledExactlyOnceWith('ai.pa.schedule.change', {
    id: saved.id,
    expectedRevision: 2,
    action: 'edit',
    patch: { condition: 'Only if revenue declines' }
  })
})

it('retries an uncertain manual run after reopening with the exact original operation and revision', async () => {
  const pa = setup()
  pa.whenChanged(async () => {
    if (commandRequest.mock.calls.length === 1) {
      pa.current.plans = [{ ...saved, revision: 2, queuedCount: 2 }]
      throw new Error('Lost acknowledgement')
    }
    return commandReply(pa.current.plans[0])
  })
  const panel = await pa.open()
  await pa.user.click(await within(panel).findByRole('button', { name: 'Run now' }))
  expect(await within(panel).findByText(/may already have been requested/)).toBeVisible()
  await pa.user.click(within(panel).getByRole('button', { name: 'Close' }))
  const reopened = await pa.open()
  await pa.user.click(await within(reopened).findByRole('button', { name: 'Retry' }))
  expect(await within(reopened).findByText('Run requested.')).toBeVisible()
  expect(commandRequest.mock.calls[0]).toEqual([
    'ai.pa.schedule.change',
    { id: saved.id, expectedRevision: 1, action: 'run', operationId: expect.stringMatching(/^[a-f0-9-]{36}$/) }
  ])
  expect(commandRequest.mock.calls[1]).toEqual(commandRequest.mock.calls[0])

  await pa.user.click(within(reopened).getByRole('button', { name: 'Run now' }))
  expect(commandRequest.mock.calls[2]).toEqual([
    'ai.pa.schedule.change',
    { id: saved.id, expectedRevision: 2, action: 'run', operationId: expect.any(String) }
  ])
  expect(commandRequest.mock.calls[2]).not.toEqual(commandRequest.mock.calls[1])
})

it('keeps same-target plans separate and sends pause, resume and confirmed removal to the selected plan only', async () => {
  const first = { ...saved, id: 'first-12345678' }
  const second = { ...saved, id: 'second-87654321' }
  const pa = setup([first, second])
  pa.whenChanged(async (req) => {
    const current = pa.current.plans
    pa.current.plans =
      req.action === 'remove'
        ? current.filter((plan) => plan.id !== req.id)
        : current.map((plan) =>
            plan.id !== req.id
              ? plan
              : {
                  ...plan,
                  revision: plan.revision + 1,
                  state: req.action === 'pause' ? 'paused' : 'active',
                  actions: req.action === 'pause' ? ['resume', 'remove'] : saved.actions
                }
          )
    return commandReply(pa.current.plans.find((plan) => plan.id === req.id) ?? null)
  })
  const panel = await pa.open()
  const card = await within(panel).findByRole('article', { name: /#87654321/ })
  await pa.user.click(within(card).getByRole('button', { name: 'Pause' }))
  await pa.user.click(await within(card).findByRole('button', { name: 'Resume' }))
  await pa.user.click(within(card).getByRole('button', { name: 'Remove plan' }))
  let confirmation = await screen.findByRole('dialog', { name: 'Remove this plan?' })
  await pa.user.click(within(confirmation).getByRole('button', { name: 'Cancel' }))
  expect(commandRequest).toHaveBeenCalledTimes(2)
  await pa.user.click(within(card).getByRole('button', { name: 'Remove plan' }))
  confirmation = await screen.findByRole('dialog', { name: 'Remove this plan?' })
  await pa.user.click(within(confirmation).getByRole('button', { name: 'Remove plan' }))
  await waitFor(() => expect(card).not.toBeInTheDocument())
  expect(commandRequest.mock.calls.map(([, input]) => input)).toEqual([
    { id: second.id, expectedRevision: 1, action: 'pause' },
    { id: second.id, expectedRevision: 2, action: 'resume' },
    { id: second.id, expectedRevision: 3, action: 'remove' }
  ])
  expect(within(panel).getByText('Check the figures on Mondays')).toBeVisible()
})
