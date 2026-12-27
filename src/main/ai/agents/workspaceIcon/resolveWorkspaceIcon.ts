import { basename } from 'node:path'

import { PQueue } from '@shared/utils/async'
import { iconFormat, isIconComposerPath, isWorkspaceIconPath } from '@shared/utils/workspaceIcon'

import { findIconCandidateGroups } from './candidates'
import { decodeIconComposer } from './iconComposer'
import { iconFiles } from './iconFiles'
import {
  DirectoryScanLimit,
  ICON_LIMITS as limits,
  type IconCandidate,
  type IconFileSource,
  type IconReader,
  type IconRoot,
  IncompleteDiscovery
} from './types'
import { workspaceIconDecoderService, type IconImage } from './WorkspaceIconDecoderService'

export type IconDiscovery =
  | { status: 'found'; path: string; thumbnail: Buffer; fingerprint: string }
  | { status: 'missing' | 'ambiguous' | 'incomplete' }

function budgetedReader(files: IconFileSource, queue: PQueue, signal: AbortSignal, priorProbes: number): IconReader {
  let probes = priorProbes
  let bytes = 0
  let directories = 0

  const reserve = (size: number) => {
    bytes += size
    if (bytes > limits.totalBytes) throw new IncompleteDiscovery()
  }

  const probe = <T>(run: () => Promise<T>) =>
    queue.add(
      async () => {
        signal.throwIfAborted()
        if (++probes > limits.probes) throw new IncompleteDiscovery()
        const result = await run()
        signal.throwIfAborted()
        return result
      },
      { throwOnTimeout: true }
    )

  return {
    read: (path, maxBytes) => {
      const limit = iconFormat(path) === 'svg' ? Math.min(maxBytes, limits.svgBytes) : maxBytes
      return probe(() => files.read(path, limit, reserve))
    },
    fingerprint: (path) => probe(() => files.fingerprint(path)),
    list: (directory) =>
      probe(async () => {
        if (++directories > limits.directories) throw new DirectoryScanLimit('scan')
        return files.list(directory)
      })
  }
}

// Compare only variants of the same product. Prefer sufficient detail and square artwork.
const MAX_QUALITY = 256

function quality({ width, height }: IconImage): number {
  const short = Math.min(width, height)
  return (Math.min(short, MAX_QUALITY) * short) / Math.max(width, height)
}

// Keep an existing full-quality still ahead of native containers and layered sources.
// Use a shallower path before a lexical tie-break, independent of directory order.
function compareVariants(a: IconCandidate, b: IconCandidate) {
  const priority = (path: string) => Number(!iconFormat(path, 'bitmap'))
  return (
    priority(a.path) - priority(b.path) ||
    a.path.split('/').length - b.path.split('/').length ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  )
}

async function chooseIcon(
  reader: IconReader,
  groups: AsyncIterable<IconCandidate[]> | IconCandidate[][],
  signal: AbortSignal,
  failedRecheck?: string
): Promise<IconDiscovery> {
  for await (const group of groups) {
    let winner:
      | { candidate: IconCandidate; image: IconImage & { assets?: ReadonlyMap<string, string> }; fingerprint: string }
      | undefined
    // Each group excludes weaker evidence that may require an expensive directory walk.
    group.sort(compareVariants)
    for (const candidate of group) {
      if (candidate.path === failedRecheck) continue
      if (winner?.candidate.product === candidate.product && quality(winner.image) === MAX_QUALITY) continue
      const composer = isIconComposerPath(candidate.path)
      const file = await reader.read(candidate.path, composer ? limits.declarationBytes : limits.imageBytes)
      if (!file) continue
      const image = composer
        ? await decodeIconComposer(reader, candidate.path, file.bytes, signal)
        : await workspaceIconDecoderService.decodeIcon(candidate.path, file.bytes, signal)
      if (!image) continue
      if (winner && winner.candidate.product !== candidate.product) return { status: 'ambiguous' }
      if (!winner || quality(image) > quality(winner.image))
        winner = { candidate, image, fingerprint: file.fingerprint }
    }
    if (winner) {
      const {
        candidate: { path },
        image: { thumbnail },
        fingerprint
      } = winner
      for (const [asset, expected] of winner.image.assets ?? []) {
        if ((await reader.fingerprint(asset)) !== expected) throw new IncompleteDiscovery()
      }
      if ((await reader.fingerprint(path)) !== fingerprint) throw new IncompleteDiscovery()
      return { status: 'found', path, thumbnail, fingerprint }
    }
  }
  return { status: 'missing' }
}

/** Receives a verified local project root. The caller owns publication and the user-visible deadline. */
export async function resolveWorkspaceIcon(
  root: IconRoot,
  cancellation: AbortSignal,
  priorProbes = 0,
  selection?: string | { recheck: string }
): Promise<IconDiscovery> {
  const stop = new AbortController()
  const signal = AbortSignal.any([cancellation, stop.signal])
  const queue = new PQueue({ concurrency: limits.parallel })
  try {
    signal.throwIfAborted()
    const reader = budgetedReader(iconFiles(root, signal), queue, signal, priorProbes)
    // A pinned file is final. Automatic fallback skips the failed bundle and keeps the same I/O budget.
    let failedRecheck: string | undefined
    if (selection !== undefined) {
      const path = typeof selection === 'string' ? selection : selection.recheck
      if (!isWorkspaceIconPath(path)) return { status: 'missing' }
      const selected = await chooseIcon(reader, [[{ path, product: '.' }]], signal)
      signal.throwIfAborted()
      if (typeof selection === 'string' || selected.status === 'found') return selected
      failedRecheck = path
    }
    const result = await chooseIcon(reader, findIconCandidateGroups(reader, basename(root.path)), signal, failedRecheck)
    signal.throwIfAborted()
    return result
  } catch (error) {
    if (signal.aborted || error instanceof IncompleteDiscovery) return { status: 'incomplete' }
    throw error
  } finally {
    // A single failing probe can reject a whole parallel group while other reads are still active.
    stop.abort()
    await queue.onIdle()
  }
}
