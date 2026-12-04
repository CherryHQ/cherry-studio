import fs from 'node:fs'
import path from 'node:path'

const JOB_PREFIX = 'job-'

export function isCompactionJobName(name: string): boolean {
  return /^job-[A-Za-z0-9]{6}$/.test(name)
}

function jobFiles(job: string) {
  return {
    pending: path.join(job, 'pending'),
    ready: path.join(job, 'ready'),
    discarded: path.join(job, 'discarded'),
    manifest: path.join(job, 'manifest.json'),
    candidate: path.join(job, 'compact.sqlite')
  }
}

export function databaseStamp(file: string): string {
  const stat = fs.lstatSync(file, { bigint: true })
  if (!stat.isFile()) throw new Error('Database compaction requires a regular file')
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(',')
}

function hasSidecars(file: string): boolean {
  return ['-wal', '-shm', '-journal'].some((suffix) => fs.lstatSync(file + suffix, { throwIfNoEntry: false }))
}

function renameIfPresent(from: string, to: string): boolean {
  try {
    fs.renameSync(from, to)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export function reserveCompactionJob(root: string): string {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(root).isDirectory()) throw new Error('Database compaction requires a regular staging directory')
  const job = fs.mkdtempSync(path.join(root, JOB_PREFIX))
  fs.writeFileSync(jobFiles(job).pending, '', { flag: 'wx', mode: 0o600 })
  return job
}

export function isCompactionPending(job: string): boolean {
  return fs.existsSync(jobFiles(job).pending)
}

export function compactionCandidate(job: string): string {
  return jobFiles(job).candidate
}

export function markCompactionReady(job: string, live: string, expectedSource: string): boolean {
  const files = jobFiles(job)
  if (
    !isCompactionPending(job) ||
    hasSidecars(live) ||
    hasSidecars(files.candidate) ||
    databaseStamp(live) !== expectedSource
  ) {
    return false
  }

  const manifest = { source: expectedSource, candidate: databaseStamp(files.candidate) }
  fs.writeFileSync(files.manifest, JSON.stringify(manifest), { flag: 'wx', mode: 0o600, flush: true })
  return renameIfPresent(files.pending, files.ready)
}

/** Only the primary application runs this before opening SQLite. */
export function settleCompactionJobs(
  root: string,
  live: string,
  promote: boolean,
  onError: (error: unknown) => void
): boolean {
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return false

  let installed = false
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isCompactionJobName(entry.name)) continue
    const job = path.join(root, entry.name)
    const files = jobFiles(job)
    try {
      // The worker can publish only by renaming this same file. Taking it here
      // gives startup priority even when VACUUM is still running.
      const cancelled = renameIfPresent(files.pending, files.discarded)
      if (
        cancelled ||
        !promote ||
        installed ||
        !fs.existsSync(files.ready) ||
        hasSidecars(live) ||
        hasSidecars(files.candidate)
      ) {
        continue
      }

      const manifest = JSON.parse(fs.readFileSync(files.manifest, 'utf8')) as { source: string; candidate: string }
      if (manifest.source !== databaseStamp(live) || manifest.candidate !== databaseStamp(files.candidate)) continue

      fs.renameSync(files.candidate, live)
      installed = true
    } catch (error) {
      onError(error)
    } finally {
      void fs.promises.rm(job, { recursive: true, force: true }).catch(onError)
    }
  }
  return installed
}
