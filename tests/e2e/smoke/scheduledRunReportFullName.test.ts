import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'

const taskName = 'Operations Review '.repeat(5) + '— Suffix-28574-End'
const report = 'Review complete. Two operations need approval.'

test('scheduled report keeps a compact marker and reveals the entire task name', async ({
  electronApp,
  mainWindow: page
}) => {
  await page.evaluate(async (policyVersion) => {
    await window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.onboarding.provider_setup.status': 'skipped',
      'app.privacy.policy_version': policyVersion
    })
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()
  // Wait for the tab shell to restore its initial route before opening the seeded topic.
  await page.getByRole('button', { name: 'Open global search' }).waitFor()
  const topicId = await page.evaluate(
    async ({ taskName, report }) => {
      const create = async (path: string, body: Record<string, unknown>) => {
        const response = await window.api.dataApi.request({ id: crypto.randomUUID(), method: 'POST', path, body })
        if (response.error) throw new Error(response.error.message)
        return (response.data as { id: string }).id
      }
      const id = await create('/topics', { name: 'Scheduled reports' })
      await create(`/topics/${id}/messages`, {
        role: 'user',
        status: 'success',
        data: {
          parts: [
            {
              type: 'data-scheduled-run-report',
              data: {
                taskId: crypto.randomUUID(),
                runId: crypto.randomUUID(),
                firedAt: new Date().toISOString(),
                taskName,
                report
              }
            }
          ]
        }
      })
      return id
    },
    { taskName, report }
  )
  await page.evaluate(
    (id) => window.api.ipcApi.request('navigation.open_route_in_main', { path: `/app/chat?topicId=${id}` }),
    topicId
  )

  const marker = page.getByTestId('scheduled-run-report-marker').filter({ visible: true })
  const trigger = marker.getByRole('button', { name: /Suffix-28574-End/ })
  const name = trigger.getByTestId('scheduled-run-report-task-name')
  const content = marker.getByTestId('scheduled-run-report-content')
  const viewRun = marker.getByRole('button', { name: 'View run' })
  const checkCollapsed = async () => {
    await expect(name).toHaveText(taskName)
    await expect(trigger).toHaveAttribute('aria-expanded', 'false')
    await expect(content).toBeHidden()
    await expect(viewRun).toBeVisible()
    const size = await name.evaluate((el) => ({
      width: el.clientWidth,
      text: el.scrollWidth,
      overflow: getComputedStyle(el).textOverflow,
      wrapping: getComputedStyle(el).whiteSpace
    }))
    const row = await marker.evaluate((el) => ({
      height: el.clientHeight,
      width: el.clientWidth,
      total: el.scrollWidth
    }))
    expect(size.width).toBeGreaterThan(0)
    expect(size.text).toBeGreaterThan(size.width)
    expect(size.overflow).toBe('ellipsis')
    expect(size.wrapping).toBe('nowrap')
    expect(row.height).toBeLessThanOrEqual(30)
    expect(row.total).toBeLessThanOrEqual(row.width + 1)
  }
  await trigger.waitFor()
  await page.mouse.move(60, 300, { steps: 10 })
  await checkCollapsed()
  const tooltip = page.locator('[data-slot="tooltip-content"]').filter({ hasText: taskName })
  const checkTooltip = async () => {
    await expect(tooltip).toBeVisible()
    expect(await tooltip.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  }
  await name.hover()
  await checkTooltip()
  await page.mouse.move(60, 300, { steps: 10 })
  await expect(tooltip).toBeHidden()
  await viewRun.focus()
  await page.keyboard.press('Shift+Tab')
  await checkTooltip()
  await expect(trigger).toBeFocused()

  await trigger.click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await expect(content.getByText(report, { exact: true })).toBeVisible()
  const title = content.getByTestId('scheduled-run-report-title')
  await expect(title).toHaveText(taskName)
  await expect(title).toBeVisible()
  await expect(title).not.toHaveCSS('white-space', 'nowrap')
  await expect(title).not.toHaveCSS('text-overflow', 'ellipsis')
  expect(await title.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)

  await trigger.click()
  await page.mouse.move(60, 300, { steps: 10 })
  await checkCollapsed()
  const browserWindow = await electronApp.browserWindow(page)
  await browserWindow.evaluate((win) => win.setSize(900, 700))
  await expect.poll(() => marker.evaluate((el) => el.clientWidth)).toBeLessThan(650)
  await checkCollapsed()
  await viewRun.click()
  // The app routes within tabs, so the Electron window URL stays on index.html.
  await expect(page.getByRole('button', { name: 'Add scheduled task' })).toBeVisible()
})
