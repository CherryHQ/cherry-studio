import { link, mkdtemp, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { Dialog, ElectronApplication, Locator, Page } from '@playwright/test'
import * as z from 'zod'

import { AgentEntitySchema } from '../../../src/shared/data/api/schemas/agents'
import { AgentSessionEntitySchema } from '../../../src/shared/data/api/schemas/agentSessions'
import { AgentWorkspaceEntitySchema } from '../../../src/shared/data/api/schemas/agentWorkspaces'
import type { MockChatRequest } from '../../helpers/http/mockChatServer'
import { selectSidebarApp } from '../regression/helpers/navigation'
import { expect } from './fixtures/electron.fixture'
import {
  answerStatus,
  assistantBinding,
  conversation as readAssistantConversation,
  expectWorkerInput,
  openAssistant as openPersonalAssistant,
  profileRows,
  send as sendAssistantMessage,
  surface as assistantSurface,
  test
} from './fixtures/personalAssistantDesktop'
import {
  acceptedShape,
  callTool,
  inputMaterialLabel,
  inspectRequest,
  modelInputId,
  paTools,
  type PersonalAssistantModel,
  publicationShape,
  toolJson,
  toolText,
  workerRequest,
  workListShape
} from './fixtures/personalAssistantModel'
import { uiLocator } from './utils/uiLocator'

const tools = {
  cron: paTools.cron,
  read: 'schedule_read_source',
  delivery: 'schedule_request_delivery'
}

const privateAnswer = 'Synthetic scheduled check complete.'
const scheduleCard = z.object({
  instruction: z.string(),
  timezone: z.string(),
  revision: z.number().int().positive(),
  state: z.enum(['active', 'paused', 'blocked', 'completed', 'missed']),
  runningCount: z.number().int().nonnegative()
})
const modelPlan = scheduleCard.extend({
  plan_id: z.uuid(),
  actions: z.array(z.enum(['update', 'pause', 'resume', 'run', 'remove']))
})
const modelRun = z.object({
  plan_id: z.uuid(),
  plan_revision: z.int().positive(),
  run_id: z.string().min(1),
  status: z.string()
})
const storedPlan = scheduleCard.extend({
  id: z.uuid(),
  trigger: z.object({ kind: z.literal('cron'), timezone: z.string(), expr: z.string() }),
  initialCheckFinishedAt: z.int().positive().optional(),
  nextRun: z.iso.datetime().nullable().optional()
})
const sessionTargets = workListShape.extend({
  sessions: z.array(z.object({ name: z.string(), session_id: z.string(), workspace_id: z.string() }))
})
const sourceList = z.array(z.object({ name: z.string(), ref: z.string() }))
const registerText = z.string().regex(/^(?:[A-Z]\n)+$/)
const registerRead = z.object({ role: z.literal('tool'), content: registerText })
const declaredTools = z.array(z.object({ function: z.object({ name: z.string() }) }))
const sourceName = 'weekly-register.txt'
const monitor = 'Check the linked weekly register.'
const monitorCondition = 'Notify me only about newly added entries.'
const unrelatedMarker = 'SYNTHETIC_UNSELECTED_NOTE'
const progressQuestion = 'Is the weekly register check running right now?'
const progressAnswer = 'One weekly register check is running.'
const monitorNotice = (entry: string) => `New weekly register entry: ${entry}.`

type Run = {
  id: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'skipped'
  kind: 'initialize' | 'manual' | null
  target: string
  reasonCode: string | null
  decision: string | null
  notice: string | null
  finishedAt: number | null
  inputMessageId: string | null
  assistantMessageId: string | null
  resultRef: string | null
  deliveryCallId: string | null
}

function runs(planId: string) {
  return profileRows<Run>(
    `SELECT id, status, operation_kind AS kind, target_session_id AS target,
            reason_code AS reasonCode, json_extract(requested_delivery, '$.kind') AS decision,
            local_publication_id AS notice, finished_at AS finishedAt,
            input_message_id AS inputMessageId, assistant_message_id AS assistantMessageId,
            result_ref AS resultRef, json_extract(requested_delivery, '$.callId') AS deliveryCallId
       FROM agent_task_run WHERE task_id = ? ORDER BY created_at, id`,
    planId
  )
}

async function readPlans(page: Page, workspaceId?: string) {
  const result = await page.evaluate(
    (workspaceId) =>
      window.api.dataApi.request({
        id: 'pa-schedule-smoke-plans',
        method: 'GET',
        path: '/pa/schedules',
        ...(workspaceId && { params: { workspaceId } })
      }),
    workspaceId
  )
  expect(result.status).toBe(200)
  return z.array(storedPlan).parse(result.data)
}

async function expectRuns(id: string, expected: { kind: Run['kind']; status: Run['status'] }[]) {
  await expect.poll(() => runs(id).map(({ kind, status }) => ({ kind, status })), { timeout: 30_000 }).toEqual(expected)
  return runs(id)
}

function planCard(page: Page, instruction: string) {
  return plansDialog(page)
    .getByRole('article')
    .filter({ has: page.getByText(instruction, { exact: true }) })
}

const plansDialog = (page: Page) => page.getByRole('dialog', { name: 'Plans', exact: true })
const timeline = (page: Page) => assistantSurface(page).getByRole('log')

async function openPlans(page: Page) {
  await assistantSurface(page).getByRole('button', { name: 'Plans', exact: true }).click()
  await expect(plansDialog(page)).toBeVisible()
}

async function closePlans(page: Page) {
  await plansDialog(page).getByRole('button', { name: 'Close', exact: true }).click()
  await expect(plansDialog(page)).toBeHidden()
}

function nextWeeklyTrigger() {
  // Keep real timers armed well outside the test, regardless of the runner's current weekday.
  const date = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000)
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(date)
  const trigger = { kind: 'cron' as const, expr: `0 9 * * ${date.getUTCDay()}`, timezone: 'UTC' }
  date.setUTCHours(9, 0, 0, 0)
  return { trigger, day, nextRun: date.toISOString() }
}

async function readTurn(model: PersonalAssistantModel, step: string, prompt: string) {
  const turn = await model.user(step, prompt)
  const request = modelInputId(inspectRequest(turn).currentUserText)
  return { turn, request }
}

async function capturePlan(element: Locator, name: string) {
  const path = test.info().outputPath(name + '.png')
  await element.screenshot({ path, animations: 'disabled' })
  await test.info().attach(name, { path, contentType: 'image/png' })
}

