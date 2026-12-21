import { resolve } from 'node:path'

import type { Page, TestInfo } from '@playwright/test'

import type {} from '../../../src/renderer/data/utils/dataApiDevtools'
import { AgentEntitySchema } from '../../../src/shared/data/api/schemas/agents'
import { AgentSessionEntitySchema } from '../../../src/shared/data/api/schemas/agentSessions'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { closeElectronApp, expect, launchSmokeElectron, test } from './fixtures/electron.fixture'

async function capture(page: Page, info: TestInfo, name: string) {
  const path = info.outputPath(name + '.png')
  await page.screenshot({
    path,
    animations: 'disabled',
    mask: [page.locator('[aria-label="Program"]')],
    maskColor: '#dadce0'
  })
  await info.attach(name, { path, contentType: 'image/png' })
}

async function launch() {
  const env = { ...process.env, NODE_ENV: 'development' }
  Reflect.deleteProperty(env, 'ELECTRON_RENDERER_URL')
  const app = await launchSmokeElectron({ args: ['.'], env, timeout: 60000 })
  try {
    const main = () => app.windows().find((w) => w.url().includes('/windows/main/index.html'))
    await expect.poll(() => !!main(), { timeout: 60000 }).toBeTruthy()
    const page = main()!
    console.log(app.process().pid, page.url(), process.env.CS_DEV_PROFILE_ROOT)
    await page.waitForSelector('#root', { state: 'attached' })
    return { app, page }
  } catch (e) {
    await closeElectronApp(app)
    throw e
  }
}

async function createSession(page: Page, agentId: string, name: string) {
  const response = await page.evaluate(
    ({ agentId, name }) =>
      window.api.dataApi.request({
        id: name,
        method: 'POST',
        path: '/agent-sessions',
        body: { agentId, name, workspace: { type: 'system' } }
      }),
    { agentId, name }
  )
  expect(response.status).toBe(201)
  return AgentSessionEntitySchema.parse(response.data).id
}

type RunningApp = Awaited<ReturnType<typeof launch>>

async function openTab({ app, page }: RunningApp, url: string, title: string) {
  const result = await page.evaluate(
    ({ url, title }) => window.api.ipcApi.request('tab.detach', { id: crypto.randomUUID(), url, title, type: 'route' }),
    { url, title }
  )
  expect(result).toMatchObject({ ok: true })
  let tab: Page | undefined
  await expect
    .poll(
      async () => {
        for (const w of app.windows()) {
          if (
            w.url().includes('/windows/subWindow/') &&
            (await w.getByText(title, { exact: true }).first().isVisible())
          ) {
            tab = w
            return true
          }
        }
        return false
      },
      { timeout: 30000 }
    )
    .toBe(true)
  return tab!
}

async function readMode(page: Page, path: string) {
  const response = await page.evaluate(
    (path) => window.api.dataApi.request({ id: crypto.randomUUID(), method: 'GET', path }),
    path
  )
  expect(response.status).toBe(200)
  return path.startsWith('/agents/')
    ? (AgentEntitySchema.parse(response.data).configuration?.permission_mode ?? null)
    : (AgentSessionEntitySchema.parse(response.data).permissionMode ?? null)
}

const plan = 'Permission Mode · Plan Mode · Only this conversation'
const ask = 'Permission Mode · Ask Before Acting'
const reset = 'Reset to agent default'
const permissions = (page: Page) => page.getByRole('button', { name: 'Permission Mode', exact: true })

async function tooltip(page: Page) {
  await page.bringToFront()
  await page.mouse.move(10, 10)
  await permissions(page).hover()
  const label = page
    .getByText(/^Permission Mode · /)
    .filter({ visible: true })
    .first()
  await expect(label).toBeVisible()
  return label
}

async function selectPlan(page: Page) {
  await page.getByRole('button', { name: 'Input Quick Panel' }).click()
  await page.getByText('Plan Mode', { exact: true }).click()
}

