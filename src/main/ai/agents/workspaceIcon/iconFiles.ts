import type { BigIntStats } from 'node:fs'
import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { addAbortSignal } from 'node:stream'
import { buffer } from 'node:stream/consumers'

import { application } from '@application'
import { isMac, isWin } from '@main/core/platform'
import { foldPathSegment, isPathInside, openReadableFileSnapshot, realpath } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { parseWindowsPath, parsePosixPath } from '@shared/utils/file'
import { isIconPathSegment } from '@shared/utils/workspaceIcon'

import { workspaceFileIdentity } from '../workspaceFileIdentity'
import { readPosixDirectory } from './posixIconDirectory'
import { DirectoryScanLimit, ICON_LIMITS, type IconFileSource, type IconRoot, IncompleteDiscovery } from './types'
import { readWindowsDirectory } from './windowsIconDirectory'
import { type LocalVolume, workspaceIconVolumeService } from './WorkspaceIconVolumeService'

function incomplete(): never {
  throw new IncompleteDiscovery()
}

function fingerprint(stat: BigIntStats): string {
  return [workspaceFileIdentity(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

function isHome(target: string): boolean {
  const home = application.getPath('sys.home')
  return isWin || isMac ? foldPathSegment(target) === foldPathSegment(home) : target === home
}

async function statIfPresent(target: string): Promise<BigIntStats | null> {
  try {
    return await lstat(target, { bigint: true })
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes((error as NodeJS.ErrnoException).code ?? '')) return null
    return incomplete()
  }
}

async function inspect(
  volume: LocalVolume,
  target: string,
  signal: AbortSignal | undefined
): Promise<BigIntStats | null | undefined> {
  signal?.throwIfAborted()
  if (!volume.contains(target)) return null
  const stat = await statIfPresent(target)
  if (!stat) return undefined
  if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1n)) return null
  if (!stat.ino) return incomplete()
  signal?.throwIfAborted()
  if (volume.online && !(await volume.online(target))) return null
  return stat
}

/** Only a missing directory on an admitted local volume may be created by the cache writer. */
export async function inspectIconDirectory(
  input: string,
  signal: AbortSignal | undefined
): Promise<{ root: IconRoot; volume: LocalVolume } | 'missing' | null> {
  if (isWin ? !/^[a-z]:[\\/]/i.test(input) : !/^\/[^/]/.test(input)) return null
  const { root: base, segments } = isWin ? parseWindowsPath(input) : parsePosixPath(input)
  if (!segments.length || !segments.every(isIconPathSegment)) return null
  const root = path.resolve(input)
  if (isHome(root)) return null
  try {
    signal?.throwIfAborted()
    const volume = await workspaceIconVolumeService.inspect(root)
    if (!volume) return null
    let target = base
    let stat: BigIntStats | null = null
    for (const part of segments) {
      target = AbsoluteFilePathSchema.parse(path.join(target, part))
      const entry = await inspect(volume, target, signal)
      if (entry === undefined) return 'missing'
      stat = entry
      if (!stat?.isDirectory()) return null
    }
    signal?.throwIfAborted()
    const physical = await realpath(AbsoluteFilePathSchema.parse(root))
    if (!stat || isHome(physical) || !volume.contains(physical)) return null
    const current = await inspect(volume, physical, signal)
    signal?.throwIfAborted()
    return current?.isDirectory() && workspaceFileIdentity(current) === workspaceFileIdentity(stat)
      ? { root: { path: physical, identity: workspaceFileIdentity(stat) }, volume }
      : null
  } catch {
    return null
  }
}

export async function inspectIconRoot(input: string, signal: AbortSignal): Promise<IconRoot | null> {
  const directory = await inspectIconDirectory(input, signal)
  return directory && directory !== 'missing' ? directory.root : null
}

