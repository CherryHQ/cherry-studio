import * as child from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'

import { unzipSync } from 'fflate'

import { application } from '@application'
import * as sdk from '@cherrystudio/plugin-sdk'
import * as api from '@cherrystudio/plugin-sdk/api'
import * as server from '@cherrystudio/plugin-sdk/server'
import * as agent from '@cherrystudio/plugin-sdk/server/agent'
import { WindowType } from '@main/core/window/types'
import {
  getBuiltinServerPlugins,
  officialContracts,
  officialServerBinding
} from '@main/services/plugins/registerBuiltinPlugins'
import type { OfficialUiRef } from '@shared/ipc/schemas/plugin'
import type { WindowId } from '@shared/ipc/types'
import { instantiatePluginModule, type LinkedPluginModule } from '@shared/utils/officialPluginModule'

import { namespace } from './contracts'
import { allowedImports, linkPluginEntry } from './link'
import type { PrepareOfficialPlugin } from './OfficialActivation'

const modules = new Map<string, object>([
  ...officialContracts,
  ['@cherrystudio/plugin-sdk', sdk],
  ['@cherrystudio/plugin-sdk/api', api],
  ['@cherrystudio/plugin-sdk/server', server],
  ['@cherrystudio/plugin-sdk/server/agent', agent],
  ['node:child_process', child],
  ['node:fs/promises', fs],
  ['node:path', path]
])

interface Registration {
  ref: OfficialUiRef
  entry: LinkedPluginModule
  css: string
  ready: ReturnType<typeof Promise.withResolvers<void>>
  acknowledged?: boolean
  owner?: { sender: WindowId; lease: string }
}

/** Owns the verified bytes for a single activation. Renderers can only request the current reference. */
export class OfficialWindows {
  private readonly registrations = new Map<string, Registration>()
  constructor(private readonly changed: (id: string) => void) {}

  ref(id: string) {
    return this.registrations.get(id)?.ref
  }

  read(ref: OfficialUiRef, sender: WindowId) {
    const item = this.registrations.get(ref.pluginId)
    if (
      !item ||
      item.ref.digest !== ref.digest ||
      item.ref.version !== ref.version ||
      item.ref.generation !== ref.generation ||
      item.ref.trial !== ref.trial
    )
      return null
    const type = application.get('WindowManager').getWindowType(sender)
    if (type !== WindowType.Main && (ref.trial || type !== WindowType.SubWindow)) return null
    if (ref.trial) {
      if (item.acknowledged || (item.owner && item.owner.sender !== sender)) return null
      item.owner = { sender, lease: randomUUID() }
    }
    return { entry: item.entry, css: item.css, lease: item.owner?.lease ?? null }
  }

  ack(id: string, sender: WindowId, lease: string, ok: boolean) {
    const item = this.registrations.get(id)
    if (!item?.ref.trial || item.owner?.sender !== sender || item.owner.lease !== lease) return false
    item.acknowledged = true
    item.owner = undefined
    if (ok) item.ready.resolve()
    else item.ready.reject(new Error('UI registration failed'))
    return true
  }

  cancelTrial(id: string) {
    const item = this.registrations.get(id)
    if (item?.ref.trial) item.ready.reject(new Error('UI trial cancelled'))
  }

  readonly prepare: PrepareOfficialPlugin = async (pkg, signal, generation) => {
    signal.throwIfAborted()
    const { pluginId, version, extension } = pkg.archive.manifest
    const bind = officialServerBinding(pluginId, getBuiltinServerPlugins())
    const digest = createHash('sha256').update(pkg.bytes).digest('hex')
    if (digest !== pkg.release.sha256) throw new Error('Package changed')
    const files = unzipSync(pkg.bytes)
    const link = (side: 'server' | 'ui') => {
      const path = extension.native[side]
      if (!path) return
      const source = new TextDecoder().decode(files[path.slice(2)])
      return linkPluginEntry(source, allowedImports(side, Boolean(extension.contracts?.['vcs.git'])))
    }
    const entry = link('ui')
    const backend = link('server')
    const css = new TextDecoder().decode(files[namespace + '/ui/styles.css'])
    if (css && !css.startsWith(`@scope ([data-cherry-plugin="${pluginId}"]) {\n`))
      throw new Error('Expected scoped plugin CSS')
    let registration
    if (backend) {
      const mod = instantiatePluginModule(backend, modules) as server.ServerPluginModule
      if (!server.isDefinedServerPlugin(mod) || mod.id !== pluginId || mod.version !== version)
        throw new Error('Unexpected server identity')
      registration = await application.get('PluginRegistryService').preparePlugin(bind(mod), generation, signal)
    }
    const staged = registration
    if (!entry && staged) return staged
    if (!entry) throw new Error('No native entry')
    const item: Registration = {
      ref: { pluginId, version, digest, generation, trial: true },
      entry,
      css,
      ready: Promise.withResolvers<void>()
    }
    const dispose = async () => {
      const current = this.registrations.get(pluginId) === item
      if (current) this.registrations.delete(pluginId)
      const drain = staged?.dispose()
      try {
        if (current && !signal.aborted) this.changed(pluginId)
      } finally {
        await drain
      }
    }
    try {
      signal.throwIfAborted()
      this.registrations.set(pluginId, item)
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)])
      const abort = () => item.ready.reject(deadline.reason)
      const windows = application.get('WindowManager')
      const disconnect = ({ id }: { id: WindowId }) => {
        if (item.owner?.sender === id) this.cancelTrial(pluginId)
      }
      const closed = windows.onWindowDestroyed(disconnect)
      const released = windows.onWindowReleasedToPool(disconnect)
      deadline.addEventListener('abort', abort, { once: true })
      try {
        this.changed(pluginId)
        await item.ready.promise
      } finally {
        closed.dispose()
        released.dispose()
        deadline.removeEventListener('abort', abort)
      }
      return {
        publish: () => {
          staged?.publish()
          item.ref = { ...item.ref, trial: false }
        },
        dispose
      }
    } catch (error) {
      await dispose()
      throw error
    }
  }
}
