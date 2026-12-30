import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { Page } from '@playwright/test'

import type { IpcResult } from '../../../src/shared/ipc/errors/IpcError'
import type { PersonalAssistantApproval } from '../../../src/shared/ipc/schemas/ai'
import { expect } from './fixtures/electron.fixture'
import {
  answerStatus,
  assertOriginalBranch,
  assign,
  assistantBinding,
  card,
  checkResult,
  conversation,
  expectDelegationSettled,
  expectWorkerInput,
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
} from './fixtures/personalAssistantDesktop'
import {
  acceptedShape,
  artifactShape,
  callTool,
  inspectRequest,
  isCompletion,
  modelInputId,
  modelResultVersion,
  paTools,
  publicationShape,
  receiptResult,
  reportFiles,
  toolJson,
  toolText,
  workerRequest,
  workListShape,
  writeResult
} from './fixtures/personalAssistantModel'

const separatePrompt = 'Prepare a separate record for the independent material.'
const english = { ...report, visible: 'The verified total is 41.' }
const separate = { ...report, visible: 'The independent total is 99.' }

test.use({ trace: 'off' })
test.describe.configure({ timeout: 240_000 })

function coordinatorCompactions(sessionId: string) {
  const [binding] = profileRows<{ thread: string; file: string }>(
    `SELECT c.native_thread_id AS thread, s.file_name AS file FROM agent_session_context c
       JOIN agent_durable_store s ON s.id=c.durable_store_id
      WHERE c.session_id=? AND c.parent_context_id IS NULL AND s.state='bound'`,
    sessionId
  )
  const profile = process.env.CS_DEV_PROFILE_ROOT
  if (!profile || !binding || basename(binding.file) !== binding.file) throw new Error('Missing coordinator store')
  const db = new DatabaseSync(join(profile, 'userData', 'Data', 'Agents', '.durable', binding.file), { readOnly: true })
  try {
    return db
      .prepare(
        "SELECT id, conversation_id AS thread FROM entries WHERE conversation_id=? AND record->>'$.kind'='pi.compaction'"
      )
      .all(binding.thread)
  } finally {
    db.close()
  }
}

test('compacts the global coordinator without a retry or an extra message across restart', async ({ desktop }) => {
  const {
    first: { page },
    model
  } = desktop
  const status = await page.evaluate(async (modelId) => {
    await window.api.preference.setMultiple({
      'chat.context_settings.enabled': true,
      'chat.context_settings.compress.enabled': true,
      'chat.context_settings.compress.threshold_percent': 80
    })
    const response = await window.api.dataApi.request({
      id: 'pa-context-window',
      method: 'PATCH',
      path: `/models/pa-smoke-loopback::${modelId}`,
      body: { contextWindow: 200000 }
    })
    return response.status
  }, model.modelId)
  expect(status).toBe(200)
  await openAssistant(page)
  const { mainSessionId } = await assistantBinding(page)
  for (const n of [1, 2]) {
    const prompt = `Synthetic sample ${n}`
    const message = `Confirmed ${n}.`
    await send(page, prompt)
    const request = await model.user(`receive sample ${n}`, prompt)
    const published = await callTool(model, request, `publish sample ${n}`, paTools.publish, {
      input_id: modelInputId(inspectRequest(request).currentUserText),
      message
    })
    // Give manual compaction enough material to fold, below the automatic threshold.
    model.answer(published.request, `settle sample ${n}`, n === 1 ? 'data '.repeat(32000) : 'ready')
    await expect(surface(page).getByText(message, { exact: true })).toBeVisible({ timeout })
    await expect
      .poll(
        () =>
          profileRows(
            "SELECT id FROM agent_session_message WHERE session_id=? AND role='assistant' AND status='pending'",
            mainSessionId
          ),
        { timeout }
      )
      .toEqual([])
  }
  const before = await conversation(page)
  expect(coordinatorCompactions(mainSessionId)).toEqual([])
  const input = surface(page).getByRole('textbox', { name: 'Ask a question or give me a task' })
  await input.fill('/compact')
  await surface(page).getByRole('button', { name: 'Send', exact: true }).click()
  const summary = await model.next(
    'summarize the coordinator context',
    ({ containsText }) =>
      containsText('context summarization assistant') || containsText('structured context checkpoint')
  )
  expect(inspectRequest(summary).containsUserText('/compact')).toBe(false)
  model.answer(summary, 'finish manual compaction', '## Critical Context\nTwo synthetic messages.')
  await expect.poll(() => coordinatorCompactions(mainSessionId), { timeout }).toHaveLength(1)
  await expect(input).toHaveText('')
  const saved = coordinatorCompactions(mainSessionId)
  expect((await conversation(page)).entries).toEqual(before.entries)
  const reopened = await desktop.restart()
  await expect(surface(reopened).getByRole('log').getByText('Confirmed 2.', { exact: true })).toBeVisible({ timeout })
  expect(coordinatorCompactions(mainSessionId)).toEqual(saved)
  expect((await conversation(reopened)).entries).toEqual(before.entries)
  expect(model.unexpectedRequests()).toBe(0)
})