export function iconFiles(root: IconRoot, signal: AbortSignal): IconFileSource {
  let totalEntries = 0
  let volume: Promise<LocalVolume | null> | undefined
  const directories = new Map<string, string>()

  async function nestedCheckout(disk: LocalVolume, target: string, stat: BigIntStats) {
    const marker = path.join(target, '.git')
    if (!disk.contains(marker)) return true
    const key = fingerprint(stat)
    if (directories.get(target) === key) return false
    signal.throwIfAborted()
    if (await statIfPresent(marker)) return true
    directories.set(target, key)
    return false
  }

  async function resolve(relative: string, isDirectory: boolean) {
    signal.throwIfAborted()
    const parts = isDirectory && !relative ? [] : relative.split('/')
    if (!parts.every(isIconPathSegment)) return null
    const disk = await (volume ??= workspaceIconVolumeService.inspect(root.path))
    if (!disk) return incomplete()
    const base = await inspect(disk, root.path, signal)
    if (!base?.isDirectory() || workspaceFileIdentity(base) !== root.identity) return incomplete()
    let target = root.path
    let stat = base
    for (const [index, part] of parts.entries()) {
      target = AbsoluteFilePathSchema.parse(path.join(target, part))
      const entry = await inspect(disk, target, signal)
      if (!entry || entry.dev !== base.dev || entry.isDirectory() !== (isDirectory || index < parts.length - 1))
        return null
      if (entry.isDirectory() && (await nestedCheckout(disk, target, entry))) return null
      stat = entry
    }
    signal.throwIfAborted()
    const physical = await realpath(target)
    signal.throwIfAborted()
    if (
      parts.length
        ? !isPathInside(physical, root.path) || !physical.startsWith(root.path + path.sep)
        : physical !== root.path
    )
      return incomplete()
    return { target, stat, version: fingerprint(stat) }
  }

  async function verify(relative: string, isDirectory: boolean, version: string) {
    if ((await resolve(relative, isDirectory))?.version !== version) incomplete()
    signal.throwIfAborted()
  }

  async function list(relative: string) {
    if (totalEntries >= ICON_LIMITS.entries) throw new DirectoryScanLimit('scan')
    const location = await resolve(relative, true)
    if (!location) return []
    const { target, version } = location
    signal.throwIfAborted()
    const limit = Math.min(ICON_LIMITS.entriesPerDirectory, ICON_LIMITS.entries - totalEntries)
    const read = isWin ? readWindowsDirectory : readPosixDirectory
    let entries
    try {
      entries = await read(target, location.stat, limit, signal)
    } catch (error) {
      if (error instanceof DirectoryScanLimit) {
        // All directory readers stop at the first extra entry. Discard the listing, not its cost.
        totalEntries += limit + 1
        await verify(relative, true, version)
        if (totalEntries >= ICON_LIMITS.entries) throw new DirectoryScanLimit('scan')
      }
      throw error
    }
    totalEntries += entries.length
    // Names are hints. Only probe paths a caller actually consumes, through resolve().
    await verify(relative, true, version)
    return entries.filter((entry) => entry.name && isIconPathSegment(entry.name))
  }

  return {
    list: (relative) =>
      list(relative).catch((error) => {
        if (error instanceof DirectoryScanLimit) throw error
        return incomplete()
      }),
    async read(relative, maxBytes, reserve) {
      const file = await resolve(relative, false).catch(incomplete)
      if (!file || !Number.isSafeInteger(maxBytes) || file.stat.size > Math.min(maxBytes, ICON_LIMITS.imageBytes))
        return null
      signal.throwIfAborted()
      const snapshot = await openReadableFileSnapshot(AbsoluteFilePathSchema.parse(file.target)).catch(incomplete)
      try {
        if (
          snapshot.ino !== file.stat.ino ||
          snapshot.dev !== file.stat.dev ||
          snapshot.size !== Number(file.stat.size)
        )
          return incomplete()
        signal.throwIfAborted()
        reserve(snapshot.size)
        await verify(relative, false, file.version).catch(incomplete)
        // A stream destroyed by an already-aborted signal can emit an error before a consumer attaches.
        if (signal.aborted) return incomplete()
        const bytes = await buffer(addAbortSignal(signal, snapshot.createReadStream())).catch(incomplete)
        if (bytes.length !== snapshot.size) return incomplete()
        await verify(relative, false, file.version).catch(incomplete)
        return { bytes, fingerprint: file.version }
      } finally {
        await snapshot.close().catch(incomplete)
      }
    },
    async fingerprint(relative) {
      return (await resolve(relative, false).catch(incomplete))?.version ?? null
    }
  }
}
