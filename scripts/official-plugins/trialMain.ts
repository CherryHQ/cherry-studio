// Built only by trial.config.ts. This entry never supplies trust to a production executable.
import '@main/main'
import { createPublicKey } from 'node:crypto'
import { appendFileSync, readdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { application } from '@application'
import { LifecycleEvents, type LifecycleEventPayload } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import { OfficialPluginClient } from '@main/features/plugins/package/official/OfficialPluginClient'
import { officialHost, prepareOfficialServer } from '@main/features/plugins/package/official/runtime'
import { approvalsUrl, assetUrl, catalogUrl } from '@main/features/plugins/package/official/trust'

const folder = join(process.resourcesPath, 'trial')
const manifest = JSON.parse(readFileSync(join(folder, 'plugin.json'), 'utf8'))
const target = { pluginId: 'cherry.github', version: String(manifest.version) }
const git = JSON.parse(readFileSync(join(folder, 'git/plugin.json'), 'utf8'))
const documents: Record<string, string> = JSON.parse(readFileSync(join(folder, 'documents.json'), 'utf8'))
const files = new Map([
  ...Object.entries(documents),
  [assetUrl({ pluginId: 'cherry.git', version: String(git.version) }), 'git/package.tgz'],
  [catalogUrl, 'catalog.json'],
  [approvalsUrl, 'approvals.json'],
  [assetUrl(target), 'package.tgz']
])
for (const version of readdirSync(folder)) {
  if (/^\d+\.\d+\.\d+$/.test(version)) files.set(assetUrl({ ...target, version }), version + '/package.tgz')
}
const key = createPublicKey(readFileSync(join(folder, 'catalog.pub')))
const host = officialHost()
if (!host) throw new Error('Unsupported trial host')
const client = new OfficialPluginClient(key, host, async (url) => {
  const filename = files.get(String(url))
  if (!filename) throw new Error('Unexpected URL in trial')
  appendFileSync(join(folder, 'requests.log'), filename + '\n')
  return new Response(new Uint8Array(await readFile(join(folder, filename))))
})

application.getLifecycleManager().on(LifecycleEvents.SERVICE_INITIALIZING, ({ name }: LifecycleEventPayload) => {
  if (name !== 'PluginManagerService') return
  application.get(name).configureOfficialPlugins(client, async (pkg, signal, generation) => {
    if (pkg.archive.manifest.pluginId !== target.pluginId) return prepareOfficialServer(pkg, signal, generation)
    const registry = application.get('PluginRegistryService')
    const settings = registry.getPluginSettings(target.pluginId)
    registry.setPluginSetting(target.pluginId, 'gh.executablePath', join(folder, 'gh'), settings.generation)
    const prepared = await prepareOfficialServer(pkg, signal, generation)
    return {
      ...prepared,
      publish(serverIds) {
        prepared.publish(serverIds)
        if (process.argv.includes('--verify-plugin-trial')) observeCommands(generation)
      }
    }
  })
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
  console.log('Official trial ready')
}

run().catch((error) => {
  console.error('Official trial failed', error)
  application.forceExit(1)
})
