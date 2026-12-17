import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { ElectronApplication, Page } from '@playwright/test'

import { terminateExactProcess } from '../../../scripts/e2e/regression/process'
import type {
  AssistantConversation,
  PersonalAssistantBinding
} from '../../../src/shared/data/api/schemas/personalAssistant'
import { createUniqueModelId } from '../../../src/shared/data/types/model'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import type { MockChatRequest } from '../../helpers/http/mockChatServer'
import { selectSidebarApp } from '../regression/helpers/navigation'
import { closeElectronApp, expect, launchSmokeElectron, test as smoke } from './fixtures/electron.fixture'
import {
  acceptedShape,
  callTool,
  inputMaterialLabel,
  inspectRequest,
  isCompletion,
  modelReference,
  paTools,
  type PersonalAssistantModel,
  publicationShape,
  receiptResult,
  type ScriptFile,
  type SourceFile,
  startPersonalAssistantModel,
  toolJson,
  toolText,
  workerRequest,
  workListShape,
  writeResult
} from './fixtures/personalAssistantModel'
import { uiLocator } from './utils/uiLocator'

const route = '/app/personal-assistant'
const title = 'Weekly report'
const originalPrompt = 'Use only the selected template to prepare my weekly report.'
const separatePrompt = 'Prepare a separate record for the independent material.'
const template = { name: 'weekly-template.csv', marker: 'TEMPLATE_DATA', value: 41 }
const independent = { name: 'independent-material.csv', marker: 'INDEPENDENT_DATA', value: 99 }
const report = { name: 'weekly.md', visible: '核对后的结果是 41。' }
const english = { ...report, visible: 'The verified total is 41.' }
const separate = { ...report, visible: 'The independent total is 99.' }
const privateText = 'PRIVATE_PA_ROUND_COMPLETE'
const timeout = 45_000

const surface = (page: Page) => uiLocator(page, 'personal-assistant.view').filter({ visible: true })
const composer = (page: Page) => surface(page).getByRole('textbox', { name: 'Ask a question or give me a task' })
const card = (page: Page, ref: string) =>
  surface(page)
    .getByRole('article', { name: title, exact: true })
    .and(page.locator(`[data-work-ref="${ref}"]`))

