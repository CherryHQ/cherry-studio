// This entry is bundled only by trial.config.ts, never by the desktop release.
import '@main/main'
import { createPublicKey } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { app } from 'electron'

import { application } from '@application'
import { WindowType } from '@main/core/window/types'
import { OfficialPluginClient } from '@main/features/plugins/package/official/OfficialPluginClient'
import { catalogUrl, verifyCatalog } from '@main/features/plugins/package/official/trust'

async function run() {
  const folder = join(process.resourcesPath, 'trial')
  const file = (name: string) => readFile(join(folder, name))
  const key = createPublicKey(await file('catalog.pub'))
  const catalog = await verifyCatalog(await file('catalog.json'), key)
  if (catalog.releases.length !== 1) throw new Error('Expected one trial release')
  const { pluginId, version, assetUrl: asset } = catalog.releases[0]
  const files = new Map([
    [catalogUrl, 'catalog.json'],
    [asset, 'package.tgz']
  ])
  const client = new OfficialPluginClient(
    {
      platform: 'darwin-arm64',
      channel: 'stable',
      cherry: app.getVersion(),
      sdk: '1.0.0'
    },
    key,
    async (url) => {
      const name = files.get(String(url))
      if (!name) throw new Error('Unexpected trial URL')
      return new Response(new Uint8Array(await file(name)))
    }
  )
  const deadline = Date.now() + 90000
  while (!application.isReady() || !application.get('WindowManager').getWindowsByType(WindowType.Main).length) {
    if (Date.now() > deadline) throw new Error('Trial host not ready')
    await delay(100)
  }
  const windows = application.get('WindowManager')
  const sender = windows.getWindowId(windows.getWindowsByType(WindowType.Main)[0])
  if (!sender) throw new Error('Missing main window')
  const manager = application.get('PluginManagerService')
  // A downloaded consumer must load without enabling its provider.
  await manager.setEnabled('builtin.vcs', false)
  manager.configureOfficialPlugins(client)
  await manager.refreshOfficialCatalog()
  const preview = await manager.previewOfficialInstall(pluginId, version, sender)
  await manager.confirmOfficialInstall(preview.previewId, sender, preview.capabilityDigest)
  // Pin the signed-out fixture before any server setup or page can ask for the system CLI.
  const registry = application.get('PluginRegistryService')
  const { generation } = registry.getPluginSettings(pluginId)
  registry.setPluginSetting(pluginId, 'gh.executablePath', join(folder, 'gh'), generation)
  const state = await manager.setEnabled(pluginId, true)
  if (state.builtin || state.runtimeState !== 'active' || manager.officialWindows.ref(pluginId)?.trial !== false)
    throw new Error('Official trial was not published')
  console.log('Official trial activated', JSON.stringify(state))
}

run().catch((error) => {
  console.error('Official trial failed', error)
  app.exit(1)
})