async function acknowledgePlan(
  model: PersonalAssistantModel,
  pending: MockChatRequest,
  request: string,
  message: string
) {
  const sent = await callTool(model, pending, 'acknowledge the plan change', paTools.publish, {
    input_id: request,
    message
  })
  toolJson(sent.request, sent.call, publicationShape)
  model.answer(sent.request, 'release the management turn', privateAnswer)
}

async function trackUnexpectedDialogs(page: Page) {
  const observed = await page.evaluateHandle(() => {
    const selector = '[role="dialog"], [role="alertdialog"], [data-ui~="personal-assistant.approval"]'
    let shown = false
    const observer = new MutationObserver((records) => {
      shown ||= records.some(
        (record) =>
          (record.target instanceof Element && record.target.matches(selector)) ||
          Array.from(record.addedNodes).some(
            (node) => node instanceof Element && (node.matches(selector) || node.querySelector(selector))
          )
      )
    })
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['role'] })
    return () => {
      observer.disconnect()
      return shown
    }
  })
  const browserDialogs: string[] = []
  const onDialog = async (dialog: Dialog) => {
    browserDialogs.push(dialog.type())
    await dialog.dismiss()
  }
  page.on('dialog', onDialog)
  return async () => {
    page.off('dialog', onDialog)
    try {
      expect(await observed.evaluate((stop) => stop()), 'Creation opened an approval or confirmation').toBe(false)
      expect(browserDialogs).toEqual([])
    } finally {
      await observed.dispose()
    }
  }
}

test.use({ trace: 'off' })
test.describe.configure({ retries: 0, timeout: 210_000 })

test('creates, edits, pauses and removes exactly the selected Personal Assistant plan across restart', async ({
  desktop
}) => {
  const {
    first: { page: first },
    model,
    restart
  } = desktop
  await openPersonalAssistant(first)
  const primary = 'Remind me to send the weekly desk report.'
  const revised = 'Remind me to send the weekly desk report with the updated figures.'
  const sibling = 'Remind me to check the weekly inventory.'
  const { trigger, day, nextRun } = nextWeeklyTrigger()
  const prompt = `Every ${day} at 09:00 UTC, remind me separately to send the weekly desk report and check inventory.`
  const finishObservation = await trackUnexpectedDialogs(first)
  try {
    await sendAssistantMessage(first, prompt)
    const { turn, request } = await readTurn(model, 'receive two reminders', prompt)
    expect(declaredTools.parse(turn.body.tools).map(({ function: tool }) => tool.name)).toContain(tools.cron)
    const args = {
      action: 'add',
      input_id: request,
      item: 1,
      owner: 'global',
      execution: 'remind',
      awareness: 'lookup',
      delivery: 'always',
      instruction: primary,
      timezone: 'UTC',
      trigger
    }
    const create = await callTool(model, turn, 'create the desk report reminder', tools.cron, args)
    const card = toolJson(create.request, create.call, modelPlan)
    expect(card.actions).toContain('update')
    const retry = await callTool(model, create.request, 'replay the same authorized create', tools.cron, args)
    expect(toolJson(retry.request, retry.call, modelPlan)).toEqual(card)
    const other = await callTool(model, retry.request, 'create a separate reminder for the same PA', tools.cron, {
      ...args,
      item: 2,
      instruction: sibling
    })
    expect(toolJson(other.request, other.call, modelPlan).plan_id).not.toBe(card.plan_id)
    await acknowledgePlan(model, other.request, request, 'Both reminder plans are saved.')
  } finally {
    await finishObservation()
  }

  await openPlans(first)
  await expect(planCard(first, primary)).toHaveCount(1)
  await expect(planCard(first, sibling)).toHaveCount(1)
  const original = await readPlans(first)
  const [before] = original.filter((plan) => plan.instruction === primary)
  const [other] = original.filter((plan) => plan.instruction === sibling)
  expect(before).toMatchObject({ revision: 1, nextRun, timezone: 'UTC' })
  expect(runs(before.id)).toEqual([])
  await planCard(first, primary).getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = first.getByRole('dialog', { name: 'Edit plan', exact: true })
  const instruction = editor.getByRole('textbox', { name: 'Instruction', exact: true })
  await expect(instruction).toHaveValue(primary)
  await instruction.fill(revised)
  await editor.getByRole('textbox', { name: 'Time zone', exact: true }).fill('Asia/Shanghai')
  await capturePlan(editor, 'plan-editor')
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(editor).toBeHidden()
  await expect(planCard(first, primary)).toHaveCount(0)
  await expect(planCard(first, revised).getByText('Asia/Shanghai', { exact: true })).toBeVisible()
  await planCard(first, revised).getByRole('button', { name: 'Pause', exact: true }).click()
  await expect(planCard(first, revised).getByText('Paused', { exact: true })).toBeVisible()

  const page = await restart()
  await openPlans(page)
  const reopened = planCard(page, revised)
  await expect(reopened.getByText('Asia/Shanghai', { exact: true })).toBeVisible()
  await expect(reopened.getByText('Paused', { exact: true })).toBeVisible()
  await expect(reopened.getByRole('button', { name: 'Run now', exact: true })).toHaveCount(0)
  await capturePlan(plansDialog(page), 'reopened-plans')
  expect(runs(before.id)).toEqual([])
  await reopened.getByRole('button', { name: 'Resume', exact: true }).click()
  await expect(reopened.getByText('Active', { exact: true })).toBeVisible()
  const resumed = (await readPlans(page)).find(({ id }) => id === before.id)
  expect(resumed).toMatchObject({
    instruction: revised,
    timezone: 'Asia/Shanghai',
    trigger: { ...trigger, timezone: 'Asia/Shanghai' },
    nextRun: new Date(Date.parse(nextRun) - 8 * 60 * 60 * 1000).toISOString()
  })
  await closePlans(page)

  const runPrompt = 'Run the updated weekly desk report reminder now.'
  await sendAssistantMessage(page, runPrompt)
  const { turn, request } = await readTurn(model, 'receive explicit manual run request', runPrompt)
  const list = await callTool(model, turn, 'resolve the intended reminder', tools.cron, {
    action: 'list',
    input_id: request
  })
  const target = toolJson(list.request, list.call, z.array(modelPlan)).find(
    ({ instruction }) => instruction === revised
  )
  if (!target) throw new Error('The intended reminder was not visible to the model')
  expect(target.plan_id).toBe(before.id)
  const runArgs = { input_id: request, plan_id: target.plan_id, expected_revision: target.revision, action: 'run' }
  const firstRun = await callTool(model, list.request, 'register the authorized manual reminder', tools.cron, runArgs)
  const registered = toolJson(firstRun.request, firstRun.call, modelRun)
  expect(registered).toMatchObject({ plan_id: before.id, plan_revision: target.revision })
  const replay = await callTool(model, firstRun.request, 'repeat the exact manual run request', tools.cron, runArgs)
  expect(toolJson(replay.request, replay.call, modelRun)).toMatchObject({
    plan_id: before.id,
    plan_revision: target.revision,
    run_id: registered.run_id
  })
  await acknowledgePlan(model, replay.request, request, 'The manual reminder request was accepted.')
  const [run] = await expectRuns(before.id, [{ kind: 'manual', status: 'completed' }])
  expect(run.id).toBe(registered.run_id)
  await expect(timeline(page).getByText(revised, { exact: true })).toHaveCount(1)
  const notices = (await readAssistantConversation(page)).entries.filter(({ kind }) => kind === 'notice')
  expect(notices.map(({ text }) => text)).toEqual([revised])
  expect(runs(before.id)[0].notice).toBe(notices[0].id)
  expect(runs(other.id)).toEqual([])

  await openPlans(page)
  await reopened.getByRole('button', { name: 'Remove plan', exact: true }).click()
  await page
    .getByRole('dialog', { name: 'Remove this plan?', exact: true })
    .getByRole('button', { name: 'Cancel', exact: true })
    .click()
  await expect(reopened).toBeVisible()
  await reopened.getByRole('button', { name: 'Remove plan', exact: true }).click()
  await page
    .getByRole('dialog', { name: 'Remove this plan?', exact: true })
    .getByRole('button', { name: 'Remove plan', exact: true })
    .click()
  await expect(reopened).toHaveCount(0)
  await expect(planCard(page, sibling)).toBeVisible()
  expect(await readPlans(page)).toEqual([other])
  expect(runs(before.id).map(({ id }) => id)).toEqual([run.id])
  await closePlans(page)
  await expect(timeline(page).getByText(revised, { exact: true })).toHaveCount(1)
  expect(model.unexpectedRequests()).toBe(0)
})