test('rejects manually typed coordinator goal and clear commands before creating work', async ({ desktop }) => {
  const {
    first: { page },
    model
  } = desktop
  await openAssistant(page)
  const view = surface(page)
  const input = view.getByRole('textbox', { name: 'Ask a question or give me a task' })
  const before = await conversation(page)
  const rejected = page.getByText('You can’t use this command here.', { exact: true })
  for (const command of ['/goal summarize this', '/clear']) {
    await input.fill(command)
    await view.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(rejected).toBeVisible()
    await expect(input).toHaveText(command)
    expect((await conversation(page)).entries).toEqual(before.entries)
    expect((await conversation(page)).work).toEqual(before.work)
    expect(model.unexpectedRequests()).toBe(0)
    await expect(rejected).toBeHidden()
  }
})

test('creates an Agent only after the user approves its configuration in Personal Assistant', async ({ desktop }) => {
  const {
    first: { page },
    model
  } = desktop
  await openAssistant(page)
  const name = 'Release Reviewer'
  const prompt = 'Create a Release Reviewer agent to check release notes.'
  await send(page, prompt)
  const turn = await model.user('receive the setup request', prompt)
  const request = modelInputId(inspectRequest(turn).currentUserText)
  const create = 'mcp__workspace__create_agent'
  const found = await callTool(model, turn, 'discover the Assistant tool', paTools.search, { query: create, limit: 1 })
  expect(toolText(found.request, found.call)).toContain(create)
  const instructions = 'Check the release notes for missing changes.'
  const call = model.call(found.request, 'prepare the Agent', create, { name, instructions })
  const approval = surface(page).getByRole('region', { name: 'Approval required', exact: true })
  await expect(approval).toContainText(name, { timeout })
  const agents = () => profileRows<{ instructions: string }>('SELECT instructions FROM agent WHERE name = ?', name)
  expect(agents()).toEqual([])
  await approval.getByRole('button', { name: 'Approve', exact: true }).click()
  const created = await model.follow('receive the reviewed creation', call)
  expect(agents(), toolText(created, call)).toEqual([{ instructions }])
  await expect(approval).toHaveCount(0)
  const message = 'The new reviewer is ready.'
  const published = await callTool(model, created, 'confirm the creation', paTools.publish, {
    input_id: request,
    message
  })
  model.answer(published.request, 'finish creation', privateText)
  await expect(surface(page).getByText(message, { exact: true })).toBeVisible({ timeout })
})

