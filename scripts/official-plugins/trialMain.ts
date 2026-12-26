// Built only by trial.config.ts. This entry never supplies trust to a production executable.
import '@main/main'
import { createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { app } from 'electron'

import { application } from '@application'
import { LifecycleEvents, type LifecycleEventPayload } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import { OfficialPluginClient } from '@main/features/plugins/package/official/OfficialPluginClient'
import { prepareOfficialServer } from '@main/features/plugins/package/official/runtime'
import { assetUrl, catalogUrl } from '@main/features/plugins/package/official/trust'

const folder = join(process.resourcesPath, 'trial')
const manifest = JSON.parse(readFileSync(join(folder, 'plugin.json'), 'utf8'))
const target = { pluginId: 'cherry.github', version: String(manifest.version) }
const files = new Map([
  [catalogUrl, 'catalog.json'],
  [assetUrl(target), 'package.tgz']
])
const key = createPublicKey(readFileSync(join(folder, 'catalog.pub')))
const client = new OfficialPluginClient(
  key,
  { platform: 'darwin-arm64', channel: 'stable', cherry: app.getVersion(), sdk: '1.0.0' },
  async (url) => {
    const filename = files.get(String(url))
    if (!filename) throw new Error('Unexpected URL in trial')
    return new Response(new Uint8Array(await readFile(join(folder, filename))))
  }
)

application.getLifecycleManager().on(LifecycleEvents.SERVICE_INITIALIZING, ({ name }: LifecycleEventPayload) => {
  if (name === 'PluginManagerService') application.get(name).configureOfficialPlugins(client, prepareOfficialServer)
})

async function run() {
  const deadline = Date.now() + 90000
  while (!application.isReady() || !application.get('WindowManager').getWindowsByType(WindowType.Main).length) {
    if (Date.now() > deadline) throw new Error('Trial host not ready')
    await delay(100)
  }
  const windows = application.get('WindowManager')
  const sender = windows.getWindowId(windows.getWindowsByType(WindowType.Main)[0])
  if (!sender) throw new Error('Missing main window')
  const manager = application.get('PluginManagerService')
  const { pluginId, version } = target
  const installed = () => manager.listPlugins().find((plugin) => plugin.id === pluginId)
  if (!installed()) {
    await manager.refreshOfficialCatalog()
    const preview = await manager.previewOfficialInstall(pluginId, version, sender)
    await manager.confirmOfficialInstall(preview.previewId, sender, preview.capabilityDigest)
    const registry = application.get('PluginRegistryService')
    const { generation } = registry.getPluginSettings(pluginId)
    registry.setPluginSetting(pluginId, 'gh.executablePath', join(folder, 'gh'), generation)
    await manager.setEnabled(pluginId, true)
  }
  const state = installed()
  if (
    state?.runtimeState !== 'active' ||
    state.builtin ||
    manager.listPlugins().some((plugin) => plugin.id === 'builtin.github')
  )
    throw new Error('Expected one active external plugin')
  console.log('Official trial activated', pluginId, state.generation)
}

run().catch((error) => {
  console.error('Official trial failed', error)
  application.forceExit(1)
})
