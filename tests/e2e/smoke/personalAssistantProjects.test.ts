import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'

import type { Page } from '@playwright/test'
import * as z from 'zod'

import type { MockChatRequest } from '../../helpers/http/mockChatServer'
import { expect } from './fixtures/electron.fixture'
import {
  assign,
  assistantBinding,
  card,
  checkResult,
  conversation,
  expectDelegationSettled,
  expectWorkerInput,
  finishDelegation,
  independent,
  openAssistant,
  originalPrompt,
  privateText,
  profileRows,
  publicIds,
  publish,
  receiptRows,
  report,
  revisions,
  send,
  surface,
  template,
  test,
  timeout,
  title
} from './fixtures/personalAssistantDesktop'
import {
  acceptedShape,
  callTool,
  completedArtifact,
  inputMaterialLabel,
  uploadedFileHandle,
  inspectRequest,
  modelInputId,
  modelAssignmentId,
  paTools,
  type PersonalAssistantModel,
  publicationShape,
  receiptResult,
  reportFiles,
  type ScriptFile,
  toolJson,
  toolText,
  workerRequest,
  workListShape,
  writeResult
} from './fixtures/personalAssistantModel'
import { uiLocator } from './utils/uiLocator'

test.use({ trace: 'off' })
test.describe.configure({ timeout: 240_000, retries: 0 })
const reviewTest = test.extend({ workerPermission: 'default' })
reviewTest('routes selected material via a project and approves the worker write globally', async ({ desktop }) => {
  const { first, model, record, evidence } = desktop
  const page = first.page
  await openAssistant(page)
  const binding = await assistantBinding(page)
  const project = createdProject.parse(
    await page.evaluate(
      (operationKey) =>
        window.api.ipcApi.request('ai.personal_assistant.projects.create', { name: 'Project figures', operationKey }),
      randomUUID()
    )
  )
  expect(project).toMatchObject({ ok: true, data: { binding: 'unbound' } })
  const globalText = 'Coordinate this project. ' + originalPrompt + ' Leave the first file out.'
  const inputs = await Promise.all([desktop.csv(independent), desktop.csv(template)])
  await send(page, globalText, inputs)
  const turn = await model.user('global decision', globalText)
  const list = await callTool(model, turn, 'discover project', paTools.list, {})
  const catalog = toolJson(list.request, list.call, projectCatalog)
  const slot = catalog.workspaces.find((p) => p.project === 'active' && p.name === 'Project figures')
  expect(slot).toBeDefined()
  if (!slot) throw new Error('The fixture project was not discoverable')
  const selected = uploadedFileHandle(turn, template.name)
  expect(inputMaterialLabel(catalog.materials, template.name)).toBe(selected)
  const dispatch = model.call(list.request, 'project handoff', projectTools.coordinate, {
    title,
    acceptance: 'A single report based on the selected template.',
    workspace_id: slot.workspace_id,
    attachments: [selected]
  })
  const approval = surface(page).getByRole('region', { name: 'Approval required', exact: true })
  const start = await workerRequest(model, originalPrompt)
  const mainWork = await newlyAcceptedWork(page, project.data.workspaceId)
  await expectDelegationSettled(surface(page), model, mainWork, dispatch)
  expect(mainWork.status).toMatch(/accepted|running/)
  record('Global root assigned the selected input to the project without a prompt')
  const projectUser = inspectRequest(start)
  expect(projectUser.containsText(independent.name)).toBe(false)
  expect(projectUser.containsUserText(globalText)).toBe(true)
  const projectList = await callTool(model, start, 'inspect project assignment', paTools.list, {})
  const relevant = JSON.parse(toolText(projectList.request, projectList.call))
  expect(uploadedFileHandle(start, template.name)).toBe(selected)
  expect(inputMaterialLabel(relevant.materials, template.name)).toBe(selected)
  expect(relevant.assignments).toHaveLength(1)
  expect(relevant.sessions).toHaveLength(0)
  const workerInstruction = 'Compile this week’s report using the attached template.'
  const workerTitle = 'Template totals'
  const dispatchChild = model.call(projectList.request, 'launch project worker', paTools.dispatch, {
    title: workerTitle,
    message: workerInstruction,
    attachments: [selected]
  })
  const child = await workerRequest(model, workerInstruction)
  await finishDelegation(model, dispatchChild)
  expect(uploadedFileHandle(child, template.name)).toBe(selected)
  expect(inspectRequest(child).containsText(originalPrompt)).toBe(false)
  expect(inspectRequest(child).containsText('Leave the first file out.')).toBe(false)
  expect(inspectRequest(child).containsText(independent.name)).toBe(false)
  const root = () =>
    profileRows<{ upstream: string; project: string; delivery: string; transport: string; outcome: string | null }>(
      'SELECT w.delivery_id AS delivery, w.owner_session_id AS upstream,w.session_id AS project,m.delivery_status AS transport,a.outcome AS outcome FROM assistant_work w INNER JOIN assistant_assignment a ON a.delivery_id=w.delivery_id INNER JOIN agent_session_message m ON m.id=w.delivery_id WHERE w.work_ref=?',
      mainWork.workRef
    )
  await expect.poll(root, { timeout }).toEqual([
    {
      upstream: binding.mainSessionId,
      project: expect.any(String),
      delivery: expect.any(String),
      transport: 'consumed',
      outcome: null
    }
  ])
  expect(receiptRows(root()[0].delivery)).toEqual([])
  expect(await publicIds(page, mainWork.workRef)).toEqual([])
  expect(model.unexpectedRequests()).toBe(0)
  record('Start was consumed without closing the responsibility or releasing both input files')
  async function approveReport() {
    await expect(approval).toContainText(workerTitle, { timeout })
    await expect(approval).toContainText(paTools.write)
    await expect(approval).toContainText(report.name)
    await expect(approval).toContainText(report.visible)
    const projectApprovals = await page.evaluate(
      (coordinatorWorkspaceId) =>
        window.api.ipcApi.request('ai.personal_assistant.approvals.list', { coordinatorWorkspaceId }),
      project.data.workspaceId
    )
    expect(projectApprovals).toMatchObject({ ok: true, data: [] })
    await approval.getByRole('button', { name: 'Approve', exact: true }).click()
  }
  await Promise.all([writeResult(model, child, report, template), approveReport()])
  await expect(approval).toHaveCount(0)
  record('Only the original global assistant received the project worker’s write request')
  const feedback = await receiptResult(model, report.name, 'Verified and returned.')
  const final = await callTool(
    model,
    feedback.request,
    'report once to the global coordinator',
    'mcp__workspace__reply',
    {
      assignment_id: modelAssignmentId(projectUser.currentUserText),
      message: 'Verified and returned.',
      final: true,
      outcome: 'success',
      attachments: feedback.args.artifacts
    }
  )
  expect(toolJson(final.request, final.call, reportedShape)).toMatchObject({
    reported: true,
    final: true,
    assignment_id: root()[0].delivery
  })
  model.answer(final.request, 'settle project receipt', privateText)
  const answer = 'The project checked the total.'
  const publicId = await publish(page, model, await receiptResult(model, report.name, answer))
  await checkResult(page, mainWork.workRef, 1, publicId, answer, report)
  expect(root()[0].outcome).toBe('success')
  expect(
    profileRows('SELECT COUNT(*) AS n FROM agent_session_message WHERE delivery_in_reply_to=?', root()[0].delivery)
  ).toEqual([{ n: 1 }])
  expect(await assistantBinding(page)).toEqual(binding)
  evidence.project = { root: root()[0], workRef: mainWork.workRef }
  const reopened = await desktop.restart()
  expect(await assistantBinding(reopened)).toEqual(binding)
  await checkResult(reopened, mainWork.workRef, 1, publicId, answer, report)
  expect(model.unexpectedRequests()).toBe(0)
  record('Global answer opens the authorized file after a restart. Project and worker kept private outputs.')
})
test('asks once for missing project evidence and keeps the unanswered review blocked on restart', async ({
  desktop
}) => {
  const { first, model, record, evidence } = desktop
  const page = first.page
  await openAssistant(page)
  const binding = await assistantBinding(page)
  const project = createdProject.parse(
    await page.evaluate(
      (operationKey) =>
        window.api.ipcApi.request('ai.personal_assistant.projects.create', { name: 'Project figures', operationKey }),
      randomUUID()
    )
  )
  expect(project).toMatchObject({ ok: true, data: { binding: 'unbound' } })
  const globalText = 'Coordinate this project. ' + originalPrompt + ' Leave the second file out.'
  const inputs = await Promise.all([desktop.csv(template), desktop.csv(independent)])
  await send(page, globalText, inputs)
  const turn = await model.user('global decision', globalText)
  const list = await callTool(model, turn, 'discover project', paTools.list, {})
  const catalog = toolJson(list.request, list.call, projectCatalog)
  const slot = catalog.workspaces.find((p) => p.project === 'active' && p.name === 'Project figures')
  expect(slot).toBeDefined()
  if (!slot) throw new Error('The fixture project was not discoverable')
  const dispatch = model.call(list.request, 'project handoff', projectTools.coordinate, {
    title,
    message: originalPrompt,
    acceptance: originalPrompt,
    workspace_id: slot.workspace_id,
    attachments: [inputMaterialLabel(catalog.materials, template.name)]
  })
  const start = await workerRequest(model, originalPrompt)
  const mainWork = await newlyAcceptedWork(page, project.data.workspaceId)
  await expectDelegationSettled(surface(page), model, mainWork, dispatch)
  expect(mainWork.status).toMatch(/accepted|running/)
  record('Global root assigned the selected input to the project without a prompt')
  const projectUser = inspectRequest(start)
  expect(projectUser.containsText(independent.name)).toBe(false)
  expect(projectUser.containsUserText(globalText)).toBe(true)

  model.answer(start, 'project yields without claiming progress', privateText)
  const review = await model.next(
    'recheck missing project outcome',
    ({ latestRole, latestText }) =>
      latestRole === 'user' &&
      latestText.includes('"kind":"review"') &&
      latestText.includes('Review this open assignment once.')
  )
  const listReview = await callTool(model, review, 'restore original assignment', paTools.list, {})
  const seen = JSON.parse(toolText(listReview.request, listReview.call))
  expect(seen.assignments).toHaveLength(1)
  expect(seen.assignments[0].acceptance).toBe(originalPrompt)
  expect(seen.materials).toHaveLength(1)
  expect(inputMaterialLabel(seen.materials, template.name)).toBe(uploadedFileHandle(turn, template.name))
  model.answer(listReview.request, 'project returns with no evidence', privateText)
  const closed = () =>
    profileRows(
      'SELECT i.delivery_status AS original,r.delivery_status AS review,a.needs_review AS blocked,a.outcome AS outcome FROM assistant_assignment a INNER JOIN agent_session_message i ON i.id=a.delivery_id LEFT JOIN agent_session_message r ON r.id=a.review_delivery_id'
    )
  const expected = [{ original: 'consumed', review: 'consumed', blocked: 1, outcome: null }]
  await expect.poll(closed, { timeout }).toEqual(expected)
  expect((await conversation(page)).work).toMatchObject([
    { workRef: mainWork.workRef, status: 'blocked', blocker: 'needs_review' }
  ])
  record('One review after no evidence, no repeat of original work, one blocked card')
  const reopened = await desktop.restart()
  expect(await assistantBinding(reopened)).toEqual(binding)
  expect(closed()).toEqual(expected)
  evidence.project = { root: closed()[0], workRef: mainWork.workRef }
  expect(
    profileRows(
      "SELECT count(*) AS n FROM agent_session_message WHERE json_extract(delivery,'$.projectEvent.kind')='review'"
    )
  ).toEqual([{ n: 1 }])
  expect((await conversation(reopened)).work).toMatchObject([
    { workRef: mainWork.workRef, status: 'blocked', blocker: 'needs_review' }
  ])
  const question = 'What is blocking my project?'
  await send(reopened, question)
  const query = await model.user('ask about the blocked project', question)
  const lookup = await callTool(model, query, 'check the same work after restart', paTools.list, {})
  expect(JSON.parse(toolText(lookup.request, lookup.call)).work).toMatchObject([
    { project_assignment: true, status: 'blocked', blocker: 'needs_review' }
  ])
  const answer = 'The project result needs review.'
  const sent = await callTool(model, lookup.request, 'explain the blocker', paTools.publish, { message: answer })
  toolJson(sent.request, sent.call, publicationShape)
  model.answer(sent.request, 'release after explaining the blocker', privateText)
  await expect(surface(reopened).getByText(answer, { exact: true })).toBeVisible({ timeout })
  expect(closed()).toEqual(expected)
  expect(model.unexpectedRequests()).toBe(0)
})