async function launch() {
  const env = { ...process.env, NODE_ENV: 'development' }
  Reflect.deleteProperty(env, 'ELECTRON_RENDERER_URL')
  const app = await launchSmokeElectron({ args: ['.'], env, timeout: 60_000 })
  try {
    let page: Page | undefined
    await expect
      .poll(
        () => {
          page = app.windows().find((window) => /\/windows\/main\/index\.html(?:[?#]|$)/.test(window.url()))
          return !!page
        },
        { timeout: 60_000 }
      )
      .toBe(true)
    await page!.waitForSelector('#root', { state: 'attached', timeout: 60_000 })
    return { app, page: page! }
  } catch (error) {
    await closeElectronApp(app)
    throw error
  }
}

async function configure(page: Page, model: PersonalAssistantModel) {
  const fixtureProviderId = 'pa-smoke-loopback'
  const statuses = await page.evaluate(
    async ({ providerId, id, modelId, baseUrl, privacy }) => {
      await window.api.preference.setMultiple({
        'app.privacy.policy_version': privacy,
        'app.onboarding.provider_setup.status': 'skipped',
        'app.language': 'en-US',
        'topic.naming.enabled': false,
        'agent.input.suggestions.enabled': false
      })
      const api = window.api.dataApi
      const created = await api.request({
        id: 'pa-provider',
        method: 'POST',
        path: '/providers',
        body: {
          providerId,
          name: 'PA Smoke Model',
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: { 'openai-chat-completions': { baseUrl } },
          apiKeys: [{ id: 'loopback', key: 'loopback-only', isEnabled: true }]
        }
      })
      const enabled = await api.request({
        id: 'pa-enable',
        method: 'PATCH',
        path: `/providers/${providerId}`,
        body: { isEnabled: true }
      })
      const models = await api.request({
        id: 'pa-model',
        method: 'POST',
        path: '/models',
        body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
      })
      const agents = await api.request({
        id: 'pa-worker',
        method: 'GET',
        path: '/agents',
        params: { builtinRole: 'assistant' }
      })
      const agent = (agents.data as { items: { id: string }[] } | undefined)?.items[0]
      const updated =
        agent &&
        (await api.request({
          id: 'pa-worker-model',
          method: 'PATCH',
          path: `/agents/${agent.id}`,
          body: { model: id, configuration: { permission_mode: 'acceptEdits' } }
        }))
      if (models.status === 201) await window.api.preference.set('chat.default_model_id', id)
      return [created.status, enabled.status, models.status, agents.status, updated?.status]
    },
    {
      providerId: fixtureProviderId,
      id: createUniqueModelId(fixtureProviderId, model.modelId),
      modelId: model.modelId,
      baseUrl: model.baseUrl,
      privacy: LATEST_PRIVACY_POLICY_VERSION
    }
  )
  expect(statuses, 'The scratch PA and Cherry Assistant must use the local provider').toEqual([201, 200, 201, 200, 200])
  await page.reload()
}

const test = smoke.extend<{
  desktop: {
    first: Awaited<ReturnType<typeof launch>>
    model: PersonalAssistantModel
    restart: (held?: MockChatRequest) => Promise<Page>
    csv: (source: SourceFile) => Promise<{ path: string; name: string }>
    evidence: Record<string, unknown>
    record: (step: string) => void
  }
}>({
  desktop: async ({ isolatedEnvironment: _isolatedEnvironment }, use, testInfo) => {
    const model = await startPersonalAssistantModel()
    const steps: string[] = []
    const record = (step: string) => steps.push(step)
    const evidence: Record<string, unknown> = { route, modelType: 'pi-durable / openai-chat-completions', steps }
    let running: ElectronApplication | undefined
    try {
      const first = await launch()
      running = first.app
      await configure(first.page, model)
      record('Isolated desktop and loopback models configured')
      await use({
        first,
        model,
        evidence,
        record,
        async restart(held) {
          if (held) await crash(running!, held)
          else await closeElectronApp(running!)
          running = undefined
          const next = await launch()
          running = next.app
          await openAssistant(next.page)
          record('Reopened Personal Assistant in the same profile')
          return next.page
        },
        async csv({ name, marker, value }) {
          const path = testInfo.outputPath(name)
          await writeFile(path, `metric,value\n${marker},${value}\n`)
          return { path, name }
        }
      })
    } finally {
      try {
        try {
          await model.close()
        } finally {
          if (running) await closeElectronApp(running)
        }
      } finally {
        const path = testInfo.outputPath('evidence.json')
        const errors = testInfo.errors.map(
          ({ message }) => /^([A-Za-z]*Error):/.exec(message ?? '')?.[1] ?? 'Assertion'
        )
        await writeFile(
          path,
          JSON.stringify({ ...evidence, status: testInfo.status, errors, model: model.evidence }, null, 2)
        )
        await testInfo.attach('personal-assistant-evidence', { path, contentType: 'application/json' })
      }
    }
  }
})
test.use({ trace: 'off' })

async function openAssistant(page: Page) {
  await selectSidebarApp(page, 'Personal Assistant')
  await expect(composer(page)).toBeEditable({ timeout })
}

async function openSecond({ app, page }: Awaited<ReturnType<typeof launch>>) {
  await Promise.all([
    openAssistant(page),
    page
      .evaluate(
        ({ id, path }) =>
          window.api.ipcApi.request('tab.detach', { id, url: path, title: 'Personal Assistant', type: 'route' }),
        { id: randomUUID(), path: route }
      )
      .then((response) => expect(response).toMatchObject({ ok: true }))
  ])
  let other: Page | undefined
  await expect
    .poll(
      async () => {
        for (const candidate of app.windows()) {
          if (candidate.url().includes('/windows/subWindow/') && (await composer(candidate).isEditable())) {
            other = candidate
            return true
          }
        }
        return false
      },
      { timeout }
    )
    .toBe(true)
  return other!
}

async function conversation(page: Page) {
  const result = await page.evaluate(() =>
    window.api.dataApi.request({
      id: 'pa-public-conversation',
      method: 'GET',
      path: '/pa/conversation'
    })
  )
  expect(result.status).toBe(200)
  return result.data as AssistantConversation
}

async function assistantBinding(page: Page) {
  const result = await page.evaluate(() =>
    window.api.dataApi.request({
      id: 'pa-bound-scope',
      method: 'POST',
      path: '/pa/scopes/ensure'
    })
  )
  expect(result.status).toBe(201)
  return result.data as PersonalAssistantBinding
}

async function send(page: Page, text: string, files: { path: string; name: string }[] = []) {
  const input = composer(page)
  await expect(input).toHaveCount(1)
  await input.fill(text)
  if (files.length) {
    const session = await page.context().newCDPSession(page)
    try {
      const bounds = await input.boundingBox()
      if (!bounds) throw new Error('The Personal Assistant input is outside the current window')
      for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
        await session.send('Input.dispatchDragEvent', {
          type,
          x: bounds.x + bounds.width / 2,
          y: bounds.y + bounds.height / 2,
          data: { items: [], files: files.map(({ path }) => path), dragOperationsMask: 1 }
        })
      }
    } finally {
      await session.detach()
    }
    for (const { name } of files) await expect(input.getByText(name, { exact: true })).toBeVisible()
  }
  await surface(page).getByRole('button', { name: 'Send', exact: true }).click()
  await expect(input).toHaveText('')
}

function profileDataDirectory() {
  const root = process.env.CS_DEV_PROFILE_ROOT
  if (!root) throw new Error('Expected the smoke fixture’s isolated profile')
  return join(root, 'userData', 'Data')
}

function readRows<T>(databasePath: string, sql: string, ...parameters: string[]): T[] {
  const database = new DatabaseSync(databasePath, { readOnly: true, timeout: 1_000 })
  try {
    return database.prepare(sql).all(...parameters) as T[]
  } finally {
    database.close()
  }
}

function profileRows<T>(sql: string, ...parameters: string[]): T[] {
  return readRows(join(profileDataDirectory(), 'cherrystudio.sqlite'), sql, ...parameters)
}

type Revision = {
  workRef: string
  revision: number
  sessionId: string
  deliveryId: string
  ownerSessionId: string
}

function revisions(ref: string) {
  return profileRows<Revision>(
    `
    SELECT work_ref AS workRef, revision, session_id AS sessionId, delivery_id AS deliveryId,
           owner_session_id AS ownerSessionId FROM assistant_work WHERE work_ref = ? ORDER BY revision
  `,
    ref
  )
}

function receiptRows(id: string) {
  return profileRows<{ id: string; sessionId: string; status: string }>(
    `
    SELECT id, session_id AS sessionId, delivery_status AS status FROM agent_session_message
     WHERE delivery_in_reply_to = ?
  `,
    id
  )
}

type InputBinding = { contextId: string; storeId: string; threadId: string; replyId: string; fileName: string }
type StoredSubmission = {
  id: string
  requestId: string
  status: string
  entryId: string | null
  answerId: string | null
  placements: number
}

function workerInput(work: Revision) {
  const [binding] = profileRows<InputBinding>(
    `
    SELECT c.id AS contextId, c.durable_store_id AS storeId, c.native_thread_id AS threadId,
           m.reply_id AS replyId, s.file_name AS fileName
      FROM agent_session_message m
      JOIN agent_session_context c ON c.id = m.input_context_id AND c.session_id = m.session_id
      JOIN agent_durable_store s ON s.id = c.durable_store_id
     WHERE m.id = ? AND m.session_id = ? AND c.runtime_kind = 'pi-durable'
       AND c.parent_context_id IS NULL AND c.native_thread_id IS NOT NULL AND s.state = 'bound'
  `,
    work.deliveryId,
    work.sessionId
  )
  if (!binding) return
  const { fileName, ...identity } = binding
  if (basename(fileName) !== fileName || !fileName.endsWith('.sqlite'))
    throw new Error('Invalid scratch Durable store name')
  // The Pi root persists the delivery message ID as the submission request key and entry attribution.
  const submissions = readRows<StoredSubmission>(
    join(profileDataDirectory(), 'Agents', '.durable', fileName),
    `SELECT CAST(s.id AS TEXT) AS id, json_extract(s.record, '$.requestId') AS requestId, s.status,
            CAST(placed.id AS TEXT) AS entryId, CAST(answer.id AS TEXT) AS answerId,
            (SELECT count(*) FROM entries e WHERE e.conversation_id = s.conversation_id
              AND json_extract(e.record, '$.kind') = 'cherry.user-input'
              AND json_extract(e.record, '$.data.cherryInputId') = ?) AS placements
       FROM submissions s
       LEFT JOIN entries placed ON placed.id = json_extract(s.record, '$.entry')
         AND placed.conversation_id = s.conversation_id
         AND json_extract(placed.record, '$.data.cherryInputId') = ?
       LEFT JOIN entries answer ON answer.id = json_extract(s.record, '$.answer')
         AND answer.conversation_id = s.conversation_id
      WHERE s.conversation_id = ? AND s.request_id = json_quote(?)
        AND json_extract(s.record, '$.type') = 'input'`,
    work.deliveryId,
    work.deliveryId,
    binding.threadId,
    work.deliveryId
  )
  return { ...identity, submissions }
}

async function expectWorkerInput(work: Revision, status: 'placed' | 'done') {
  await expect
    .poll(() => workerInput(work)?.submissions, { timeout })
    .toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^\d+$/),
        requestId: work.deliveryId,
        status,
        entryId: expect.stringMatching(/^\d+$/),
        answerId: status === 'done' ? expect.stringMatching(/^\d+$/) : null,
        placements: 1
      })
    ])
  const { submissions, ...binding } = workerInput(work)!
  return { binding, submission: submissions[0] }
}

