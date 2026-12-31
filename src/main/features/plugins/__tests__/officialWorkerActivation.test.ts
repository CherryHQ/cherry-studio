import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { describe, expect, it, vi } from 'vitest'

import { readOfficialArchive } from '@cherrystudio/agent-plugin-format/archive'
import { SurfacePublication } from '@main/services/plugins/SurfacePublication'
import { publishedSurfaces } from '@shared/utils/pluginSurfaces'

import { prepareOfficialServer } from '../package/official/runtime'
import { packFixture } from './npmFixture'

const preparePlugin = vi.fn()

vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name === 'PluginRegistryService') return { preparePlugin }
      throw new Error(`Unexpected service ${name}`)
    }
  }
}))

const serverCode = `
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
export default defineServerPlugin({
  id: 'cherry.github',
  version: '1.0.0',
  setup() {}
})
`

function buildV2Package(views: Array<{ id: string; entry: string }>, workerFiles?: Record<string, string>) {
  const base = JSON.parse(readFileSync('scripts/official-plugins/github.example.json', 'utf8'))
  base.version = '1.0.0'
  base.extensions['com.cherryai.studio'].hostAccess = ['agent.context.provide', 'ui.worker']
  base.extensions['com.cherryai.studio'].workers = { protocol: 2, views }
  const map = new Map<string, Buffer>([
    ['plugin.json', Buffer.from(JSON.stringify(base))],
    ['com.cherryai.studio/server/index.mjs', Buffer.from(serverCode)]
  ])
  for (const view of views) {
    const code = workerFiles?.[view.id] ?? `self.onmessage = () => self.postMessage(${JSON.stringify(view.id)})`
    map.set(view.entry.slice(2), Buffer.from(code))
  }
  const packed = packFixture(map)
  const archive = readOfficialArchive(packed.bytes)
  return {
    bytes: packed.bytes,
    archive,
    digest: createHash('sha512').update(packed.bytes).digest('hex')
  }
}

describe('official workers.protocol = 2 activation', () => {
  it('passes verified named Worker views to PluginRegistryService and validates contribution matching', async () => {
    preparePlugin.mockReset().mockResolvedValue('prepared')
    const pkg = buildV2Package([{ id: 'pr-review-list', entry: './com.cherryai.studio/workers/pr-review-list.mjs' }])
    const result = await prepareOfficialServer(pkg as never, new AbortController().signal, 1)
    expect(result).toBe('prepared')
    expect(preparePlugin).toHaveBeenCalledTimes(1)
    const workers = preparePlugin.mock.calls[0][4]
    expect(workers).toEqual({
      protocol: 2,
      digest: pkg.archive.digest,
      views: [
        {
          id: 'pr-review-list',
          source: 'self.onmessage = () => self.postMessage("pr-review-list")'
        }
      ]
    })

    // Valid matching contribution passes publishedSurfaces and SurfacePublication.
    const valid = publishedSurfaces.parse({
      kind: 'surfaces',
      pluginId: 'cherry.github',
      generation: 1,
      declaration: { summary: { id: 'pr-review-list', labelKey: 'PRs' } },
      workers
    })
    expect(valid.workers).toEqual(workers)

    // Mismatched / undeclared contribution fails closed in SurfacePublication.
    expect(
      () =>
        new SurfacePublication(
          {
            declaration: { summary: { id: 'different-id', labelKey: 'PRs' } },
            identity: async () => 'acct',
            read: async () => ({ actions: [] })
          },
          undefined,
          workers
        )
    ).toThrow('Wrong Worker contribution')
  })

  it('fails closed in prepareOfficialServer when a declared protocol = 2 Worker view is missing or duplicated', async () => {
    preparePlugin.mockReset()
    const pkg = buildV2Package([{ id: 'pr-review-list', entry: './com.cherryai.studio/workers/pr-review-list.mjs' }])
    delete pkg.archive.files['com.cherryai.studio/workers/pr-review-list.mjs']
    await expect(prepareOfficialServer(pkg as never, new AbortController().signal, 1)).rejects.toThrow(
      'Missing Worker view: pr-review-list'
    )

    const dupPkg = buildV2Package([{ id: 'pr-review-list', entry: './com.cherryai.studio/workers/pr-review-list.mjs' }])
    if (dupPkg.archive.manifest.extension.workers?.protocol === 2) {
      dupPkg.archive.manifest.extension.workers.views.push({
        id: 'PR-REVIEW-LIST',
        entry: './com.cherryai.studio/workers/PR-REVIEW-LIST.mjs'
      })
    }
    await expect(prepareOfficialServer(dupPkg as never, new AbortController().signal, 1)).rejects.toThrow(
      'Duplicate Worker view: PR-REVIEW-LIST'
    )
    expect(preparePlugin).not.toHaveBeenCalled()
  })
})