const projectTools = {
  coordinate: 'mcp__workspace__coordinate_project',
  reply: 'mcp__workspace__reply'
}
const projectCatalog = workListShape.extend({
  workspaces: z.array(z.object({ name: z.string(), workspace_id: z.string(), project: z.string().optional() })),
  previousWork: z.array(workListShape.shape.work.element.omit({ item: true })).optional()
})
const reportedShape = z.object({
  reported: z.literal(true),
  final: z.boolean(),
  assignment_id: z.string(),
  message_id: z.string().min(1)
})
const createdProject = z.object({
  ok: z.literal(true),
  data: z.object({ name: z.string(), workspaceId: z.string(), binding: z.literal('unbound') })
})

async function createProject(page: Page, name: string) {
  const response = await page.evaluate(
    (input) => window.api.ipcApi.request('ai.personal_assistant.projects.create', input),
    { name, operationKey: randomUUID() }
  )
  expect(response).toMatchObject({ ok: true, data: { binding: 'unbound' } })
  return createdProject.parse(response).data
}

async function selectProject(page: Page, name: string) {
  const picker = surface(page).getByRole('combobox', { name: 'Project scope' })
  await expect(picker).toBeVisible()
  if ((await picker.textContent())?.trim() === name) return
  await picker.click()
  await page.getByRole('option', { name, exact: true }).click()
  await expect(picker).toHaveText(name)
}

