import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'

import semver from 'semver'

import { application } from '@application'
import { type InstalledPlugin, pluginInstallationService } from '@data/services/PluginInstallationService'
import { pluginService } from '@data/services/PluginService'
import type {
  OfficialPluginBrowse,
  OfficialPluginPreview,
  OfficialPluginRelease,
  OfficialUpdateBase
} from '@shared/ipc/schemas/plugin'
import type { WindowId } from '@shared/ipc/types'

import { deniedAccess, officialHostAccess } from './access'
import type { Release } from './contracts'
import { readOfficialDisplay, readPayload, writePayload } from './installed'
import { retiredBuiltinForOfficial } from './legacyBuiltins'
import { type OfficialActivation, readPending, writePending } from './OfficialActivation'
import type { DownloadOptions, OfficialPluginClient, VerifiedPackage } from './OfficialPluginClient'

export async function officialOffers(
  releases: Release[],
  builtins: Set<string>,
  browse?: OfficialPluginBrowse & { client: OfficialPluginClient; signal?: AbortSignal },
  isCompatible: (release: Release) => boolean = () => true
) {
  const installed = new Map(pluginInstallationService.listAll().map((row) => [row.id, row]))
  const latestCompatible = new Map<string, Release>()
  const latestOverall = new Map<string, Release>()
  for (const release of releases) {
    const { pluginId, version } = release
    const row = installed.get(pluginId)
    if (builtins.has(pluginId) || (row && row.source !== 'official')) continue
    const prevOverall = latestOverall.get(pluginId)
    if (!prevOverall || semver.gt(version, prevOverall.version)) latestOverall.set(pluginId, release)
    if (isCompatible(release)) {
      const prevCompatible = latestCompatible.get(pluginId)
      if (!prevCompatible || semver.gt(version, prevCompatible.version)) latestCompatible.set(pluginId, release)
    }
  }

  const signal =
    browse &&
    AbortSignal.any([browse.client.signal, AbortSignal.timeout(4000), ...(browse.signal ? [browse.signal] : [])])
  const offers = await Promise.all(
    [...latestOverall.entries()].map(async ([pluginId, overall]): Promise<OfficialPluginRelease | undefined> => {
      const compatible = latestCompatible.get(pluginId)
      const row = installed.get(pluginId)
      let selected: Release
      let offer: OfficialPluginRelease

      if (!row) {
        if (compatible) {
          selected = compatible
          offer = { pluginId, version: selected.version, tarballLength: selected.tarballLength }
        } else if (browse) {
          selected = overall
          offer = {
            pluginId,
            version: selected.version,
            tarballLength: selected.tarballLength,
            incompatible: { cherry: selected.engines.cherry, sdk: selected.engines.sdk }
          }
        } else {
          return
        }
      } else {
        const installedVersion = row.version && semver.valid(row.version) ? row.version : undefined
        const compatibleNewer =
          compatible && installedVersion && semver.gt(compatible.version, installedVersion) ? compatible : undefined
        const incompatibleNewer =
          browse && !isCompatible(overall) && installedVersion && semver.gt(overall.version, installedVersion)
            ? overall
            : undefined
        const hasPending =
          compatibleNewer || incompatibleNewer ? Boolean(await readPending(row).catch(() => true)) : false

        if (compatibleNewer && installedVersion && !hasPending) {
          selected = compatibleNewer
          offer = {
            pluginId,
            version: selected.version,
            tarballLength: selected.tarballLength,
            base: { version: installedVersion, digest: row.digest }
          }
        } else if (incompatibleNewer && installedVersion && !hasPending) {
          selected = incompatibleNewer
          offer = {
            pluginId,
            version: selected.version,
            tarballLength: selected.tarballLength,
            base: { version: installedVersion, digest: row.digest },
            managed: true,
            incompatible: { cherry: selected.engines.cherry, sdk: selected.engines.sdk }
          }
        } else if (browse) {
          selected = compatible ?? overall
          offer = {
            pluginId,
            version: selected.version,
            tarballLength: selected.tarballLength,
            managed: true,
            ...(!isCompatible(selected) && {
              incompatible: { cherry: selected.engines.cherry, sdk: selected.engines.sdk }
            })
          }
        } else {
          return
        }
      }

      if (!browse || !signal) return offer
      const listing = await browse.client.listing(selected, browse.language, signal)
      return { ...offer, ...listing }
    })
  )
  return offers.filter((offer) => offer !== undefined)
}