function notificationIds(...sessions: string[]) {
  return sessions.flatMap((id) =>
    profileRows<{ id: string }>(
      "SELECT id FROM notification_record WHERE json_extract(target, '$.conversationId') = ?",
      id
    ).map((row) => row.id)
  )
}

async function assertOriginalBranch(original: Revision, revised: Revision) {
  const before = await expectWorkerInput(original, 'done')
  const after = await expectWorkerInput(revised, 'done')
  const { contextId, storeId, threadId, replyId } = before.binding
  expect(after.binding).toMatchObject({ contextId, storeId, threadId })
  expect(after.submission.id).not.toBe(before.submission.id)
  expect(after.submission.entryId).not.toBe(before.submission.entryId)
  expect(after.submission.answerId).not.toBe(before.submission.answerId)
  expect(
    profileRows(
      `
    WITH RECURSIVE ancestors(id, parent_id) AS (
      SELECT id, parent_id FROM agent_session_message WHERE session_id = ? AND id = ?
      UNION ALL
      SELECT m.id, m.parent_id FROM agent_session_message m JOIN ancestors a ON m.id = a.parent_id
       WHERE m.session_id = ?
    ) SELECT id FROM ancestors WHERE id = ?
  `,
      original.sessionId,
      revised.deliveryId,
      original.sessionId,
      replyId
    )
  ).toHaveLength(1)
  return { before, after }
}