async function prepareProjectSession(page: Page, model: PersonalAssistantModel, directory: string) {
  const project = 'Register fixture project'
  const worker = 'Register fixture worker'
  const session = 'Weekly register workspace'
  const registered = await page.evaluate(
    ({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }),
    { path: directory, name: project }
  )
  const workspace = AgentWorkspaceEntitySchema.parse(
    z.object({ ok: z.literal(true), data: z.unknown() }).parse(registered).data
  )
  const created = await page.evaluate(async (name) => {
    const model = await window.api.preference.get('chat.default_model_id')
    if (!model) throw new Error('The loopback model is not configured')
    return window.api.ipcApi.request('ai.agent.create', { type: 'pi-durable', name, model })
  }, worker)
  const agent = AgentEntitySchema.parse(z.object({ ok: z.literal(true), data: z.unknown() }).parse(created).data)
  const result = await page.evaluate(
    ({ agentId, workspaceId, name }) =>
      window.api.dataApi.request({
        id: 'pa-register-worker',
        method: 'POST',
        path: '/agent-sessions',
        body: { agentId, name, workspace: { type: 'user', workspaceId } }
      }),
    { agentId: agent.id, workspaceId: workspace.id, name: session }
  )
  expect(result.status).toBe(201)
  const target = AgentSessionEntitySchema.parse(result.data)

  // Test setup uses raw IPC, so reload the renderer's cached agent list after seeding.
  await page.reload()
  await selectSidebarApp(page, 'Work')
  const view = uiLocator(page, 'agent.view').filter({ visible: true })
  const group = view.getByRole('button', { name: worker, exact: true })
  const existing = view.getByText(session, { exact: true })
  await expect(group).toBeVisible()
  if (!(await existing.isVisible())) {
    await group.hover()
    await group.locator('..').getByRole('button', { name: 'Expand', exact: true }).click()
  }
  await existing.click()
  const prompt = 'Start this ordinary register conversation.'
  const ready = 'Ordinary register conversation ready.'
  const input = uiLocator(view, 'chat.composer').filter({ visible: true })
  await input.locator('[contenteditable="true"]').fill(prompt)
  await view.getByRole('button', { name: 'Send', exact: true }).click()
  const warmup = await model.user('anchor the ordinary worker conversation', prompt)
  model.answer(warmup, 'complete the ordinary worker warm-up', ready)
  await expect(uiLocator(view, 'chat.message').getByText(ready, { exact: true })).toBeVisible()
  await view.getByRole('button', { name: 'Send', exact: true }).waitFor({ state: 'visible' })

  await openPersonalAssistant(page)
  const statuses = await page.evaluate(async (workspaceId) => {
    const api = window.api.dataApi
    const enabled = await api.request({
      id: 'pa-register-project',
      method: 'POST',
      path: '/pa/projects',
      body: { workspaceId }
    })
    const bound = await api.request({
      id: 'pa-register-project-binding',
      method: 'POST',
      path: '/pa/scopes/ensure',
      body: { workspaceId }
    })
    return [enabled.status, bound.status]
  }, workspace.id)
  expect(statuses).toEqual([201, 201])
  await selectProject(page, project)
  return { workspaceId: workspace.id, targetId: target.id, name: project, session }
}

async function selectProject(page: Page, name: string) {
  const picker = assistantSurface(page).getByRole('combobox', { name: 'Project scope', exact: true })
  await expect(picker).toBeVisible()
  if ((await picker.textContent())?.trim() !== name) {
    await picker.click()
    await page.getByRole('option', { name, exact: true }).click()
  }
  await expect(picker).toHaveText(name)
}

async function linkFile(app: ElectronApplication, page: Page, filePath: string) {
  const original = await app.evaluateHandle(({ dialog }) => dialog.showOpenDialog)
  try {
    await app.evaluate(
      ({ dialog }, filePath) => {
        dialog.showOpenDialog = async (
          ...args: [Electron.OpenDialogOptions] | [Electron.BaseWindow, Electron.OpenDialogOptions]
        ) => {
          const options = args.length === 1 ? args[0] : args[1]
          if (options.defaultPath !== filePath) throw new Error('Expected the selected project file in the picker')
          return { canceled: false, filePaths: [filePath] }
        }
      },
      await realpath(filePath)
    )
    const editor = assistantSurface(page).getByRole('textbox', { name: 'Ask a question or give me a task' })
    await editor.pressSequentially(' @weekly-register')
    const panel = page.getByTestId('quick-panel').filter({ visible: true })
    await expect(panel.getByRole('button', { name: /weekly-register\.txt/ })).toBeVisible()
    await editor.press('Enter')
    await expect(editor.getByText(sourceName, { exact: true })).toBeVisible()
  } finally {
    await app.evaluate(({ dialog }, handler) => {
      dialog.showOpenDialog = handler
    }, original)
    await original.dispose()
  }
}