type Preview = {
  sender: WindowId
  expires: number
  denied: string[]
  base: InstalledPlugin | null
  release: Release
  digest: string
  bytes: Uint8Array
  added: boolean
}

function checkBase(id: string, base?: OfficialUpdateBase) {
  const row = pluginInstallationService.getById(id)
  if (base ? row?.source !== 'official' || row.version !== base.version || row.digest !== base.digest : !!row)
    throw new Error('Official preview base changed')
  return row
}

/** Window-bound consent. The manager serializes confirmation and activation with other changes to this ID. */
export class OfficialInstaller {
  private readonly previews = new Map<string, Preview>()

  constructor(
    private readonly client: OfficialPluginClient,
    private readonly ttl: number,
    private readonly activation: OfficialActivation
  ) {}

  discard(match: (preview: Preview) => boolean) {
    for (const [id, preview] of this.previews) if (match(preview)) this.previews.delete(id)
  }

  cancel(previewId: string, sender: WindowId) {
    const preview = this.previews.get(previewId)
    if (preview && preview.sender !== sender) throw new Error('Invalid preview sender')
    this.previews.delete(previewId)
  }

  async preview(
    pluginId: string,
    version: string,
    sender: WindowId,
    options?: DownloadOptions & { base?: OfficialUpdateBase }
  ) {
    if (!sender) throw new Error('Missing preview sender')
    const base = options?.base
    const row = checkBase(pluginId, base)
    if (base && !semver.gt(version, base.version)) throw new Error('Expected a newer official release')
    const denied = deniedAccess(pluginId)
    if (row && (await readPending(row))) throw new Error('An official update is already pending')
    const previous = row ? (await readOfficialDisplay(row)).hostAccess : []
    const pkg = await this.client.download(pluginId, version, options)
    options?.signal?.throwIfAborted()
    this.client.signal.throwIfAborted()
    if (!isDeepStrictEqual(row, checkBase(pluginId, base)) || !isDeepStrictEqual(denied, deniedAccess(pluginId)))
      throw new Error('Installation or access changed')
    this.discard((p) => p.expires <= Date.now())
    if (this.previews.size >= 4) throw new Error('Too many outstanding official previews')
    const previewId = randomUUID()
    const { archive, release, bytes } = pkg
    const hostAccess = officialHostAccess(archive.manifest.extension.hostAccess)
    const update: OfficialPluginPreview['update'] = base && {
      base,
      added: hostAccess.filter((key) => !previous.includes(key)),
      removed: previous.filter((key) => !hostAccess.includes(key)),
      timing: this.activation.timing(row!)
    }
    this.previews.set(previewId, {
      release,
      bytes,
      digest: archive.digest,
      base: row,
      sender,
      denied,
      added: !!update?.added.length,
      expires: Date.now() + this.ttl
    })
    return {
      previewId,
      pluginId,
      displayName: archive.manifest.displayName,
      version,
      digest: archive.digest,
      capabilityDigest: release.capabilityDigest,
      hostAccess,
      update,
      denied: hostAccess.filter((key) => denied.includes(key))
    }
  }

  consent(previewId: string, sender: WindowId, capabilityDigest: string, acceptAdditionalAccess?: boolean) {
    const preview = this.previews.get(previewId)
    if (
      !preview ||
      preview.sender !== sender ||
      preview.release.capabilityDigest !== capabilityDigest ||
      !!preview.base !== (acceptAdditionalAccess !== undefined)
    )
      throw new Error('Invalid official consent')
    if (preview.added && !acceptAdditionalAccess) {
      this.previews.delete(previewId)
      throw new Error('Additional official access was declined')
    }
    return preview
  }

