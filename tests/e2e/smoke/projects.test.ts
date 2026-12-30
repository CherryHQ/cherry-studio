import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { ElectronApplication, Locator, Page } from '@playwright/test'
import * as z from 'zod'

import type { ProjectScope, UpdateProject } from '../../../src/shared/data/api/schemas/personalAssistant'
import { selectConversationListOption, selectSidebarApp } from '../regression/helpers/navigation'
import { expect } from './fixtures/electron.fixture'
import {
  assertOriginalBranch,
  answerStatus,
  assistantBinding,
  card,
  conversation,
  expectDelegationSettled,
  expectWorkerInput,
  finishDelegation,
  openAssistant,
  openSecond,
  privateText,
  profileRows,
  publish,
  receiptRows,
  revisions,
  send,
  surface,
  test,
  title
} from './fixtures/personalAssistantDesktop'
import {
  callTool,
  inspectRequest,
  modelAssignmentId,
  modelInputId,
  modelWorkDelivery,
  paTools,
  type PersonalAssistantModel,
  publicationShape,
  receiptResult,
  toolJson,
  workerRequest,
  workListShape,
  writeResult
} from './fixtures/personalAssistantModel'
import {
  projectTools,
  reportedShape,
  createProject,
  discoverProject,
  delegateProject,
  publishCompletion,
  planCard,
  openPlans,
  closePlans
} from './fixtures/personalAssistantProjects'
import { uiLocator } from './utils/uiLocator'

const input = (view: Locator) => view.getByRole('textbox', { name: 'Ask a question or give me a task', exact: true })
const timeline = (view: Locator) => view.getByRole('log')
const unavailableWork = 'This task is no longer available.'
const planReply = 'I saved the project reminder.'

function ownedProfile() {
  const profile = process.env.CS_DEV_PROFILE_ROOT
  if (!profile) throw new Error('The project smoke test requires its isolated profile')
  return profile
}

async function scopes(page: Page) {
  const response = await page.evaluate(() =>
    window.api.dataApi.request({ id: 'smoke-project-scopes', method: 'GET', path: '/pa/scopes' })
  )
  expect(response.status).toBe(200)
  return response.data as ProjectScope[]
}

function projectSessions(workspaceId: string) {
  return profileRows<{ id: string }>(
    "SELECT id FROM agent_session WHERE workspace_id = ? AND purpose = 'coordinator' ORDER BY id",
    workspaceId
  ).map(({ id }) => id)
}

function savedBinding(workspaceId: string) {
  const [binding] = profileRows<{ agentId: string | null; mainSessionId: string | null }>(
    'SELECT agent_id AS agentId, main_session_id AS mainSessionId FROM assistant_project WHERE workspace_id = ?',
    workspaceId
  )
  return binding
}

function breakFixtureBinding(workspaceId: string, sessionId: string) {
  // The stale binding points at a soft-deleted coordinator in this smoke test's own profile.
  const db = new DatabaseSync(join(ownedProfile(), 'userData', 'Data', 'cherrystudio.sqlite'), { timeout: 1_000 })
  try {
    const changed = db
      .prepare(
        `UPDATE agent_session SET deleted_at = ?
       WHERE id = ? AND workspace_id = ? AND purpose = 'coordinator' AND deleted_at IS NULL
         AND EXISTS (
           SELECT 1 FROM assistant_project WHERE workspace_id = ? AND main_session_id = agent_session.id
         )`
      )
      .run(Date.now(), sessionId, workspaceId, workspaceId)
    expect(changed.changes).toBe(1)
  } finally {
    db.close()
  }
}

async function deliverDeepLink(app: ElectronApplication, route: string) {
  // Exercise the owned Main protocol handler without launching the machine's registered app.
  const dispatched = await app.evaluate(
    ({ app }, url) => app.emit('open-url', { preventDefault() {} }, url),
    `cherrystudio://navigate${route}`
  )
  expect(dispatched).toBe(true)
}