function scheduledWorker(model: PersonalAssistantModel, step: string, instruction = monitor) {
  return model.next(
    step,
    ({ latestRole, latestText }) =>
      latestRole === 'user' &&
      latestText.includes(instruction) &&
      latestText.includes('No user has sent a new message.')
  )
}

async function runPlanNow(page: Page, instruction: string) {
  await openPlans(page)
  const card = planCard(page, instruction)
  await card.getByRole('button', { name: 'Run now', exact: true }).click()
  await expect(card.getByRole('status')).toHaveText('Run requested.')
  await closePlans(page)
}

async function requestCheck(page: Page, model: PersonalAssistantModel, step: string) {
  await runPlanNow(page, monitor)
  return scheduledWorker(model, step)
}

async function askProgress(page: Page, model: PersonalAssistantModel) {
  await sendAssistantMessage(page, progressQuestion)
  const { turn, request } = await readTurn(
    model,
    'accept foreground progress while the worker is held',
    progressQuestion
  )
  expect(inspectRequest(turn).containsText(unrelatedMarker)).toBe(false)
  const list = await callTool(model, turn, 'read live schedule progress', tools.cron, {
    action: 'list',
    input_id: request
  })
  const state = toolJson(list.request, list.call, z.array(modelPlan)).find(({ instruction }) => instruction === monitor)
  if (!state) throw new Error('The project monitor was not visible to the model')
  expect(state.runningCount).toBe(1)
  const running = await callTool(model, list.request, 'read the running project plan', tools.cron, {
    action: 'runs',
    input_id: request,
    plan_id: state.plan_id
  })
  expect(toolJson(running.request, running.call, z.array(modelRun))).toEqual([
    {
      plan_id: state.plan_id,
      plan_revision: state.revision,
      run_id: runs(state.plan_id).find(({ status }) => status === 'running')?.id,
      status: 'running'
    }
  ])
  const answer = await callTool(model, running.request, 'publish verified current run count', paTools.publish, {
    input_id: request,
    message: progressAnswer
  })
  const { message_id: messageId } = toolJson(answer.request, answer.call, publicationShape)
  model.answer(answer.request, 'release the foreground turn', privateAnswer)
  await expect(timeline(page).getByText(progressAnswer, { exact: true })).toBeVisible()
  const entry = (await readAssistantConversation(page)).entries.find(({ id }) => id === messageId)
  if (!entry) throw new Error('The visible status reply does not have a public receipt')
  return entry.createdAt
}

async function checkRegister(
  model: PersonalAssistantModel,
  turn: MockChatRequest,
  ref: string,
  expectedPrior: string,
  expectedCurrent: string | null
) {
  // Only a successfully read register has one letter per line in this worker's Pi history.
  const history = turn.body.messages.flatMap((message) => {
    const result = registerRead.safeParse(message)
    return result.success ? [result.data.content] : []
  })
  const prior = history.at(-1)
  if (!prior) throw new Error('Pi did not preserve a successful register read in the scheduled conversation')
  expect(prior).toBe(expectedPrior)
  const read = await callTool(model, turn, 'read the same authorized source again', tools.read, { ref })
  const text = toolText(read.request, read.call)
  const current = registerText.safeParse(text)
  expect(current.success ? current.data : null).toBe(expectedCurrent)
  let decision: { outcome: 'unable' } | { outcome: 'no-change' } | { outcome: 'notify'; message: string }
  if (!current.success) {
    expect(text).toMatch(/schedule observation source or run/i)
    expect(inspectRequest(read.request).containsText(unrelatedMarker)).toBe(false)
    decision = { outcome: 'unable' }
  } else {
    const previous = new Set(prior.trim().split('\n'))
    const additions = current.data
      .trim()
      .split('\n')
      .filter((entry) => !previous.has(entry))
    expect(additions.length).toBeLessThanOrEqual(1)
    decision = additions.length ? { outcome: 'notify', message: monitorNotice(additions[0]) } : { outcome: 'no-change' }
  }
  const staged = await callTool(
    model,
    read.request,
    'stage the worker’s own conditional delivery decision',
    tools.delivery,
    decision
  )
  expect(toolText(staged.request, staged.call)).toBe('Decision recorded for this scheduled run.')
  return staged.request
}

async function exactNotices(page: Page, workspaceId: string | undefined, expected: string[]) {
  await expect
    .poll(async () => {
      const { entries } = await readAssistantConversation(page)
      return entries.filter(({ kind }) => kind === 'notice').map(({ text, workspaceId }) => ({ text, workspaceId }))
    })
    .toEqual(expected.map((text) => ({ text, workspaceId })))
}

