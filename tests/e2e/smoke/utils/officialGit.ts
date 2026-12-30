import { expect, type Page } from '@playwright/test'

import type { IpcResult } from '../../../../src/shared/ipc/errors/IpcError'
import type { OfficialPluginPreview, OfficialPluginRelease } from '../../../../src/shared/ipc/schemas/plugin'

export async function installOfficialGit(page: Page): Promise<void> {
  const enabled = await page.evaluate(async () => {
    const pluginId = 'cherry.git'
    const offers = (await window.api.ipcApi.request('plugin.official.list')) as IpcResult<OfficialPluginRelease[]>
    if (!offers.ok) throw new Error(`Cannot read the official plugin catalog: ${offers.error.message}`)
    const release = offers.data.find((entry) => entry.pluginId === pluginId)
    if (!release) throw new Error('The official catalog has no compatible Git plugin release')

    const preview = (await window.api.ipcApi.request('plugin.official.preview', {
      pluginId,
      version: release.version
    })) as IpcResult<OfficialPluginPreview>
    if (!preview.ok) throw new Error(`Cannot preview the official Git plugin: ${preview.error.message}`)
    const { previewId, capabilityDigest } = preview.data
    const installed = (await window.api.ipcApi.request('plugin.official.confirm', {
      previewId,
      capabilityDigest
    })) as IpcResult<unknown>
    if (!installed.ok) throw new Error(`Cannot install the official Git plugin: ${installed.error.message}`)

    const active = (await window.api.ipcApi.request('plugin.set_enabled', {
      pluginId,
      enabled: true
    })) as IpcResult<unknown>
    if (!active.ok) {
      throw new Error(`Cannot enable official Git ${release.version} (${active.error.code}): ${active.error.message}`)
    }
    return active
  })
  expect(enabled).toMatchObject({
    ok: true,
    data: { id: 'cherry.git', installState: 'installed-enabled', runtimeState: 'active' }
  })
}