async function projectFixtureFile(page: Page, project: Pick<ProjectScope, 'workspaceId'>) {
  const result = await page.evaluate(
    (workspaceId) =>
      window.api.dataApi.request({
        id: 'smoke-owned-workspace',
        method: 'GET',
        path: `/agent-workspaces/${workspaceId}`
      }),
    project.workspaceId
  )
  expect(result.status).toBe(200)
  const root = await realpath(ownedProfile())
  const directory = await realpath(z.object({ path: z.string() }).parse(result.data).path)
  const pathFromRoot = relative(root, directory)
  if (!pathFromRoot || isAbsolute(pathFromRoot) || pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`))
    throw new Error('The fixture project escaped the isolated workspace root')
  const file = join(directory, 'archive-retained.txt')
  await writeFile(file, 'Owned fixture file survives archiving.\n')
  return file
}

async function createOrdinarySession(page: Page, workspaceId: string) {
  const agents = await page.evaluate(() =>
    window.api.dataApi.request({
      id: 'ordinary-agent',
      method: 'GET',
      path: '/agents',
      params: { builtinRole: 'assistant' }
    })
  )
  const [agent] = z.object({ items: z.array(z.object({ id: z.string() })).min(1) }).parse(agents.data).items
  const result = await page.evaluate(
    ({ agentId, workspaceId }) =>
      window.api.dataApi.request({
        id: 'ordinary-session',
        method: 'POST',
        path: '/agent-sessions',
        body: { agentId, name: 'Unrelated notes', workspace: { type: 'user', workspaceId } }
      }),
    { agentId: agent.id, workspaceId }
  )
  expect(result.status).toBe(201)
  return z.object({ id: z.string(), workspaceId: z.literal(workspaceId) }).parse(result.data).id
}

async function projectPlans(page: Page, workspaceId: string) {
  const result = await page.evaluate(
    (workspaceId) =>
      window.api.dataApi.request({
        id: 'project-plans',
        method: 'GET',
        path: '/pa/schedules',
        params: { workspaceId }
      }),
    workspaceId
  )
  expect(result.status).toBe(200)
  return z
    .array(
      z.object({ id: z.string(), instruction: z.string(), state: z.string(), trigger: z.object({ at: z.number() }) })
    )
    .parse(result.data)
}

async function createProjectReminder(
  page: Page,
  model: PersonalAssistantModel,
  project: Pick<ProjectScope, 'name'>,
  instruction: string,
  awareness: 'lookup' | 'next_turn' | 'wake' = 'lookup'
) {
  const prompt = `Create a reminder for tomorrow in ${project.name}. ${instruction}`
  await send(page, prompt)
  const turn = await model.user('receive a future project reminder request', prompt)
  const { request, input_id, workspace_id } = await discoverProject(model, turn, project.name)
  const plan = await callTool(model, request, 'save a scoped plan alongside the work', paTools.cron, {
    action: 'add',
    input_id,
    workspace_id,
    owner: 'project',
    execution: 'remind',
    instruction,
    awareness,
    delivery: 'always',
    timezone: 'UTC',
    trigger: { kind: 'once', at: Date.now() + 24 * 60 * 60 * 1000 }
  })
  expect(toolJson(plan.request, plan.call, z.object({ instruction: z.string() })).instruction).toBe(instruction)
  const result = await callTool(model, plan.request, 'confirm that the project reminder was saved', paTools.publish, {
    input_id,
    message: planReply
  })
  toolJson(result.request, result.call, publicationShape)
  model.answer(result.request, 'complete the reminder request', privateText)
  await expect(timeline(surface(page)).getByText(planReply, { exact: true })).toBeVisible()
}

async function ordinarySessions(page: Page, ids: string[]) {
  const response = await page.evaluate(
    (ids) =>
      window.api.dataApi.request({
        id: 'smoke-ordinary-session-visibility',
        method: 'GET',
        path: '/agent-sessions',
        params: { ids }
      }),
    ids
  )
  expect(response.status).toBe(200)
  return z.object({ items: z.array(z.object({ id: z.string() })) }).parse(response.data).items
}

async function updateProject(page: Page, workspaceId: string, body: UpdateProject) {
  return page.evaluate(
    ({ workspaceId, body }) =>
      window.api.dataApi.request({
        id: 'smoke-project-change',
        method: 'PUT',
        path: `/pa/projects/${workspaceId}`,
        body
      }),
    { workspaceId, body }
  )
}

async function ensureProject(page: Page, workspaceId: string) {
  return page.evaluate(
    (workspaceId) =>
      window.api.dataApi.request({
        id: 'smoke-project-ensure',
        method: 'POST',
        path: '/pa/scopes/ensure',
        body: { workspaceId }
      }),
    workspaceId
  )
}

test.use({ trace: 'off' })
test.describe.configure({ retries: 0, timeout: 240_000 })

test('keeps one project coordinator across windows, archive and restart', async ({ desktop }) => {
  const { first, model, restart, evidence } = desktop
  const page = first.page
  const other = await openSecond(first)
  const global = await assistantBinding(page)
  expect(await assistantBinding(other)).toEqual(global)
  const north = await createProject(page, 'North continuity')
  const south = await createProject(page, 'South continuity')
  const retainedFile = await projectFixtureFile(page, north)
  const ordinary = await createOrdinarySession(page, north.workspaceId)
  expect(projectSessions(north.workspaceId)).toEqual([])
  expect(projectSessions(south.workspaceId)).toEqual([])
  const results = await Promise.all([ensureProject(page, north.workspaceId), ensureProject(other, north.workspaceId)])
  const northBinding = savedBinding(north.workspaceId)
  if (!northBinding.mainSessionId || !northBinding.agentId) throw new Error('North did not receive a fixed binding')
  for (const result of results) expect(result).toMatchObject({ status: 201, data: northBinding })
  expect(projectSessions(north.workspaceId)).toEqual([northBinding.mainSessionId])
  expect(await ensureProject(other, south.workspaceId)).toMatchObject({ status: 201 })
  const southBinding = savedBinding(south.workspaceId)
  expect(southBinding.mainSessionId).not.toBeNull()
  expect(new Set([northBinding.mainSessionId, southBinding.mainSessionId, global.mainSessionId]).size).toBe(3)

  const reminder = 'Review the North timeline.'
  await createProjectReminder(other, model, north, reminder)
  await expect(timeline(surface(page)).getByText(planReply, { exact: true })).toHaveCount(1)
  const [plan] = await projectPlans(page, north.workspaceId)
  expect(plan).toMatchObject({ instruction: reminder, state: 'active' })
  expect(await projectPlans(page, south.workspaceId)).toEqual([])
  await openPlans(other)
  const reminderCard = planCard(other, reminder)
  await expect(reminderCard.getByText(north.name, { exact: true })).toBeVisible()
  expect(await updateProject(page, north.workspaceId, { expectedRevision: 1, state: 'archived' })).toMatchObject({
    status: 200,
    data: { revision: 2, state: 'archived', binding: 'bound' }
  })
  await expect(reminderCard.getByText('Paused', { exact: true })).toBeVisible()
  expect(await ensureProject(other, north.workspaceId)).toMatchObject({ status: 201, data: northBinding })
  expect(savedBinding(north.workspaceId)).toEqual(northBinding)
  expect(await projectPlans(page, north.workspaceId)).toEqual([{ ...plan, state: 'paused' }])
  expect(await ordinarySessions(page, [ordinary, northBinding.mainSessionId])).toEqual([{ id: ordinary }])
  expect(await readFile(retainedFile, 'utf8')).toBe('Owned fixture file survives archiving.\n')

  expect(await updateProject(page, north.workspaceId, { expectedRevision: 2, state: 'active' })).toMatchObject({
    status: 200,
    data: { revision: 3, state: 'active', binding: 'bound' }
  })
  await expect(reminderCard.getByRole('button', { name: 'Run now', exact: true })).toBeEnabled()
  await other.close()
  const reopened = await restart()
  await expect(timeline(surface(reopened)).getByText(planReply, { exact: true })).toHaveCount(1)
  expect(await assistantBinding(reopened)).toEqual(global)
  expect(await ensureProject(reopened, north.workspaceId)).toMatchObject({ status: 201, data: northBinding })
  expect(projectSessions(north.workspaceId)).toEqual([northBinding.mainSessionId])
  expect(savedBinding(south.workspaceId)).toEqual(southBinding)
  expect(await projectPlans(reopened, north.workspaceId)).toEqual([plan])
  expect(await ordinarySessions(reopened, [ordinary, northBinding.mainSessionId])).toEqual([{ id: ordinary }])

  breakFixtureBinding(north.workspaceId, northBinding.mainSessionId)
  expect(await ensureProject(reopened, north.workspaceId)).toMatchObject({ status: 409, error: { code: 'CONFLICT' } })
  expect((await scopes(reopened)).find(({ workspaceId }) => workspaceId === north.workspaceId)?.binding).toBe(
    'needs_repair'
  )
  expect(projectSessions(north.workspaceId)).toEqual([northBinding.mainSessionId])
  expect(savedBinding(north.workspaceId)).toEqual(northBinding)
  expect(await ensureProject(reopened, south.workspaceId)).toMatchObject({ status: 201, data: southBinding })
  expect(model.unexpectedRequests()).toBe(0)
  evidence.fixedProjectBindings = { northBinding, southBinding, global }
})

test('a Work project rename invalidates stale PA edits without replacing the workspace', async ({ desktop }) => {
  const { app, page } = desktop.first
  const name = 'Weekly meetings'
  const folder = join(ownedProfile(), name)
  await mkdir(folder)
  await page.evaluate(() => window.api.preference.set('menu.presentation_mode', 'cherry'))
  await selectSidebarApp(page, 'Work')
  const view = uiLocator(page, 'agent.view').filter({ visible: true }).first()
  await selectConversationListOption(view, 'Group by', 'Project')
  await view.getByRole('button', { name: 'Project', exact: true }).hover()
  await view.getByRole('button', { name: 'Create project', exact: true }).click()
  const create = page.getByRole('dialog', { name: 'Create project', exact: true })
  const original = await app.evaluateHandle(({ dialog }) => dialog.showOpenDialog)
  try {
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, folder)
    await create.getByRole('button', { name: 'Select Folder', exact: true }).click()
    await expect(create.getByRole('textbox', { name: 'Project name', exact: true })).toHaveValue(name)
  } finally {
    await app.evaluate(({ dialog }, handler) => {
      dialog.showOpenDialog = handler
    }, original)
    await original.dispose()
  }
  await create.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(create).toBeHidden()
  await expect(view.getByRole('listbox').getByRole('button', { name, exact: true })).toBeVisible()
  const current = await page.evaluate(() =>
    window.api.dataApi.request({ id: 'workspace-control', method: 'GET', path: '/agent-workspaces' })
  )
  expect(current.status).toBe(200)
  const workspace = z
    .array(z.object({ id: z.string(), name: z.string(), type: z.string() }))
    .parse(current.data)
    .find((row) => row.type === 'user' && row.name === name)
  if (!workspace) throw new Error('The project created in Work has no user workspace')
  const workspaceId = workspace.id
  const ordinaryId = await createOrdinarySession(page, workspaceId)
  expect(await scopes(page)).toEqual([])
  const other = await openSecond(desktop.first)

  await selectSidebarApp(page, 'Work')
  const settings = page.getByRole('dialog', { name: 'Project settings', exact: true })
  const instructions = settings.getByRole('textbox', { name: 'Project instructions', exact: true })
  const openSettings = async (projectName: string) => {
    await view.getByRole('listbox').getByRole('button', { name: projectName, exact: true }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Project settings', exact: true }).click()
    await expect(instructions).toBeEditable()
  }
  const save = async () => {
    await settings.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(settings).toBeHidden()
  }
  await openSettings(name)
  await instructions.fill('Discard this draft')
  await settings.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(settings).toBeHidden()
  expect(await scopes(other)).toEqual([])
  await openSettings(name)
  await expect(instructions).toHaveValue('')
  const rule = 'Report meeting decisions first.'
  await instructions.fill(rule)
  await save()
  expect(await scopes(other)).toMatchObject([
    { workspaceId, name, revision: 1, instructions: rule, binding: 'unbound', managed: false }
  ])
  expect(projectSessions(workspaceId)).toEqual([])
  await openSettings(name)
  await expect(instructions).toHaveValue(rule)
  const field = settings.getByRole('textbox', { name: 'Project name', exact: true })
  const renamed = 'Editorial meetings'
  await field.fill(renamed)
  await field.press('Enter')
  await expect(settings).toBeHidden()

  const draft = 'Second window name'
  expect(await updateProject(other, workspaceId, { expectedRevision: 1, name: draft })).toMatchObject({
    status: 409,
    error: { code: 'CONFLICT' }
  })
  expect(await scopes(other)).toMatchObject([{ workspaceId, revision: 2, name: renamed }])
  expect(await updateProject(other, workspaceId, { expectedRevision: 2, name: draft })).toMatchObject({
    status: 200,
    data: { revision: 3, name: draft }
  })
  await expect(view.getByRole('listbox').getByRole('button', { name: draft, exact: true })).toBeVisible()
  await openSettings(draft)
  await settings.getByRole('button', { name: 'Pause', exact: true }).click()
  await save()
  expect(await scopes(other)).toMatchObject([{ revision: 4, state: 'paused' }])
  expect(await ensureProject(other, workspaceId)).toMatchObject({ status: 423, error: { code: 'RESOURCE_LOCKED' } })
  await openSettings(draft)
  await settings.getByRole('button', { name: 'Resume', exact: true }).click()
  await save()
  expect(await scopes(page)).toMatchObject([{ revision: 5, name: draft, state: 'active' }])
  expect(projectSessions(workspaceId)).toEqual([])
  expect(await ordinarySessions(page, [ordinaryId])).toEqual([{ id: ordinaryId }])
  const reminder = 'Review the weekly decisions.'
  await createProjectReminder(other, desktop.model, { name: draft }, reminder)
  const [plan] = await projectPlans(page, workspaceId)
  expect(plan).toMatchObject({ instruction: reminder, state: 'active' })
  expect(projectSessions(workspaceId)).toHaveLength(1)
  const projectButton = view.getByRole('listbox').getByRole('button', { name: draft, exact: true })
  await projectButton.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Delete project', exact: true }).click()
  const deletion = page.getByRole('dialog', { name: 'Delete project', exact: true })
  await expect(deletion.getByText('Affected work items (0) · Plans to delete (1)', { exact: true })).toBeVisible()
  await deletion.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(deletion).toBeHidden()
  await expect(projectButton).toHaveCount(0)
  expect(await scopes(other)).toEqual([])
  expect(projectSessions(workspaceId)).toEqual([])
  expect(await ordinarySessions(page, [ordinaryId])).toEqual([])
  expect(await realpath(folder)).toBeTruthy()
  await other.close()
  const reopened = await desktop.restart()
  expect(await scopes(reopened)).toEqual([])
  await openPlans(reopened)
  await expect(planCard(reopened, reminder)).toHaveCount(0)
  expect(desktop.model.unexpectedRequests()).toBe(0)
})

async function registerWorkspace(page: Page, name: string) {
  const path = join(ownedProfile(), name)
  await mkdir(path)
  const registered = await page.evaluate((input) => window.api.ipcApi.request('ai.agent.workspace.register', input), {
    path,
    name
  })
  const { data } = z
    .object({ ok: z.literal(true), data: z.object({ id: z.string(), name: z.literal(name) }) })
    .parse(registered)
  return { name, workspaceId: data.id }
}

async function removeWorkspace(page: Page, workspaceId: string) {
  const result = await page.evaluate(
    (id) => window.api.ipcApi.request('ai.agent.workspace.delete', { workspaceId: id }),
    workspaceId
  )
  expect(result).toMatchObject({ ok: true })
}

test('keeps the delivered file after deleting a direct worker workspace and restarting', async ({ desktop }) => {
  const {
    first: { page },
    model
  } = desktop
  await openAssistant(page)
  const workspace = await registerWorkspace(page, 'Direct release')
  const prompt = 'Prepare a report in Direct release.'
  await send(page, prompt)
  const turn = await model.user('read the request', prompt)
  const { request, input_id, workspace_id } = await discoverProject(model, turn, workspace.name)
  expect(workspace_id).toBe(workspace.workspaceId)
  const assignment = model.call(request, 'assign without a project coordinator', paTools.dispatch, {
    input_id,
    workspace_id,
    title,
    message: prompt
  })
  const worker = await workerRequest(model, prompt)
  const accepted = await finishDelegation(model, assignment)
  const report = { name: 'delivered.md', visible: 'The draft is ready.' }
  await writeResult(model, worker, report)
  const answer = await publish(page, model, await receiptResult(model, report.name, 'The report is attached.'))
  const delivered = async (win: Page) => (await conversation(win)).entries.find((row) => row.id === answer)?.attachments
  const files = await delivered(page)
  expect(files).toMatchObject([{ name: report.name }])
  expect(await scopes(page)).toEqual([])
  await removeWorkspace(page, workspace_id)
  expect(await delivered(page)).toEqual(files)
  const reopened = await desktop.restart()
  expect(await delivered(reopened)).toEqual(files)
  expect((await conversation(reopened)).work).toMatchObject([
    { workRef: accepted.work_id, status: 'completed', blocker: 'unavailable' }
  ])
  await expect(card(reopened, accepted.work_id).getByRole('button', { name: 'Continue Editing' })).toHaveCount(0)
  await surface(reopened).getByRole('button', { name: report.name, exact: true }).click()
  await expect(
    uiLocator(reopened, 'file-preview.view').filter({ visible: true }).getByText(report.visible, { exact: true })
  ).toBeVisible()
})

test('deleting a workspace cancels its first active project assignment and leaves global PA usable', async ({
  desktop
}) => {
  const {
    first: { page },
    model
  } = desktop
  await openAssistant(page)
  const workspace = await registerWorkspace(page, 'Editorial tasks')
  expect(await scopes(page)).toEqual([])
  const { worker, work } = await delegateProject(
    page,
    model,
    workspace,
    'Coordinate the Editorial tasks project.',
    'coordinator'
  )
  expect(await scopes(page)).toMatchObject([{ workspaceId: workspace.workspaceId, binding: 'bound' }])
  await removeWorkspace(page, workspace.workspaceId)
  await worker.closed
  expect(await scopes(page)).toEqual([])
  expect((await conversation(page)).work).toMatchObject([
    { workRef: work.workRef, status: 'cancelled', blocker: 'unavailable' }
  ])
  expect(projectSessions(workspace.workspaceId)).toEqual([])
  const reopened = await desktop.restart()
  await answerStatus(reopened, model, 'Are you available?', 'Yes.')
  expect(model.unexpectedRequests()).toBe(0)
})

test('recovers queued project requests in order after a PA crash', async ({ desktop }) => {
  const { first, model } = desktop
  const { page } = first
  await openAssistant(page)
  const { mainSessionId: sessionId } = await assistantBinding(page)
  const project = await createProject(page, 'Recovery')
  const steps = [
    { prompt: 'Review the release notes.', answer: 'Release notes reviewed.' },
    { prompt: 'Separately check the Recovery project status.', answer: 'Recovery is active.' }
  ]
  const inputs = async (view: Page) => (await conversation(view)).entries.filter((entry) => entry.kind === 'input')
  await send(page, steps[0].prompt)
  const held = await model.user('hold the first PA turn open', steps[0].prompt)
  await send(page, steps[1].prompt, [], 'next')
  const before = await inputs(page)
  expect(before.map((row) => row.text)).toEqual(steps.map((step) => step.prompt))
  expect(
    profileRows(
      'SELECT reply_id AS reply FROM agent_session_message WHERE session_id = ? AND id = ?',
      sessionId,
      before[1].id
    )
  ).toEqual([{ reply: null }])

  const reopened = await desktop.restart(held)
  for (const [index, { prompt, answer }] of steps.entries()) {
    const current = await model.user('resume the ordered PA input', prompt)
    const inspected = inspectRequest(current)
    if (index === 0) expect(inspected.containsText(steps[1].prompt)).toBe(false)
    const request = index === 0 ? current : (await discoverProject(model, current, project.name)).request
    const sent = await callTool(model, request, 'answer the recovered PA input', paTools.publish, {
      input_id: modelInputId(inspected.currentUserText),
      message: answer
    })
    expect(toolJson(sent.request, sent.call, publicationShape).pa.sourceId).toBe(before[index].id)
    model.answer(sent.request, 'settle the recovered turn', privateText)
  }
  const turns = new Set<string>()
  for (const { id } of before) {
    const { binding } = await expectWorkerInput({ sessionId, deliveryId: id }, 'done')
    turns.add(binding.replyId)
  }
  expect(turns.size).toBe(steps.length)
  expect((await inputs(reopened)).map((row) => row.id)).toEqual(before.map((row) => row.id))
  expect((await assistantBinding(reopened)).mainSessionId).toBe(sessionId)
  const history = await conversation(reopened)
  expect(history.entries.filter((entry) => entry.kind === 'answer').map((entry) => entry.text)).toEqual(
    steps.map((step) => step.answer)
  )
  for (const { answer } of steps)
    await expect(timeline(surface(reopened)).getByText(answer, { exact: true })).toHaveCount(1)
  expect(model.unexpectedRequests()).toBe(0)
})

const workView = z.object({
  workRef: z.string(),
  title: z.string(),
  revision: z.number(),
  continuation: z.looseObject({ coordinatorWorkspaceId: z.string().optional() }).optional(),
  artifacts: z.array(z.object({ name: z.string() }))
})

async function projectWork(page: Page, workspaceId: string) {
  const result = await page.evaluate(
    (workspaceId) =>
      window.api.dataApi.request({
        id: 'smoke-project-work',
        method: 'GET',
        path: '/pa/works',
        params: { workspaceId }
      }),
    workspaceId
  )
  expect(result.status).toBe(200)
  return z.array(workView).parse(result.data)
}

async function previewDuringRevision(page: Page, workRef: string) {
  const view = surface(page)
  const draft = 'Keep these edits with the selected report.'
  const reference = view.getByRole('button', { name: 'Remove work reference', exact: true })
  await expect(reference).toBeVisible()
  await input(view).fill(draft)
  await card(page, workRef).getByRole('button', { name: title }).click()
  const preview = page.getByRole('complementary', { name: title, exact: true })
  await preview.getByRole('button', { name: 'Close sidebar', exact: true }).click()
  await expect(reference).toBeVisible()
  await expect(input(view)).toHaveText(draft)
}

test('cancels running project work from the global assistant', async ({ desktop }) => {
  const {
    first: { page },
    model
  } = desktop
  await openAssistant(page)
  const project = await createProject(page, 'Editorial')
  const view = surface(page)
  const { worker, work: assigned } = await delegateProject(
    page,
    model,
    project,
    'Prepare the weekly report for Editorial.',
    'worker'
  )
  const active = card(page, assigned.workRef)
  await expect(active.getByText('In progress', { exact: true })).toBeVisible()
  const prompt = 'Cancel this weekly report.'
  await send(page, prompt)
  const turn = await model.user('receive a cancellation while the worker is still running', prompt)
  const input_id = modelInputId(inspectRequest(turn).currentUserText)
  const listed = await callTool(model, turn, 'identify the active delivery', paTools.list, { input_id })
  const { work } = toolJson(listed.request, listed.call, workListShape)
  expect(work).toHaveLength(1)
  const { delivery_id } = work[0]
  expect(work[0].work_id).toBe(assigned.workRef)
  const cancel = paTools.cancel
  expect(listed.request.body.tools).toEqual(
    expect.arrayContaining([expect.objectContaining({ function: expect.objectContaining({ name: cancel }) })])
  )
  const result = await callTool(model, listed.request, 'cancel the original project work', cancel, {
    input_id,
    delivery_id
  })
  expect(
    toolJson(result.request, result.call, z.object({ requested: z.literal(true), delivery_id: z.string() }))
  ).toEqual({ requested: true, delivery_id })
  await worker.closed
  await expect(active.getByText('Cancelled', { exact: true })).toBeVisible()
  const ack = await callTool(model, result.request, 'acknowledge the request', paTools.publish, {
    input_id,
    message: 'I requested cancellation.'
  })
  model.answer(ack.request, 'end the cancellation turn', privateText)
  const receipt = await model.next(
    'receive the cancellation receipt',
    ({ latestRole, latestText }) =>
      latestRole === 'user' && latestText.includes(delivery_id) && latestText.includes('status="cancelled"')
  )
  const confirmation = 'The weekly report has been cancelled.'
  const sent = await callTool(model, receipt, 'confirm the observed cancellation', paTools.publish, {
    message: confirmation
  })
  model.answer(sent.request, 'settle the cancellation receipt', privateText)
  await expect.poll(() => receiptRows(delivery_id).map((row) => row.status)).toEqual(['consumed'])
  await expect(timeline(view).getByText(confirmation, { exact: true })).toBeVisible()
  await expect(view.getByRole('region', { name: 'Approval required', exact: true })).toHaveCount(0)
  expect((await conversation(page)).work).toMatchObject([
    { workRef: assigned.workRef, workspaceId: project.workspaceId, status: 'cancelled' }
  ])
  expect(await projectWork(page, project.workspaceId)).toMatchObject([{ workRef: assigned.workRef }])
  expect(model.unexpectedRequests()).toBe(0)
})

test('keeps same-name reports on their authorized project paths in the global assistant', async ({ desktop }) => {
  const { first, model, evidence } = desktop
  const { page, app } = first
  const owner = await createProject(page, 'North Figures')
  const stranger = await createProject(page, 'South Figures')
  // Keep an ordinary conversation in South to verify that both delegated workers stay out of Work.
  const ordinary = await createOrdinarySession(page, stranger.workspaceId)
  // Seeded IPC writes bypass the renderer's workspace cache invalidation.
  await page.reload()
  await openAssistant(page)
  const initial = { name: 'figures-north.md', visible: 'North figures are 17.' }
  const independent = { name: 'figures-south.md', visible: 'South figures are 91.' }
  const revised = { name: initial.name, visible: 'North figures revised to 18.' }
  const localPrompt = `Prepare the ${title} for North Figures.`
  const otherPrompt = `Prepare the ${title} for South Figures.`
  const { worker, work: local } = await delegateProject(page, model, owner, localPrompt, 'worker')
  await writeResult(model, worker, initial)
  const localId = await publish(page, model, await receiptResult(model, initial.name, 'The North figures are ready.'))
  const { worker: otherWorker, work: other } = await delegateProject(page, model, stranger, otherPrompt, 'worker')
  await writeResult(model, otherWorker, independent)
  const otherId = await publish(
    page,
    model,
    await receiptResult(model, independent.name, 'The South figures are ready.')
  )
  const [original] = revisions(local.workRef)
  const [untouched] = revisions(other.workRef)
  const global = await assistantBinding(page)
  expect(original.ownerSessionId).toBe(global.mainSessionId)
  expect(untouched.ownerSessionId).toBe(global.mainSessionId)
  expect(untouched.sessionId).not.toBe(original.sessionId)
  expect(await ordinarySessions(page, [original.sessionId, untouched.sessionId, ordinary])).toEqual([{ id: ordinary }])
  // Until a workspace name resolves, the card can identify the same project by its short ID.
  await expect(card(page, local.workRef)).toHaveAccessibleName(
    new RegExp(`^${title} · (?:${owner.name}|#${owner.workspaceId.slice(-8)})$`)
  )
  await expect(card(page, other.workRef)).toHaveAccessibleName(`${title} · ${stranger.name}`)
  for (const [project, work] of [
    [owner, local],
    [stranger, other]
  ] as const) {
    const offers = await projectWork(page, project.workspaceId)
    expect(offers).toMatchObject([{ workRef: work.workRef }])
    expect(offers[0].continuation).toEqual({})
  }

  const continuation = (workWorkspaceId: string) =>
    '/app/personal-assistant?' +
    new URLSearchParams({
      continueWorkRef: local.workRef,
      workWorkspaceId,
      expectedRevision: '1'
    })
  const view = surface(page)
  await deliverDeepLink(app, continuation(stranger.workspaceId))
  await expect(view.getByText(unavailableWork, { exact: true })).toBeVisible()
  await expect(input(view)).toHaveCount(0)
  await expect(view.getByRole('button', { name: initial.name, exact: true })).toHaveCount(0)
  expect(revisions(local.workRef)).toEqual([original])
  expect(revisions(other.workRef)).toEqual([untouched])

  await deliverDeepLink(app, continuation(owner.workspaceId))
  await previewDuringRevision(page, local.workRef)
  const revisionPrompt = `Revise the selected ${title} for North Figures.`
  await send(page, revisionPrompt)
  const turn = await model.user('revise the selected North report', revisionPrompt)
  const text = inspectRequest(turn).currentUserText
  const delivery = modelWorkDelivery(text)
  expect(delivery.delivery_id).toBe(original.deliveryId)
  const dispatch = model.call(turn, 'continue the selected project work', paTools.dispatch, {
    input_id: modelInputId(text),
    title,
    message: revisionPrompt,
    ...delivery
  })
  const revision = await workerRequest(model, revisionPrompt)
  await expectDelegationSettled(view, model, { workRef: local.workRef, revision: 2 }, dispatch)
  expect(inspectRequest(revision).containsUserText(localPrompt)).toBe(true)
  expect(inspectRequest(revision).containsUserText(otherPrompt)).toBe(false)
  await writeResult(model, revision, revised, undefined, undefined, initial)
  const revisedId = await publish(
    page,
    model,
    await receiptResult(model, revised.name, 'The North figures were revised.')
  )
  const answers = (await conversation(page)).entries.filter(({ kind }) => kind === 'answer')
  expect(answers.map(({ id, workRef }) => ({ id, workRef }))).toEqual([
    { id: localId, workRef: local.workRef },
    { id: otherId, workRef: other.workRef },
    { id: revisedId, workRef: local.workRef }
  ])
  const projectRevisions = revisions(local.workRef)
  expect(projectRevisions).toEqual([
    original,
    expect.objectContaining({ ...original, revision: 2, deliveryId: expect.any(String) })
  ])
  await assertOriginalBranch(original, projectRevisions[1])
  expect(revisions(other.workRef)).toEqual([untouched])

  const details = page.getByRole('complementary', { name: title, exact: true })
  await deliverDeepLink(app, `/app/agents?${new URLSearchParams({ sessionId: untouched.sessionId })}`)
  await expect(details.getByRole('button', { name: independent.name, exact: true })).toBeVisible()
  await expect(details.getByRole('button', { name: initial.name, exact: true })).toHaveCount(0)
  await details.getByRole('button', { name: 'Continue Editing', exact: true }).click()
  await previewDuringRevision(page, other.workRef)
  await view.getByRole('button', { name: 'Remove work reference', exact: true }).click()
  await deliverDeepLink(app, `/app/agents?${new URLSearchParams({ sessionId: original.sessionId })}`)
  await expect(details.getByRole('button', { name: revised.name, exact: true })).toBeVisible()
  await expect(details.getByRole('button', { name: independent.name, exact: true })).toHaveCount(0)
  await expect(details.getByText(privateText, { exact: true })).toHaveCount(0)
  expect(revisions(local.workRef)).toEqual(projectRevisions)
  expect(await ordinarySessions(page, [original.sessionId, untouched.sessionId])).toEqual([])
  expect(model.unexpectedRequests()).toBe(0)
  evidence.scopedPublication = { localId, otherId, revisedId, projectRevisions, untouched }
})

