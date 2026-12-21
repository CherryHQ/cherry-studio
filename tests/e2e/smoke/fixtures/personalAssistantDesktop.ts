import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { ElectronApplication, Locator, Page } from '@playwright/test'

import { terminateExactProcess } from '../../../../scripts/e2e/regression/process'
import type {
  AssistantConversation,
  PersonalAssistantBinding
} from '../../../../src/shared/data/api/schemas/personalAssistant'
import { createUniqueModelId } from '../../../../src/shared/data/types/model'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../../src/shared/utils/constants'
import type { MockChatRequest } from '../../../helpers/http/mockChatServer'
import { selectSidebarApp } from '../../regression/helpers/navigation'
import { uiLocator } from '../utils/uiLocator'
import { closeElectronApp, expect, launchSmokeElectron, test as smoke } from './electron.fixture'
import {
  acceptedShape,
  artifactShape,
  callTool,
  inputMaterialLabel,
  inspectRequest,
  modelInputId,
  modelWorkVersion,
  paTools,
  type PersonalAssistantModel,
  publicationShape,
  type receiptResult,
  reportFiles,
  type ScriptFile,
  type SourceFile,
  startPersonalAssistantModel,
  toolJson,
  toolText,
  workerRequest,
  workListShape
} from './personalAssistantModel'

const route = '/app/personal-assistant'
const title = 'Weekly report'
const originalPrompt = 'Use only the selected template to prepare my weekly report.'
const template = { name: 'weekly-template.csv', marker: 'TEMPLATE_DATA', value: 41 }
const independent = { name: 'independent-material.csv', marker: 'INDEPENDENT_DATA', value: 99 }
const report = { name: 'weekly.md', visible: '核对后的结果是 41。' }
const privateText = 'PRIVATE_PA_ROUND_COMPLETE'
const timeout = 45_000

const surface = (page: Page) => uiLocator(page, 'personal-assistant.view').filter({ visible: true })
const composer = (page: Page) => surface(page).getByRole('textbox', { name: 'Ask a question or give me a task' })
const workCard = (view: Locator, ref: string) =>
  view.getByRole('article', { name: title }).and(view.locator(`[data-work-ref="${ref}"]`))
const card = (page: Page, ref: string) => workCard(surface(page), ref)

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

type WorkerPermission = 'default' | 'acceptEdits'

async function configure(page: Page, model: PersonalAssistantModel, workerPermission: WorkerPermission) {
  const fixtureProviderId = 'pa-smoke-loopback'
  const statuses = await page.evaluate(
    async ({ providerId, id, modelId, baseUrl, privacy, workerPermission }) => {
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
        body: [modelId, modelId + '-worker'].map((id) => ({
          providerId,
          modelId: id,
          endpointTypes: ['openai-chat-completions']
        }))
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
          body: { model: id, configuration: { permission_mode: workerPermission } }
        }))
      if (models.status === 201) {
        await window.api.preference.setMultiple({
          'chat.default_model_id': id,
          'feature.personal_assistant.model_id': id
        })
      }
      return [created.status, enabled.status, models.status, agents.status, updated?.status]
    },
    {
      providerId: fixtureProviderId,
      id: createUniqueModelId(fixtureProviderId, model.modelId),
      modelId: model.modelId,
      baseUrl: model.baseUrl,
      privacy: LATEST_PRIVACY_POLICY_VERSION,
      workerPermission
    }
  )
  expect(statuses, 'The scratch PA and Cherry Assistant must use the local provider').toEqual([201, 200, 201, 200, 200])
  await page.reload()
}