test('checks the live project source and only delivers new register entries after real settlement', async ({
  desktop
}, info) => {
  const {
    first: { app, page },
    model,
    restart
  } = desktop
  const profile = process.env.CS_DEV_PROFILE_ROOT
  if (!profile) throw new Error('The desktop fixture must own its profile')
  const directory = await mkdtemp(join(profile, 'pa-register-'))
  const register = join(directory, sourceName)
  const temporary = join(directory, 'replacement.txt')
  const setRegister = async (bytes: string | Buffer) => {
    await writeFile(temporary, bytes)
    await rename(temporary, register)
  }
  await setRegister('A\n')
  const unselected = join(directory, 'unselected.txt')
  await writeFile(unselected, unrelatedMarker)
  const project = await prepareProjectSession(page, model, directory)
  const { trigger, day, nextRun } = nextWeeklyTrigger()
  const prompt = `Every ${day} at 09:00 UTC, use my existing ${project.session} conversation. ${monitor} ${monitorCondition}`
  const input = assistantSurface(page).getByRole('textbox', { name: 'Ask a question or give me a task' })
  await input.fill(prompt)
  await linkFile(app, page, register)

  const finishObservation = await trackUnexpectedDialogs(page)
  try {
    await assistantSurface(page).getByRole('button', { name: 'Send', exact: true }).click()
    await expect(input).toHaveText('')
    const { turn, request } = await readTurn(model, 'receive monitor request and resolve the linked source', prompt)
    const list = await callTool(model, turn, 'list current source and available worker', paTools.list, {
      input_id: request
    })
    const candidates = toolJson(list.request, list.call, sessionTargets)
    const target = candidates.sessions.find(({ name }) => name === project.session)
    if (!target) throw new Error('The existing worker was not offered in this project')
    const create = await callTool(model, list.request, 'create the project’s change monitor', tools.cron, {
      action: 'add',
      input_id: request,
      item: 1,
      owner: 'project',
      execution: 'work',
      workspace_id: target.workspace_id,
      target: { kind: 'session', session_id: target.session_id },
      awareness: 'lookup',
      delivery: 'conditional',
      condition: monitorCondition,
      instruction: monitor,
      attachments: [inputMaterialLabel(candidates.materials, sourceName)],
      timezone: 'UTC',
      trigger,
      observeOnCreate: true
    })
    expect(toolJson(create.request, create.call, modelPlan).instruction).toBe(monitor)
    await acknowledgePlan(model, create.request, request, 'The register monitor is saved.')
  } finally {
    await finishObservation()
  }

  const baseline = await scheduledWorker(model, 'observe the register read-only on creation')
  expect(declaredTools.parse(baseline.body.tools).map(({ function: tool }) => tool.name)).toEqual([tools.read])
  const [initializing] = await readPlans(page, project.workspaceId)
  expect(initializing).toMatchObject({ instruction: monitor, nextRun, runningCount: 1 })
  expect(initializing.initialCheckFinishedAt).toBeUndefined()
  const sources = await callTool(model, baseline, 'list only approved schedule sources', tools.read, {})
  const selected = toolJson(sources.request, sources.call, sourceList)
  expect(selected.map(({ name }) => name)).toEqual([sourceName])
  const [source] = selected
  const read = await callTool(model, sources.request, 'read the initial A register', tools.read, { ref: source.ref })
  expect(toolText(read.request, read.call)).toBe('A\n')
  model.answer(read.request, 'finish baseline with no report', privateAnswer)
  await openPlans(page)
  const card = planCard(page, monitor)
  await expect(card.getByText('Initial check finished', { exact: true })).toBeVisible()
  await expect(card.getByText(sourceName, { exact: true })).toBeVisible()
  await expect(card.getByText(project.session, { exact: true })).toBeVisible()
  const [plan] = await readPlans(page, project.workspaceId)
  expect(plan).toMatchObject({ instruction: monitor, nextRun })
  await closePlans(page)
  const completed = [{ kind: 'initialize', status: 'completed' }] satisfies {
    kind: Run['kind']
    status: Run['status']
  }[]
  const [initial] = await expectRuns(plan.id, completed)
  expect(initial).toMatchObject({
    target: project.targetId,
    notice: null,
    decision: null,
    finishedAt: expect.any(Number)
  })
  expect(plan.initialCheckFinishedAt).toBe(initial.finishedAt)
  expect(await readFile(register, 'utf8')).toBe('A\n')
  await exactNotices(page, project.workspaceId, [])

  await setRegister('A\nB\n')
  const firstCheck = await requestCheck(page, model, 'hold the worker before observing B')
  const progressAt = await askProgress(page, model)
  const held = runs(plan.id).at(-1)
  expect(held).toMatchObject({ kind: 'manual', status: 'running', target: project.targetId, finishedAt: null })
  const pending = await checkRegister(model, firstCheck, source.ref, 'A\n', 'A\nB\n')
  // Even a successful notification tool reply cannot publish before the worker settles.
  await exactNotices(page, project.workspaceId, [])
  model.answer(pending, 'settle the report containing B', privateAnswer)
  const normal = { kind: 'manual', status: 'completed' } as const
  const outcomes = [...completed, normal]
  const [, firstCheckRun] = await expectRuns(plan.id, outcomes)
  expect(firstCheckRun.finishedAt).toBeGreaterThan(progressAt)
  const notices = [monitorNotice('B')]
  await exactNotices(page, project.workspaceId, notices)
  await expect(timeline(page).getByText(notices[0], { exact: true })).toHaveCount(1)

  const reopened = await restart()
  await selectProject(reopened, project.name)
  await exactNotices(reopened, project.workspaceId, notices)
  await expect(timeline(reopened).getByText(notices[0], { exact: true })).toHaveCount(1)

  const prior = 'A\nB\n'
  const broken = await requestCheck(reopened, model, 'hold the worker before a source read failure')
  await setRegister(Buffer.from([0xff, 0xfe, 0xfd]))
  const failure = await checkRegister(model, broken, source.ref, prior, null)
  model.answer(failure, 'settle the unavailable check without a public report', privateAnswer)
  const brokenRun = (await expectRuns(plan.id, [...outcomes, normal])).at(-1)
  expect(brokenRun).toMatchObject({ reasonCode: 'condition-unavailable', decision: 'unable', notice: null })
  await exactNotices(reopened, project.workspaceId, notices)

  await setRegister('A\nB\nC\n')
  const third = await requestCheck(reopened, model, 'compare C with the last successful B')
  const changed = await checkRegister(model, third, source.ref, prior, 'A\nB\nC\n')
  model.answer(changed, 'settle the report containing C', privateAnswer)
  await expectRuns(plan.id, [...outcomes, normal, normal])
  notices.push(monitorNotice('C'))
  await exactNotices(reopened, project.workspaceId, notices)

  const unchanged = await requestCheck(reopened, model, 'recheck the unchanged register')
  const last = await checkRegister(model, unchanged, source.ref, 'A\nB\nC\n', 'A\nB\nC\n')
  model.answer(last, 'settle a successful run with no new entries', privateAnswer)
  const checked = [...outcomes, normal, normal, normal]
  const same = (await expectRuns(plan.id, checked)).at(-1)
  expect(same).toMatchObject({ reasonCode: 'condition-no-change', decision: 'no-change', notice: null })
  await exactNotices(reopened, project.workspaceId, notices)

  // Swap the authorized path after admission. Its new target was never selected in the picker.
  const replaced = await requestCheck(reopened, model, 'hold the worker before replacing the authorized file')
  await link(unselected, temporary)
  await rename(temporary, register)
  const refused = await checkRegister(model, replaced, source.ref, 'A\nB\nC\n', null)
  model.answer(refused, 'settle the denied source read without a notification', privateAnswer)
  const ledger = await expectRuns(plan.id, [...checked, normal])
  expect(ledger.at(-1)).toMatchObject({ reasonCode: 'condition-unavailable', decision: 'unable', notice: null })
  await exactNotices(reopened, project.workspaceId, notices)
  const receipts = (await readAssistantConversation(reopened)).entries.filter(({ kind }) => kind === 'notice')
  expect(ledger.map(({ notice }) => notice)).toEqual([null, receipts[0].id, null, receipts[1].id, null, null])
  expect(ledger.map(({ target }) => target)).toEqual(Array.from({ length: 6 }, () => project.targetId))
  for (const notice of notices) await expect(timeline(reopened).getByText(notice, { exact: true })).toHaveCount(1)
  const publicText = (await readAssistantConversation(reopened)).entries.map(({ text }) => text).join('\n')
  expect(publicText).not.toContain(unrelatedMarker)
  expect(publicText).not.toContain(privateAnswer)
  expect(await readPlans(reopened, project.workspaceId)).toMatchObject([
    { id: plan.id, nextRun, initialCheckFinishedAt: initial.finishedAt }
  ])

  await openPlans(reopened)
  const paused = planCard(reopened, monitor)
  await paused.getByRole('button', { name: 'Pause', exact: true }).click()
  await expect(paused.getByText('Paused', { exact: true })).toBeVisible()
  await expect(paused.getByRole('button', { name: 'Run now', exact: true })).toHaveCount(0)
  await closePlans(reopened)
  expect(runs(plan.id).map(({ id }) => id)).toEqual(ledger.map(({ id }) => id))
  await exactNotices(reopened, project.workspaceId, notices)
  expect(model.unexpectedRequests()).toBe(0)
  await info.attach('schedule-check-results', {
    contentType: 'application/json',
    body: JSON.stringify({ progressAt, reportCompletedAt: firstCheckRun.finishedAt, notices, ledger }, null, 2)
  })
})

