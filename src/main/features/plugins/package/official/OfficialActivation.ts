import { lstat, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import semver from 'semver'
import * as z from 'zod'

import { application } from '@application'
import { readOfficialJson } from '@cherrystudio/agent-plugin-format/manifest'
import type { PluginMcpChanges } from '@data/services/McpServerService'
import { pluginComponentService } from '@data/services/PluginComponentService'
import { type InstalledPlugin, pluginInstallationService } from '@data/services/PluginInstallationService'
import { loggerService } from '@logger'
import { atomicWriteFile } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { officialPackageDigestSchema } from '@shared/utils/officialPluginModule'

import { applyPluginMcpProjectionTx } from '../../projection/mcpProjector'
import { officialRoot, packagePath, readPayload } from './installed'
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
  publish(serverIds: ReadonlyMap<string, string>): void
  readonly mcpKeys: readonly string[]
  /** An unknown resource owner cannot participate in a live replacement. */
  switchState?(): 'live' | 'busy' | 'restart'
  setWorkerApproval?(expiresAt: number): boolean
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

// The manager serializes calls per ID. Execution history survives disable, uninstall and service restart.
export class OfficialActivation {
  private readonly live = new Map<string, PreparedOfficialPlugin>()
  private readonly executed = new Map<string, { digest: string; tracked: boolean }>()
  private readonly restartRequired = new Set<string>()
  private readonly draining = new Map<string, Promise<void>>()
  private readonly faulted = new Set<string>()
  private readonly generations = new Map<string, number>()

  constructor(
    private readonly client: OfficialPluginClient,
    private readonly prepare: PrepareOfficialPlugin,
    private readonly retire: (id: string) => void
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

  async recover(row: InstalledPlugin) {
    const change = await readPending(row).catch((error) => {
      this.faulted.add(row.id)
      throw error
    })
    if (change && (row.digest === change.candidate || change.phase === 'trial')) await finish(row, change)
    if (row.installState === 'installed-enabled') await this.enable(row)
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

  timing(row: InstalledPlugin, version: string, digest: string) {
    if (row.installState !== 'installed-enabled') return 'disabled'
    return this.switchState(row, version, digest)
  }

  private switchState(row: InstalledPlugin, version: string, digest: string): 'live' | 'busy' | 'restart' {
    const { id } = row
    const previous = this.executed.get(id)
    if (this.restartRequired.has(id) || this.faulted.has(id)) return 'restart'
    if (!previous) return 'live'
    if (
      previous.digest !== row.digest ||
      !previous.tracked ||
      !this.client.approves(id, row.version, row.digest, 'live') ||
      !this.client.approves(id, version, digest, 'live')
    )
      return 'restart'
    const running = this.live.get(id)
    return running ? (running.switchState?.() ?? 'restart') : 'live'
  }

  async revalidate(row: InstalledPlugin) {
    const running = this.live.get(row.id)
    if (!running) return false
    try {
      return await this.inspect(
        row,
        undefined,
        (pkg) => running.setWorkerApproval?.(pkg.approval?.worker ? pkg.archive.expiresAt * 1000 : 0) ?? false
      )
    } catch {
      await this.disable(row.id)
      this.faulted.add(row.id)
      return true
    }
  }

  async applyUpdate(row: InstalledPlugin) {
    const { id } = row
    if (row.installState !== 'installed-enabled' || !this.live.has(id)) return row
    const pending = await readPending(row)
    if (!pending || pending.phase !== 'approved' || pending.base !== row.digest)
      throw new Error('Missing approved update')
    await this.revalidate(row)
    if (!this.live.has(id) || this.switchState(row, pending.version, pending.candidate) !== 'live') return row
    // Recheck after the last await. dispose fences dispatch synchronously in the very same turn.
    const next = await this.inspect(row, pending, (pkg) => {
      if (!pkg.approval?.live || this.switchState(row, pending.version, pending.candidate) !== 'live') return
      return { drain: this.disable(id) }
    })
    if (!next) return row
    this.retire(id)
    try {
      await next.drain
    } catch (error) {
      this.restartRequired.add(id)
      throw error
    }
    return this.enable(row)
  }

  async enable(row: InstalledPlugin) {
    const { id } = row
    if (this.restartRequired.has(id)) throw new Error('Restart required after failed plugin trial')
    if (this.live.has(id)) {
      if (this.faulted.has(id)) throw new Error('Previous registration is still draining')
      await this.revalidate(row)
      if (!this.live.has(id)) throw new Error('Installed release unavailable')
      return row
    }
    const previous = this.executed.get(id)
    if (previous && previous.digest !== row.digest) throw new Error('Restart required after changing installations')
    let change: Pending | undefined
    let enteredTrial = false
    let prepared: PreparedOfficialPlugin | undefined
    let committed: InstalledPlugin | undefined
    try {
      const pending = await readPending(row)
      if (
        pending &&
        pending.phase === 'approved' &&
        pending.base === row.digest &&
        this.switchState(row, pending.version, pending.candidate) === 'live' &&
        !(await this.client.needsCatalogRefresh())
      ) {
        await writePending(id, { ...pending, phase: 'trial' })
        change = pending
      }
      const verified = await this.inspect(row, change, (pkg) => pkg)
      this.client.signal.throwIfAborted()
      if (
        change &&
        previous &&
        (!verified.approval?.live || this.switchState(row, change.version, change.candidate) !== 'live')
      )
        throw new Error('Live replacement approval changed')
      const generation = (this.generations.get(id) ?? 0) + 1
      this.generations.set(id, generation)
      enteredTrial = !!change
      this.executed.set(id, { digest: verified.archive.digest, tracked: false })
      prepared = await this.prepare(verified, this.client.signal, generation)
      this.client.signal.throwIfAborted()
      const projections = prepared.mcpKeys.map((key) => ({
        key,
        name: `${id} / ${key}`,
        type: 'inMemory' as const
      }))
      let changes: PluginMcpChanges | undefined
      const serverIds = new Map<string, string>()
      // Health checks may overlap revocation or local tampering. Re-read before publishing.
      committed = await this.inspect(row, change, (pkg) => {
        if (change && previous && (!pkg.approval?.live || !this.client.approves(id, row.version, row.digest, 'live')))
          throw new Error('Live replacement approval changed')
        prepared?.setWorkerApproval?.(pkg.approval?.worker ? pkg.archive.expiresAt * 1000 : 0)
        return application.get('DbService').withWriteTx((tx) => {
          this.client.signal.throwIfAborted()
          const base = pluginInstallationService.getByIdTx(tx, id)
          if (
            !base ||
            base.source !== 'official' ||
            base.digest !== row.digest ||
            base.installState !== row.installState
          )
            throw new Error('Installation changed during activation')
          const installation = pluginInstallationService.upsertTx(tx, {
            id,
            source: 'official',
            sourceUrl: pkg.release.assetUrl,
            commitSha: pkg.release.sourceSha,
            version: pkg.release.version,
            digest: pkg.archive.digest,
            installState: 'installed-enabled'
          })
          changes = applyPluginMcpProjectionTx(tx, id, projections, true)
          for (const component of pluginComponentService.listByPluginAndKindTx(tx, id, 'mcp')) {
            if (component.targetId) serverIds.set(component.componentKey, component.targetId)
          }
          return installation
        })
      })
      this.live.set(id, prepared)
      prepared.publish(serverIds)
      if (changes && (serverIds.size || changes.removed.length)) {
        await application
          .get('McpRuntimeService')
          .reconcilePluginServers(id, changes)
          .catch((error) => logger.warn('Failed to reconcile hosted MCP servers', { id, error }))
      }
      this.executed.set(id, {
        digest: committed.digest,
        tracked: (prepared.switchState?.() ?? 'restart') !== 'restart'
      })
      this.faulted.delete(id)
      return committed
    } catch (error) {
      this.faulted.add(id)
      // Native code may already have run. Disabling the plugin cannot make loading the base version safe.
      if (enteredTrial) this.restartRequired.add(id)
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
      const timeout = Promise.withResolvers<never>()
      const timer = setTimeout(() => {
        this.restartRequired.add(id)
        timeout.reject(new Error('Plugin cleanup timed out'))
      }, 10_000)
      try {
        let task = this.draining.get(id)
        if (!task) {
          const execution = this.executed.get(id)
          if (execution && live.switchState?.() === 'restart') execution.tracked = false
          task = live.dispose().finally(() => this.draining.delete(id))
          this.draining.set(id, task)
        }
        await Promise.race([task, timeout.promise])
        this.live.delete(id)
      } finally {
        clearTimeout(timer)
      }
    } else {
      await application.get('PluginRegistryService').retrySetupCleanup(id)
    }
    this.faulted.delete(id)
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
