import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AgentEntitySchema } from '@shared/data/api/schemas/agents'
import type { ScheduledTaskEntity, TaskRunLogEntity } from '@shared/data/types/agent'
import { createUniqueModelId } from '@shared/data/types/model'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { openLaunchpadApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

export async function scheduledTasks(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat replies; real Electron UI, IPC and persisted data. Does not validate external model quality.'
  })
  const providerId = `mp58-${Date.now()}`
  const agentName = app.resourceName(`Schedule agent ${Date.now()}`)
  const name = app.resourceName(`Scheduled time ${Date.now()}`)
  let task: ScheduledTaskEntity | undefined
  let agentId: string | undefined
  await testInfo.attach('MP-58 model source', {
    body: 'Local OpenAI HTTP mock; real Pi agent, scheduler, task persistence and run history.',
    contentType: 'text/plain'
  })
  const server = await startMockChatServer()
  try {
    await screenshot('MP-58 application before setup')
    const seeded = await page.evaluate(
      async ({ providerId, baseUrl, modelId }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp58-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP58 mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp58-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const model = await window.api.dataApi.request({
          id: 'mp58-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        })
        return [provider.status, enabled.status, model.status]
      },
      { providerId, baseUrl: server.baseUrl, modelId: server.modelId }
    )
    expect(seeded).toEqual([201, 200, 201])
    const agent = await page.evaluate(
      ({ name, model }) =>
        window.api.ipcApi.request('ai.agent.create', {
          name,
          model,
          type: 'pi-durable',
          configuration: { permission_mode: 'bypassPermissions' }
        }),
      { name: agentName, model: createUniqueModelId(providerId, server.modelId) }
    )
    const created = agent as { ok: boolean; data: unknown }
    expect(created.ok).toBe(true)
    agentId = AgentEntitySchema.parse(created.data).id
    await page.reload()
    await openLaunchpadApp(page, 'Scheduled Tasks')
    const showSidebar = page.getByRole('button', { name: 'Show Sidebar', exact: true })
    const addTask = page.getByRole('button', { name: 'Add scheduled task', exact: true })
    await expect(addTask.or(showSidebar)).toBeVisible()
    if (await showSidebar.isVisible()) await showSidebar.click()
    await screenshot('MP-58 scheduled tasks before creation')
    await addTask.click()
    const dialog = page.getByRole('dialog', { name: 'New scheduled task', exact: true })
    await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(name)
    await dialog.locator('[contenteditable="true"]').fill('输出当前时间')
    await dialog.getByRole('button', { name: 'Bind Agent', exact: true }).click()
    await page.getByRole('option').filter({ hasText: agentName }).click()
    await dialog.getByRole('combobox', { name: 'Execution Frequency', exact: true }).click()
    await page.getByRole('option', { name: 'Cron expression', exact: true }).click()
    await dialog.getByRole('textbox', { name: 'Cron expression', exact: true }).fill('not-a-cron')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog.getByText('Enter a valid Cron expression.', { exact: true })).toBeVisible()
    await expect(dialog).toBeVisible()
    await screenshot('MP-58 invalid cron validation')
    await dialog.getByRole('combobox', { name: 'Execution Frequency', exact: true }).click()
    await page.getByRole('option', { name: 'Custom interval', exact: true }).click()
    await dialog.getByRole('spinbutton', { name: 'Interval', exact: true }).fill('1')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toBeHidden()
    const card = page.getByRole('region', { name: 'Active', exact: true }).getByRole('button').filter({ hasText: name })
    await expect(card.getByText(/^Every 1 minutes?$/)).toBeVisible()
    await expect(card).toHaveAttribute('aria-pressed', 'true')
    await screenshot('MP-58 saved task in active group')
    const taskId = await page.evaluate(async (name) => {
      const response = await window.api.dataApi.request({
        id: 'mp58-created-task',
        method: 'GET',
        path: '/agent-tasks',
        params: { limit: 500 }
      })
      if (response.status !== 200) throw new Error('Unable to read the created scheduled task')
      const rows = (response.data as { items: ScheduledTaskEntity[] }).items.filter((item) => item.name === name)
      if (rows.length !== 1) throw new Error('The scheduled task must have one persisted identity')
      return rows[0].id
    }, name)
    await card.click()
    const readTask = async () => {
      const response = await page.evaluate(
        (taskId) => window.api.dataApi.request({ id: 'mp58-read', method: 'GET', path: `/agent-tasks/${taskId}` }),
        taskId
      )
      expect(response.status).toBe(200)
      return response.data as ScheduledTaskEntity
    }
    task = await readTask()
    expect(task.prompt).toBe('输出当前时间')
    expect(task.trigger).toMatchObject({ kind: 'interval', ms: 60_000 })
    expect(task.enabled).toBe(true)
    expect(Date.parse(task.nextRun!)).toBeGreaterThan(Date.now())
    const readLogs = async () => {
      const response = await page.evaluate(
        ({ agentId, id }) =>
          window.api.dataApi.request({ id: 'mp58-logs', method: 'GET', path: `/agents/${agentId}/tasks/${id}/logs` }),
        task!
      )
      expect(response.status).toBe(200)
      return (response.data as { items: TaskRunLogEntity[] }).items
    }
    expect(await readLogs()).toHaveLength(0)
    const openActions = async () => page.getByRole('button', { name: `More ${name}`, exact: true }).click()
    await openActions()
    await page.getByRole('menuitem', { name: 'Run now', exact: true }).click()
    const request = await server.nextRequest(60_000)
    expect(JSON.stringify(request.body.messages)).toContain('输出当前时间')
    await expect(page.getByText('Running', { exact: true })).toBeVisible()
    const manualRuns = (await readLogs()).filter((run) => run.trigger === 'manual')
    expect(manualRuns).toHaveLength(1)
    const [running] = manualRuns
    expect(running.status).toBe('running')
    await screenshot('MP-58 immediate run in progress')
    const answer = new Date().toISOString()
    request.complete(JSON.stringify({ summary: answer, report: answer }))
    await expect
      .poll(async () => (await readLogs()).find((run) => run.id === running.id)?.status, { timeout: 60_000 })
      .toBe('completed')
    const relay = await server.nextRequest()
    expect(JSON.stringify(relay.body.messages)).toContain(answer)
    relay.complete(answer)

    const runHistory = page.getByRole('button', { name: /View in session/ }).filter({ hasText: answer })
    await expect(runHistory.getByText('Completed', { exact: true })).toBeVisible()
    await expect(runHistory.getByText(answer, { exact: true })).toBeVisible()
    const beforePause = await readTask()
    const deadline = Date.parse(beforePause.nextRun ?? '')
    const logsBeforePause = await readLogs()
    const completed = logsBeforePause.filter((run) => run.trigger === 'manual')
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({ id: running.id, status: 'completed' })
    expect(completed[0].durationMs).toBeGreaterThan(0)
    expect(completed[0].result).toContain(answer)
    for (const run of logsBeforePause.filter((run) => run.id !== running.id)) {
      expect(run).toMatchObject({ trigger: 'schedule', status: 'coalesced', reasonCode: 'run-in-progress' })
    }
    await openActions()
    await page.getByRole('menuitem', { name: 'Pause', exact: true }).click()
    await expect(
      page.getByRole('region', { name: 'Paused', exact: true }).getByRole('button').filter({ hasText: name })
    ).toBeVisible()
    await expect.poll(async () => (await readTask()).status).toBe('paused')
    expect((await readTask()).nextRun).toBeNull()
    expect(Date.now(), 'The task must be paused before its scheduled deadline').toBeLessThan(deadline)
    // Cross the original deadline to catch a paused timer that still fires.
    await expect.poll(() => Date.now(), { timeout: 70_000, intervals: [1_000] }).toBeGreaterThan(deadline + 2_000)
    expect((await readLogs()).map(({ id }) => id)).toEqual(logsBeforePause.map(({ id }) => id))
    await screenshot('MP-58 paused beyond original deadline')
    await openActions()
    await page.getByRole('menuitem', { name: 'Continue', exact: true }).click()
    await expect(card).toBeVisible()
    await expect.poll(async () => (await readTask()).status).toBe('active')
    const resumed = await readTask()
    expect(Date.parse(resumed.nextRun!)).toBeGreaterThan(Date.now())
    expect(Date.parse(resumed.nextRun!)).toBeGreaterThan(deadline)
    await expect(card).toHaveAttribute('aria-pressed', 'true')
    await screenshot('MP-58 resumed with refreshed next run')
    await runHistory.click()
    const back = page.getByRole('button', { name: 'Back', exact: true })
    const conversation = page.locator('[data-ui~="part:conversation-main"]:visible').filter({ has: back })
    await expect(conversation.locator(back)).toBeVisible()
    await expect(conversation.locator('[data-ui~="chat.message"]').getByText(answer, { exact: true })).toBeVisible()
    await screenshot('MP-58 completed execution conversation')
  } finally {
    try {
      if (task)
        await page.evaluate(
          ({ agentId, id }) => window.api.ipcApi.request('ai.agent.task.delete', { agentId, taskId: id }),
          task
        )
      if (agentId) {
        const deletedAgent = await page.evaluate(
          (agentId) => window.api.ipcApi.request('ai.agent.delete_permanently', { agentId, deleteSessions: true }),
          agentId
        )
        expect(deletedAgent).toMatchObject({ ok: true, data: { deleted: true } })
      }
      await page.evaluate(
        (providerId) =>
          window.api.dataApi.request({
            id: 'mp58-delete-provider',
            method: 'DELETE',
            path: `/providers/${providerId}`
          }),
        providerId
      )
    } finally {
      await server.close()
    }
  }
}