test.describe('Worker tool approvals', () => {
  test.use({ workerPermission: 'default' })

  test('reviews worker writes in Personal Assistant after the coordinator has finished', async ({ desktop }) => {
    const {
      first: { page },
      model
    } = desktop
    await openAssistant(page)
    const prompt = 'Prepare a weekly report in a new file.'
    await send(page, prompt)
    const turn = await model.user('receive the report request', prompt)
    const request = modelInputId(inspectRequest(turn).currentUserText)
    const dispatch = model.call(turn, 'assign the report', paTools.dispatch, {
      input_id: request,
      title,
      message: prompt
    })
    const details = surface(page).getByRole('complementary', { name: title, exact: true })
    const approval = details.getByRole('region', { name: 'Approval required', exact: true })
    const viewContent = approval.getByRole('button', { name: 'View content', exact: true })
    const worker = await workerRequest(model, prompt)
    const [work] = (await conversation(page)).work
    await expectDelegationSettled(surface(page), model, work, dispatch)
    const [{ path, agent }] = profileRows<{ path: string; agent: string }>(
      `SELECT ws.path, a.name AS agent
         FROM assistant_work w
         JOIN agent_session s ON s.id = w.session_id
         JOIN agent a ON a.id = s.agent_id
         JOIN agent_workspace ws ON ws.id = s.workspace_id
        WHERE w.work_ref = ?`,
      work.workRef
    )
    const draft = { path: 'draft.md', content: 'An unverified draft.' }
    const final = { path: 'report.md', content: 'The reviewed weekly report.' }
    const denied = model.call(worker, 'offer the draft', paTools.write, draft)
    await expect(approval).toContainText(draft.path, { timeout })
    await viewContent.click()
    await expect(approval).toContainText(draft.content)
    await approval.getByRole('button', { name: 'Deny', exact: true }).click()
    const next = await model.follow('worker receives the denial', denied)
    expect(toolText(next, denied)).toMatch(/denied|declined|rejected/i)
    expect(existsSync(join(path, draft.path))).toBe(false)

    const approved = model.call(next, 'offer the final report', paTools.write, final)
    await expect(approval).toContainText(final.path, { timeout })
    await viewContent.click()
    await expect(approval).toContainText(final.content)
    await expect(details.getByRole('heading', { name: title, exact: true })).toBeVisible()
    await expect(details).toContainText(agent)
    await expect(approval).toContainText(/write/i)
    expect(existsSync(join(path, final.path))).toBe(false)
    await approval.getByRole('button', { name: 'Approve', exact: true }).click()
    const written = await model.follow('worker receives the write result', approved)
    expect(toolText(written, approved)).toMatch(/successfully wrote/i)
    expect(await readFile(join(path, final.path), 'utf8')).toBe(final.content)
    await expect(approval).toHaveCount(0)
    model.answer(written, 'finish worker', 'Saved the reviewed report.')
    const receipt = await model.next('receive the completed report', isCompletion)
    const answer = 'The reviewed report is ready.'
    const published = await callTool(model, receipt, 'publish the result', paTools.publish, {
      message: answer,
      ...modelResultVersion(inspectRequest(receipt).currentUserText)
    })
    toolJson(published.request, published.call, publicationShape)
    model.answer(published.request, 'finish receipt', privateText)
    await expect(surface(page).getByText(answer, { exact: true })).toBeVisible({ timeout })
  })

  test('routes concurrent Worker questions and approval without consuming the Personal Assistant draft', async ({
    desktop
  }, testInfo) => {
    const { first, model, record } = desktop
    const page = first.page
    await openAssistant(page)
    const binding = await assistantBinding(page)
    const dispatch = async (workTitle: string, prompt: string, progress?: string) => {
      await send(page, prompt)
      const turn = await model.user('receive ' + workTitle, prompt)
      const inputId = modelInputId(inspectRequest(turn).currentUserText)
      let request = turn
      if (progress) {
        const update = await callTool(model, turn, 'show release checklist', paTools.publish, {
          input_id: inputId,
          kind: 'progress',
          message: progress
        })
        toolJson(update.request, update.call, publicationShape)
        request = update.request
      }
      const result = await callTool(model, request, 'assign ' + workTitle, paTools.dispatch, {
        input_id: inputId,
        title: workTitle,
        message: prompt
      })
      const work = toolJson(result.request, result.call, acceptedShape)
      const worker = await workerRequest(model, prompt)
      model.answer(result.request, 'finish assignment of ' + workTitle, privateText)
      const input = (await conversation(page)).entries.find(({ text }) => text === prompt)
      if (!input) throw new Error('The assignment did not originate from a PA input')
      await expectWorkerInput({ sessionId: binding.mainSessionId, deliveryId: input.id }, 'done')
      return { request: worker, work, workTitle, prompt }
    }
    const audience = await dispatch('Release audience', 'Clarify who should receive the release notes.')
    const format = await dispatch('Report format', 'Clarify the release report format.')

    const publishCompletion = async (
      job: Awaited<ReturnType<typeof dispatch>>,
      result: Awaited<ReturnType<typeof model.follow>>,
      view = page
    ) => {
      const answer = job.workTitle + ' completed.'
      model.answer(result, 'finish ' + job.workTitle, answer)
      const receipt = await model.next('receive ' + job.workTitle + ' completion', isCompletion)
      const version = modelResultVersion(inspectRequest(receipt).currentUserText)
      expect(version).toEqual({ work_id: job.work.work_id, expected_revision: job.work.revision })
      const published = await callTool(model, receipt, 'publish ' + job.workTitle, paTools.publish, {
        message: answer,
        ...version
      })
      toolJson(published.request, published.call, publicationShape)
      model.answer(published.request, 'finish receipt for ' + job.workTitle, privateText)
      await expect(surface(view).getByText(answer, { exact: true })).toHaveCount(1, { timeout })
      await expect
        .poll(() => receiptRows(job.work.delivery_id).map(({ status }) => status), { timeout })
        .toEqual(['consumed'])
      return answer
    }

    const input = surface(page).getByRole('textbox', { name: 'Ask a question or give me a task' })
    const showSidebar = surface(page).getByRole('button', { name: 'Show Sidebar', exact: true })
    await input.focus()
    const audienceQuestion = 'Who should receive the release notes?'
    const formatQuestion = 'Which report format should I use?'
    const audienceCall = model.call(audience.request, 'ask the audience', 'AskUserQuestion', {
      questions: [
        {
          header: 'Audience',
          question: audienceQuestion,
          options: [
            { label: 'Engineering', description: 'Product engineering' },
            { label: 'Design', description: 'Product design' }
          ],
          multiSelect: true
        }
      ]
    })
    const questionCard = (view: Page, workTitle: string) =>
      surface(view)
        .getByRole('log')
        .getByRole('region', { name: 'Questions from Agent', exact: true })
        .filter({ hasText: workTitle })
    const firstAnswer = model.follow('receive the audience selection', audienceCall)
    await Promise.race([
      expect(questionCard(page, audience.workTitle).getByText(audienceQuestion, { exact: true })).toBeVisible({
        timeout
      }),
      firstAnswer.then((result) => {
        throw new Error(`The Worker finished asking before the user answered: ${toolText(result, audienceCall)}`)
      })
    ])
    await expect(showSidebar).toContainText('1 pending')
    await expect(input).toBeFocused()

    // Separate the questions by more than a viewport so a jump to the wrong card cannot pass.
    const checklist = Array.from({ length: 50 }, (_, i) => `- Release check ${i + 1} reviewed`).join('\n')
    const file = await dispatch('Release checklist', 'Save the reviewed release checklist.', checklist)
    expect(new Set([audience.work.session_id, format.work.session_id, file.work.session_id]).size).toBe(3)
    const draft = 'Unsent request about next week'
    await input.fill(draft)
    const formatCall = model.call(format.request, 'ask the report format', 'AskUserQuestion', {
      questions: [
        {
          header: 'Format',
          question: formatQuestion,
          options: [
            { label: 'Brief', description: 'One page' },
            { label: 'Detailed', description: 'Full report' }
          ]
        }
      ]
    })
    const secondAnswer = model.follow('receive the format selection', formatCall)
    await Promise.race([
      expect(questionCard(page, format.workTitle).getByText(formatQuestion, { exact: true })).toBeVisible({ timeout }),
      secondAnswer.then((result) => {
        throw new Error(`The Worker finished asking before the user answered: ${toolText(result, formatCall)}`)
      })
    ])
    await expect(showSidebar).toContainText('2 pending')
    await expect(input).toBeFocused()
    const final = { path: 'release-checklist.md', content: 'The release checklist is reviewed.' }
    const writeCall = model.call(file.request, 'request write approval', paTools.write, final)
    const details = (view: Page) => surface(view).getByRole('complementary', { name: file.workTitle, exact: true })
    const approval = (view: Page) => details(view).getByRole('region', { name: 'Approval required', exact: true })
    await expect(approval(page)).toContainText(final.path, { timeout })
    await expect(input).toBeFocused()
    await expect(input).toHaveText(draft)
    await expect(surface(page).getByRole('region', { name: 'Questions from Agent', exact: true })).toHaveCount(2)
    const log = surface(page).getByRole('log', { name: 'Conversation', exact: true })
    await expect(log.getByRole('region', { name: 'Questions from Agent', exact: true })).toHaveCount(2)
    await expect(log.getByRole('region', { name: 'Approval required', exact: true })).toHaveCount(0)
    const latest = questionCard(page, format.workTitle)
    const firstPrompt = log.getByText(audience.prompt, { exact: true })
    const scroller = (view: Page) => surface(view).locator('[data-message-virtual-list-scroller]:visible')
    const position = (view: Page) =>
      scroller(view).evaluate((element) => ({
        top: element.scrollTop,
        height: element.scrollHeight,
        viewport: element.clientHeight,
        width: element.clientWidth
      }))
    const atBottom = async (view: Page) => {
      await expect
        .poll(async () => {
          const { top, height, viewport } = await position(view)
          return height - viewport - top
        })
        .toBeLessThanOrEqual(24)
    }
    const wheel = async (view: Page, edge: 'top' | 'bottom') => {
      let previous: Awaited<ReturnType<typeof position>> | undefined
      let stable = 0
      await expect
        .poll(
          async () => {
            const current = await position(view)
            stable =
              previous &&
              current.top === previous.top &&
              current.height === previous.height &&
              current.viewport === previous.viewport &&
              current.width === previous.width
                ? stable + 1
                : 0
            previous = current
            return stable
          },
          { intervals: [100] }
        )
        .toBeGreaterThanOrEqual(2)
      const bounds = await scroller(view).boundingBox()
      if (!bounds) throw new Error('Missing Personal Assistant conversation')
      await view.mouse.move(bounds.x + 32, bounds.y + bounds.height / 2)
      const { height } = await position(view)
      await view.mouse.wheel(0, edge === 'top' ? -height : height)
    }
    await atBottom(page)
    await wheel(page, 'top')
    await expect(firstPrompt).toBeInViewport()
    await expect(latest).not.toBeInViewport()
    await expect(input).toBeFocused()
    await expect(input).toHaveText(draft)
    await wheel(page, 'bottom')
    await expect(latest).toBeInViewport()
    await expect(input).toBeInViewport()
    await expect(input).toBeFocused()
    await expect(input).toHaveText(draft)
    const [{ path }] = profileRows<{ path: string }>(
      `SELECT ws.path FROM agent_session s JOIN agent_workspace ws ON ws.id = s.workspace_id WHERE s.id = ?`,
      file.work.session_id
    )
    expect(existsSync(join(path, final.path))).toBe(false)
    await page.screenshot({ path: testInfo.outputPath('concurrent-requests.png') })
    record('Two Worker questions and one write approval are pending while the PA draft is focused')

    await wheel(page, 'top')
    await expect(firstPrompt).toBeInViewport()
    await expect(latest).not.toBeInViewport()
    const backToBottom = surface(page).getByRole('button', { name: 'Back to bottom', exact: true })
    const { height, viewport, top } = await position(page)
    expect(height - viewport - top).toBeGreaterThan(viewport)
    await expect(backToBottom).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('return-to-latest.png') })
    await backToBottom.click()
    await atBottom(page)
    await expect(latest).toBeInViewport()
    await expect(input).toHaveText(draft)

    await wheel(page, 'top')
    await expect(firstPrompt).toBeInViewport()
    await expect(latest).not.toBeInViewport()
    const anchor = await firstPrompt.boundingBox()
    if (!anchor) throw new Error('Missing history reading anchor')
    await page.screenshot({ path: testInfo.outputPath('viewing-history.png') })
    const other = await openSecond(first)
    const audienceCard = questionCard(other, audience.workTitle)
    const formatCard = questionCard(other, format.workTitle)
    const permission = approval(other)
    await expect(audienceCard.getByText(audienceQuestion, { exact: true })).toBeVisible({ timeout })
    await expect(formatCard.getByText(formatQuestion, { exact: true })).toBeVisible({ timeout })
    await permission.getByRole('button', { name: 'View content', exact: true }).click()
    await expect(permission).toContainText(final.content, { timeout })
    const pending = (await other.evaluate(() =>
      window.api.ipcApi.request('ai.personal_assistant.approvals.list')
    )) as IpcResult<PersonalAssistantApproval[]>
    if (!pending.ok) throw new Error('Could not list the live approvals')
    const stale = pending.data.find(({ source }) => source?.workTitle === audience.workTitle)?.approvalId
    if (!stale) throw new Error('Missing live approval ID for the audience question')
    const malformed = await other.evaluate(
      (approvalId) =>
        window.api.ipcApi.request('ai.personal_assistant.approvals.respond', { approvalId, approved: true }),
      stale
    )
    expect(malformed).toEqual({ ok: true, data: { ok: false, reason: 'rejected' } })
    await expect(audienceCard).toBeVisible()

    const engineering = audienceCard.getByRole('button', { name: /Engineering/ })
    const note = 'Include the platform team'
    const notes = audienceCard.getByRole('textbox', { name: 'Enter your answer...' })
    await atBottom(other)
    await expect(audienceCard).not.toBeInViewport()
    await details(other).getByRole('button', { name: 'Back', exact: true }).click()
    const tasks = surface(other).getByRole('complementary', { name: 'Tasks', exact: true })
    const answerRow = (question: string) =>
      tasks.getByRole('button', { name: /Answer →/ }).filter({ hasText: question })
    const review = tasks.getByRole('button', { name: /Review →/ }).filter({ hasText: file.workTitle })
    await expect(tasks.getByRole('heading', { name: 'Needs your attention' })).toBeVisible()
    await expect(review).toBeVisible()
    await expect(answerRow(formatQuestion)).toContainText(format.workTitle)
    await expect(answerRow(audienceQuestion)).toContainText(audience.workTitle)
    await other.screenshot({ path: testInfo.outputPath('pending-requests.png') })
    await answerRow(audienceQuestion).click()
    await expect(engineering).toBeInViewport()
    await expect(formatCard).not.toBeInViewport()
    await other.screenshot({ path: testInfo.outputPath('audience-question.png') })
    await engineering.click()
    await notes.fill(note)
    const toggle = audienceCard.getByRole('button', { expanded: true })
    await toggle.click()
    await expect(engineering).toBeHidden()
    await expect(formatCard.getByText(formatQuestion, { exact: true })).toBeVisible()
    await other.screenshot({ path: testInfo.outputPath('independently-collapsed.png') })

    await answerRow(formatQuestion).click()
    const brief = formatCard.getByRole('button', { name: /Brief/ })
    await expect(brief).toBeInViewport()
    await expect(audienceCard).not.toBeInViewport()
    await expect(audienceCard.getByRole('button', { expanded: false })).toBeVisible()
    await expect(engineering).toBeHidden()
    await brief.click()
    const formatResult = await secondAnswer
    expect(toolText(formatResult, formatCall)).toContain(`"${formatQuestion}" = "Brief"`)
    expect(toolText(formatResult, formatCall)).not.toContain(audienceQuestion)
    await expect(latest).toHaveCount(0)
    await expect(answerRow(formatQuestion)).toHaveCount(0)
    await expect(answerRow(audienceQuestion)).toBeVisible()
    await expect(audienceCard).toBeVisible()
    const completion = await publishCompletion(format, formatResult, other)
    await expect(firstPrompt).toBeInViewport()
    await expect
      .poll(async () => Math.abs(((await firstPrompt.boundingBox())?.y ?? Infinity) - anchor.y))
      .toBeLessThanOrEqual(4)
    await expect(log.getByText(completion, { exact: true })).not.toBeInViewport()
    await expect(input).toHaveText(draft)
    await page.screenshot({ path: testInfo.outputPath('history-after-completion.png') })
    await wheel(page, 'bottom')
    await expect(log.getByText(completion, { exact: true })).toBeInViewport()
    await expect(questionCard(page, audience.workTitle).or(log.getByText(completion, { exact: true }))).toHaveText([
      /Release audience/,
      completion
    ])
    await expect(approval(page)).toBeInViewport()
    await page.screenshot({ path: testInfo.outputPath('message-after-requests.png') })
    await review.click()
    await expect(permission).toContainText(final.path)
    await permission.getByRole('button', { name: 'Approve', exact: true }).click()
    const writeResult = await model.follow('receive the authorized write', writeCall)
    expect(toolText(writeResult, writeCall)).toMatch(/successfully wrote/i)
    expect(await readFile(join(path, final.path), 'utf8')).toBe(final.content)
    await expect(approval(page)).toHaveCount(0)

    await details(other).getByRole('button', { name: 'Back', exact: true }).click()
    await expect(review).toHaveCount(0)
    await answerRow(audienceQuestion).click()
    const expand = audienceCard.getByRole('button', { expanded: false })
    await expect(expand).toBeInViewport()
    await expand.click()
    await expect(engineering).toHaveAttribute('aria-pressed', 'true')
    await expect(notes).toHaveValue(note)
    await audienceCard.getByRole('button', { name: 'Submit', exact: true }).filter({ hasText: 'Submit' }).click()
    const audienceResult = await firstAnswer
    expect(toolText(audienceResult, audienceCall)).toContain(`"${audienceQuestion}" = "Engineering"`)
    expect(toolText(audienceResult, audienceCall)).toContain(note)
    expect(toolText(audienceResult, audienceCall)).not.toContain(formatQuestion)
    await expect(questionCard(page, audience.workTitle)).toHaveCount(0)
    await expect(audienceCard).toHaveCount(0)
    await expect(tasks).toBeVisible()
    await expect(answerRow(audienceQuestion)).toHaveCount(0)
    const duplicate = await other.evaluate(
      ({ approvalId, question }) =>
        window.api.ipcApi.request('ai.personal_assistant.approvals.respond', {
          approvalId,
          approved: true,
          updatedInput: { answers: { [question]: 'Design' } }
        }),
      { approvalId: stale, question: audienceQuestion }
    )
    expect(duplicate).toEqual({ ok: true, data: { ok: false, reason: 'rejected' } })
    await expect(input).toHaveText(draft)

    await publishCompletion(audience, audienceResult)
    await publishCompletion(file, writeResult)
    expect((await conversation(page)).entries.filter(({ kind }) => kind === 'input').map(({ text }) => text)).toEqual([
      audience.prompt,
      format.prompt,
      file.prompt
    ])
    await expect(input).toHaveText(draft)
    expect(model.unexpectedRequests()).toBe(0)
    await other.close()
    record(
      'Each Worker received only its own response, each work produced one receipt, and no new PA input was created'
    )
  })
})

