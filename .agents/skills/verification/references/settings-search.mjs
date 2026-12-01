function findNativeCancel(node) {
  if (node.attributes?.includes('-webkit-search-cancel-button')) return node
  for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
    const match = findNativeCancel(child)
    if (match) return match
  }
}

export default async ({ page, shot }) => {
  page.setDefaultTimeout(12_000)
  const onboarding = page.getByRole('button', { name: /^(Set up later|稍后设置)$/ })
  const settings = page.locator('[data-ui~="settings.view"]:visible')
  await page.locator('#app-sidebar:visible').or(settings).or(onboarding).first().waitFor({ timeout: 40_000 })
  if (await onboarding.isVisible()) await onboarding.click()

  if (!(await settings.isVisible())) {
    const accountMenu = page.locator('[aria-label="Account menu"], [aria-label="账户菜单"]')
    if (!(await accountMenu.isVisible())) {
      await page.locator('[data-ui~="app.sidebar"] button[data-notification-anchor="left"]').click()
    }
    await accountMenu.getByRole('button', { name: /^(Settings|设置)$/ }).click()
  }

  const navigation = settings.locator('[data-ui~="settings.navigation"]')
  await navigation.getByRole('button', { name: /^(Skills|技能)$/ }).click()
  const content = settings.locator('[data-ui~="settings.content"]')
  const search = /^(Search|搜索)$/
  const input = content.getByRole('searchbox', { name: search })
  const trigger = content.getByRole('button', { name: search })
  await trigger.click()
  await input.pressSequentially('cherry')
  const clear = content.getByRole('button', { name: /^(Clear|清除)$/ })
  await clear.waitFor()

  const selector = '[data-ui~="settings.content"] input[type="search"]'
  await page.waitForFunction(
    (inputSelector) => document.querySelector(inputSelector)?.getBoundingClientRect().width >= 210,
    selector
  )
  const bounds = await input.boundingBox()
  if (!bounds) throw new Error('Search field is not visible for capture')
  const clip = {
    x: Math.round(bounds.x - 10),
    y: Math.round(bounds.y - 8),
    width: Math.round(bounds.width + 20),
    height: Math.round(bounds.height + 16)
  }
  await shot('search-controls', clip)

  const cdp = await page.context().newCDPSession(page)
  let nativeCancelBox = null
  try {
    await cdp.send('DOM.enable')
    const { root } = await cdp.send('DOM.getDocument')
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector })
    if (!nodeId) throw new Error('Search input missing from CDP DOM')
    const { node } = await cdp.send('DOM.describeNode', { nodeId, depth: -1, pierce: true })
    const native = findNativeCancel(node)
    if (!native) throw new Error('CDP did not expose the native search cancel control')
    const box = await cdp.send('DOM.getBoxModel', { backendNodeId: native.backendNodeId }).catch((error) => {
      if (/Could not compute box model/.test(error.message)) return null
      throw error
    })
    if (box) nativeCancelBox = [box.model.width, box.model.height]
  } finally {
    await cdp.detach()
  }

  await clear.click()
  await trigger.waitFor()
  const collapsedAfterClear = (await input.count()) === 0
  const searchButtonFocused = await trigger.evaluate((button) => button === button.ownerDocument.activeElement)
  if (!collapsedAfterClear || !searchButtonFocused)
    throw new Error('Clear did not collapse and refocus the search field')
  await page.waitForFunction(() => getComputedStyle(document.activeElement).opacity === '1')
  await shot('search-cleared', clip)
  process.stdout.write(`${JSON.stringify({ nativeCancelBox, collapsedAfterClear, searchButtonFocused })}\n`)
}