const test = smoke.extend<{
  workerPermission: WorkerPermission
  desktop: {
    first: Awaited<ReturnType<typeof launch>>
    model: PersonalAssistantModel
    restart: (held?: MockChatRequest) => Promise<Page>
    csv: (source: SourceFile) => Promise<{ path: string; name: string }>
    evidence: Record<string, unknown>
    record: (step: string) => void
  }
}>({
  workerPermission: ['acceptEdits', { option: true }],
  desktop: async ({ workerPermission }, provide, testInfo) => {
    const model = await startPersonalAssistantModel()
    const steps: string[] = []
    const record = (step: string) => steps.push(step)
    const evidence: Record<string, unknown> = { route, modelType: 'pi-durable / openai-chat-completions', steps }
    let running: ElectronApplication | undefined
    try {
      const first = await launch()
      running = first.app
      await configure(first.page, model, workerPermission)
      record('Isolated desktop and loopback models configured')
      await provide({
        first,
        model,
        evidence,
        record,
        async restart(held) {
          const app = running!
          running = undefined
          if (held) await crash(app, held)
          else await closeElectronApp(app)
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

async function send(
  page: Page,
  text: string,
  files: { path: string; name: string }[] = [],
  turn: 'default' | 'next' = 'default'
) {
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
  const name = turn === 'next' ? 'Send next turn' : 'Send'
  await surface(page).getByRole('button', { name, exact: true }).click()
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

type WorkerInputRef = Pick<Revision, 'sessionId' | 'deliveryId'>

function workerInput(work: WorkerInputRef) {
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

async function expectWorkerInput(work: WorkerInputRef, status: 'placed' | 'done') {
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

async function finishDelegation(model: PersonalAssistantModel, call: string) {
  const next = await model.follow('receive the accepted assignment', call)
  const accepted = toolJson(next, call, acceptedShape)
  model.answer(next, 'finish the delegation turn', privateText)
  return accepted
}

async function expectDelegationSettled(
  view: Locator,
  model: PersonalAssistantModel,
  { workRef, revision }: Pick<Revision, 'workRef' | 'revision'>,
  call: string
) {
  expect(await finishDelegation(model, call)).toMatchObject({ work_id: workRef, revision })
  await expect(workCard(view, workRef)).toBeVisible({ timeout })
  await expect(view.getByRole('region', { name: 'Approval required', exact: true })).toHaveCount(0)
  await expect
    .poll(
      () =>
        profileRows(
          `SELECT reply.status FROM assistant_work w
         JOIN agent_session_message source ON source.id = w.source_id
         JOIN agent_session_message reply ON reply.id = source.reply_id
         WHERE w.work_ref = ? AND w.revision = ?`,
          workRef,
          String(revision)
        ),
      { timeout }
    )
    .toEqual([{ status: 'success' }])
  expect(
    model.unexpectedRequests(),
    'The coordinator must settle after the accepted assignment without further calls or polling'
  ).toBe(0)
}

async function assign(page: Page, model: PersonalAssistantModel, prompt: string, file?: string, revise = false) {
  const turn = await model.user('receive user work request', prompt)
  const text = inspectRequest(turn).currentUserText
  const request = modelInputId(text)
  const list = await callTool(model, turn, 'inspect authorized work and inputs', paTools.list, { input_id: request })
  const options = toolJson(list.request, list.call, workListShape)
  const args = {
    input_id: request,
    title,
    item: 1,
    message: prompt,
    ...(file && { attachments: [inputMaterialLabel(options.materials, file)] }),
    ...(revise && modelWorkVersion(text, 'work'))
  }
  const approval = surface(page).getByRole('region', { name: 'Approval required', exact: true })
  let next = list.request
  if (revise) {
    const wrong = options.work.find((work) => work.title === title && work.work_id !== args.work_id)
    if (!wrong) throw new Error('Expected an independent work item with the same title')
    const denied = model.call(next, 'attempt wrong same-title revision', paTools.dispatch, {
      ...args,
      work_id: wrong.work_id,
      expected_revision: wrong.revision
    })
    next = await model.follow('wrong same-title revision rejected', denied)
    expect(toolText(next, denied)).toMatch(/list_work|could not be verified|could not be confirmed/i)
    await expect(approval).toHaveCount(0)
  }
  const previous = (await conversation(page)).work
  const dispatch = model.call(next, 'dispatch selected work', paTools.dispatch, args)
  const worker = await workerRequest(model, prompt)
  const changed = (await conversation(page)).work.filter(
    (work) => !previous.some((prior) => prior.workRef === work.workRef && prior.revision === work.revision)
  )
  expect(changed).toHaveLength(1)
  expect(changed[0].revision).toBe(revise ? 2 : 1)
  await expectDelegationSettled(surface(page), model, changed[0], dispatch)
  return worker
}

async function answerStatus(page: Page, model: PersonalAssistantModel, prompt: string, answer: string, active = false) {
  await send(page, prompt)
  const turn = await model.user('receive status question', prompt)
  const request = modelInputId(inspectRequest(turn).currentUserText)
  const list = await callTool(model, turn, 'check work status', paTools.list, { input_id: request })
  if (active) {
    const { work } = toolJson(list.request, list.call, workListShape)
    expect(work).toEqual([expect.objectContaining({ title, status: expect.stringMatching(/accepted|delivering/) })])
  }
  const result = await callTool(model, list.request, 'publish status answer', paTools.publish, {
    input_id: request,
    message: answer
  })
  const { message_id: messageId } = toolJson(result.request, result.call, publicationShape)
  model.answer(result.request, 'settle status turn', privateText)
  await expect(surface(page).getByText(answer, { exact: true })).toBeVisible()
  return messageId
}

async function publish(page: Page, model: PersonalAssistantModel, pending: Awaited<ReturnType<typeof receiptResult>>) {
  const first = await reportFiles(model, pending.request, 'deliver the report', pending.args)
  const replay = await reportFiles(model, first.request, 'replay the same report with a new call ID', pending.args)
  model.answer(replay.request, 'settle public delivery', privateText)
  const answers = (await conversation(page)).entries.filter(
    (entry) => entry.kind === 'answer' && entry.text === pending.args.summary
  )
  expect(answers, 'Two valid publication tool calls leave one public answer').toHaveLength(1)
  const receipt = toolJson(first.request, first.call, artifactShape)
  expect(receipt).toEqual({ message_id: answers[0].id, delivered: pending.args.artifacts.length })
  expect(toolJson(replay.request, replay.call, artifactShape)).toEqual(receipt)
  return receipt.message_id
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
  await expect(card(page, ref).getByRole('button', { name: file.name, exact: true })).toHaveCount(0)
  const delivery = uiLocator(surface(page).getByRole('log'), 'chat.message').and(
    page.locator(`[data-message-id="${id}"]`)
  )
  await expect(delivery).toContainText(message)
  await delivery.getByRole('button', { name: file.name, exact: true }).click()
  await expect(
    uiLocator(page, 'file-preview.view').filter({ visible: true }).getByText(file.visible, { exact: true })
  ).toBeVisible({ timeout })
  await openAssistant(page)
}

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

async function publicIds(page: Page, ref: string) {
  return (await conversation(page)).entries
    .filter((entry) => entry.workRef === ref && entry.kind === 'answer')
    .map(({ id }) => id)
}

export {
  answerStatus,
  assertOriginalBranch,
  assign,
  assistantBinding,
  card,
  checkResult,
  conversation,
  expectDelegationSettled,
  expectWorkerInput,
  finishDelegation,
  independent,
  notificationIds,
  openAssistant,
  openSecond,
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
}