for (const awareness of ['next_turn', 'wake'] as const) {
  test(`only the owning project receives the reminder on its next PA assignment (${awareness})`, async ({
    desktop
  }) => {
    await checkReminderAwareness(desktop.first.page, desktop.model, awareness)
  })
}

async function checkReminderAwareness(page: Page, model: PersonalAssistantModel, awareness: 'next_turn' | 'wake') {
  await openAssistant(page)
  const project = await registerWorkspace(page, 'North operations')
  const other = await registerWorkspace(page, 'South operations')
  expect(await scopes(page)).toEqual([])
  const reminder = 'Review the North reminders.'
  await createProjectReminder(page, model, project, reminder, awareness)
  expect(await scopes(page)).toMatchObject([{ workspaceId: project.workspaceId, binding: 'bound' }])
  const [plan] = await projectPlans(page, project.workspaceId)
  expect(plan.instruction).toBe(reminder)
  const rows = () =>
    profileRows<{ status: string; owned: string | null }>(
      'SELECT status, owner_awareness_input_id AS owned FROM agent_task_run WHERE task_id = ?',
      plan.id
    )
  await openPlans(page)
  await planCard(page, reminder).getByRole('button', { name: 'Run now', exact: true }).click()
  await expect.poll(() => rows(), { timeout: 30_000 }).toEqual([{ status: 'completed', owned: null }])
  await closePlans(page)
  const binding = savedBinding(project.workspaceId)
  if (!binding.mainSessionId) throw new Error('Expected a project-owned reminder')
  async function ask(scope: Pick<ProjectScope, 'name' | 'workspaceId'>, query: string, expectReminder: boolean) {
    const { worker: turn, work } = await delegateProject(page, model, scope, query, 'coordinator')
    const info = inspectRequest(turn)
    const assignment_id = modelAssignmentId(info.currentUserText)
    const isOwner = scope.workspaceId === project.workspaceId
    expect(info.currentUserText.match(/<scheduled-run /g) ?? []).toHaveLength(expectReminder ? 1 : 0)
    if (expectReminder) {
      expect(rows()[0].owned).toBe(assignment_id)
      expect(revisions(work.workRef)[0].sessionId).toBe(binding.mainSessionId)
    }
    if (!isOwner) expect(rows()[0].owned).toBeNull()
    const status = await callTool(model, turn, 'read project status', paTools.cron, {
      action: 'runs'
    })
    const facts = toolJson(
      status.request,
      status.call,
      z.array(
        z.object({
          plan_id: z.string(),
          run_id: z.string(),
          plan_revision: z.int().positive(),
          scheduled_at: z.number(),
          status: z.string()
        })
      )
    )
    expect(facts).toHaveLength(isOwner ? 1 : 0)
    if (isOwner) {
      expect(facts[0]).toMatchObject({ status: 'completed', plan_id: plan.id })
      if (expectReminder) expect(info.currentUserText).toContain(`run_id="${facts[0].run_id}"`)
    }
    let next = status.request
    if (isOwner && expectReminder && awareness === 'next_turn') {
      const before = await projectPlans(page, project.workspaceId)
      expect(before).toMatchObject([{ id: plan.id, state: 'active' }])
      const attempted = await callTool(
        model,
        next,
        'attempt to pause the plan from the project coordinator',
        paTools.cron,
        {
          action: 'pause',
          input_id: assignment_id,
          plan_id: plan.id,
          expected_revision: facts[0].plan_revision
        }
      )
      expect(() =>
        toolJson(attempted.request, attempted.call, z.object({ plan_id: z.string(), state: z.string() }))
      ).toThrow()
      expect(await projectPlans(page, project.workspaceId)).toEqual(before)
      next = attempted.request
    }
    const answer = 'Checked ' + query
    const sent = await callTool(model, next, 'return the project status to the global PA', projectTools.reply, {
      assignment_id,
      message: answer,
      final: true,
      outcome: 'success'
    })
    expect(toolJson(sent.request, sent.call, reportedShape)).toMatchObject({ assignment_id, final: true })
    model.answer(sent.request, 'finish owner lookup', privateText)
    await publishCompletion(page, model, work.workRef, answer)
  }
  await ask(other, 'What has happened in South operations?', false)
  await ask(project, 'What has happened in North operations?', true)
  const firstClaim = rows()[0].owned
  await ask(project, 'Is the previous North operations plan still complete?', false)
  expect(rows()).toEqual([{ status: 'completed', owned: firstClaim }])
  expect(model.unexpectedRequests()).toBe(0)
}
