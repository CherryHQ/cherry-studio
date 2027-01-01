import enUs from '../../../src/renderer/i18n/locales/en-us.json'
import zhCn from '../../../src/renderer/i18n/locales/zh-cn.json'
import { BUILTIN_AGENT_ROLE } from '../../../src/shared/ai/builtinAgent'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { resizeGlobalSidebar, selectSidebarApp } from '../regression/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

test('localizes the empty Cherry Assistant composer after returning from Settings in both directions', async ({
  mainWindow: page
}, testInfo) => {
  test.setTimeout(120_000)
  await page.evaluate(async (policyVersion) => {
    await window.api.preference.set('app.privacy.policy_version', policyVersion)
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
    await window.api.preference.set('app.language', 'en-US')
    await window.api.preference.set('agent.session.position', 'right')
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()

  const assistantId = await page.evaluate(async (role) => {
    const response = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'GET',
      path: '/agents'
    })
    if (response.error) throw new Error(response.error.message)
    const items = (response.data as { items: Array<{ id: string; configuration?: { builtin_role?: string } }> }).items
    return items.find((agent) => agent.configuration?.builtin_role === role)?.id ?? null
  }, BUILTIN_AGENT_ROLE.ASSISTANT)
  if (!assistantId) throw new Error('Cherry Assistant is missing from the fresh profile')

  const tabBar = uiLocator(page, 'app.tab-bar')
  const activeTab = tabBar.locator('[data-tab-id][data-active="true"]')
  const agentView = uiLocator(page, 'agent.view').filter({ visible: true })
  const composer = uiLocator(agentView, 'chat.composer').filter({ visible: true })
  const placeholder = composer.locator('[data-placeholder]').filter({ visible: true })
  const settings = uiLocator(page, 'settings.view').filter({ visible: true })
  const key = 'agent.input.placeholder'

  await selectSidebarApp(page, 'Work')
  const assistantRow = agentView.locator(`#resource-list-option-${assistantId}`)
  if ((await assistantRow.getAttribute('aria-selected')) !== 'true') await assistantRow.click()
  await expect(assistantRow).toHaveAttribute('aria-selected', 'true')
  await resizeGlobalSidebar(page, 6)
  await expect(activeTab).toBeVisible()
  const tabId = await activeTab.getAttribute('data-tab-id')
  if (!tabId) throw new Error('Cherry Assistant tab is missing its ID')
  await expect(placeholder).toHaveAttribute('data-placeholder', enUs[key])

  for (const [language, catalog] of [
    ['zh-CN', zhCn],
    ['en-US', enUs]
  ] as const) {
    await selectSidebarApp(page, 'Settings')
    await expect(settings).toBeVisible()
    await expect(composer).toBeHidden()
    await page.evaluate((locale) => window.api.preference.set('app.language', locale), language)
    const back = tabBar.getByRole('button', { name: catalog['common.back'], exact: true })
    await expect(back).toBeVisible()
    await back.click()

    await expect(activeTab).toHaveAttribute('data-tab-id', tabId)
    await expect(placeholder).toHaveAttribute('data-placeholder', catalog[key])
    const screenshot = testInfo.outputPath(`composer-placeholder-${language}.png`)
    await page.screenshot({ path: screenshot })
    await testInfo.attach(`composer-placeholder-${language}`, { path: screenshot, contentType: 'image/png' })
  }
})