async function assign(page: Page, model: PersonalAssistantModel, prompt: string, file?: string, revise = false) {
  const turn = await model.user('receive user work request', prompt)
  const text = inspectRequest(turn).currentUserText
  const request = modelReference(text, 'request')
  const list = await callTool(model, turn, 'inspect authorized work and inputs', paTools.list, { request })
  const options = toolJson(list.request, list.call, workListShape)
  const args = {
    request,
    title,
    item: 1,
    message: prompt,
    ...(file && { attachments: [inputMaterialLabel(options.materials, file)] }),
    ...(revise && { work: modelReference(text, 'assignment') })
  }
  const approval = surface(page).getByRole('region', { name: 'Approval required' })
  let next = list.request
  if (revise) {
    const wrong = options.work.find((work) => work.title === title && work.ref !== args.work)
    if (!wrong) throw new Error('Expected an independent work item with the same title')
    const denied = model.call(next, 'attempt wrong same-title revision', paTools.dispatch, { ...args, work: wrong.ref })
    await expect(approval.getByText(/action couldn.t be verified/i)).toBeVisible({ timeout })
    await expect(approval.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0)
    await approval.getByRole('button', { name: 'Deny', exact: true }).click()
    next = await model.follow('wrong same-title revision denied', denied)
    expect(toolText(next, denied)).toMatch(/denied|declined|rejected/i)
  }
  const id = model.call(next, 'dispatch selected work', paTools.dispatch, args)
  if (file) {
    const files = approval.getByRole('list', { name: 'Attachments' })
    await expect(files.getByRole('listitem')).toHaveCount(1, { timeout })
    await expect(files.getByText(file, { exact: true })).toBeVisible()
    if (options.materials.length > 1) await expect(files).toContainText('#1')
  }
  await approval.getByRole('button', { name: 'Approve', exact: true }).click({ timeout })
  const accepted = await model.follow('approved dispatch result', id)
  const receipt = toolJson(accepted, id, acceptedShape)
  if (revise) {
    const replay = await callTool(model, accepted, 'retrieve previously accepted revision', paTools.dispatch, args)
    expect(toolJson(replay.request, replay.call, acceptedShape)).toEqual(receipt)
    model.answer(replay.request, 'settle coordinator revision', privateText)
  } else {
    model.answer(accepted, 'settle coordinator assignment', privateText)
  }
  return workerRequest(model, prompt)
}