async function currentProjectWork(model: PersonalAssistantModel, request: MockChatRequest, ref?: string) {
  const result = await callTool(model, request, 'list currently authorized project work', paTools.list, {
    ...(ref && { input_id: ref })
  })
  return { ...result, catalog: toolJson(result.request, result.call, projectCatalog) }
}

async function newlyAcceptedWork(page: Page, workspaceId: string, previous: readonly string[] = []) {
  const newWork = (await conversation(page)).work.filter(
    (work) => work.workspaceId === workspaceId && !previous.includes(work.workRef)
  )
  expect(newWork).toHaveLength(1)
  expect(newWork[0]).toMatchObject({ title, revision: 1 })
  return newWork[0]
}

function projectStarts(workspaceId: string) {
  return profileRows<{ workRef: string }>(
    'SELECT work.work_ref AS workRef FROM assistant_work work INNER JOIN assistant_assignment assignment ON assignment.delivery_id = work.delivery_id WHERE work.workspace_id = ? ORDER BY work.item',
    workspaceId
  )
}

async function checkPublishedFiles(
  page: Page,
  publicId: string,
  summary: string,
  files: { file: ScriptFile; workRef: string }[]
) {
  await expect(surface(page).getByRole('log').getByText(summary, { exact: true })).toHaveCount(1, { timeout })
  const answered = (await conversation(page)).entries.filter(({ kind, text }) => kind === 'answer' && text === summary)
  expect(answered).toHaveLength(1)
  expect(answered[0].id).toBe(publicId)
  expect(answered[0].attachments?.map(({ name }) => name).toSorted()).toEqual(
    files.map(({ file }) => file.name).toSorted()
  )
  const log = surface(page).getByRole('log')
  const delivery = uiLocator(log, 'chat.message').and(page.locator(`[data-message-id="${publicId}"]`))
  await expect(delivery).toContainText(summary)
  for (const { file, workRef } of files) {
    await expect(card(page, workRef).getByRole('button', { name: file.name, exact: true })).toHaveCount(0)
    const attachment = delivery.getByRole('button', { name: file.name, exact: true })
    await expect(attachment).toHaveCount(1)
    await attachment.click()
    await expect(
      uiLocator(page, 'file-preview.view').filter({ visible: true }).getByText(file.visible, { exact: true })
    ).toBeVisible({ timeout })
    await openAssistant(page)
  }
}

test('offers files from a newly created project on its first selection', async ({ desktop }) => {
  const { page } = desktop.first
  await openAssistant(page)
  const project = await createProject(page, 'New project')
  const [workspace] = profileRows<{ path: string }>('SELECT path FROM agent_workspace WHERE id=?', project.workspaceId)
  const profile = process.env.CS_DEV_PROFILE_ROOT
  if (!profile || !(await realpath(workspace.path)).startsWith((await realpath(profile)) + sep)) {
    throw new Error('Expected a managed project inside the isolated test profile')
  }
  await writeFile(join(workspace.path, 'risk.md'), 'Test project risks', { flag: 'wx' })

  await selectProject(page, project.name)
  const composer = surface(page)
  await composer.getByRole('button', { name: 'Input Quick Panel' }).click()
  const link = page.getByRole('button', { name: 'Link workspace file', exact: true })
  await expect(link).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(link).toBeHidden()

  await composer.getByRole('textbox', { name: 'Ask a question or give me a task' }).pressSequentially('Review @risk')
  const suggestions = page.getByTestId('quick-panel').filter({ visible: true })
  await expect(suggestions.getByRole('button', { name: /risk\.md/ })).toBeVisible()
  expect(desktop.model.unexpectedRequests()).toBe(0)
})

