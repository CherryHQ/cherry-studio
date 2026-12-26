import { randomUUID } from 'node:crypto'

import type { Page } from '@playwright/test'
import * as z from 'zod'

import type { MockChatRequest } from '../../../helpers/http/mockChatServer'
import { expect } from './electron.fixture'
import {
  conversation,
  expectDelegationSettled,
  privateText,
  send,
  surface,
  timeout,
  title
} from './personalAssistantDesktop'
import {
  callTool,
  inspectRequest,
  isCompletion,
  modelInputId,
  modelResultVersion,
  paTools,
  type PersonalAssistantModel,
  publicationShape,
  toolJson,
  workerRequest,
  workListShape
} from './personalAssistantModel'

export const projectTools = {
  coordinate: 'mcp__workspace__coordinate_project',
  reply: 'mcp__workspace__reply'
}
export const projectCatalog = workListShape.extend({
  workspaces: z.array(z.object({ name: z.string(), workspace_id: z.string(), project: z.string().optional() })),
  previousWork: z.array(workListShape.shape.work.element.omit({ item: true })).optional()
})
export const reportedShape = z.object({
  reported: z.literal(true),
  final: z.boolean(),
  assignment_id: z.string(),
  message_id: z.string().min(1)
})
const createdProject = z.object({
  ok: z.literal(true),
  data: z.object({ name: z.string(), workspaceId: z.string(), binding: z.literal('unbound') })
})

export async function createProject(page: Page, name: string) {
  const response = await page.evaluate(
    (input) => window.api.ipcApi.request('ai.personal_assistant.projects.create', input),
    { name, operationKey: randomUUID() }
  )
  expect(response).toMatchObject({ ok: true, data: { binding: 'unbound' } })
  return createdProject.parse(response).data
}

export async function currentProjectWork(
  model: PersonalAssistantModel,
  request: MockChatRequest,
  ref?: string,
  workspaceId?: string
) {
  const result = await callTool(model, request, 'list currently authorized project work', paTools.list, {
    ...(ref && { input_id: ref }),
    ...(workspaceId && { workspace_id: workspaceId })
  })
  return { ...result, catalog: toolJson(result.request, result.call, projectCatalog) }
}

export async function discoverProject(model: PersonalAssistantModel, turn: MockChatRequest, name: string) {
  const input_id = modelInputId(inspectRequest(turn).currentUserText)
  const { catalog, request } = await currentProjectWork(model, turn, input_id)
  const target = catalog.workspaces.find(
    (row) => row.name === name && (row.project === undefined || row.project === 'active')
  )
  if (!target) throw new Error(`Project was not discoverable: ${name}`)
  return { request, input_id, workspace_id: target.workspace_id }
}

export async function delegateProject(
  page: Page,
  model: PersonalAssistantModel,
  project: { name: string; workspaceId: string },
  prompt: string,
  route: 'worker' | 'coordinator'
) {
  const previous = (await conversation(page)).work.map(({ workRef }) => workRef)
  await send(page, prompt)
  const turn = await model.user('receive the project request', prompt)
  const { request, input_id, workspace_id } = await discoverProject(model, turn, project.name)
  const tool = route === 'worker' ? paTools.dispatch : projectTools.coordinate
  const dispatch = model.call(request, `assign the project ${route}`, tool, {
    input_id,
    workspace_id,
    title,
    message: prompt,
    ...(route === 'coordinator' && { acceptance: prompt })
  })
  const worker = await workerRequest(model, prompt)
  const work = await newlyAcceptedWork(page, project.workspaceId, previous)
  await expectDelegationSettled(surface(page), model, work, dispatch)
  return { worker, work }
}

export async function publishCompletion(page: Page, model: PersonalAssistantModel, workRef: string, message: string) {
  const receipt = await model.next('receive the project result', isCompletion)
  const version = modelResultVersion(inspectRequest(receipt).currentUserText)
  expect(version).toEqual({ work_id: workRef, expected_revision: 1 })
  const sent = await callTool(model, receipt, 'publish the project result', paTools.publish, { message, ...version })
  const id = toolJson(sent.request, sent.call, publicationShape).message_id
  model.answer(sent.request, 'settle the project result', privateText)
  await expect(surface(page).getByRole('log').getByText(message, { exact: true })).toHaveCount(1, { timeout })
  return id
}

export async function newlyAcceptedWork(page: Page, workspaceId: string, previous: readonly string[] = []) {
  const newWork = (await conversation(page)).work.filter(
    (work) => work.workspaceId === workspaceId && !previous.includes(work.workRef)
  )
  expect(newWork).toHaveLength(1)
  expect(newWork[0]).toMatchObject({ title, revision: 1 })
  return newWork[0]
}

export function planCard(page: Page, instruction: string) {
  return plansPanel(page)
    .getByRole('article')
    .filter({ has: page.getByText(instruction, { exact: true }) })
}

export const plansPanel = (page: Page) => surface(page).getByRole('complementary', { name: 'Plans', exact: true })

export async function openPlans(page: Page) {
  const view = surface(page)
  const show = view.getByRole('button', { name: 'Show Sidebar', exact: true })
  const plans = view.getByRole('button', { name: 'Plans', exact: true })
  await expect(show.or(plans)).toBeVisible()
  if (await show.isVisible()) await show.click()
  await plans.click()
  await expect(plansPanel(page)).toBeVisible()
}

export async function closePlans(page: Page) {
  await plansPanel(page).getByRole('button', { name: 'Close sidebar', exact: true }).click()
  await expect(plansPanel(page)).toBeHidden()
}
