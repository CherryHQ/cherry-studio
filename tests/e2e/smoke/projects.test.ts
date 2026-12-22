import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { ElectronApplication, Locator, Page } from '@playwright/test'
import * as z from 'zod'

import type { AssistantConversation, ProjectScope } from '../../../src/shared/data/api/schemas/personalAssistant'
import { openLaunchpad, selectSidebarApp } from '../regression/helpers/navigation'
import { expect } from './fixtures/electron.fixture'
import {
  assertOriginalBranch,
  conversation,
  expectDelegationSettled,
  expectWorkerInput,
  openAssistant,
  privateText,
  profileRows,
  receiptRows,
  revisions,
  send,
  surface,
  test,
  title
} from './fixtures/personalAssistantDesktop'
import {
  artifactShape,
  callTool,
  inspectRequest,
  modelInputId,
  modelWorkVersion,
  paTools,
  type PersonalAssistantModel,
  publicationShape,
  receiptResult,
  reportFiles,
  type ScriptFile,
  toolJson,
  workerRequest,
  workListShape,
  writeResult
} from './fixtures/personalAssistantModel'
import { uiLocator } from './utils/uiLocator'

const projectsView = (page: Page) => uiLocator(page, 'projects.view').filter({ visible: true })
const projectLinks = (page: Page) => projectsView(page).getByRole('navigation', { name: 'Projects', exact: true })
const input = (view: Locator) => view.getByRole('textbox', { name: 'Ask a question or give me a task', exact: true })
const timeline = (view: Locator) => view.getByRole('log')
const unavailableWork = 'This task is no longer available.'
const brokenProject = 'The project’s assistant connection needs repair. Work that depends on it is unavailable.'
const projectRoute = '/app/projects'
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