async function answerStatus(page: Page, model: PersonalAssistantModel, prompt: string, answer: string, active = false) {
  await send(page, prompt)
  const turn = await model.user('receive status question', prompt)
  const request = modelReference(inspectRequest(turn).currentUserText, 'request')
  const list = await callTool(model, turn, 'check work status', paTools.list, { request })
  if (active) {
    const { work } = toolJson(list.request, list.call, workListShape)
    expect(work).toEqual([expect.objectContaining({ title, status: expect.stringMatching(/accepted|delivering/) })])
  }
  const result = await callTool(model, list.request, 'publish status answer', paTools.publish, {
    request,
    message: answer
  })
  const { messageId } = toolJson(result.request, result.call, publicationShape)
  model.answer(result.request, 'settle status turn', privateText)
  await expect(surface(page).getByText(answer, { exact: true })).toBeVisible()
  return messageId
}

async function publish(page: Page, model: PersonalAssistantModel, pending: Awaited<ReturnType<typeof receiptResult>>) {
  const first = await callTool(model, pending.request, 'publish result', paTools.publish, pending.args)
  const replay = await callTool(
    model,
    first.request,
    'replay publication with a new call ID',
    paTools.publish,
    pending.args
  )
  model.answer(replay.request, 'settle public delivery', privateText)
  const answers = (await conversation(page)).entries.filter(
    (entry) => entry.kind === 'answer' && entry.text === pending.args.message
  )
  expect(answers, 'Two valid publication tool calls leave one public answer').toHaveLength(1)
  const { messageId } = toolJson(first.request, first.call, publicationShape)
  expect(answers[0].id).toBe(messageId)
  expect(toolJson(replay.request, replay.call, publicationShape).messageId).toBe(messageId)
  return messageId
}