test('keeps ordered Personal Assistant text and GenUI across restart and routes the button as new input', async ({
  desktop
}) => {
  const {
    first: { page },
    model
  } = desktop
  await openAssistant(page)
  const prompt = 'Show the release status and let me check totals.'
  const activity = 'Checking status'
  const summary = 'Release overview'
  const action = 'Review totals'
  const followUp = 'Check Q1 totals'
  await send(page, prompt)
  const turn = await model.user('start the release check', prompt)
  const waiting = surface(page).getByRole('status', { name: 'Processing…' })
  turn.sendText(activity)
  await expect(waiting).toBeVisible({ timeout })
  await expect(waiting.getByText(activity)).toHaveCount(0)
  const check = await callTool(model, turn, 'finish the activity block', paTools.list, {})
  await expect(waiting.getByText(activity)).toBeVisible({ timeout })
  const start = await callTool(model, check.request, 'publish the heading', paTools.publish, { message: summary })
  const startId = toolJson(start.request, start.call, publicationShape).message_id
  await expect(waiting).toHaveCount(0)
  const chart = await callTool(model, start.request, 'show a release action', paTools.render, {
    elements: [{ id: 'review', type: 'Button', props: { label: action, message: followUp } }]
  })
  const end = await callTool(model, chart.request, 'intentionally repeat the heading', paTools.publish, {
    message: summary
  })
  const endId = toolJson(end.request, end.call, publicationShape).message_id
  expect(endId).not.toBe(startId)
  model.answer(end.request, 'finish without publishing private notes', privateText)
  const verify = async (view: Page) => {
    const timeline = surface(view).getByRole('log')
    await expect(timeline).toHaveText(/Release overview\s*Review totals\s*Release overview/, { timeout })
    const entries = (await conversation(view)).entries
    expect(entries).toEqual([
      expect.objectContaining({ kind: 'input', text: prompt }),
      expect.objectContaining({ id: startId, text: summary }),
      expect.objectContaining({ genUi: expect.any(Object) }),
      expect.objectContaining({ id: endId, text: summary })
    ])
    expect(JSON.stringify(entries)).not.toContain(activity)
    expect(JSON.stringify(entries)).not.toContain(privateText)
    return entries.map(({ id }) => id)
  }
  const ids = await verify(page)
  await expectWorkerInput({ sessionId: (await assistantBinding(page)).mainSessionId, deliveryId: ids[0] }, 'done')
  const reopened = await desktop.restart()
  expect(await verify(reopened)).toEqual(ids)
  await surface(reopened).getByRole('button', { name: action, exact: true }).click()
  const next = await model.user('accept the selected release action', followUp)
  const result = await callTool(model, next, 'answer the new input', paTools.publish, { message: 'Totals reviewed.' })
  model.answer(result.request, 'finish the new input', privateText)
  await expect(surface(reopened).getByText('Totals reviewed.', { exact: true })).toBeVisible({ timeout })
  expect(
    (await conversation(reopened)).entries.filter((entry) => entry.kind === 'input').map((entry) => entry.text)
  ).toEqual([prompt, followUp])
  expect(model.unexpectedRequests()).toBe(0)
})

