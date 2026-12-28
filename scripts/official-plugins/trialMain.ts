// Built only by trial.config.ts. This entry never supplies trust to a production executable.
import '@main/main'
import { createPublicKey } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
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
const approval = { pluginId: target.pluginId, digest: readFileSync(join(folder, 'approved-digest'), 'utf8') }
const key = createPublicKey(readFileSync(join(folder, 'catalog.pub')))
const client = new OfficialPluginClient(
  key,
  { platform: 'darwin-arm64', channel: 'stable', cherry: app.getVersion(), sdk: '1.1.0' },
  async (url) => {
    const filename = files.get(String(url))
    if (!filename) throw new Error('Unexpected URL in trial')
    return new Response(new Uint8Array(await readFile(join(folder, filename))))
  }
)

application.getLifecycleManager().on(LifecycleEvents.SERVICE_INITIALIZING, ({ name }: LifecycleEventPayload) => {
  if (name === 'PluginManagerService')
    application
      .get(name)
      .configureOfficialPlugins(client, (pkg, signal, generation) =>
        prepareOfficialServer(pkg, signal, generation, approval)
      )
})

function observeCommands(generation: number) {
  const publication = application.get('PluginRegistryService').getSurfaces(target.pluginId, generation)
  if (!publication) throw new Error('Missing trial surfaces')
  const calls = join(folder, 'surfaces.log')
  const read = publication.read.bind(publication)
  publication.read = (...args) => {
    appendFileSync(calls, 'read ' + args[1].sessionId + '\n')
    return read(...args)
  }
  const select = publication.select.bind(publication)
  publication.select = (...args) => {
    appendFileSync(calls, 'select\n')
    return select(...args)
  }
  const log = join(folder, 'commands.log')
  const open = publication.openPage.bind(publication)
  publication.openPage = async (...args) => {
    const page = await open(...args)
    const prepare = page.prepare
    page.prepare = async (...input) => {
      const action = await prepare(...input)
      if (action.kind !== 'command') return action
      return {
        ...action,
        async run(signal: AbortSignal) {
          // Repository checks can suspend a replay before the fixture CLI sees it.
          appendFileSync(log, 'started\n')
          await action.run(signal)
          appendFileSync(log, 'completed\n')
        }
      }
    }
    return page
  }
}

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
  if (process.argv.includes('--verify-plugin-trial')) observeCommands(state.generation)
  console.log('Official trial activated', pluginId, state.generation)
}

run().catch((error) => {
  console.error('Official trial failed', error)
  application.forceExit(1)
})