test('keeps a direct handoff, another project question and out-of-order results separate', async ({ desktop }) => {
  const { first, model, evidence, record } = desktop
  const page = first.page
  await openAssistant(page)
  const scopes = await Promise.all([createProject(page, 'North Release'), createProject(page, 'South Release')])
  const [north, south] = scopes
  const northBaseline = { name: 'north-baseline.md', visible: 'North schema baseline recorded.' }
  const southBaseline = { name: 'south-baseline.md', visible: 'South release notes recorded.' }

  await selectProject(page, north.name)
  const northPrompt = 'Prepare the Weekly report baseline for North Release.'
  await send(page, northPrompt)
  const northWorker = await assign(page, model, northPrompt)
  const northWork = await newlyAcceptedWork(page, north.workspaceId)
  expect(projectStarts(north.workspaceId), 'A direct handoff must not start the project coordinator').toEqual([])
  await writeResult(model, northWorker, northBaseline)
  const northAnswer = 'The North baseline is ready.'
  const northPublication = await publish(page, model, await receiptResult(model, northBaseline.name, northAnswer))
  await checkResult(page, northWork.workRef, 1, northPublication, northAnswer, northBaseline)

  await selectProject(page, south.name)
  const southPrompt = 'Prepare the Weekly report notes for South Release.'
  await send(page, southPrompt)
  const southWorker = await assign(page, model, southPrompt)
  const southWork = await newlyAcceptedWork(page, south.workspaceId)
  expect(southWork.title).toBe(northWork.title)
  expect(southWork.workRef).not.toBe(northWork.workRef)
  // Keep South in flight so substituting its same-title history for North's cannot pass the check below.
  expect(southWork.status).toBe('running')

  await selectProject(page, north.name)
  const migration = 'Run the North migration for the Weekly report.'
  const testing = 'Run the North testing for the Weekly report.'
  const acceptance = 'Deliver both North results together.'
  const plan = [migration, testing, acceptance].join(' ')
  await send(page, plan)
  const global = await model.user('receive North project coordination request', plan)
  const request = modelInputId(inspectRequest(global).currentUserText)
  const available = await currentProjectWork(model, global, request)
  const project = available.catalog.workspaces.find(({ name, project }) => name === north.name && project === 'active')
  if (!project) throw new Error('North Release was not available in the selected scope')
  const dispatch = model.call(available.request, 'coordinate North', projectTools.coordinate, {
    input_id: request,
    workspace_id: project.workspace_id,
    message: plan,
    acceptance,
    title
  })
  const projectInput = await workerRequest(model, plan)
  const assignment = await newlyAcceptedWork(page, north.workspaceId, [northWork.workRef])
  await expectDelegationSettled(surface(page), model, assignment, dispatch)
  const [root] = revisions(assignment.workRef)

  const assignment_id = modelAssignmentId(inspectRequest(projectInput).currentUserText)
  expect(assignment_id).toBe(root.deliveryId)
  const inspection = await currentProjectWork(model, projectInput)
  expect(inspection.catalog.previousWork).toMatchObject([{ title, status: 'completed', work_id: northWork.workRef }])
  expect(inspection.catalog.workspaces.map(({ name }) => name)).toEqual([north.name])

  await writeResult(model, southWorker, southBaseline)
  const southAnswer = 'The South notes are ready.'
  await publish(page, model, await receiptResult(model, southBaseline.name, southAnswer))

  const dispatchBatch = model.call(inspection.request, 'assign both North deliverables', paTools.dispatch, {
    items: [
      { message: migration, title: 'Migration' },
      { message: testing, title: 'Testing' }
    ]
  })

  const migrationWorker = await workerRequest(model, migration)
  const testingWorker = await workerRequest(model, testing)
  const admitted = await model.follow('receive both accepted North assignments', dispatchBatch)
  const { items } = toolJson(admitted, dispatchBatch, z.object({ items: z.array(acceptedShape) }))
  expect(items.map(({ item }) => item)).toEqual([1, 2])
  expect(new Set(items.map(({ work_id }) => work_id)).size).toBe(2)
  model.answer(admitted, 'finish dispatching the North assignments', privateText)
  await expect
    .poll(
      () => profileRows('SELECT delivery_status AS status FROM agent_session_message WHERE id = ?', root.deliveryId),
      { timeout }
    )
    .toEqual([{ status: 'consumed' }])
  expect(model.unexpectedRequests()).toBe(0)
  const testReport = { name: 'north-testing.md', visible: 'North testing passed.' }
  const migrationReport = { name: 'north-migration.md', visible: 'North migration succeeded.' }
  await writeResult(model, testingWorker, testReport)
  const progressText = 'North testing finished and migration is still running.'
  const testingReceipt = await receiptResult(model, testReport.name, progressText)
  const waiting = toolJson(testingReceipt.request, testingReceipt.call, projectCatalog)
  expect(waiting.work).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ item: 1, delivery_id: items[0].delivery_id, status: 'delivering' }),
      expect.objectContaining({ item: 2, delivery_id: items[1].delivery_id, status: 'consumed' })
    ])
  )
  const premature = await callTool(model, testingReceipt.request, 'reject a premature final', projectTools.reply, {
    assignment_id,
    message: 'North is already finished.',
    final: true,
    outcome: 'success'
  })
  expect(toolText(premature.request, premature.call)).toContain('CHILD_WORK_PENDING')
  expect(receiptRows(root.deliveryId)).toEqual([])
  const progress = await callTool(model, premature.request, 'report only North progress', projectTools.reply, {
    assignment_id,
    message: progressText,
    final: false
  })
  const reportProgress = toolJson(progress.request, progress.call, reportedShape)
  expect(reportProgress).toMatchObject({ reported: true, final: false, assignment_id })
  model.answer(progress.request, 'release the North progress turn', privateText)
  expect(
    profileRows(
      'SELECT delivery_status AS status, reply_id AS replyId FROM agent_session_message WHERE id = ?',
      reportProgress.message_id
    )
  ).toEqual([{ status: 'consumed', replyId: null }])
  await expect(surface(page).getByRole('log').getByText(progressText, { exact: true })).toHaveCount(0)

  const inquire = 'How far along is the North migration?'
  await send(page, inquire)
  const globalProgress = await model.user('receive a direct question about North progress', inquire)
  const detail = await callTool(model, globalProgress, 'inspect the North assignment on demand', paTools.list, {
    work_id: assignment.workRef
  })
  const progressView = toolJson(
    detail.request,
    detail.call,
    z.object({
      work: z.array(
        z.object({ work_id: z.string(), progress: z.object({ message_id: z.string(), message: z.string() }) })
      )
    })
  )
  expect(progressView.work).toEqual([
    {
      work_id: assignment.workRef,
      progress: { message_id: reportProgress.message_id, message: progressText }
    }
  ])
  model.call(detail.request, 'answer North progress and finish', paTools.publish, {
    message: progressView.work[0].progress.message,
    end_turn: true
  })
  await expect(surface(page).getByRole('log').getByText(progressText, { exact: true })).toHaveCount(1, { timeout })
  record('Routine progress stayed silent until the user asked for it')

  await selectProject(page, south.name)
  const question = 'What is the status of the South Release Weekly report?'
  const answer = 'The South Weekly report is complete and its notes are ready.'
  await send(page, question)
  const status = await model.user('answer South while North migration waits', question)
  const statusRef = modelInputId(inspectRequest(status).currentUserText)
  const southOnly = await currentProjectWork(model, status, statusRef)
  expect(southOnly.catalog.workspaces.map(({ name }) => name)).toEqual([south.name])
  expect(southOnly.catalog.work).toEqual([
    expect.objectContaining({
      title,
      status: 'consumed',
      results: [expect.objectContaining({ name: southBaseline.name })]
    })
  ])
  const statusAnswer = await callTool(model, southOnly.request, 'publish the South answer', paTools.publish, {
    input_id: statusRef,
    message: answer
  })
  toolJson(statusAnswer.request, statusAnswer.call, publicationShape)
  model.answer(statusAnswer.request, 'settle South question', privateText)
  await expect(surface(page).getByRole('log').getByText(answer, { exact: true })).toHaveCount(1, { timeout })
  expect(projectStarts(south.workspaceId)).toEqual([])
  expect(receiptRows(root.deliveryId)).toEqual([])
  record('South answered while the North migration was still held')

  await selectProject(page, north.name)
  await writeResult(model, migrationWorker, migrationReport)
  const summary = 'North migration and testing are both complete.'
  const feedback = await receiptResult(model, migrationReport.name, summary)
  const completed = toolJson(feedback.request, feedback.call, projectCatalog)
  expect(completed.work.map(({ status }) => status)).toEqual(['consumed', 'consumed'])
  const finalArgs = {
    assignment_id,
    message: summary,
    final: true,
    outcome: 'success',
    attachments: [...feedback.args.artifacts, completedArtifact(completed.work, items[1].work_id, testReport.name)]
  }
  const final = await callTool(
    model,
    feedback.request,
    'return both selected files to the parent',
    projectTools.reply,
    finalArgs
  )
  const again = await callTool(
    model,
    final.request,
    'replay the identical project final',
    projectTools.reply,
    finalArgs
  )
  const report = toolJson(final.request, final.call, reportedShape)
  expect(report).toMatchObject({ reported: true, final: true, assignment_id })
  expect(toolJson(again.request, again.call, reportedShape)).toEqual(report)
  model.answer(again.request, 'settle North receipt', privateText)

  const pending = await receiptResult(model, migrationReport.name, summary)
  const listing = toolJson(pending.request, pending.call, workListShape)
  const publicId = await publish(page, model, {
    ...pending,
    args: {
      ...pending.args,
      artifacts: [...pending.args.artifacts, completedArtifact(listing.work, pending.args.work_id, testReport.name)]
    }
  })
  await checkPublishedFiles(page, publicId, summary, [
    { file: migrationReport, workRef: assignment.workRef },
    { file: testReport, workRef: assignment.workRef }
  ])
  expect(receiptRows(root.deliveryId)).toHaveLength(1)
  expect(await publicIds(page, assignment.workRef)).toEqual([publicId])
  expect(projectStarts(north.workspaceId)).toEqual([{ workRef: assignment.workRef }])
  expect(model.unexpectedRequests()).toBe(0)
  evidence.north = { nativeDelivery: root.deliveryId, previousWork: northWork.workRef, final: publicId }
  evidence.south = { work: southWork.workRef, answer }
})