test('keeps an explicit follow-up and its file out of the active Personal Assistant turn', async ({ desktop }) => {
  const { first, model, record } = desktop
  const page = first.page
  await openAssistant(page)
  const binding = await assistantBinding(page)
  const initial = 'Summarize the release status.'
  const later = 'Separately check the invoice totals.'
  const summary = 'The release is on track.'
  const reply = 'The invoice is ready for review.'
  await send(page, initial)
  const active = await model.user('hold the first decision open', initial)
  await send(page, later, [await desktop.csv(independent)], 'next')
  const queued = (await conversation(page)).entries.filter((entry) => entry.kind === 'input')
  expect(queued.map((entry) => entry.text.trimEnd())).toEqual([initial, later])
  expect(queued[1].attachments.map((file) => file.name)).toEqual([independent.name])

  const published = await callTool(model, active, 'answer only the first request', paTools.publish, {
    message: summary
  })
  const firstAnswer = toolJson(published.request, published.call, publicationShape)
  const firstRequest = inspectRequest(published.request)
  expect(firstRequest.containsText(later)).toBe(false)
  expect(firstRequest.containsText(independent.name)).toBe(false)
  expect(model.unexpectedRequests()).toBe(0)
  model.answer(published.request, 'release the first turn', privateText)

  const next = await model.user('start the queued input in its own turn', later)
  const listed = await callTool(model, next, 'inspect the queued file', paTools.list, {})
  const catalog = toolJson(listed.request, listed.call, workListShape)
  expect(catalog.materials).toHaveLength(1)
  expect(catalog.materials[0]).toContain(independent.name)
  const separate = await callTool(model, listed.request, 'answer the queued request', paTools.publish, {
    message: reply
  })
  const nextAnswer = toolJson(separate.request, separate.call, publicationShape)
  model.answer(separate.request, 'finish the queued turn', privateText)
  await expect(surface(page).getByText(reply, { exact: true })).toBeVisible({ timeout })

  expect([firstAnswer.pa.sourceId, nextAnswer.pa.sourceId]).toEqual(queued.map((entry) => entry.id))
  const history = () =>
    profileRows<{ id: string; turn: string; delivery: string }>(
      `SELECT m.id, m.reply_id AS turn, r.status AS delivery
       FROM agent_session_message m JOIN agent_session_message r ON r.id=m.reply_id
       WHERE m.session_id = ? AND m.id IN (?, ?) ORDER BY m.id`,
      binding.mainSessionId,
      queued[0].id,
      queued[1].id
    )
  await expect
    .poll(history, { timeout })
    .toEqual(
      expect.arrayContaining(queued.map((entry) => ({ id: entry.id, turn: expect.any(String), delivery: 'success' })))
    )
  expect(new Set(history().map((row) => row.turn)).size).toBe(2)
  const answers = (await conversation(page)).entries.filter((entry) => entry.kind === 'answer')
  expect(answers.map(({ id, text }) => ({ id, text }))).toEqual([
    { id: firstAnswer.message_id, text: summary },
    { id: nextAnswer.message_id, text: reply }
  ])
  record('Two scoped answers in distinct turns. Only the second input carried the file.')
  expect(model.unexpectedRequests()).toBe(0)
})