  async commit(previewId: string, preview: Preview, signal?: AbortSignal) {
    const { release, base, digest, bytes, denied } = preview
    const { pluginId, version, sourceSha, assetUrl, capabilityDigest } = release
    const check = () => {
      signal?.throwIfAborted()
      this.client.signal.throwIfAborted()
      if (this.previews.get(previewId) !== preview || preview.expires <= Date.now())
        throw new Error('Expired official preview')
      if (!isDeepStrictEqual(base, pluginInstallationService.getById(pluginId)))
        throw new Error('Official preview base changed')
      if (!isDeepStrictEqual(denied, deniedAccess(pluginId))) throw new Error('Official access changed')
    }
    check()
    if (base && (await readPending(base))) throw new Error('An official update is already pending')
    const createdFile = await writePayload(pluginId, digest, bytes, base ? 'update' : 'install')
    try {
      const payload = await readPayload(pluginId, digest)
      const row = await this.client.withVerified(pluginId, version, payload, async (verified) => {
        check()
        if (verified.archive.digest !== digest || verified.release.capabilityDigest !== capabilityDigest)
          throw new Error('Stale official preview')
        if (base) {
          await writePending(pluginId, {
            base: base.digest,
            candidate: digest,
            version,
            grant: capabilityDigest,
            phase: 'approved'
          })
          return base
        }
        return application.get('DbService').withWriteTx((tx) => {
          if (pluginService.existsTx(tx, pluginId)) throw new Error('Plugin identity already occupied')
          const retiredBuiltin = retiredBuiltinForOfficial(pluginId)
          if (retiredBuiltin) pluginService.disableExistingBuiltinTx(tx, retiredBuiltin)
          return pluginInstallationService.upsertTx(tx, {
            id: pluginId,
            version,
            source: 'official',
            sourceUrl: assetUrl,
            commitSha: sourceSha,
            digest,
            installState: 'installed-disabled'
          })
        })
      })
      this.discard((p) => p.release.pluginId === pluginId)
      return row
    } catch (error) {
      if (createdFile) await rm(createdFile, { force: true })
      throw error
    }
  }

  async installMigrated(pkg: VerifiedPackage, builtinId: string, signal?: AbortSignal) {
    const { release, archive, bytes } = pkg
    const { pluginId, version, sourceSha, assetUrl, capabilityDigest } = release
    const { digest } = archive
    const check = () => {
      signal?.throwIfAborted()
      this.client.signal.throwIfAborted()
    }
    check()
    const createdFile = await writePayload(pluginId, digest, bytes, 'install')
    try {
      const payload = await readPayload(pluginId, digest)
      const row = await this.client.withVerified(pluginId, version, payload, (verified) => {
        check()
        if (verified.archive.digest !== digest || verified.release.capabilityDigest !== capabilityDigest)
          throw new Error('Stale official migration package')
        return application.get('DbService').withWriteTx((tx) => {
          if (!pluginService.isBuiltinEnabledTx(tx, builtinId)) return null
          const existing = pluginInstallationService.getByIdTx(tx, pluginId)
          if (existing) {
            if (existing.source === 'official') pluginService.disableExistingBuiltinTx(tx, builtinId)
            return null
          }
          if (pluginService.existsTx(tx, pluginId)) return null
          pluginService.disableExistingBuiltinTx(tx, builtinId)
          return pluginInstallationService.upsertTx(tx, {
            id: pluginId,
            version,
            source: 'official',
            sourceUrl: assetUrl,
            commitSha: sourceSha,
            digest,
            // Startup recovery must retain the enabled built-in's choice if preparation is interrupted.
            installState: 'installed-enabled'
          })
        })
      })
      if (!row) {
        if (createdFile) await rm(createdFile, { force: true })
        return null
      }
      this.discard((p) => p.release.pluginId === pluginId)
      return row
    } catch (error) {
      if (createdFile) await rm(createdFile, { force: true })
      throw error
    }
  }
}