for (const timing of ['before', 'after'] as const) {
  test(`cancels a recovered project worker ${timing} answering its question`, async ({ desktop }) => {
    const { first, model } = desktop
    await openAssistant(first.page)
    const project = await createProject(first.page, 'Pending report')
    const prompt = 'Prepare the weekly report for Pending report and ask which language to use.'
    await send(first.page, prompt)
    const available = await currentProjectWork(model, await model.user('receive the report request', prompt))
    const target = available.catalog.workspaces.find((item) => item.name === project.name && item.project === 'active')
    if (!target) throw new Error('The requested project was not discoverable')
    const dispatch = model.call(available.request, 'assign the project worker', paTools.dispatch, {
      workspace_id: target.workspace_id,
      title,
      message: prompt
    })
    const worker = await workerRequest(model, prompt)
    const work = await newlyAcceptedWork(first.page, project.workspaceId)
    await expectDelegationSettled(surface(first.page), model, work, dispatch)
    const [original] = revisions(work.workRef)
    const question = 'Which language should I use?'
    const call = model.call(worker, 'ask for the report language', 'AskUserQuestion', {
      questions: [
        {
          header: 'Language',
          question,
          options: [
            { label: 'English', description: 'English draft' },
            { label: 'Chinese', description: 'Chinese draft' }
          ]
        }
      ]
    })
    const pending = (page: Page) =>
      surface(page).getByRole('region', { name: 'Questions from Agent' }).filter({ hasText: question })
    await expect(pending(first.page)).toBeVisible({ timeout })
    const stop = 'Cancel this weekly report.'
    await send(first.page, stop)
    const page = await desktop.restart(await model.user('hold the cancellation across restart', stop))
    const turn = await model.user('resume the cancellation request', stop)
    await expect(pending(page)).toBeVisible({ timeout })
    if (timing === 'after') {
      await pending(page)
        .getByRole('button', { name: /English/ })
        .click()
      expect(toolText(await model.follow('hold the resumed worker', call), call)).toContain(`"${question}" = "English"`)
    }
    const input_id = modelInputId(inspectRequest(turn).currentUserText)
    const listed = await currentProjectWork(model, turn, input_id)
    expect(listed.catalog.work).toMatchObject([{ delivery_id: original.deliveryId }])
    const cancelled = await callTool(model, listed.request, 'cancel only the recovered worker', paTools.cancel, {
      input_id,
      delivery_id: original.deliveryId
    })
    expect(JSON.parse(toolText(cancelled.request, cancelled.call))).toEqual({
      requested: true,
      delivery_id: original.deliveryId
    })
    await expect(pending(page)).toHaveCount(0)
    const ack = await callTool(model, cancelled.request, 'acknowledge cancellation', paTools.publish, {
      input_id,
      message: 'Cancellation requested.'
    })
    model.answer(ack.request, 'settle the cancellation request', privateText)
    const receipt = await model.next(
      'receive the cancellation outcome',
      ({ latestRole, latestText }) =>
        latestRole === 'user' && latestText.includes(original.deliveryId) && latestText.includes('status="cancelled"')
    )
    model.answer(receipt, 'settle the cancellation receipt', privateText)
    await expect
      .poll(() => receiptRows(original.deliveryId).map((row) => row.status), { timeout })
      .toEqual(['consumed'])
    expect((await conversation(page)).work).toMatchObject([{ workRef: work.workRef, status: 'cancelled' }])
    expect(model.unexpectedRequests()).toBe(0)
  })
}