test('publishes one revisable result across two Personal Assistant windows and restart', async ({
  desktop
}, testInfo) => {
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
  record('Uploaded both inputs and assigned the template-only work')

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
  record('Worker read the selected CSV and the other file was denied')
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
  for (const { workRef, revision } of [original, otherWork]) {
    const row = card(firstPage, workRef)
    await expect(row).toHaveAccessibleName(title)
    await expect(row).not.toContainText(`#${workRef.slice(-8)}`)
    await expect(row).not.toContainText(`Version ${revision}`)
    await expect(row.getByText(/^(Completed|Accepted|In progress)$/)).toBeVisible()
    await row.getByRole('button', { name: /^Weekly report/ }).click()
    const details = firstPage.getByRole('complementary', { name: title })
    await expect(details.getByText(`#${workRef}`, { exact: true })).toBeVisible()
    await expect(details.getByText(`Version ${revision}`, { exact: true })).toBeVisible()
    const activity = details.getByRole('region', { name: 'Work activity' })
    await expect(
      activity.getByText(workRef === original.workRef ? 'Delivered' : 'Not delivered', { exact: true })
    ).toBeVisible()
    if (workRef === original.workRef) {
      await expect(activity).toContainText(report.name)
      const editor = surface(firstPage).getByRole('textbox', { name: 'Ask a question or give me a task' })
      await editor.fill('Keep this draft')
      await expect(editor).toBeFocused()
      await expect(details).toBeVisible()
      await firstPage.screenshot({ path: testInfo.outputPath('work-details.png') })
      await editor.clear()
      await details.getByRole('button', { name: 'Close sidebar', exact: true }).click()
    } else {
      await expect(activity).not.toContainText(report.name)
    }
  }
  const untouched = revisions(otherWork.workRef)[0]
  expect(untouched.sessionId).not.toBe(original.sessionId)
  const activeDetails = firstPage.getByRole('complementary', { name: title })
  const activeProcess = activeDetails.getByRole('region', { name: 'Work activity' })
  await writeResult(model, separateWorker, separate, independent)
  await expect(activeProcess).toContainText(separate.name)
  await expect(activeProcess.getByText('Not delivered', { exact: true })).toBeVisible()
  const separateText = 'The independent record is ready.'
  const independentAnswer = await publish(firstPage, model, await receiptResult(model, separate.name, separateText))
  await expect(activeProcess.getByText('Delivered', { exact: true })).toBeVisible()
  await expect(activeProcess).not.toContainText(privateText)
  await firstPage.screenshot({ path: testInfo.outputPath('updated-activity.png') })
  await activeProcess.getByRole('button', { name: 'Read files', exact: true }).click()
  await expect(activeProcess).toContainText('filename')
  await expect(activeProcess).toContainText(independent.marker)
  await expect(activeProcess).not.toContainText(template.marker)
  await firstPage.screenshot({ path: testInfo.outputPath('tool-result.png') })
  await activeDetails.getByRole('button', { name: 'Close sidebar', exact: true }).click()

  await expect
    .poll(() => receiptRows(untouched.deliveryId).map(({ status }) => status), { timeout })
    .toEqual(['consumed'])
  record('Same-name independent work finished and published separately')
  const page = await desktop.restart()
  expect(await assistantBinding(page)).toEqual(scope)
  await expect(surface(page).getByText(reported, { exact: true })).toHaveCount(1)
  const work = card(page, original.workRef)
  const nextModel = model.modelId + '-worker'
  await work.getByRole('button').filter({ hasText: title }).click()
  const execution = page.getByRole('region', { name: 'Execution model' })
  await execution.getByRole('button').first().click()
  await page.getByText(nextModel, { exact: true }).click()
  await page.getByRole('button', { name: 'Switch model', exact: true }).click()
  await expect(execution.getByRole('button', { name: 'Use agent default' })).toBeVisible()
  await page.getByRole('complementary', { name: title }).getByRole('button', { name: 'Close sidebar' }).click()
  await expect(execution).toBeHidden()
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
  expect(revising.body.model).toBe(nextModel)
  record('Same-name misrouting was blocked and the intended revision started')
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
    let committed: { call: string; id: string } | undefined
    if (point !== 'with a placed worker input') {
      await writeResult(model, worker, report, template)
      pending = await receiptResult(model, report.name, message)
      held = pending.request
      expect(receiptRows(original.deliveryId)).toHaveLength(1)
      input = await expectWorkerInput(original, 'done')
      expect(await publicIds(first.page, work.workRef)).toEqual([])
    }
    if (point === 'after commit while rendering is paused' && pending) {
      await expect(surface(first.page).getByText(message, { exact: true })).toHaveCount(0)
      await pauseRenderer(first.page)
      const result = await reportFiles(model, held, 'publish while renderer is paused', pending.args)
      const { message_id, delivered } = toolJson(result.request, result.call, artifactShape)
      expect(delivered).toBe(pending.args.artifacts.length)
      committed = { call: result.call, id: message_id }
      held = result.request
      // The paused renderer cannot issue a conversation query. Check the actual Pi commit before killing Electron.
      await expect
        .poll(
          () =>
            profileRows(
              `SELECT coalesce(payload ->> '$.output.pa.id', payload ->> '$.output.details.structuredContent.pa.id', payload ->> '$.output.details.pa.id') AS id
                 FROM agent_session_message_part WHERE session_id = ? AND payload ->> '$.toolCallId' = ?
                 AND payload ->> '$.state' = 'output-available'`,
              scope.mainSessionId,
              result.call
            ),
          { timeout }
        )
        .toEqual([{ id: message_id }])
    }
    evidence.before = {
      point,
      scope,
      original,
      input,
      receipts: receiptRows(original.deliveryId),
      ids: committed ? [committed.id] : await publicIds(first.page, work.workRef)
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
      if (committed && resumed) expect(await publish(page, model, pending)).toBe(committed.id)
    }
    const expected = committed?.id ?? (await publish(page, model, pending))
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
    expect(await publicIds(page, work.workRef)).toEqual([expected])
    const notifications = notificationIds(scope.mainSessionId, original.sessionId)
    expect(notifications).toEqual([])
    evidence.after = {
      input: resumedInput,
      receipts: receiptRows(original.deliveryId),
      ids: await publicIds(page, work.workRef),
      notifications
    }
    record('Recovered original input, single receipt, single publication and file preview')
  })
}