async function scopedConversation(page: Page, workspaceId: string) {
  const response = await page.evaluate(
    (coordinatorWorkspaceId) =>
      window.api.dataApi.request({
        id: 'smoke-project-history',
        method: 'GET',
        path: '/pa/conversation',
        params: { coordinatorWorkspaceId }
      }),
    workspaceId
  )
  expect(response.status).toBe(200)
  return response.data as AssistantConversation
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

async function captureProjects(page: Page, name: string) {
  const path = test.info().outputPath(name + '.png')
  await projectsView(page).screenshot({ path, animations: 'disabled' })
  await test.info().attach(name, { path, contentType: 'image/png' })
}

async function setupProjectsShortcut(page: Page) {
  await openLaunchpad(page)
  await uiLocator(page, 'app.content')
    .locator('button[data-dnd-row-control]')
    .and(page.getByRole('button', { name: 'Projects', exact: true }))
    .click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Add to Sidebar', exact: true }).click()
  await expect(uiLocator(page, 'app.sidebar').getByLabel('Projects', { exact: true })).toBeVisible()
  await openProjects(page)
}

async function openProjects(page: Page) {
  await selectSidebarApp(page, 'Projects')
  await expect(projectsView(page).getByRole('heading', { name: 'Projects', exact: true })).toBeVisible()
}

async function createProject(page: Page, name: string) {
  await projectsView(page).getByRole('button', { name: 'Manage projects', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Project settings', exact: true })
  await settings.getByRole('button', { name: 'Create project', exact: true }).click()
  await settings.getByRole('textbox', { name: 'Name', exact: true }).fill(name)
  await settings.getByRole('button', { name: 'Create project', exact: true }).click()
  await expect(settings.getByText(name, { exact: true })).toBeVisible()
  await settings.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(projectLinks(page).getByRole('link', { name, exact: true })).toBeVisible()
  const project = (await scopes(page)).find((item) => item.name === name)
  if (!project) throw new Error('The visible project has no saved workspace')
  expect(project).toMatchObject({ binding: 'unbound', state: 'active' })
  return project
}

function projectUrl(workspaceId: string, search: Record<string, string> = {}) {
  return `${projectRoute}?${new URLSearchParams({ workspaceId, view: 'overview', ...search })}`
}

async function deliverDeepLink(app: ElectronApplication, route: string) {
  // Exercise the owned Main protocol handler without launching the machine's registered app.
  const dispatched = await app.evaluate(
    ({ app }, url) => app.emit('open-url', { preventDefault() {} }, url),
    `cherrystudio://navigate${route}`
  )
  expect(dispatched).toBe(true)
}

async function openProject(page: Page, project: ProjectScope) {
  await projectLinks(page).getByRole('link', { name: project.name, exact: true }).click()
  await expect(input(projectsView(page))).toBeEditable()
}

async function openProjectInSecondWindow(app: ElectronApplication, page: Page, project: ProjectScope) {
  const response = await page.evaluate(
    ({ id, url }) => window.api.ipcApi.request('tab.detach', { id, url, title: 'Projects', type: 'route' }),
    { id: randomUUID(), url: projectUrl(project.workspaceId) }
  )
  expect(response).toMatchObject({ ok: true })
  let other: Page | undefined
  await expect
    .poll(
      async () => {
        for (const window of app.windows()) {
          if (window.url().includes('/windows/subWindow/') && (await projectsView(window).isVisible())) {
            other = window
            return true
          }
        }
        return false
      },
      { timeout: 30_000 }
    )
    .toBe(true)
  if (!other) throw new Error('The isolated app did not open a Projects subwindow')
  await expect(projectsView(other).getByText('This project has no work yet.', { exact: true })).toBeVisible()
  return other
}

async function sendFrom(view: Locator, text: string, turn: 'current' | 'next' = 'current') {
  const composer = input(view)
  await composer.fill(text)
  await view.getByRole('button', { name: turn === 'next' ? 'Send next turn' : 'Send', exact: true }).click()
  await expect(composer).toHaveText('')
}

async function answerProject(page: Page, model: PersonalAssistantModel, prompt: string, answer: string) {
  await sendFrom(projectsView(page), prompt)
  const current = await model.user('read a direct project user message', prompt)
  const request = modelInputId(inspectRequest(current).currentUserText)
  const sent = await callTool(model, current, 'publish in the fixed project conversation', paTools.publish, {
    input_id: request,
    message: answer
  })
  const { message_id: messageId } = toolJson(sent.request, sent.call, publicationShape)
  model.answer(sent.request, 'complete the fixed project turn', privateText)
  await expect(timeline(projectsView(page)).getByText(answer, { exact: true })).toBeVisible()
  return messageId
}

async function projectFixtureFile(page: Page, project: ProjectScope) {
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

test.use({ trace: 'off' })
test.describe.configure({ retries: 0, timeout: 240_000 })

test('opens one fixed project identity across two windows, archive and restart', async ({ desktop }) => {
  const { first, model, restart, evidence } = desktop
  const page = first.page
  await openAssistant(page)
  await setupProjectsShortcut(page)
  const north = await createProject(page, 'North continuity')
  const south = await createProject(page, 'South continuity')
  const retainedFile = await projectFixtureFile(page, north)
  const ordinary = await createOrdinarySession(page, north.workspaceId)
  const northUrl = projectUrl(north.workspaceId)
  await deliverDeepLink(first.app, northUrl)
  await expect(projectsView(page).getByText('This project has no work yet.', { exact: true })).toBeVisible()
  await expect(input(projectsView(page))).toHaveCount(0)
  const other = await openProjectInSecondWindow(first.app, page, north)
  expect(projectSessions(north.workspaceId)).toEqual([])
  expect(projectSessions(south.workspaceId)).toEqual([])
  expect(savedBinding(north.workspaceId)).toEqual({ agentId: null, mainSessionId: null })

  const openConversation = async (window: Page) => {
    await projectsView(window).getByRole('link', { name: 'Conversation', exact: true }).click()
    await expect(input(projectsView(window))).toBeEditable()
  }
  await Promise.all([openConversation(page), openConversation(other)])
  const northBinding = savedBinding(north.workspaceId)
  if (!northBinding.mainSessionId || !northBinding.agentId) throw new Error('North did not receive a fixed binding')
  expect(projectSessions(north.workspaceId)).toEqual([northBinding.mainSessionId])
  const northReply = 'North continuity is ready.'
  const northMessage = await answerProject(other, model, 'Check North continuity.', northReply)
  await expect(timeline(projectsView(page)).getByText(northReply, { exact: true })).toHaveCount(1)
  expect((await scopedConversation(page, north.workspaceId)).entries.map(({ id }) => id)).toContain(northMessage)

  await openProject(page, south)
  await expect(timeline(projectsView(page)).getByText(northReply, { exact: true })).toHaveCount(0)
  const southBinding = savedBinding(south.workspaceId)
  expect(southBinding.mainSessionId).not.toBeNull()
  expect(southBinding.mainSessionId).not.toBe(northBinding.mainSessionId)
  const southReply = 'South continuity is ready.'
  await answerProject(page, model, 'Check South continuity.', southReply)
  await expect(timeline(projectsView(other)).getByText(southReply, { exact: true })).toHaveCount(0)
  await openProject(page, north)
  await expect(timeline(projectsView(page)).getByText(northReply, { exact: true })).toHaveCount(1)
  await expect(timeline(projectsView(page)).getByText(southReply, { exact: true })).toHaveCount(0)
  expect(savedBinding(north.workspaceId)).toEqual(northBinding)
  await captureProjects(page, 'project-conversation')

  await selectGlobalProject(page, north)
  const reminder = 'Review the North timeline.'
  await createProjectReminder(page, model, reminder)
  const [plan] = await projectPlans(page, north.workspaceId)
  expect(plan).toMatchObject({ instruction: reminder, state: 'active' })
  await openProjects(page)
  await openProject(page, north)
  await projectsView(page).getByRole('button', { name: 'Project settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Project settings', exact: true })
  await settings.getByRole('button', { name: 'Archive', exact: true }).click()
  await expect(settings.getByRole('button', { name: 'Restore', exact: true })).toBeEnabled()
  await expect(input(projectsView(other))).toHaveCount(0)
  await expect(projectLinks(other).getByRole('button', { name: 'Archived projects', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  expect((await scopes(page)).find(({ workspaceId }) => workspaceId === north.workspaceId)?.state).toBe('archived')
  expect(savedBinding(north.workspaceId)).toEqual(northBinding)
  expect(await projectPlans(page, north.workspaceId)).toEqual([{ ...plan, state: 'paused' }])
  expect(await ordinarySessions(page, [ordinary, northBinding.mainSessionId])).toEqual([{ id: ordinary }])
  expect(await readFile(retainedFile, 'utf8')).toBe('Owned fixture file survives archiving.\n')

  await settings.getByRole('button', { name: 'Restore', exact: true }).click()
  await expect(settings.getByRole('button', { name: 'Archive', exact: true })).toBeEnabled()
  await settings.getByRole('button', { name: 'Close', exact: true }).click()
  await openConversation(page)
  await expect(timeline(projectsView(page)).getByText(northReply, { exact: true })).toHaveCount(1)
  expect(savedBinding(north.workspaceId)).toEqual(northBinding)

  await other.close()
  const reopened = await restart()
  await openProjects(reopened)
  await openProject(reopened, north)
  await expect(timeline(projectsView(reopened)).getByText(northReply, { exact: true })).toHaveCount(1)
  expect(projectSessions(north.workspaceId)).toEqual([northBinding.mainSessionId])
  expect(savedBinding(north.workspaceId)).toEqual(northBinding)
  expect(savedBinding(south.workspaceId)).toEqual(southBinding)
  expect(await projectPlans(reopened, north.workspaceId)).toEqual([plan])
  expect(await ordinarySessions(reopened, [ordinary, northBinding.mainSessionId])).toEqual([{ id: ordinary }])

  breakFixtureBinding(north.workspaceId, northBinding.mainSessionId)
  await reopened.reload()
  await openProjects(reopened)
  await projectLinks(reopened).getByRole('link', { name: north.name, exact: true }).click()
  await expect(projectsView(reopened).getByText(brokenProject, { exact: true })).toBeVisible()
  await expect(projectsView(reopened).getByRole('link', { name: 'Conversation', exact: true })).toHaveCount(0)
  await expect(input(projectsView(reopened))).toHaveCount(0)
  expect((await scopes(reopened)).find(({ workspaceId }) => workspaceId === north.workspaceId)?.binding).toBe(
    'needs_repair'
  )
  expect(projectSessions(north.workspaceId)).toEqual([northBinding.mainSessionId])
  expect(savedBinding(north.workspaceId)).toEqual(northBinding)
  await openProject(reopened, south)
  await expect(timeline(projectsView(reopened)).getByText(southReply, { exact: true })).toHaveCount(1)
  expect(model.unexpectedRequests()).toBe(0)
  evidence.fixedProjectBindings = { northBinding, southBinding, northMessage }
})

test('enables a newly registered workspace and protects unsaved edits across windows', async ({ desktop }) => {
  const { app, page } = desktop.first
  await openAssistant(page)
  await setupProjectsShortcut(page)
  const settings = (win: Page) => win.getByRole('dialog', { name: 'Project settings', exact: true })
  const dialog = settings(page)
  const picker = dialog.getByRole('combobox', { name: 'Select project' })
  const openExisting = async () => {
    await projectsView(page).getByRole('button', { name: 'Manage projects', exact: true }).click()
    await dialog.getByRole('button', { name: 'Use an existing workspace' }).click()
  }
  await openExisting()
  await expect(picker).toBeDisabled()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  const folder = join(ownedProfile(), 'Editorial')
  await mkdir(folder)
  const name = 'Weekly meetings'
  const registered = await page.evaluate(
    ({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }),
    { path: folder, name }
  )
  const {
    data: { id: workspaceId }
  } = z.object({ ok: z.literal(true), data: z.object({ id: z.string() }) }).parse(registered)
  const ordinaryId = await createOrdinarySession(page, workspaceId)
  const current = await page.evaluate(() =>
    window.api.dataApi.request({ id: 'workspace-control', method: 'GET', path: '/agent-workspaces' })
  )
  expect(current.status).toBe(200)
  expect(current.data).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: workspaceId, name, type: 'user' })])
  )
  expect(await scopes(page)).toEqual([])
  await openExisting()
  await expect(picker).toBeEnabled()
  await picker.click()
  await page.getByRole('option').filter({ hasText: name }).click()
  await dialog.getByRole('button', { name: 'Enable project', exact: true }).click()
  await expect(dialog.getByText(name, { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  const record = async () => (await scopes(page)).find((p) => p.workspaceId === workspaceId)
  const scope = await record()
  if (!scope) throw new Error('Missing registered project')
  expect(scope).toMatchObject({ workspaceId, name, revision: 1, binding: 'unbound', managed: false })
  await deliverDeepLink(app, projectUrl(workspaceId))
  await expect(projectsView(page).getByText('This project has no work yet.', { exact: true })).toBeVisible()
  const other = await openProjectInSecondWindow(app, page, scope)
  for (const w of [page, other])
    await projectsView(w).getByRole('button', { name: 'Project settings', exact: true }).click()
  const save = (win: Page) => settings(win).getByRole('button', { name: 'Save', exact: true })
  const local = settings(page).getByRole('textbox', { name: 'Name', exact: true })
  const draft = 'Editorial meetings'
  await local.fill(draft)
  await expect(save(page)).toBeEnabled()
  const remote = settings(other).getByRole('textbox', { name: 'Name', exact: true })
  await remote.fill('Second window name')
  await save(other).click()
  const conflict = dialog.getByRole('alert')
  await expect(conflict.getByText('Second window name', { exact: true })).toBeVisible()
  await expect(local).toHaveValue(draft)
  await expect(save(page)).toBeDisabled()
  expect(await record()).toMatchObject({ revision: 2, name: 'Second window name' })
  await conflict.getByRole('button', { name: 'Keep my edits', exact: true }).click()
  await expect(save(page)).toBeEnabled()
  await save(page).click()
  await expect(remote).toHaveValue(draft)
  expect(await record()).toMatchObject({ revision: 3, name: draft, state: 'active' })
  await dialog.getByRole('button', { name: 'Pause', exact: true }).click()
  await expect(settings(other).getByRole('button', { name: 'Resume', exact: true })).toBeEnabled()
  await settings(other).getByRole('button', { name: 'Resume' }).click()
  await expect(dialog.getByRole('button', { name: 'Pause', exact: true })).toBeEnabled()
  expect(await record()).toMatchObject({ revision: 5, name: draft, state: 'active' })
  expect(projectSessions(workspaceId)).toEqual([])
  expect(await ordinarySessions(page, [ordinaryId])).toEqual([{ id: ordinaryId }])
  expect(desktop.model.unexpectedRequests()).toBe(0)
})

test('recovers the queued follow-up in its project while the global assistant is open', async ({ desktop }) => {
  const { first, model } = desktop
  const { page } = first
  await openAssistant(page)
  await setupProjectsShortcut(page)
  const project = await createProject(page, 'Recovery')
  await openProject(page, project)
  const { mainSessionId: sessionId } = savedBinding(project.workspaceId)
  if (!sessionId) throw new Error('Missing project conversation')
  const steps = [
    { prompt: 'Review the release notes.', answer: 'Release notes reviewed.' },
    { prompt: 'Check the sample invoice separately.', answer: 'Invoice checked.' }
  ]
  const inputs = async (view: Page) =>
    (await scopedConversation(view, project.workspaceId)).entries.filter((entry) => entry.kind === 'input')
  await sendFrom(projectsView(page), steps[0].prompt)
  const held = await model.user('hold the first project turn open', steps[0].prompt)
  await sendFrom(projectsView(page), steps[1].prompt, 'next')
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
    const current = await model.user('resume the ordered project input', prompt)
    const inspected = inspectRequest(current)
    if (index === 0) expect(inspected.containsText(steps[1].prompt)).toBe(false)
    const sent = await callTool(model, current, 'answer the recovered project input', paTools.publish, {
      input_id: modelInputId(inspected.currentUserText),
      message: answer
    })
    toolJson(sent.request, sent.call, publicationShape)
    model.answer(sent.request, 'settle the recovered turn', privateText)
  }
  const turns = new Set<string>()
  for (const { id } of before) {
    const { binding } = await expectWorkerInput({ sessionId, deliveryId: id }, 'done')
    turns.add(binding.replyId)
  }
  expect(turns.size).toBe(steps.length)
  expect((await inputs(reopened)).map((row) => row.id)).toEqual(before.map((row) => row.id))
  expect((await conversation(reopened)).entries).toEqual([])
  await openProjects(reopened)
  await openProject(reopened, project)
  expect(savedBinding(project.workspaceId).mainSessionId).toBe(sessionId)
  const history = await scopedConversation(reopened, project.workspaceId)
  expect(history.entries.filter((entry) => entry.kind === 'answer').map((entry) => entry.text)).toEqual(
    steps.map((step) => step.answer)
  )
  expect(model.unexpectedRequests()).toBe(0)
})

const workView = z.object({
  workRef: z.string(),
  title: z.string(),
  revision: z.number(),
  continuation: z.object({ coordinatorWorkspaceId: z.string().optional() }).optional(),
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

async function previewDuringRevision(page: Page, view: Locator) {
  const draft = 'Keep these edits with the selected report.'
  const reference = view.getByRole('button', { name: 'Remove work reference', exact: true })
  await expect(reference).toBeVisible()
  await input(view).fill(draft)
  await timeline(view).getByRole('button', { name: title }).click()
  const preview = page.getByRole('complementary', { name: title, exact: true })
  await preview.getByRole('button', { name: 'Close sidebar', exact: true }).click()
  await expect(reference).toBeVisible()
  await expect(input(view)).toHaveText(draft)
}

async function dispatchWork(view: Locator, model: PersonalAssistantModel, prompt: string, revise = false) {
  await sendFrom(view, prompt)
  const turn = await model.user('receive the work input', prompt)
  const current = inspectRequest(turn).currentUserText
  const request = modelInputId(current)
  let next = turn
  if (!revise) {
    const list = await callTool(model, turn, 'read work in this project conversation', paTools.list, {
      input_id: request
    })
    expect(toolJson(list.request, list.call, workListShape).work).toEqual([])
    next = list.request
  }
  const dispatch = model.call(next, 'dispatch in the fixed project', paTools.dispatch, {
    input_id: request,
    title,
    message: prompt,
    item: 1,
    ...(revise && modelWorkVersion(current, 'work'))
  })
  const worker = await workerRequest(model, prompt)
  const card = timeline(view).getByRole('article', { name: title })
  await expect(card).toBeVisible()
  const workRef = await card.getAttribute('data-work-ref')
  if (!workRef) throw new Error('The assigned work has no reference in the source conversation')
  await expectDelegationSettled(view, model, { workRef, revision: revise ? 2 : 1 }, dispatch)
  return worker
}

async function publishResult(view: Locator, model: PersonalAssistantModel, result: ScriptFile, message: string) {
  const receipt = await receiptResult(model, result.name, message)
  const published = await reportFiles(
    model,
    receipt.request,
    'publish to the original accepted work outlet',
    receipt.args
  )
  const { message_id, delivered } = toolJson(published.request, published.call, artifactShape)
  expect(delivered).toBe(receipt.args.artifacts.length)
  model.answer(published.request, 'complete the work receipt', privateText)
  await expect(timeline(view).getByText(message, { exact: true })).toHaveCount(1)
  return message_id
}

async function selectGlobalProject(page: Page, owner: ProjectScope) {
  await openAssistant(page)
  const picker = surface(page).getByRole('combobox', { name: 'Project scope', exact: true })
  await picker.click()
  await page.getByRole('option', { name: owner.name, exact: true }).click()
  await expect(picker).toHaveText(owner.name)
}

async function createProjectReminder(
  page: Page,
  model: PersonalAssistantModel,
  instruction: string,
  awareness: 'lookup' | 'next_turn' | 'wake' = 'lookup'
) {
  const prompt = `Create a reminder for tomorrow in the selected project. ${instruction}`
  await send(page, prompt)
  const turn = await model.user('receive a future project reminder request', prompt)
  const request = modelInputId(inspectRequest(turn).currentUserText)
  const plan = await callTool(model, turn, 'save a scoped plan alongside the work', 'mcp__cherry_tools__cron', {
    action: 'add',
    input_id: request,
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
    input_id: request,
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

test('cancels running work from the project conversation that assigned it', async ({ desktop }) => {
  const {
    first: { page },
    model
  } = desktop
  await openAssistant(page)
  await setupProjectsShortcut(page)
  const project = await createProject(page, 'Editorial')
  await openProject(page, project)
  const view = projectsView(page)
  const worker = await dispatchWork(view, model, 'Prepare the weekly report for this project.')
  const card = timeline(view).getByRole('article', { name: title })
  await expect(card.getByText('In progress', { exact: true })).toBeVisible()
  const prompt = 'Cancel this weekly report.'
  await sendFrom(view, prompt)
  const turn = await model.user('receive a cancellation while the worker is still running', prompt)
  const input_id = modelInputId(inspectRequest(turn).currentUserText)
  const listed = await callTool(model, turn, 'identify the active delivery', paTools.list, { input_id })
  const { work } = toolJson(listed.request, listed.call, workListShape)
  expect(work).toHaveLength(1)
  const { delivery_id } = work[0]
  const cancel = 'mcp__cherry_tools__cancel_work'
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
  await expect(card.getByText('Cancelled', { exact: true })).toBeVisible()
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
  expect((await conversation(page)).work).toHaveLength(0)
})

test('keeps same-name project and global work on their original authorized paths', async ({ desktop }) => {
  const { first, model, evidence } = desktop
  const { page, app } = first
  await openAssistant(page)
  await setupProjectsShortcut(page)
  const owner = await createProject(page, 'Figures')
  const stranger = await createProject(page, 'Unrelated project')
  const initialProject = { name: 'figures-project.md', visible: 'Project outlet figures are 17.' }
  const globalResult = { name: 'figures-global.md', visible: 'Global outlet figures are 91.' }
  const revisedProject = { name: initialProject.name, visible: 'Project outlet revised to 18.' }
  const localMessage = 'The project figures are ready.'
  const globalMessage = 'The global figures are ready.'
  const revisedMessage = 'The project figures were revised.'

  await openProject(page, owner)
  const localPrompt = `Prepare the ${title} directly for this project conversation.`
  const localWorker = await dispatchWork(projectsView(page), model, localPrompt)
  await writeResult(model, localWorker, initialProject)
  const localId = await publishResult(projectsView(page), model, initialProject, localMessage)
  const [local] = (await scopedConversation(page, owner.workspaceId)).work
  expect(local.title).toBe(title)
  const [original] = revisions(local.workRef)
  expect(original.ownerSessionId).toBe(savedBinding(owner.workspaceId).mainSessionId)

  await selectGlobalProject(page, owner)
  const globalPrompt = `Prepare the ${title} for my global Personal Assistant, using this project.`
  const globalWorker = await dispatchWork(surface(page), model, globalPrompt)
  await writeResult(model, globalWorker, globalResult)
  const globalId = await publishResult(surface(page), model, globalResult, globalMessage)
  const [global] = (await conversation(page)).work
  expect(global.title).toBe(local.title)
  const [globalOriginal] = revisions(global.workRef)
  expect(globalOriginal.ownerSessionId).not.toBe(original.ownerSessionId)
  expect(globalOriginal.sessionId).not.toBe(original.sessionId)
  expect(await ordinarySessions(page, [original.sessionId, globalOriginal.sessionId])).toEqual([])

  const reminder = 'Remind me to review the Figures project archive.'
  await createProjectReminder(page, model, reminder)
  const before = { local: revisions(local.workRef), global: revisions(global.workRef) }
  await deliverDeepLink(app, projectUrl(owner.workspaceId))
  const work = projectsView(page).getByRole('region', { name: 'Project work', exact: true })
  await expect(work.getByRole('article', { name: title, exact: true })).toHaveCount(2)
  await expect(work).not.toContainText(/#|Version/)
  await expect(
    projectsView(page).getByRole('region', { name: 'Plans', exact: true }).getByText(reminder, { exact: true })
  ).toBeVisible()
  await captureProjects(page, 'project-overview')
  const offers = await projectWork(page, owner.workspaceId)
  expect(offers.map(({ workRef }) => workRef).sort()).toEqual([local.workRef, global.workRef].sort())
  expect(offers.find(({ workRef }) => workRef === local.workRef)?.continuation).toEqual({
    coordinatorWorkspaceId: owner.workspaceId
  })
  expect(offers.find(({ workRef }) => workRef === global.workRef)?.continuation).toEqual({})

  await deliverDeepLink(app, projectUrl(stranger.workspaceId, { workRef: local.workRef }))
  const rejected = page.getByRole('complementary', { name: 'Work details', exact: true })
  await expect(rejected.getByText(unavailableWork, { exact: true })).toBeVisible()
  await expect(rejected.getByRole('button', { name: 'Continue Editing', exact: true })).toHaveCount(0)
  await expect(rejected.getByRole('button', { name: initialProject.name, exact: true })).toHaveCount(0)
  await rejected.getByRole('button', { name: 'Close sidebar', exact: true }).click()
  await expect(projectsView(page).getByText('This project has no work yet.', { exact: true })).toBeVisible()
  await expect(projectsView(page).getByText('This project has no plans.', { exact: true })).toBeVisible()

  await deliverDeepLink(
    app,
    projectUrl(stranger.workspaceId, {
      view: 'conversation',
      continueWorkRef: local.workRef,
      workWorkspaceId: owner.workspaceId,
      expectedRevision: '1'
    })
  )
  await expect(projectsView(page).getByText(unavailableWork, { exact: true })).toBeVisible()
  await expect(input(projectsView(page))).toHaveCount(0)
  expect(projectSessions(stranger.workspaceId)).toEqual([])
  expect(revisions(local.workRef)).toEqual(before.local)
  expect(revisions(global.workRef)).toEqual(before.global)

  await deliverDeepLink(app, projectUrl(owner.workspaceId, { workRef: local.workRef }))
  const details = page.getByRole('complementary', { name: title, exact: true })
  await expect(details.getByRole('button', { name: initialProject.name, exact: true })).toBeVisible()
  await expect(details.getByRole('button', { name: globalResult.name, exact: true })).toHaveCount(0)
  await details.getByRole('button', { name: 'Continue Editing', exact: true }).click()
  await previewDuringRevision(page, projectsView(page))
  expect(revisions(local.workRef)).toEqual(before.local)
  const revisionPrompt = `Revise the selected ${title} for the project conversation.`
  const revision = await dispatchWork(projectsView(page), model, revisionPrompt, true)
  expect(inspectRequest(revision).containsUserText(localPrompt)).toBe(true)
  expect(inspectRequest(revision).containsUserText(globalPrompt)).toBe(false)
  await writeResult(model, revision, revisedProject, undefined, undefined, initialProject)
  const revisedId = await publishResult(projectsView(page), model, revisedProject, revisedMessage)
  const localHistory = (await scopedConversation(page, owner.workspaceId)).entries.filter(
    ({ kind }) => kind === 'answer'
  )
  expect(localHistory.map(({ text }) => text)).toEqual([localMessage, revisedMessage])
  expect(localHistory.filter(({ workRef }) => workRef === local.workRef).map(({ id }) => id)).toEqual([
    localId,
    revisedId
  ])
  const projectRevisions = revisions(local.workRef)
  expect(
    projectRevisions.map(({ workRef, revision, sessionId, ownerSessionId }) => ({
      workRef,
      revision,
      sessionId,
      ownerSessionId
    }))
  ).toEqual(
    [1, 2].map((revision) => ({
      workRef: original.workRef,
      revision,
      sessionId: original.sessionId,
      ownerSessionId: original.ownerSessionId
    }))
  )
  await assertOriginalBranch(original, projectRevisions[1])
  expect(revisions(global.workRef)).toEqual(before.global)

  await deliverDeepLink(app, projectUrl(owner.workspaceId, { workRef: global.workRef }))
  await expect(details.getByRole('button', { name: globalResult.name, exact: true })).toBeVisible()
  await details.getByRole('button', { name: 'Continue Editing', exact: true }).click()
  await previewDuringRevision(page, surface(page))
  expect(revisions(global.workRef)).toEqual(before.global)
  await surface(page).getByRole('button', { name: 'Remove work reference', exact: true }).click()

  await deliverDeepLink(app, `/app/agents?${new URLSearchParams({ sessionId: globalOriginal.sessionId })}`)
  const oldEntry = page.getByRole('complementary', { name: title, exact: true })
  await expect(oldEntry.getByRole('button', { name: globalResult.name, exact: true })).toBeVisible()
  await expect(oldEntry.getByRole('button', { name: initialProject.name, exact: true })).toHaveCount(0)
  const publicGlobal = (await conversation(page)).entries.filter(({ kind }) => kind === 'answer')
  expect(publicGlobal.map(({ text }) => text)).toEqual([globalMessage, planReply])
  expect(publicGlobal.filter(({ workRef }) => workRef === global.workRef).map(({ id }) => id)).toEqual([globalId])
  await oldEntry.getByRole('button', { name: 'Close sidebar', exact: true }).click()

  await deliverDeepLink(app, `/app/agents?${new URLSearchParams({ sessionId: original.sessionId })}`)
  await expect(projectsView(page)).toBeVisible()
  await expect(details.getByRole('button', { name: revisedProject.name, exact: true })).toBeVisible()
  await expect(details.getByRole('button', { name: globalResult.name, exact: true })).toHaveCount(0)
  await expect(details.getByText(privateText, { exact: true })).toHaveCount(0)
  expect(revisions(local.workRef)).toEqual(projectRevisions)
  expect(await ordinarySessions(page, [original.sessionId, globalOriginal.sessionId])).toEqual([])
  expect(model.unexpectedRequests()).toBe(0)
  evidence.scopedPublication = { localId, globalId, revisedId, projectRevisions, globalOriginal }
})

for (const awareness of ['next_turn', 'wake'] as const) {
  test(`shows a completed reminder once on the next project turn and keeps status queries local (${awareness})`, async ({
    desktop
  }) => {
    await checkReminderAwareness(desktop.first.app, desktop.first.page, desktop.model, awareness)
  })
}

async function checkReminderAwareness(
  app: ElectronApplication,
  page: Page,
  model: PersonalAssistantModel,
  awareness: 'next_turn' | 'wake'
) {
  await openAssistant(page)
  await setupProjectsShortcut(page)
  const project = await createProject(page, 'North operations')
  const other = await createProject(page, 'South operations')
  await selectGlobalProject(page, project)
  const reminder = 'Review the North reminders.'
  await createProjectReminder(page, model, reminder, awareness)
  const [plan] = await projectPlans(page, project.workspaceId)
  expect(plan.instruction).toBe(reminder)
  const rows = () =>
    profileRows<{ status: string; owned: string | null }>(
      'SELECT status, owner_awareness_input_id AS owned FROM agent_task_run WHERE task_id = ?',
      plan.id
    )
  await deliverDeepLink(app, projectUrl(project.workspaceId))
  const zone = projectsView(page).getByRole('region', { name: 'Plans', exact: true })
  await zone.getByRole('button', { name: 'Run now', exact: true }).click()
  await expect.poll(() => rows(), { timeout: 30_000 }).toEqual([{ status: 'completed', owned: null }])
  const binding = savedBinding(project.workspaceId)
  if (!binding.mainSessionId) throw new Error('Expected a project-owned reminder')
  const ownerInput = async () =>
    (await scopedConversation(page, project.workspaceId)).entries.filter((entry) => entry.kind === 'input')
  async function ask(scope: ProjectScope, query: string, expectReminder: boolean) {
    await openProject(page, scope)
    await sendFrom(projectsView(page), query)
    const turn = await model.user('check direct project plan awareness', query)
    const info = inspectRequest(turn)
    const request = modelInputId(info.currentUserText)
    const isOwner = scope.workspaceId === project.workspaceId
    expect(info.currentUserText.includes('<scheduled-run ')).toBe(expectReminder)
    if (expectReminder) {
      expect(rows()[0].owned).toBe((await ownerInput())[0].id)
    }
    if (!isOwner) {
      expect(rows()[0].owned).toBeNull()
    }
    const status = await callTool(model, turn, 'read direct project status', 'mcp__cherry_tools__cron', {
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
        'mcp__cherry_tools__cron',
        {
          action: 'pause',
          input_id: request,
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
    const sent = await callTool(model, next, 'reply only in the asking project', paTools.publish, {
      input_id: request,
      message: answer
    })
    toolJson(sent.request, sent.call, publicationShape)
    model.answer(sent.request, 'finish owner lookup', privateText)
    await expect(timeline(projectsView(page)).getByText(answer, { exact: true })).toHaveCount(1)
  }
  await ask(other, 'What has happened in South?', false)
  await ask(project, 'What has happened in North?', true)
  const firstClaim = rows()[0].owned
  await ask(project, 'Is the previous plan still complete?', false)
  expect(await ownerInput()).toHaveLength(2)
  expect(rows()).toEqual([{ status: 'completed', owned: firstClaim }])
  expect(model.unexpectedRequests()).toBe(0)
}