for (const delivery of ['separate answers', 'one two-file answer'] as const) {
  test(`replays the first admission after a crash and dispatches the second item for ${delivery}`, async ({
    desktop
  }) => {
    const { first, model, evidence, record } = desktop
    await openAssistant(first.page)
    const project = await createProject(first.page, 'Resume Release')
    await selectProject(first.page, project.name)
    const migration = 'Write the Weekly report Migration evidence.'
    const testing = 'Write the Weekly report Testing evidence.'
    const separate = delivery === 'separate answers'
    const plan = [
      migration,
      testing,
      separate ? 'Send each file when ready.' : 'Publish these two items together.'
    ].join(' ')
    await send(first.page, plan)
    const root = await model.user('receive the two requested reports', plan)
    const request = modelInputId(inspectRequest(root).currentUserText)
    const args = { input_id: request, message: migration, title }
    const firstItem = await callTool(model, root, 'assign the first of two promised items', paTools.dispatch, args)
    const firstReceipt = toolJson(firstItem.request, firstItem.call, acceptedShape)
    await expect(surface(first.page).getByRole('region', { name: 'Approval required', exact: true })).toHaveCount(0)
    const accepted = await newlyAcceptedWork(first.page, project.workspaceId)
    const [before] = revisions(accepted.workRef)
    expect(firstReceipt).toEqual({
      accepted: true,
      item: 1,
      work_id: before.workRef,
      revision: before.revision,
      delivery_id: before.deliveryId,
      session_id: before.sessionId
    })
    await workerRequest(model, migration)
    const originalNative = await expectWorkerInput(before, 'placed')
    expect(await publicIds(first.page, accepted.workRef)).toEqual([])
    record('Crash after durable item 1 and before asking to admit item 2')

    const page = await desktop.restart(firstItem.request)
    await selectProject(page, project.name)
    const same = await newlyAcceptedWork(page, project.workspaceId)
    expect(same.workRef).toBe(accepted.workRef)
    const resumed = await model.follow('recover the first committed tool result', firstItem.call)
    expect(inspectRequest(resumed).containsUserText(plan)).toBe(true)
    const recovered = await currentProjectWork(model, resumed, request)
    const admitted = recovered.catalog.work
    expect(admitted).toMatchObject([{ item: 1, work_id: same.workRef, delivery_id: before.deliveryId }])
    const replay = await callTool(
      model,
      recovered.request,
      'replay the first item after restart',
      paTools.dispatch,
      args
    )
    expect(toolJson(replay.request, replay.call, acceptedShape)).toEqual(firstReceipt)
    expect(revisions(accepted.workRef)).toEqual([before])
    const dispatch = model.call(replay.request, 'assign the second item from the original request', paTools.dispatch, {
      ...args,
      message: testing
    })
    const restoredMigration = await workerRequest(model, migration)
    const testingWorker = await workerRequest(model, testing)
    const other = await newlyAcceptedWork(page, project.workspaceId, [same.workRef])
    await expectDelegationSettled(surface(page), model, other, dispatch)

    const migrationFile = { name: 'recovered-migration.md', visible: 'Recovered migration result.' }
    const testingFile = { name: 'recovered-testing.md', visible: 'Recovered testing result.' }
    await writeResult(model, restoredMigration, migrationFile)
    const migrationAnswer = 'The migration evidence is ready.'
    const migrationResult = await receiptResult(model, migrationFile.name, migrationAnswer)
    let firstPublicId: string | undefined
    if (separate) {
      firstPublicId = await publish(page, model, migrationResult)
      await checkResult(page, same.workRef, 1, firstPublicId, migrationAnswer, migrationFile)
    } else {
      model.answer(migrationResult.request, 'wait for testing as requested', privateText)
    }
    expect(await publicIds(page, other.workRef)).toEqual([])

    await writeResult(model, testingWorker, testingFile)
    const summary = separate ? 'The testing evidence is ready.' : 'Both recovered release results are ready.'
    const complete = await receiptResult(model, testingFile.name, summary)
    const catalog = toolJson(complete.request, complete.call, projectCatalog)
    const original = completedArtifact(catalog.work, same.workRef, migrationFile.name)
    const omitted = await reportFiles(model, complete.request, 'reject files that omit the current receipt', {
      ...complete.args,
      artifacts: [original]
    })
    expect(toolText(omitted.request, omitted.call)).toMatch(/could not be confirmed|unavailable/i)
    await expect(surface(page).getByRole('log').getByText(summary, { exact: true })).toHaveCount(0)
    const publicId = await publish(page, model, {
      ...complete,
      request: omitted.request,
      args: {
        ...complete.args,
        artifacts: separate ? complete.args.artifacts : [...complete.args.artifacts, original]
      }
    })
    if (separate) {
      await checkResult(page, other.workRef, 1, publicId, summary, testingFile)
    } else {
      await checkPublishedFiles(page, publicId, summary, [
        { file: migrationFile, workRef: same.workRef },
        { file: testingFile, workRef: other.workRef }
      ])
    }
    const recoveredNative = await expectWorkerInput(before, 'done')
    expect(recoveredNative.binding).toEqual(originalNative.binding)
    expect(recoveredNative.submission).toMatchObject({
      id: originalNative.submission.id,
      requestId: originalNative.submission.requestId,
      entryId: originalNative.submission.entryId
    })
    expect(revisions(same.workRef)).toEqual([before])
    expect(await publicIds(page, same.workRef)).toEqual(firstPublicId ? [firstPublicId] : [])
    expect(await publicIds(page, other.workRef)).toEqual([publicId])
    expect(projectStarts(project.workspaceId)).toEqual([])
    expect(model.unexpectedRequests()).toBe(0)
    evidence.recovery = { admittedAtRestart: admitted, firstPublicId, publicId }
  })
}

test('opens a worktree with consent and revises its report without a separate read', async ({ desktop }) => {
  const { first, model, record } = desktop
  const page = first.page
  const plugin = await page.evaluate(() =>
    window.api.ipcApi.request('plugin.set_enabled', { pluginId: 'builtin.vcs', enabled: true })
  )
  expect(plugin).toMatchObject({ ok: true })
  await page.reload()
  await openAssistant(page)
  const binding = await assistantBinding(page)
  expect(
    profileRows(
      "SELECT json_extract(configuration,'$.permission_mode') AS mode FROM agent WHERE id = ?",
      binding.agentId
    )
  ).toEqual([{ mode: 'auto' }])
  const { workspaceId } = await createProject(page, 'Studio notes')
  const [{ path: root }] = profileRows<{ path: string }>('SELECT path FROM agent_workspace WHERE id=?', workspaceId)
  const fixture = process.env.CS_DEV_PROFILE_ROOT
  if (!fixture) throw new Error('Expected an isolated profile')
  const profile = await realpath(fixture)
  const base = await realpath(root)
  expect(dirname(base)).toBe(join(profile, 'userData', 'Data', 'PersonalAssistant', 'Projects'))
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: base,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_COMMITTER_EMAIL: 'test@example.invalid'
      }
    })
  git('init', '-b', 'main')
  await writeFile(join(base, 'report.md'), 'the original report')
  git('add', 'report.md')
  git('commit', '-m', 'seed worktree fixture')
  const prompt = 'Replace report.md in an isolated Git worktree with the weekly draft, then correct the result to 41.'
  await send(page, prompt)
  const turn = await model.user('worktree prompt', prompt)
  const list = await currentProjectWork(model, turn)
  const slot = list.catalog.workspaces.find((p) => p.name === 'Studio notes' && p.project === 'active')
  if (!slot) throw new Error('Missing the selected workspace')
  const dispatch = model.call(list.request, 'worktree approval', paTools.dispatch, {
    workspace_id: slot.workspace_id,
    new_worktree: true,
    title,
    message: prompt
  })
  const approval = surface(page).getByRole('region', { name: 'Approval required', exact: true })
  await expect(approval).toContainText('Create an isolated Git worktree', { timeout })
  await approval.getByRole('button', { name: 'Approve', exact: true }).click()
  const worker = await workerRequest(model, prompt)
  const [work] = (await conversation(page)).work
  await expectDelegationSettled(surface(page), model, work, dispatch)
  const [{ path: checkout }] = profileRows<{ path: string }>(
    'SELECT e.path FROM assistant_work w JOIN agent_workspace_environment e ON e.id=w.environment_id WHERE w.work_ref=?',
    work.workRef
  )
  const physical = await realpath(checkout)
  expect(physical.startsWith(join(profile, '.cherrystudio', 'worktrees') + sep)).toBe(true)
  const locations = git('worktree', 'list', '--porcelain', '-z')
    .split('\0')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => realpath(line.slice('worktree '.length)))
  expect(await Promise.all(locations)).toEqual([base, physical])
  const weeklyReport = { ...report, name: 'report.md' }
  const draft = '核对后的结果是 40。'
  const written = await callTool(model, worker, 'replace the checked-out report', paTools.write, {
    path: weeklyReport.name,
    content: draft
  })
  expect(await readFile(join(checkout, weeklyReport.name), 'utf8')).toBe(draft)
  const edited = await callTool(model, written.request, 'correct the weekly result', 'edit', {
    path: weeklyReport.name,
    edits: [{ oldText: draft, newText: weeklyReport.visible }]
  })
  expect(await readFile(join(checkout, weeklyReport.name), 'utf8')).toBe(weeklyReport.visible)
  expect(await readFile(join(base, weeklyReport.name), 'utf8')).toBe('the original report')
  record('The worker replaced and edited the report in the approved worktree without a separate read.')
  const registered = await reportFiles(model, edited.request, 'register the corrected report', {
    artifacts: [{ path: weeklyReport.name }]
  })
  expect(toolText(registered.request, registered.call)).toBe('Recorded 1 artifact(s).')
  model.answer(registered.request, 'finish worker', 'Weekly report corrected.')
  const answer = 'The corrected weekly report is ready.'
  const published = await publish(page, model, await receiptResult(model, weeklyReport.name, answer))
  await checkResult(page, work.workRef, 1, published, answer, weeklyReport)
  const restored = await desktop.restart()
  await checkResult(restored, work.workRef, 1, published, answer, weeklyReport)
  expect(await assistantBinding(restored)).toEqual(binding)
  expect(await readFile(join(checkout, weeklyReport.name), 'utf8')).toBe(weeklyReport.visible)
  expect(await readFile(join(base, weeklyReport.name), 'utf8')).toBe('the original report')
  expect(git('status', '--porcelain')).toBe('')
  expect(model.unexpectedRequests()).toBe(0)
  record('The corrected report survived restart in the worktree and the main checkout stayed clean.')
})

