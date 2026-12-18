import { lstat, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import semver from 'semver'
import * as z from 'zod'

import { application } from '@application'
import type { PluginInstallationRow } from '@data/db/schemas/pluginInstallation'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { loggerService } from '@logger'
import { atomicWriteFile } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { contentDigest, officialRoot, packagePath, readPayload } from './installed'
import { readOfficialJson } from './manifest'
import type { OfficialPluginClient, VerifiedPackage } from './OfficialPluginClient'

const logger = loggerService.withContext('OfficialActivation')
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const pending = z.strictObject({
  base: digest,
  candidate: digest,
  grant: digest,
  version: z.string(),
  phase: z.enum(['approved', 'trial'])
})
type Pending = z.infer<typeof pending>
const descriptor = (id: string) => AbsoluteFilePathSchema.parse(join(officialRoot(id), 'pending.json'))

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

export async function readPending(row: PluginInstallationRow) {
  await packagePath(row.id, row.digest)
  const file = descriptor(row.id)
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
  return atomicWriteFile(descriptor(id), JSON.stringify(change), { mode: 0o600 })
}

async function finish(row: PluginInstallationRow, change: Pending) {
  const unused = row.digest === change.base ? change.candidate : change.base
  await rm(await packagePath(row.id, unused), { recursive: true, force: true })
  await rm(descriptor(row.id), { force: true })
}

// The manager serializes calls per ID. Only candidates found at startup may enter trial in this process.
export class OfficialActivation {
  private readonly stopSignal = new AbortController()
  private readonly live = new Map<string, PreparedOfficialPlugin>()
  private readonly deferred = new Map<string, Pending>()
  private readonly faulted = new Set<string>()
  private readonly generations = new Map<string, number>()

  constructor(
    private readonly client: OfficialPluginClient,
    private readonly prepare: PrepareOfficialPlugin
  ) {}

  state(id: string) {
    const runtimeState = this.faulted.has(id)
      ? ('faulted' as const)
      : this.live.has(id)
        ? ('active' as const)
        : ('dormant' as const)
    return { runtimeState, generation: this.generations.get(id) ?? 0 }
  }

  async recover(row: PluginInstallationRow) {
    const change = await readPending(row).catch((error) => {
      this.faulted.add(row.id)
      throw error
    })
    if (change) {
      if (row.digest === change.candidate || change.phase === 'trial') await finish(row, change)
      else this.deferred.set(row.id, change)
    }
    if (row.installState === 'installed-enabled') await this.enable(row)
  }

  private async inspect<T>(row: PluginInstallationRow, change: Pending | undefined, fn: (pkg: VerifiedPackage) => T) {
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
          contentDigest(pkg) !== expected ||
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

  async revalidate(row: PluginInstallationRow) {
    if (!this.live.has(row.id)) return
    try {
      await this.inspect(row, undefined, () => {})
    } catch {
      await this.disable(row.id)
      this.faulted.add(row.id)
    }
  }

  async enable(row: PluginInstallationRow) {
    const { id } = row
    if (this.live.has(id)) {
      if (this.faulted.has(id)) throw new Error('Previous registration is still draining')
      await this.revalidate(row)
      if (!this.live.has(id)) throw new Error('Installed release unavailable')
      return row
    }
    const pending = this.deferred.get(id)
    const change = pending && (await this.client.canStartTrial()) ? pending : undefined
    if (change) {
      await writePending(id, { ...change, phase: 'trial' })
      this.deferred.delete(id)
    }
    let prepared: PreparedOfficialPlugin | undefined
    let committed: PluginInstallationRow | undefined
    try {
      const verified = await this.inspect(row, change, (pkg) => pkg)
      const generation = (this.generations.get(id) ?? 0) + 1
      this.generations.set(id, generation)
      prepared = await this.prepare(verified, this.stopSignal.signal, generation)
      this.stopSignal.signal.throwIfAborted()
      // Health checks may overlap revocation or local tampering. Re-read before publishing.
      committed = await this.inspect(row, change, (pkg) =>
        application.get('DbService').withWriteTx((tx) => {
          this.stopSignal.signal.throwIfAborted()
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
            digest: contentDigest(pkg),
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
    }
    this.faulted.delete(id)
  }

  async remove(id: string) {
    await this.disable(id)
    this.deferred.delete(id)
  }

  cancelPreparation() {
    this.stopSignal.abort()
  }

  async stop() {
    await Promise.all([...this.live.keys()].map((id) => this.disable(id)))
  }
}