async function checkResult(page: Page, ref: string, revision: number, id: string, message: string, file: ScriptFile) {
  await expect(surface(page).getByRole('log').getByText(message, { exact: true })).toHaveCount(1, { timeout })
  const current = await conversation(page)
  const artifact = current.work.find((work) => work.workRef === ref)?.artifacts.find(({ name }) => name === file.name)
  expect(artifact).toBeDefined()
  const answers = current.entries.filter(
    (entry) => entry.kind === 'answer' && entry.workRef === ref && entry.revision === revision
  )
  expect(answers).toEqual([expect.objectContaining({ id, text: message, attachments: [artifact] })])
  await card(page, ref).getByRole('button', { name: file.name, exact: true }).click()
  await expect(
    uiLocator(page, 'file-preview.view').filter({ visible: true }).getByText(file.visible, { exact: true })
  ).toBeVisible({ timeout })
  await openAssistant(page)
}

test.describe.configure({ timeout: 240_000 })
test('publishes one revisable result across two Personal Assistant windows and restart', async ({ desktop }) => {
  const { first, model, evidence, csv, record } = desktop
  const firstPage = first.page
  expect(profileRows('SELECT scope FROM personal_assistant')).toEqual([])
  const otherPage = await openSecond(first)
  const [scope, otherScope] = await Promise.all([assistantBinding(firstPage), assistantBinding(otherPage)])
  expect(otherScope).toEqual(scope)
  evidence.scope = scope
  record('Both first-open windows show the same binding')

  const files = await Promise.all([csv(template), csv(independent)])
  await send(firstPage, originalPrompt, files)
  const worker = await assign(firstPage, model, originalPrompt, template.name)
  const initial = await conversation(firstPage)
  const [accepted] = initial.work
  expect(accepted).toMatchObject({ title, revision: 1, status: expect.stringMatching(/accepted|running/) })
  await expect(card(otherPage, accepted.workRef)).toBeVisible()
  const original = revisions(accepted.workRef)[0]
  expect(original.ownerSessionId).toBe(scope.mainSessionId)
  evidence.original = original
  record('Uploaded both inputs and approved the template-only work')

  const statusText = 'The weekly report is accepted and running.'
  const statusId = await answerStatus(otherPage, model, 'What is the status of the weekly report?', statusText, true)
  await expect(surface(firstPage).getByText(statusText, { exact: true })).toBeVisible()
  expect((await conversation(firstPage)).entries).toContainEqual(expect.objectContaining({ id: statusId }))

  record('Status submitted in the second window and shown in the first')
  const upload = initial.entries.find(({ kind }) => kind === 'input')
  expect(upload?.text.trimEnd()).toBe(originalPrompt)
  const attachments = upload?.attachments ?? []
  expect(attachments.map(({ name }) => name).toSorted()).toEqual([template.name, independent.name].toSorted())
  expect(new Set(attachments.map(({ fileEntryId }) => fileEntryId)).size).toBe(2)
  const omittedFile = attachments.find(({ name }) => name === independent.name)!
  evidence.upload = { id: upload?.id, attachments: attachments.map(({ name, fileEntryId }) => ({ name, fileEntryId })) }
  await otherPage.close()
  const digest = createHash('sha256').update(omittedFile.fileEntryId).digest('hex').slice(0, 16)
  await writeResult(model, worker, report, template, { handle: `file_${digest}`, file: independent })
  record('Worker read the approved CSV and the other file was denied')
  const reported = 'Your weekly report is ready.'
  const originalAnswer = await publish(firstPage, model, await receiptResult(model, report.name, reported))
  await checkResult(firstPage, original.workRef, 1, originalAnswer, reported, report)
  expect(receiptRows(original.deliveryId)).toHaveLength(1)
  evidence.originalPublication = { id: originalAnswer, receipts: receiptRows(original.deliveryId) }
  record('One public original answer and its report preview verified')

  await send(firstPage, separatePrompt, [files[1]])
  const separateWorker = await assign(firstPage, model, separatePrompt, independent.name)
  const otherWork = (await conversation(firstPage)).work.find((work) => work.workRef !== original.workRef)
  if (!otherWork) throw new Error('The independent deliverable did not receive its own work card')
  expect(otherWork.title).toBe(title)
  const untouched = revisions(otherWork.workRef)[0]
  expect(untouched.sessionId).not.toBe(original.sessionId)
  await writeResult(model, separateWorker, separate, independent)
  const separateText = 'The independent record is ready.'
  const independentAnswer = await publish(firstPage, model, await receiptResult(model, separate.name, separateText))

  await expect
    .poll(() => receiptRows(untouched.deliveryId).map(({ status }) => status), { timeout })
    .toEqual(['consumed'])
  record('Same-name independent work finished and published separately')
  const page = await desktop.restart()
  expect(await assistantBinding(page)).toEqual(scope)
  await expect(surface(page).getByText(reported, { exact: true })).toHaveCount(1)
  const work = card(page, original.workRef)
  await work.getByRole('button', { name: 'Continue Editing', exact: true }).click()
  await surface(page).getByRole('button', { name: 'Remove work reference', exact: true }).click()
  const changedMind = 'Do not revise either report yet.'
  await answerStatus(page, model, changedMind, 'I will leave both completed deliverables as they are.')
  const standalone = (await conversation(page)).entries.find(
    (entry) => entry.kind === 'input' && entry.text.trimEnd() === changedMind
  )
  expect(standalone).toBeDefined()
  expect(standalone?.workRef).toBeUndefined()
  record('Removing the work reference left a standalone input')
  expect(revisions(original.workRef)).toEqual([original])

  await work.getByRole('button', { name: 'Continue Editing', exact: true }).click()
  const correction = '改成英文'
  await send(page, correction)
  const revising = await assign(page, model, correction, undefined, true)
  record('Same-name misrouting was deny-only and the intended revision started')
  expect(inspectRequest(revising).containsUserText(originalPrompt)).toBe(true)
  await writeResult(model, revising, english, undefined, undefined, report)
  const revisedText = 'Your report has been revised in English.'
  const revisedAnswer = await publish(page, model, await receiptResult(model, english.name, revisedText))
  await checkResult(page, original.workRef, 2, revisedAnswer, revisedText, english)
  await checkResult(page, untouched.workRef, 1, independentAnswer, separateText, separate)
  const versions = revisions(original.workRef)
  expect(versions).toEqual([
    original,
    expect.objectContaining({ ...original, revision: 2, deliveryId: expect.any(String) })
  ])
  const revised = versions[1]
  expect(revised.deliveryId).not.toBe(original.deliveryId)
  evidence.workerInputs = await assertOriginalBranch(original, revised)
  expect(revisions(untouched.workRef)).toEqual([untouched])
  const receipts = receiptRows(revised.deliveryId)
  expect(receipts).toEqual([expect.objectContaining({ sessionId: scope.mainSessionId })])
  await expect(surface(page).getByText(privateText, { exact: true })).toHaveCount(0)
  expect(model.unexpectedRequests()).toBe(0)
  const notifications = notificationIds(scope.mainSessionId, original.sessionId, untouched.sessionId)
  expect(notifications).toEqual([])
  evidence.revision = { revised, receipts, id: revisedAnswer, notifications }
  evidence.independent = { untouched, id: independentAnswer }
  record('English revision stayed on the original worker and branch')
})