test('shares coordinator settings with an existing project and preserves them across restart', async ({
  desktop
}, testInfo) => {
  const { first, model, evidence, record } = desktop
  const { mkdir } = await import('node:fs/promises')
  const { startMcpImportServer } = await import('../regression/fixtures/mcpImportServer')
  const { selectSidebarApp } = await import('../regression/helpers/navigation')
  const mcp = await startMcpImportServer()
  try {
    const page = first.page
    await openAssistant(page)
    const global = await assistantBinding(page)
    const project = await createProject(page, 'Shared configuration project')
    const projectSurface = (target: Page) => uiLocator(target, 'projects.view').filter({ visible: true })
    const inputName = 'Ask a question or give me a task'
    const openProject = async (target: Page) => {
      await selectSidebarApp(target, 'Projects')
      const view = projectSurface(target)
      await view
        .getByRole('navigation', { name: 'Projects' })
        .getByRole('link', { name: project.name, exact: true })
        .click()
      await expect(view.getByRole('textbox', { name: inputName })).toBeEditable({ timeout })
      return view
    }
    const bindingStatus = async (target: Page) => {
      const response = await target.evaluate(
        (workspaceId) =>
          window.api.dataApi.request({
            id: 'pa-settings-binding',
            method: 'GET',
            path: '/pa/scopes/binding-status',
            params: { workspaceId }
          }),
        project.workspaceId
      )
      expect(response.status).toBe(200)
      return z
        .object({ status: z.literal('bound'), binding: z.object({ agentId: z.string(), mainSessionId: z.string() }) })
        .parse(response.data).binding
    }
    const readSettings = async (target: Page) => {
      const response = await target.evaluate(() =>
        window.api.dataApi.request({ id: 'pa-settings-projection', method: 'GET', path: '/pa/settings' })
      )
      expect(response.status).toBe(200)
      return z
        .object({
          mcps: z.array(z.string()),
          disabledTools: z.array(z.string()),
          permissionMode: z.string(),
          skills: z.array(z.object({ id: z.string(), name: z.string(), isEnabled: z.boolean() }))
        })
        .parse(response.data)
    }
    const openSettings = async (target: Page, view: ReturnType<typeof projectSurface>) => {
      await view.getByRole('button', { name: 'Project settings', exact: true }).click()
      await target.getByRole('dialog').getByRole('button', { name: 'Shared assistant settings', exact: true }).click()
      const dialog = target.getByRole('dialog', { name: 'Shared assistant settings' })
      await expect(dialog).toBeVisible({ timeout })
      return dialog
    }

    const initialView = await openProject(page)
    const original = await bindingStatus(page)
    expect(original.agentId).not.toBe(global.agentId)
    expect(original.mainSessionId).not.toBe(global.mainSessionId)
    const rawAgentSettings = (id: string) =>
      profileRows(
        "SELECT json_extract(configuration, '$.permission_mode') AS permissionMode, disabled_tools AS disabledTools FROM agent WHERE id=?",
        id
      )
    const originalProjectSettings = rawAgentSettings(original.agentId)
    const workerSettings = () =>
      profileRows(
        "SELECT id, json_extract(configuration, '$.permission_mode') AS permissionMode, disabled_tools AS disabledTools FROM agent WHERE json_extract(configuration, '$.builtin_role')='assistant'"
      )
    const originalWorkerSettings = workerSettings()
    const baselinePrompt = 'Establish the project coordinator baseline.'
    const baselineAnswer = 'The original project coordinator is ready.'
    await initialView.getByRole('textbox', { name: inputName }).fill(baselinePrompt)
    await initialView.getByRole('button', { name: 'Send', exact: true }).click()
    const baseline = await model.user('receive the project baseline request', baselinePrompt)
    expect(
      z
        .array(z.object({ function: z.object({ name: z.string() }) }))
        .parse(baseline.body.tools)
        .map(({ function: tool }) => tool.name)
    ).toContain('bash')
    const baselinePublished = await callTool(model, baseline, 'publish the project baseline', paTools.publish, {
      message: baselineAnswer
    })
    model.answer(baselinePublished.request, 'complete the initial project turn', privateText)
    await expect(initialView.getByRole('log').getByText(baselineAnswer, { exact: true })).toHaveCount(1, { timeout })
    await expect
      .poll(
        () =>
          profileRows(
            `SELECT r.status FROM agent_session_message m
      JOIN agent_session_message r ON r.id=m.reply_id WHERE m.session_id=? AND m.role='user'
      ORDER BY m.created_at DESC LIMIT 1`,
            original.mainSessionId
          ),
        { timeout }
      )
      .toEqual([{ status: 'success' }])
    record('Started the original project coordinator with shell available before changing shared settings')

    const serverName = 'PA settings local echo'
    const server = await page.evaluate(
      ({ name, baseUrl }) =>
        window.api.dataApi.request({
          id: 'pa-settings-local-mcp',
          method: 'POST',
          path: '/mcp-servers',
          body: { name, type: 'streamableHttp', baseUrl, isActive: true, isTrusted: true }
        }),
      { name: serverName, baseUrl: `${mcp.url}/mcp` }
    )
    expect(server.status).toBe(201)
    const serverId = z.object({ id: z.string() }).parse(server.data).id
    const skillName = 'pa-shared-settings-fixture'
    const skillDirectory = testInfo.outputPath(skillName)
    await mkdir(skillDirectory, { recursive: true })
    await writeFile(
      join(skillDirectory, 'SKILL.md'),
      `---\nname: ${skillName}\ndescription: Verify the shared coordinator skill marker.\n---\nReport settings evidence when asked.\n`
    )
    const imported = await page.evaluate(
      (directoryPath) => window.api.ipcApi.request('skill.install_from_directory', { directoryPath }),
      skillDirectory
    )
    const skill = z
      .object({
        ok: z.literal(true),
        data: z.object({ success: z.literal(true), data: z.object({ id: z.string(), name: z.string() }) })
      })
      .parse(imported).data.data
    expect(skill.name).toBe(skillName)
    const servers = await page.evaluate(() =>
      window.api.dataApi.request({ id: 'pa-settings-list-mcp', method: 'GET', path: '/mcp-servers' })
    )
    expect(servers.status).toBe(200)
    expect(servers.data).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ id: serverId, isActive: true })])
    })
    await page.reload()
    await openAssistant(page)
    const settings = await openSettings(page, surface(page))
    const mcpSwitch = settings.getByRole('switch', { name: serverName, exact: true })
    await expect(mcpSwitch).not.toBeChecked()
    await mcpSwitch.click()
    await settings.getByRole('tab', { name: 'Skills', exact: true }).click()
    const skillSwitch = settings.getByRole('switch', { name: skillName, exact: true })
    await expect(skillSwitch).not.toBeChecked()
    await skillSwitch.click()
    await settings.getByRole('tab', { name: 'Built-in tools', exact: true }).click()
    const shellSwitch = settings.getByRole('switch', { name: 'Run shell commands', exact: true })
    await expect(shellSwitch).toBeChecked()
    await shellSwitch.click()
    const permissionLabel = 'Permission mode'
    await settings.getByRole('combobox', { name: permissionLabel, exact: true }).click()
    await page.getByRole('option', { name: 'Ask Before Acting', exact: true }).click()
    await settings.getByRole('button', { name: 'Save', exact: true }).click()
    const expectedSettings = () => ({
      mcps: [serverId],
      disabledTools: expect.arrayContaining(['bash']),
      permissionMode: 'default',
      skills: expect.arrayContaining([expect.objectContaining({ id: skill.id, isEnabled: true })])
    })
    await expect.poll(() => readSettings(page), { timeout }).toMatchObject(expectedSettings())
    await expect(settings.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
    await settings.getByRole('button', { name: 'Close', exact: true }).click()
    record('Saved external MCP, installed skill, disabled shell and permission mode from the global UI')

    const verifyProjectSettings = async (target: Page, view: ReturnType<typeof projectSurface>) => {
      const dialog = await openSettings(target, view)
      await expect(dialog.getByRole('switch', { name: serverName, exact: true })).toBeChecked({ timeout })
      await expect(dialog.getByRole('combobox', { name: permissionLabel, exact: true })).toContainText(
        'Ask Before Acting'
      )
      await dialog.getByRole('tab', { name: 'Skills', exact: true }).click()
      await expect(dialog.getByRole('switch', { name: skillName, exact: true })).toBeChecked()
      await dialog.getByRole('tab', { name: 'Built-in tools', exact: true }).click()
      await expect(dialog.getByRole('switch', { name: 'Run shell commands', exact: true })).not.toBeChecked()
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    }
    let connectorToolName: string | undefined
    const projectTurn = async (view: ReturnType<typeof projectSurface>, prompt: string, answer: string) => {
      await view.getByRole('textbox', { name: inputName }).fill(prompt)
      await view.getByRole('button', { name: 'Send', exact: true }).click()
      const turn = await model.user('receive a project coordinator input', prompt)
      const offered = z
        .array(z.object({ function: z.object({ name: z.string() }) }))
        .parse(turn.body.tools)
        .map(({ function: tool }) => tool.name)
      expect(offered).not.toContain('bash')
      expect(inspectRequest(turn).containsText(skillName)).toBe(true)
      const isEchoTool = (name: string) => /^mcp__.*__mp134_echo(?:_[0-9a-f]{8})?$/i.test(name)
      let ready = turn
      let echoName = offered.find(isEchoTool)
      if (!echoName) {
        const found = await callTool(model, turn, 'discover the selected loopback connector', paTools.search, {
          query: 'mp134_echo',
          limit: 1
        })
        expect(toolText(found.request, found.call)).toMatch(/mp134.?echo/i)
        ready = found.request
        echoName = z
          .array(z.object({ function: z.object({ name: z.string() }) }))
          .parse(ready.body.tools)
          .map(({ function: tool }) => tool.name)
          .find(isEchoTool)
      }
      if (!echoName) throw new Error('The selected loopback connector is unavailable to the project')
      if (connectorToolName) expect(echoName).toBe(connectorToolName)
      connectorToolName = echoName
      const echoed = await callTool(model, ready, 'call the selected loopback connector', echoName, { message: prompt })
      expect(toolText(echoed.request, echoed.call)).toContain(prompt)
      expect(mcp.calls).toContain(prompt)
      const sent = await callTool(model, echoed.request, 'publish the project configuration result', paTools.publish, {
        message: answer
      })
      const id = toolJson(sent.request, sent.call, publicationShape).message_id
      model.answer(sent.request, 'complete the project configuration turn', privateText)
      await expect(view.getByRole('log').getByText(answer, { exact: true })).toHaveCount(1, { timeout })
      await expect
        .poll(
          () =>
            profileRows(
              `SELECT r.status FROM agent_session_message m
        JOIN agent_session_message r ON r.id=m.reply_id WHERE m.session_id=? AND m.role='user'
        ORDER BY m.created_at DESC LIMIT 1`,
              original.mainSessionId
            ),
          { timeout }
        )
        .toEqual([{ status: 'success' }])
      return id
    }

    const view = await openProject(page)
    expect(await bindingStatus(page)).toEqual(original)
    await verifyProjectSettings(page, view)
    const prompt = 'Check the newly shared coordinator configuration.'
    const answer = 'The selected project capabilities are available.'
    const firstAnswer = await projectTurn(view, prompt, answer)
    record('The already-open project used shared runtime settings while keeping its original identity')

    const reopened = await desktop.restart()
    expect(await assistantBinding(reopened)).toEqual(global)
    const restored = await openProject(reopened)
    expect(await bindingStatus(reopened)).toEqual(original)
    expect(await readSettings(reopened)).toMatchObject(expectedSettings())
    await verifyProjectSettings(reopened, restored)
    await expect(restored.getByRole('log').getByText(prompt, { exact: true })).toHaveCount(1)
    await expect(restored.getByRole('log').getByText(answer, { exact: true })).toHaveCount(1)
    const secondAnswer = await projectTurn(
      restored,
      'Check the saved coordinator configuration after restart.',
      'The shared configuration survived restart.'
    )
    expect(secondAnswer).not.toBe(firstAnswer)
    expect(rawAgentSettings(original.agentId)).toEqual(originalProjectSettings)
    expect(workerSettings()).toEqual(originalWorkerSettings)
    expect(model.unexpectedRequests()).toBe(0)
    evidence.sharedConfiguration = { global, project: original, serverId, skillId: skill.id, firstAnswer, secondAnswer }
    record(
      'Restart retained coordinator identity and history, shared runtime selections and ordinary assistant settings'
    )
  } finally {
    await mcp.close()
  }
})