async function projectSettings(page: Page, name: string) {
  await assistantSurface(page).getByRole('button', { name: 'Project settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Project settings', exact: true })
  await settings
    .getByRole('button')
    .filter({ has: page.getByText(name, { exact: true }) })
    .click()
  return settings
}

type ScheduledPair = {
  id: string
  role: 'user' | 'assistant'
  status: 'success' | 'pending'
  contextId: string
  parentId: string | null
  replyId: string | null
}

function scheduledPair(planId: string, sessionId: string) {
  return profileRows<ScheduledPair>(
    `SELECT m.id, m.role, m.status, m.context_id AS contextId, m.parent_id AS parentId, m.reply_id AS replyId
       FROM agent_session_message m JOIN agent_session_context c ON c.id = m.context_id
      WHERE m.session_id = ? AND json_extract(c.projection_state, '$.managedSchedule.taskId') = ?
      ORDER BY m.role DESC, m.id`,
    sessionId,
    planId
  )
}

test('continues the original placed schedule after restarting with its project paused', async ({ desktop }) => {
  const {
    first: { page },
    model,
    restart,
    evidence
  } = desktop
  const profile = process.env.CS_DEV_PROFILE_ROOT
  if (!profile) throw new Error('The desktop fixture must own its profile')
  const { trigger, day } = nextWeeklyTrigger()
  const barrier = 'Remind me to check the startup marker.'
  const instruction = 'Prepare the project recovery check.'
  const notice = 'The recovered project check is complete.'
  const answer = 'Synthetic scheduled recovery finished.'

  await openPersonalAssistant(page)
  const reminderPrompt = `Every ${day} at 09:00 UTC. ${barrier}`
  await sendAssistantMessage(page, reminderPrompt)
  const reminder = await readTurn(model, 'receive the independent reminder', reminderPrompt)
  const reminderCreated = await callTool(model, reminder.turn, 'create the startup barrier', tools.cron, {
    action: 'add',
    input_id: reminder.request,
    owner: 'global',
    execution: 'remind',
    awareness: 'lookup',
    delivery: 'always',
    instruction: barrier,
    timezone: 'UTC',
    trigger
  })
  expect(toolJson(reminderCreated.request, reminderCreated.call, modelPlan).instruction).toBe(barrier)
  await acknowledgePlan(model, reminderCreated.request, reminder.request, 'The startup reminder is saved.')

  const project = await prepareProjectSession(page, model, await mkdtemp(join(profile, 'pa-recovery-')))
  const projectPrompt = `Every ${day} at 09:00 UTC, use my existing ${project.session} conversation. ${instruction}`
  await sendAssistantMessage(page, projectPrompt)
  const request = await readTurn(model, 'receive the project schedule', projectPrompt)
  const listed = await callTool(model, request.turn, 'resolve the existing execution session', paTools.list, {
    input_id: request.request
  })
  const targets = toolJson(listed.request, listed.call, sessionTargets).sessions
  const target = targets.find(({ name }) => name === project.session)
  if (!target) throw new Error('The project execution session is unavailable')
  const created = await callTool(model, listed.request, 'create the project schedule', tools.cron, {
    action: 'add',
    input_id: request.request,
    owner: 'project',
    execution: 'work',
    workspace_id: target.workspace_id,
    target: { kind: 'session', session_id: target.session_id },
    awareness: 'lookup',
    delivery: 'always',
    instruction,
    timezone: 'UTC',
    trigger
  })
  expect(toolJson(created.request, created.call, modelPlan).instruction).toBe(instruction)
  await acknowledgePlan(model, created.request, request.request, 'The recovery plan is saved.')
  const [plan] = await readPlans(page, project.workspaceId)
  expect(plan).toMatchObject({ instruction, state: 'active' })

  await runPlanNow(page, instruction)
  const worker = await scheduledWorker(model, 'start the original scheduled turn', instruction)
  const staged = await callTool(model, worker, 'stage a single notice before the crash', tools.delivery, {
    outcome: 'notify',
    message: notice
  })
  expect(toolText(staged.request, staged.call)).toBe('Decision recorded for this scheduled run.')
  const [run] = await expectRuns(plan.id, [{ kind: 'manual', status: 'running' }])
  expect(run).toMatchObject({
    target: project.targetId,
    finishedAt: null,
    notice: null,
    resultRef: null,
    deliveryCallId: staged.call
  })
  if (!run.inputMessageId || !run.assistantMessageId) throw new Error('The managed turn has no Product binding')
  const input = { sessionId: project.targetId, deliveryId: run.inputMessageId }
  const placed = await expectWorkerInput(input, 'placed')
  expect(placed.binding.replyId).toBe(run.assistantMessageId)
  const originalPair = scheduledPair(plan.id, project.targetId)
  expect(originalPair).toEqual([
    expect.objectContaining({
      id: run.inputMessageId,
      role: 'user',
      status: 'success',
      contextId: placed.binding.contextId,
      replyId: run.assistantMessageId
    }),
    expect.objectContaining({
      id: run.assistantMessageId,
      role: 'assistant',
      status: 'pending',
      contextId: placed.binding.contextId,
      parentId: run.inputMessageId
    })
  ])

  const settings = await projectSettings(page, project.name)
  await settings.getByRole('button', { name: 'Pause', exact: true }).click()
  await expect(settings.getByRole('button', { name: 'Resume', exact: true })).toBeVisible()
  expect((await readPlans(page, project.workspaceId))[0]).toMatchObject({ id: plan.id, state: 'paused' })
  expect(runs(plan.id)).toEqual([run])
  await exactNotices(page, project.workspaceId, [])
  evidence.placedSchedule = { run, placed }

  const reopened = await restart(staged.request)
  expect((await readPlans(reopened, project.workspaceId))[0]).toMatchObject({ id: plan.id, state: 'paused' })
  await runPlanNow(reopened, barrier)
  // This reminder uses the delivery queue only after startup recovery has settled.
  await expect(timeline(reopened).getByText(barrier, { exact: true })).toHaveCount(1)
  expect(model.unexpectedRequests()).toBe(0)
  expect(runs(plan.id)).toEqual([run])
  expect(await expectWorkerInput(input, 'placed')).toEqual(placed)
  expect(scheduledPair(plan.id, project.targetId)).toEqual(originalPair)
  await expect(timeline(reopened).getByText(notice, { exact: true })).toHaveCount(0)

  const reopenedSettings = await projectSettings(reopened, project.name)
  await reopenedSettings.getByRole('button', { name: 'Resume', exact: true }).click()
  await expect(reopenedSettings.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  await reopenedSettings.getByRole('button', { name: 'Close', exact: true }).click()
  const continued = await model.follow('resume the exact persisted notice tool result', staged.call)
  expect(toolText(continued, staged.call)).toBe('Decision recorded for this scheduled run.')
  model.answer(continued, 'settle the original scheduled turn once', answer)

  const [completed] = await expectRuns(plan.id, [{ kind: 'manual', status: 'completed' }])
  expect(completed).toMatchObject({
    id: run.id,
    target: project.targetId,
    inputMessageId: run.inputMessageId,
    assistantMessageId: run.assistantMessageId,
    finishedAt: expect.any(Number),
    resultRef: run.assistantMessageId
  })
  const done = await expectWorkerInput(input, 'done')
  expect(done.binding).toEqual(placed.binding)
  expect(done.submission).toMatchObject({
    id: placed.submission.id,
    entryId: placed.submission.entryId,
    requestId: placed.submission.requestId,
    placements: 1
  })
  expect(scheduledPair(plan.id, project.targetId)).toEqual([originalPair[0], { ...originalPair[1], status: 'success' }])
  const text = profileRows<{ text: string }>(
    `SELECT json_extract(payload, '$.text') AS text FROM agent_session_message_part
      WHERE message_id = ? AND type = 'text' ORDER BY seq`,
    run.assistantMessageId
  )
  expect(text.map((part) => part.text).join('')).toBe(answer)
  await expect(timeline(reopened).getByText(notice, { exact: true })).toHaveCount(1)
  expect(
    (await readAssistantConversation(reopened)).entries
      .filter(({ kind, workspaceId }) => kind === 'notice' && workspaceId === project.workspaceId)
      .map(({ id, text }) => ({ id, text }))
  ).toEqual([{ id: runs(plan.id)[0].notice, text: notice }])
  expect(model.unexpectedRequests()).toBe(0)
  evidence.recoveredSchedule = { run: runs(plan.id)[0], done }
})

type ScheduledChild = {
  item: number
  title: string
  agentRole: string
  purpose: string
  workspaceType: string
  sessionId: string
  deliveryId: string
  status: string
  fileCount: number
}

function scheduledChildren(sourceId: string) {
  return profileRows<ScheduledChild>(
    `SELECT w.item, w.title, w.session_id AS sessionId, w.delivery_id AS deliveryId,
            json_extract(a.configuration, '$.builtin_role') AS agentRole, s.purpose,
            ws.type AS workspaceType, m.delivery_status AS status,
            (SELECT count(*) FROM agent_session_message_part WHERE message_id = m.id AND type = 'file') AS fileCount
       FROM assistant_work w
       JOIN agent_session s ON s.id = w.session_id
       JOIN agent a ON a.id = s.agent_id
       JOIN agent_workspace ws ON ws.id = s.workspace_id
       JOIN agent_session_message m ON m.id = w.delivery_id
      WHERE w.source_id = ? ORDER BY w.item`,
    sourceId
  )
}

test('collects two scheduled assignments before publishing one Personal Assistant notice', async ({ desktop }) => {
  const {
    first: { page },
    model,
    evidence
  } = desktop
  const assignments = [
    {
      item: 1,
      title: 'English report',
      message: 'Write an English report confirming that the sample register contains four entries.',
      workerMessage: 'Verify that the example register has four entries and report your findings in English.',
      result: 'The English report confirms four sample entries.'
    },
    {
      item: 2,
      title: 'Budget check',
      message: 'Calculate the sample budget from 20 dollars plus 30 dollars.',
      workerMessage: 'Add 20 and 30 dollars and return the combined sample budget.',
      result: 'The sample budget totals 50 dollars.'
    }
  ]
  const [report, budget] = assignments
  const instruction = assignments.map(({ title, message }) => `${title}. ${message}`).join(' ')
  const notice = assignments.map(({ result }) => result).join(' ')
  const interim = 'I have accepted the two assignments and am waiting for their results.'
  const reviewMarker = 'Review the returned assignments now.'
  const foreground = 'I can respond while the scheduled work continues.'
  const { trigger, day, nextRun } = nextWeeklyTrigger()
  await openPersonalAssistant(page)
  const binding = await assistantBinding(page)
  const prompt = `Every ${day} at 09:00 UTC, delegate these two independent tasks and report after both finish.\n${instruction}`
  await sendAssistantMessage(page, prompt)
  const { turn, request } = await readTurn(model, 'receive the scheduled coordination request', prompt)
  const created = await callTool(model, turn, 'save one global coordination plan', tools.cron, {
    action: 'add',
    input_id: request,
    owner: 'global',
    execution: 'coordinate',
    awareness: 'lookup',
    delivery: 'always',
    instruction,
    timezone: 'UTC',
    trigger
  })
  expect(toolJson(created.request, created.call, modelPlan).instruction).toBe(instruction)
  await acknowledgePlan(model, created.request, request, 'The coordination plan is saved.')
  const [plan] = await readPlans(page)
  expect(plan).toMatchObject({ instruction, state: 'active', nextRun })
  expect(runs(plan.id)).toEqual([])

  await runPlanNow(page, instruction)
  const coordinator = await scheduledWorker(model, 'open the private scheduled coordinator turn', instruction)
  const [initial] = await expectRuns(plan.id, [{ kind: 'manual', status: 'running' }])
  expect(initial).toMatchObject({ target: binding.mainSessionId, finishedAt: null, notice: null })
  const { inputMessageId: initialInputId, assistantMessageId: initialReplyId } = initial
  if (!initialInputId || !initialReplyId)
    throw new Error('The scheduled coordinator is missing its original input or reply')
  const input = { sessionId: binding.mainSessionId, deliveryId: initialInputId }
  const original = await expectWorkerInput(input, 'placed')
  expect(original.binding.replyId).toBe(initialReplyId)

  let current = coordinator
  const work = new Set<string>()
  for (const { item, title, workerMessage } of assignments) {
    const dispatched = await callTool(
      model,
      current,
      `dispatch ${title} without an explicit target`,
      paTools.dispatch,
      {
        title,
        message: workerMessage
      }
    )
    const accepted = toolJson(dispatched.request, dispatched.call, acceptedShape)
    expect(accepted.item).toBe(item)
    work.add(accepted.work_id)
    current = dispatched.request
  }
  expect(work.size).toBe(2)
  model.answer(current, 'finish dispatching without publishing an interim answer', interim)
  const [heldReport, heldBudget] = await Promise.all([
    workerRequest(model, report.workerMessage),
    workerRequest(model, budget.workerMessage)
  ])
  expect(inspectRequest(heldReport).currentUserText).toContain(report.workerMessage)
  expect(inspectRequest(heldBudget).currentUserText).toContain(budget.workerMessage)
  expect(inspectRequest(heldReport).currentUserText).not.toContain(budget.workerMessage)
  expect(inspectRequest(heldBudget).currentUserText).not.toContain(report.workerMessage)
  expect(inspectRequest(heldReport).currentUserText).not.toContain(budget.message)
  expect(inspectRequest(heldBudget).currentUserText).not.toContain(report.message)

  const children = scheduledChildren(initialInputId)
  expect(children).toEqual(
    assignments.map(({ item, title }) =>
      expect.objectContaining({
        item,
        title,
        agentRole: 'assistant',
        purpose: 'worker',
        workspaceType: 'system',
        status: 'delivering',
        fileCount: 0
      })
    )
  )
  expect(new Set(children.map(({ sessionId }) => sessionId)).size).toBe(2)
  await expectWorkerInput(input, 'done')
  await exactNotices(page, undefined, [])
  expect((await readAssistantConversation(page)).work).toEqual([])

  model.answer(heldBudget, 'complete item two while item one remains pending', budget.result)
  await expect
    .poll(() => scheduledChildren(initialInputId).map(({ status }) => status))
    .toEqual(['delivering', 'consumed'])
  await answerStatus(page, model, 'Can you respond while the scheduled plan is running?', foreground)
  expect(scheduledChildren(initialInputId).map(({ status }) => status)).toEqual(['delivering', 'consumed'])
  expect(runs(plan.id)).toEqual([
    expect.objectContaining({
      id: initial.id,
      status: 'running',
      inputMessageId: initialInputId,
      finishedAt: null,
      notice: null
    })
  ])
  await exactNotices(page, undefined, [])
  const beforeReview = await readAssistantConversation(page)
  expect(beforeReview.work).toEqual([])
  expect(beforeReview.entries.map(({ text }) => text).join('\n')).not.toContain(interim)
  expect(model.unexpectedRequests()).toBe(0)

  model.answer(heldReport, 'complete the remaining item', report.result)
  const review = await model.user('receive the single private review after both results', reviewMarker)
  const reviewText = inspectRequest(review).currentUserText
  const json = reviewText.match(/\{"results":\[[^\r\n]*\]\}/)?.[0]
  if (!json) throw new Error('The review lacks structured assignment results')
  const results = z
    .object({ results: z.array(z.object({ item: z.number(), status: z.literal('success'), text: z.string() })) })
    .parse(JSON.parse(json)).results
  expect(results).toEqual(assignments.map(({ item, result }) => ({ item, status: 'success', text: result })))
  expect(scheduledChildren(initialInputId).map(({ status }) => status)).toEqual(['consumed', 'consumed'])
  const [reviewRun] = await expectRuns(plan.id, [{ kind: 'manual', status: 'running' }])
  expect(reviewRun).toMatchObject({ id: initial.id, target: binding.mainSessionId, notice: null })
  if (!reviewRun.inputMessageId || !reviewRun.assistantMessageId)
    throw new Error('The private review is missing its own input or reply')
  expect(reviewRun.inputMessageId).not.toBe(initialInputId)
  expect(reviewRun.assistantMessageId).not.toBe(initialReplyId)
  const reviewInput = await expectWorkerInput(
    { sessionId: binding.mainSessionId, deliveryId: reviewRun.inputMessageId },
    'placed'
  )
  expect(reviewInput.binding).toEqual({ ...original.binding, replyId: reviewRun.assistantMessageId })

  const staged = await callTool(model, review, 'stage the collected result once', tools.delivery, {
    outcome: 'notify',
    message: results.map(({ text }) => text).join(' ')
  })
  expect(toolText(staged.request, staged.call)).toBe('Decision recorded for this scheduled run.')
  await exactNotices(page, undefined, [])
  model.answer(staged.request, 'settle the review and publish the notice', privateAnswer)

  const [settled] = await expectRuns(plan.id, [{ kind: 'manual', status: 'completed' }])
  expect(settled).toMatchObject({ id: initial.id, resultRef: reviewRun.assistantMessageId })
  await exactNotices(page, undefined, [notice])
  const publicView = await readAssistantConversation(page)
  expect(publicView.work).toEqual([])
  expect(publicView.entries.filter(({ kind }) => kind === 'notice').map(({ id }) => id)).toEqual([
    runs(plan.id)[0].notice
  ])
  expect(publicView.entries.map(({ text }) => text).join('\n')).not.toContain(interim)
  await expect(timeline(page).getByText(notice, { exact: true })).toHaveCount(1)
  expect(model.unexpectedRequests()).toBe(0)
  evidence.scheduledCoordination = {
    opening: { run: initial, input: original },
    review: { run: reviewRun, input: reviewInput },
    children: scheduledChildren(initialInputId),
    noticeId: runs(plan.id)[0].notice
  }
})
