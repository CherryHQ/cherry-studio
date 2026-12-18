import { afterEach, expect, it, vi } from 'vitest'

import { appLaunchpadPageSlot } from '@cherrystudio/plugin-sdk/ui'
import { ipcApi } from '@renderer/ipc'

import { UiPluginRegistry } from '../uiPluginRegistry'

const id = 'cherry.review'
const version = '1.0.0'
const ref = { pluginId: id, version, digest: 'a'.repeat(64), generation: 2, trial: false }
const active = {
  id,
  version,
  installState: 'installed-enabled',
  runtimeState: 'active',
  generation: 2,
  revision: 2,
  officialUi: ref
}
const trial = {
  ...active,
  revision: 1,
  installState: 'installed-disabled',
  runtimeState: 'dormant',
  officialUi: { ...ref, trial: true }
}
const disabled = { id, revision: 3, installState: 'installed-disabled' }
const entry = {
  bindings: [{ from: '@cherrystudio/plugin-sdk/ui', name: null, local: 'ui' }],
  body: `return ui.defineUiPlugin({
    id:'cherry.review',version:'1.0.0',
    setup(ctx) {
      ctx.slots.register(ui.appLaunchpadPageSlot, {id:'inbox', component:()=>null})
      ctx.i18n.registerResources({'en-us':{title:'Inbox'}})
    }
  })`
}
const css = '[data-cherry-plugin="cherry.review"] .review { color: red }'
const payload = { entry, css, lease: null }
const styles = () => [...document.head.querySelectorAll('style')].filter((style) => style.textContent === css)
const portals = () => document.body.querySelectorAll('[data-cherry-plugin="cherry.review"]')

afterEach(() => {
  vi.restoreAllMocks()
})

it('publishes the prepared UI once, shares SDK slots and releases each window independently', async () => {
  const first = new UiPluginRegistry()
  const second = new UiPluginRegistry()
  const locale = vi.fn()
  first.onI18nChange(locale)
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockResolvedValueOnce({ ...payload, lease: 'ticket' })
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(payload)
  try {
    await first.sync(trial)
    expect(request).toHaveBeenCalledWith('plugin.official.ui.ack', { pluginId: id, lease: 'ticket', ok: true })
    expect(first.getExtensions(appLaunchpadPageSlot)).toEqual([])
    expect(locale).not.toHaveBeenCalled()
    expect(styles()).toHaveLength(0)
    await first.sync(active)
    await first.sync({ ...active, revision: 3 })
    await second.sync(active, true)
    expect(request).toHaveBeenCalledTimes(3)
    for (const registry of [first, second]) {
      const slots = registry.getExtensions(appLaunchpadPageSlot)
      expect(slots).toMatchObject([{ pluginId: id, contribution: { id: 'inbox' } }])
      expect(slots[0].portal?.isConnected).toBe(true)
    }
    expect(locale).toHaveBeenCalledTimes(1)
    expect(styles()).toHaveLength(2)
    first.releaseInstallations()
    expect(locale).toHaveBeenLastCalledWith({ type: 'dispose', pluginId: id })
    expect(second.isEnabled(id)).toBe(true)
    expect(portals()).toHaveLength(1)
    await second.sync(disabled)
    await second.sync(active, true)
    expect(second.isRegistered(id)).toBe(false)
    expect(styles()).toHaveLength(0)
    expect(portals()).toHaveLength(0)
  } finally {
    first.releaseInstallations()
    second.releaseInstallations()
  }
})

it('does not execute a stale window response after disable', async () => {
  const registry = new UiPluginRegistry()
  const late = Promise.withResolvers<typeof payload>()
  const request = vi.spyOn(ipcApi, 'request').mockImplementationOnce(() => late.promise)
  const loading = registry.sync(active)
  await registry.sync(disabled)
  const executed = vi.fn()
  document.addEventListener('plugin-executed', executed)
  try {
    late.resolve({
      ...payload,
      entry: { ...entry, body: "document.dispatchEvent(new Event('plugin-executed'));" + entry.body }
    })
    await loading
    expect(executed).not.toHaveBeenCalled()
  } finally {
    document.removeEventListener('plugin-executed', executed)
    registry.releaseInstallations()
  }
  expect(request).toHaveBeenCalledTimes(1)
  expect(registry.isRegistered(id)).toBe(false)
  expect(portals()).toHaveLength(0)
})

it('fails the trial when the SDK identity or module version is wrong', async () => {
  const registry = new UiPluginRegistry()
  const request = vi.spyOn(ipcApi, 'request').mockResolvedValueOnce({
    ...payload,
    lease: 'wrong',
    entry: { ...entry, body: entry.body.replace('1.0.0', '2.0.0') }
  })
  await registry.sync(trial)
  expect(request).toHaveBeenCalledWith('plugin.official.ui.ack', { pluginId: id, lease: 'wrong', ok: false })
  expect(registry.isRegistered(id)).toBe(false)
})