async function crash(app: ElectronApplication, held: MockChatRequest) {
  const child = app.process()
  const pid = child.pid
  if (!pid) throw new Error('The owned Electron process has no PID')
  const exit = once(child, 'exit', { signal: AbortSignal.timeout(20_000) })
  if (process.platform === 'win32') terminateExactProcess(pid, 'windows')
  else if (!child.kill('SIGKILL')) throw new Error('Could not kill the owned smoke Electron process')
  await exit
  let disconnected = false
  void held.closed.then(() => {
    disconnected = true
  })
  await expect.poll(() => disconnected).toBe(true)
}

function publicIds(ref: string) {
  return profileRows<{ id: string }>(
    "SELECT id FROM assistant_publication WHERE work_ref = ? AND kind = 'answer' ORDER BY id",
    ref
  ).map(({ id }) => id)
}

async function pauseRenderer(page: Page) {
  const inspector = await page.context().newCDPSession(page)
  await inspector.send('Debugger.enable')
  let paused = false
  inspector.once('Debugger.paused', () => {
    paused = true
  })
  await inspector.send('Debugger.pause')
  void inspector.send('Runtime.evaluate', { expression: 'void 0' }).catch(() => undefined)
  await expect.poll(() => paused).toBe(true)
}

for (const point of [
  'with a placed worker input',
  'before publication',
  'after commit while rendering is paused'
] as const) {
  test(`recovers Personal Assistant work after a crash ${point}`, async ({ desktop }) => {
    const { first, model, evidence, csv, record } = desktop
    await openAssistant(first.page)
    const scope = await assistantBinding(first.page)
    await send(first.page, originalPrompt, [await csv(template)])
    const worker = await assign(first.page, model, originalPrompt, template.name)
    const [work] = (await conversation(first.page)).work
    const [original] = revisions(work.workRef)
    let input = await expectWorkerInput(original, 'placed')
    const message = 'Your recovered report is ready.'
    let held = worker
    let pending: Awaited<ReturnType<typeof receiptResult>> | undefined
    let committed: { call: string; messageId: string } | undefined
    if (point !== 'with a placed worker input') {
      await writeResult(model, worker, report, template)
      pending = await receiptResult(model, report.name, message)
      held = pending.request
      expect(receiptRows(original.deliveryId)).toHaveLength(1)
      input = await expectWorkerInput(original, 'done')
      expect(publicIds(work.workRef)).toEqual([])
    }
    if (point === 'after commit while rendering is paused' && pending) {
      await expect(surface(first.page).getByText(message, { exact: true })).toHaveCount(0)
      await pauseRenderer(first.page)
      const result = await callTool(model, held, 'publish while renderer is paused', paTools.publish, pending.args)
      committed = { call: result.call, ...toolJson(result.request, result.call, publicationShape) }
      held = result.request
      expect(publicIds(work.workRef)).toEqual([committed.messageId])
    }
    evidence.before = {
      point,
      scope,
      original,
      input,
      receipts: receiptRows(original.deliveryId),
      ids: publicIds(work.workRef)
    }

    record(`Crash point reached ${point}`)
    const page = await desktop.restart(held)
    expect(await assistantBinding(page)).toEqual(scope)
    const settled = () =>
      expect
        .poll(() => receiptRows(original.deliveryId), { timeout })
        .toEqual([expect.objectContaining({ sessionId: scope.mainSessionId, status: 'consumed' })])
    if (!pending) {
      await writeResult(model, await workerRequest(model, originalPrompt), report, template)
      pending = await receiptResult(model, report.name, message)
    } else {
      const id = committed?.call ?? pending.call
      const replay = model.next(
        'resume work publication',
        (candidate) => candidate.latestToolCall === id || isCompletion(candidate)
      )
      const resumed = committed ? await Promise.race([replay, settled().then(() => undefined)]) : await replay
      if (resumed) {
        pending = isCompletion(inspectRequest(resumed))
          ? await receiptResult(model, report.name, message, resumed)
          : { ...pending, request: resumed }
      }
      if (committed && resumed) expect(await publish(page, model, pending)).toBe(committed.messageId)
    }
    const expected = committed?.messageId ?? (await publish(page, model, pending))
    await settled()
    await checkResult(page, work.workRef, 1, expected, message, report)
    expect(revisions(work.workRef)).toEqual([original])
    const resumedInput = await expectWorkerInput(original, 'done')
    expect(resumedInput.binding).toEqual(input.binding)
    expect(resumedInput.submission).toMatchObject({
      id: input.submission.id,
      requestId: input.submission.requestId,
      entryId: input.submission.entryId,
      ...(input.submission.answerId && { answerId: input.submission.answerId })
    })
    expect(publicIds(work.workRef)).toEqual([expected])
    const notifications = notificationIds(scope.mainSessionId, original.sessionId)
    expect(notifications).toEqual([])
    evidence.after = {
      input: resumedInput,
      receipts: receiptRows(original.deliveryId),
      ids: publicIds(work.workRef),
      notifications
    }
    record('Recovered original input, single receipt, single publication and file preview')
  })
}