async function seed(main: Page, info: TestInfo) {
  await main.evaluate(async (version) => {
    await window.api.preference.set('app.privacy.policy_version', version)
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
    await window.api.preference.set('app.language', 'en-US')
  }, LATEST_PRIVACY_POLICY_VERSION)
  const result = await main.evaluate(
    (localRuntime) =>
      window.api.ipcApi.request('ai.agent.create', { type: 'local', name: 'Qwen Code', model: null, localRuntime }),
    {
      presetId: 'qwen',
      enabled: true,
      executableOverride: process.execPath,
      args: [resolve('src/main/ai/runtime/__tests__/fixtures/localAgent.mjs'), 'acp', 'qwen-native-permissions'],
      env: { FIXTURE_LOG: info.outputPath('acp.log') }
    }
  )
  expect(result).toMatchObject({ ok: true })
  const id = AgentEntitySchema.parse((result as { data: unknown }).data).id
  const a = await createSession(main, id, 'Review A')
  const b = await createSession(main, id, 'Review B')
  return { id, a, b }
}

test('local permission mode stays with the conversation across restarts', async () => {
  const info = test.info()
  test.setTimeout(150000)
  let running = await launch()
  try {
    const { id, a, b } = await seed(running.page, info)
    const sessionMode = (key: string) => readMode(running.page, '/agent-sessions/' + key)
    const agentMode = () => readMode(running.page, '/agents/' + id)
    const conversation = (key: string, title: string) => openTab(running, '/app/agents?sessionId=' + key, title)

    const first = await conversation(a, 'Review A')
    await permissions(first).click()
    await expect(first.getByText('Ask Before Acting', { exact: true })).toBeVisible()
    await first.keyboard.press('Escape')
    await selectPlan(first)
    const label = await tooltip(first)
    await capture(first, info, 'tooltip')
    // Keep collecting the other windows even when one part of the permission UI regresses.
    await expect.soft(label).toHaveText(plan)
    await permissions(first).click()
    await expect(first.getByText('Ask Before Acting', { exact: true })).toBeVisible()
    await capture(first, info, 'menu')
    await expect.soft(first.getByText(reset, { exact: true })).toBeVisible()
    await expect.soft(first.getByText('Use CLI default', { exact: true })).toBeVisible()
    const modes = { a: await sessionMode(a), b: await sessionMode(b), agent: await agentMode() }
    console.log('After Plan', modes)
    expect.soft(modes).toEqual({ a: 'plan', b: null, agent: null })

    const second = await conversation(b, 'Review B')
    const other = await tooltip(second)
    await capture(second, info, 'other')
    await expect.soft(other).toHaveText(ask)

    await closeElectronApp(running.app)
    running = await launch()
    const reopened = await conversation(a, 'Review A')
    const persisted = await tooltip(reopened)
    await capture(reopened, info, 'restart')
    const restored = await sessionMode(a)
    console.log('After restart', restored)
    await expect.soft(persisted).toHaveText(plan)
    expect.soft(restored).toBe('plan')

    const c = await createSession(running.page, id, 'Review C')
    const third = await conversation(c, 'Review C')
    await expect.soft(await tooltip(third)).toHaveText(ask)
    expect(await sessionMode(c)).toBeNull()

    const settings = await openTab(running, '/settings/local-agents?id=qwen', 'Settings')
    await expect(settings.getByRole('button', { name: 'Program', exact: true })).toBeVisible()
    await capture(settings, info, 'settings')
    const select = settings.getByRole('combobox', { name: 'Default permission mode' })
    await expect(select).toHaveText('Use CLI default')

    await select.click()
    await capture(settings, info, 'options')
    await settings.getByRole('option', { name: /Auto-accept Edits/ }).click()
    await expect.poll(agentMode).toBe('acceptEdits')
    console.log('Agent default changed', await agentMode(), await sessionMode(a))
    await expect(await tooltip(third)).toHaveText('Permission Mode · Auto-accept Edits')
    await expect(await tooltip(reopened)).toHaveText(plan)
    await settings.bringToFront()
    expect(await sessionMode(a)).toBe('plan')
    await select.click()
    await settings.getByRole('option', { name: 'Use CLI default' }).click()
    await expect.poll(agentMode).toBeNull()
    await expect(await tooltip(third)).toHaveText(ask)

    await reopened.bringToFront()
    await permissions(reopened).click()
    await reopened.getByText(reset, { exact: true }).click()
    await expect.poll(() => sessionMode(a)).toBeNull()
    console.log('After reset', await sessionMode(a))
    await expect(await tooltip(reopened)).toHaveText(ask)
  } finally {
    await closeElectronApp(running.app)
  }
})
