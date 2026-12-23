import type { Stats } from 'node:fs'
import path from 'node:path'

import { type FSWatcher, watch } from 'chokidar'
import ignore from 'ignore'

import type { WatcherInput, WatcherMessage } from './watcherProtocol'

const BUILTIN_IGNORE_BASENAMES = new Set(['.DS_Store', '.localized', 'Thumbs.db', 'desktop.ini'])
const WINDOWS_FALLBACK_CODES = ['EPERM', 'EBUSY', 'EISDIR'] as const

function createIgnore({ root, options }: WatcherInput): (candidate: string, stats?: Stats) => boolean {
  const filter = options.filter
  const rules = filter?.kind === 'tree' && filter.gitignoreRules ? ignore().add([...filter.gitignoreRules]) : null
  const normalizedRoot = root.replace(/\\/g, '/')
  return (candidate, stats) => {
    if (BUILTIN_IGNORE_BASENAMES.has(path.basename(candidate))) return true
    if (!filter) return false
    const normalized = candidate.replace(/\\/g, '/')
    if (filter.kind === 'file') {
      return normalized !== filter.target && !filter.target.startsWith(`${normalized}/`)
    }
    if (filter.missingRoot) {
      const filterPrefix = filter.root.endsWith('/') ? filter.root : `${filter.root}/`
      const isTarget = normalized === filter.root || normalized.startsWith(filterPrefix)
      const isAncestor = normalized === normalizedRoot || filter.root.startsWith(`${normalized}/`)
      if (!isTarget && !isAncestor) return true
      if (isAncestor && !isTarget) return false
    }
    const relative = path.posix.relative(filter.root, normalized)
    const isDescendant = relative !== '..' && !relative.startsWith('../')
    if (isDescendant && relative !== '' && filter.maxDepth !== undefined) {
      if (relative.split('/').length > filter.maxDepth) return true
    }
    if (!filter.includeHidden && isDescendant && relative.split('/').some((segment) => segment.startsWith('.'))) {
      return true
    }
    if (relative === '' || !isDescendant || !rules) return false
    const ignoreCandidate = stats?.isDirectory() && !relative.endsWith('/') ? `${relative}/` : relative
    return rules.ignores(ignoreCandidate)
  }
}

/** Owns native handles exclusively on the watcher thread. */
export class NativeWatcher {
  private watcher: FSWatcher
  private usingPolling = false
  private closed = false
  private closing?: Promise<void>
  private readonly retired: Promise<void>[] = []
  private readonly ignored: (candidate: string, stats?: Stats) => boolean

  constructor(
    private readonly input: WatcherInput,
    private readonly send: (message: WatcherMessage) => void
  ) {
    this.ignored = createIgnore(input)
    this.watcher = this.createWatcher(false)
  }

  private createWatcher(usePolling: boolean): FSWatcher {
    const { root, options } = this.input
    const stability = options.stabilityThresholdMs ?? 200
    const watcher = watch(root, {
      ignored: this.ignored,
      ignoreInitial: options.emitInitial !== true,
      depth: options.recursive === false ? 0 : options.maxDepth,
      awaitWriteFinish: stability > 0 ? { stabilityThreshold: stability, pollInterval: 100 } : false,
      usePolling,
      followSymlinks: options.followSymlinks ?? false
    })
    for (const kind of ['add', 'addDir', 'change', 'unlink', 'unlinkDir'] as const) {
      watcher.on(kind, (filePath) => {
        if (!this.closed) this.send({ kind, path: filePath })
      })
    }
    watcher.on('ready', () => {
      if (!this.closed) this.send({ kind: 'ready' })
    })
    watcher.on('error', (error: unknown) => this.handleError(error))
    return watcher
  }

  private handleError(error: unknown): void {
    if (this.closed) return
    const message = error instanceof Error ? error.message : String(error)
    const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
    const { options } = this.input
    const isNarrowScope = options.recursive === false || options.filter?.kind === 'file' || options.maxDepth === 0
    const isEmfile = code === 'EMFILE' || message.includes('EMFILE')
    const windowsFallback =
      process.platform === 'win32' &&
      WINDOWS_FALLBACK_CODES.some((candidate) => code === candidate || message.includes(candidate))
    // Only fall back to polling on narrow scopes or Windows locks; polling a deep recursive tree after EMFILE thrashes disk/CPU.
    if (!this.usingPolling && (windowsFallback || (isEmfile && isNarrowScope))) {
      this.send({ kind: 'warning', message: 'Native watcher failed; falling back to polling', error: message })
      const old = this.watcher
      old.removeAllListeners()
      this.usingPolling = true
      this.watcher = this.createWatcher(true)
      const closing = old.close()
      // Observe rejection immediately, while retaining it for final resource cleanup.
      void closing.catch((failure: unknown) => {
        this.send({ kind: 'warning', message: 'Failed to close native watcher', error: String(failure) })
      })
      this.retired.push(closing)
      return
    }
    this.send({ kind: 'error', message, ...(code ? { code } : {}) })
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.closed = true
      this.closing = Promise.allSettled([...this.retired, this.watcher.close()]).then((results) => {
        const failed = results.find((result) => result.status === 'rejected')
        if (failed?.status === 'rejected') throw failed.reason
      })
    }
    return this.closing
  }
}
