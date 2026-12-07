import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { _electron as electron } from '@playwright/test'

const appRoot = process.cwd()
const profileRoot = process.env.PROBE_PROFILE
const outDir = process.env.PROBE_OUT
const tag = process.env.PROBE_TAG ?? 'run'
if (!profileRoot || !outDir) throw new Error('PROBE_PROFILE and PROBE_OUT required')
mkdirSync(outDir, { recursive: true })

const log = (...a) => console.log(`[probe:${tag}]`, ...a)

const app = await electron.launch({
  args: ['.'],
  cwd: appRoot,
  env: { ...process.env, CS_DEV_PROFILE_ROOT: profileRoot }
})
const page = await app.firstWindow()
await page.waitForLoadState('domcontentloaded')
await app.evaluate(async ({ BrowserWindow }) => {
  const win = BrowserWindow.getAllWindows()[0]
  win.setContentSize(1440, 889)
  win.show()
})
await page.waitForTimeout(4000)

const info = await app.evaluate(async ({ app: electronApp }) => ({
  version: electronApp.getVersion(),
  isPackaged: electronApp.isPackaged,
  userData: electronApp.getPath('userData')
}))
log('app', JSON.stringify(info))

const env = await page.evaluate(() => ({
  lang: document.documentElement.lang,
  navigatorLanguage: navigator.language,
  viewport: { width: window.innerWidth, height: window.innerHeight },
  dpr: window.devicePixelRatio
}))
log('env', JSON.stringify(env))

await page.screenshot({ path: join(outDir, `${tag}-00-initial.png`) })

// First-run onboarding: accept the privacy checkbox and choose "Set up later".
const setUpLater = page.getByText('Set up later', { exact: true }).first()
if (await setUpLater.isVisible().catch(() => false)) {
  const checkbox = page.locator('input[type="checkbox"]').first()
  if (await checkbox.count()) {
    const checked = await checkbox.isChecked().catch(() => true)
    if (!checked) await checkbox.check({ force: true }).catch(() => {})
  }
  await page.waitForTimeout(300)
  await setUpLater.click({ force: true })
  await page.waitForTimeout(3000)
  log('onboarding: clicked Set up later')
}
await page.screenshot({ path: join(outDir, `${tag}-00b-after-onboarding.png`) })

async function state(label) {
  const s = await page.evaluate(() => {
    const menus = [...document.querySelectorAll('[role="menu"]')].filter((el) => {
      const style = window.getComputedStyle(el)
      return el.getAttribute('data-state') === 'open' && style.visibility !== 'hidden' && style.display !== 'none'
    })
    const active = document.activeElement
    const describe = (el) =>
      el
        ? {
            tag: el.tagName,
            role: el.getAttribute('role'),
            label: el.getAttribute('aria-label'),
            text: (el.textContent ?? '').trim().slice(0, 40),
            expanded: el.getAttribute('aria-expanded'),
            haspopup: el.getAttribute('aria-haspopup')
          }
        : null
    return {
      openMenuCount: menus.length,
      openMenuLabels: menus.map((m) => m.getAttribute('aria-label')),
      active: describe(active),
      activeInMenu: !!active?.closest('[role="menu"]')
    }
  })
  log(label, JSON.stringify(s))
  return s
}

const trigger = page.locator('[data-notification-anchor="left"]').first()
await trigger.waitFor({ state: 'visible', timeout: 30000 })
await trigger.hover()
await page.waitForTimeout(300)
await trigger.click()
await page.waitForTimeout(800)
await state('after-open-account-menu')
await page.screenshot({ path: join(outDir, `${tag}-01-account-menu.png`) })

const menu = process.env.PROBE_MENU ?? 'appearance'
const submenuLabel = menu === 'help' ? 'Help' : 'Appearance'
const itemLabel = menu === 'help' ? "What's new" : 'Light'
const itemSelector = menu === 'help' ? '[role="menuitem"]' : '[role="menuitemradio"]'

const submenuTrigger = page.locator('[role="menuitem"]', { hasText: submenuLabel }).first()
await submenuTrigger.waitFor({ state: 'visible', timeout: 10000 })
await submenuTrigger.click()
await page.waitForTimeout(800)
let s = await state(`after-open-${menu}-submenu`)
if (!(s.active?.tag === 'DIV' && (s.active?.text ?? '').includes(itemLabel))) {
  await page.keyboard.press('ArrowRight')
  await page.waitForTimeout(400)
  s = await state('after-arrowright')
}
if (!(s.active?.text ?? '').includes(itemLabel)) {
  await page.evaluate(
    ({ itemSelector, itemLabel }) => {
      const item = [...document.querySelectorAll(itemSelector)].find((el) => (el.textContent ?? '').includes(itemLabel))
      item?.focus()
    },
    { itemSelector, itemLabel }
  )
  await page.waitForTimeout(400)
  await state('after-programmatic-focus')
}
await page.screenshot({ path: join(outDir, `${tag}-${menu}-submenu-open.png`) })

await page.keyboard.press('Escape')
await page.waitForTimeout(800)
await state('after-escape')
await page.screenshot({ path: join(outDir, `${tag}-${menu}-after-escape.png`) })

await app.close()
log('done')
