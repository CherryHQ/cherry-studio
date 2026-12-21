import { lstat, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import semver from 'semver'
import * as z from 'zod'

import { application } from '@application'
import { type InstalledPlugin, pluginInstallationService } from '@data/services/PluginInstallationService'
import { loggerService } from '@logger'
import { atomicWriteFile } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { officialPackageDigestSchema } from '@shared/utils/officialPluginModule'

import { officialRoot, packagePath, readPayload } from './installed'
import { readOfficialJson } from './manifest'
import type { OfficialPluginClient, VerifiedPackage } from './OfficialPluginClient'

const logger = loggerService.withContext('OfficialActivation')
const pending = z.strictObject({
  base: officialPackageDigestSchema,
  candidate: officialPackageDigestSchema,
  grant: z.string().regex(/^[a-f0-9]{64}$/),
  version: z.string(),
  phase: z.enum(['approved', 'trial'])
})
type Pending = z.infer<typeof pending>
const pendingPath = (id: string) => AbsoluteFilePathSchema.parse(join(officialRoot(id), 'pending.json'))

export interface PreparedOfficialPlugin {
  /** Synchronously expose a healthy private registration after the installation commit. */
  publish(): void
  /** Revoke calls before awaiting the drain. Disposal must be retryable. */
  dispose(): Promise<void>
}
export type PrepareOfficialPlugin = (
  pkg: VerifiedPackage,
  signal: AbortSignal,
  generation: number
) => Promise<PreparedOfficialPlugin>

export async function readPending(row: InstalledPlugin) {
  await packagePath(row.id, row.digest)
  const file = pendingPath(row.id)
  try {
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid update descriptor')
    const change = pending.parse(readOfficialJson(await readFile(file), 4096))
    if (change.base === change.candidate || (row.digest !== change.base && row.digest !== change.candidate))
      throw new Error('Stale update descriptor')
    return change
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function writePending(id: string, change: Pending) {
  return atomicWriteFile(pendingPath(id), JSON.stringify(change), { mode: 0o600 })
}

async function finish(row: InstalledPlugin, change: Pending) {
  const unused = row.digest === change.base ? change.candidate : change.base
  await rm(await packagePath(row.id, unused), { force: true })
  await rm(pendingPath(row.id), { force: true })
}

// The manager serializes calls per ID. Only candidates found at startup may enter trial in this process.
export class OfficialActivation {
  private readonly live = new Map<string, PreparedOfficialPlugin>()
  private readonly deferred = new Map<string, Pending>()
  private readonly restartRequired = new Set<string>()
  private readonly faulted = new Set<string>()
  private readonly generations = new Map<string, number>()

  constructor(
    private readonly client: OfficialPluginClient,
    private readonly prepare: PrepareOfficialPlugin
  ) {}

  state(id: string) {
    const runtimeState =
      this.faulted.has(id) || this.restartRequired.has(id)
        ? ('faulted' as const)
        : this.live.has(id)
          ? ('active' as const)
          : ('dormant' as const)
    return { runtimeState, generation: this.generations.get(id) ?? 0 }
  }

  async recover(row: InstalledPlugin, signal: AbortSignal) {
    const change = await readPending(row).catch((error) => {
      this.faulted.add(row.id)
      throw error
    })
    if (change) {
      if (row.digest === change.candidate || change.phase === 'trial') await finish(row, change)
      else this.deferred.set(row.id, change)
    }
    if (row.installState === 'installed-enabled') await this.enable(row, signal)
  }

  private async inspect<T>(row: InstalledPlugin, change: Pending | undefined, fn: (pkg: VerifiedPackage) => T) {
    const version = change?.version ?? row.version
    const expected = change?.candidate ?? row.digest
    if (!version || (change && (!row.version || !semver.gt(version, row.version) || row.digest !== change.base)))
      throw new Error('Invalid version transition')
    const payload = await readPayload(row.id, expected)
    const use = !change && row.installState === 'installed-enabled' ? 'resume' : 'admission'
    return this.client.withVerified(
      row.id,
      version,
      payload,
      (pkg) => {
        if (
          pkg.archive.digest !== expected ||
          pkg.archive.manifest.extension.contributes ||
          (change
            ? change.grant !== pkg.release.capabilityDigest
            : row.sourceUrl !== pkg.release.assetUrl || row.commitSha !== pkg.release.sourceSha)
        )
          throw new Error('Invalid installed content or grant')
        return fn(pkg)
      },
      use
    )
  }

  async revalidate(row: InstalledPlugin) {
    if (!this.live.has(row.id)) return
    try {
      await this.inspect(row, undefined, () => {})
    } catch {
      await this.disable(row.id)
      this.faulted.add(row.id)
    }
  }

  async enable(row: InstalledPlugin, intent: AbortSignal) {
    const signal = AbortSignal.any([intent, this.client.signal])
    signal.throwIfAborted()
    const { id } = row
    if (this.live.has(id)) {
      if (this.faulted.has(id)) throw new Error('Previous registration is still draining')
      await this.revalidate(row)
      if (!this.live.has(id)) throw new Error('Installed release unavailable')
      return row
    }
    if (this.restartRequired.has(id)) throw new Error('Restart required after failed plugin trial')
    let change: Pending | undefined
    let enteredTrial = false
    let prepared: PreparedOfficialPlugin | undefined
    let committed: InstalledPlugin | undefined
    try {
      const pending = this.deferred.get(id)
      if (pending && (await this.client.canStartTrial())) {
        await writePending(id, { ...pending, phase: 'trial' })
        change = pending
        this.deferred.delete(id)
      }
      const verified = await this.inspect(row, change, (pkg) => pkg)
      signal.throwIfAborted()
      // Once the base can execute, only a new process may retry the on-disk candidate.
      if (pending && !change) this.deferred.delete(id)
      const generation = (this.generations.get(id) ?? 0) + 1
      this.generations.set(id, generation)
      enteredTrial = !!change
      prepared = await this.prepare(verified, signal, generation)
      signal.throwIfAborted()
      // Health checks may overlap revocation or local tampering. Re-read before publishing.
      committed = await this.inspect(row, change, (pkg) =>
        application.get('DbService').withWriteTx((tx) => {
          signal.throwIfAborted()
          const base = pluginInstallationService.getByIdTx(tx, id)
          if (
            !base ||
            base.source !== 'official' ||
            base.digest !== row.digest ||
            base.installState !== row.installState
          )
            throw new Error('Installation changed during activation')
          return pluginInstallationService.upsertTx(tx, {
            id,
            source: 'official',
            sourceUrl: pkg.release.assetUrl,
            commitSha: pkg.release.sourceSha,
            version: pkg.release.version,
            digest: pkg.archive.digest,
            installState: 'installed-enabled'
          })
        })
      )
      this.live.set(id, prepared)
      prepared.publish()
      this.faulted.delete(id)
      return committed
    } catch (error) {
      this.faulted.add(id)
      // Native code may already have run. Disabling the plugin cannot make loading the base version safe.
      if (enteredTrial && !committed) this.restartRequired.add(id)
      if (prepared) {
        this.live.set(id, prepared)
        await this.disable(id)
        this.faulted.add(id)
      }
      throw error
    } finally {
      if (change)
        await finish(committed ?? row, change).catch(() => logger.warn('Official update cleanup pending', { id }))
    }
  }

  async disable(id: string) {
    const live = this.live.get(id)
    if (live) {
      this.faulted.add(id)
      await live.dispose()
      this.live.delete(id)
    } else {
      await application.get('PluginRegistryService').retrySetupCleanup(id)
    }
    this.faulted.delete(id)
  }

  forgetUninstalled(id: string) {
    this.deferred.delete(id)
  }

  async stop() {
    const results = await Promise.allSettled([...this.live.keys()].map((id) => this.disable(id)))
    const failures = results.filter((result) => result.status === 'rejected')
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        'Official plugin shutdown failed'
      )
  }
}
