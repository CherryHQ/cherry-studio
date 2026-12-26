import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'

import StreamZip from 'node-stream-zip'
import * as tar from 'tar'
import unbzip2 from 'unbzip2-stream'

import { application } from '@application'
import type { CliInstallPlan } from '@cherrystudio/agent-runtime/cli'
import { systemAgentEntry, systemAgentWrapper } from '@main/ai/runtime/cli/installedCli'
import { isOutsidePath } from '@main/utils/file'
import { assertZipEntriesWithin } from '@main/utils/zipSafety'

import { getBinaryAgentInstallation, writeBinaryManifest } from './uninstall'

const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024

function normalizeArchivePath(name: string, allowWindowsSeparators = false): string {
  if (!allowWindowsSeparators && name.includes('\\')) throw new Error('Invalid archive path')
  if (allowWindowsSeparators && (name.startsWith('\\\\') || name.startsWith('//') || /^[a-z]:/i.test(name)))
    throw new Error('Invalid archive path')
  const normalized = allowWindowsSeparators ? name.replace(/\\/g, '/') : name
  if (normalized.includes('\0') || path.posix.isAbsolute(normalized) || /^[a-z]:/i.test(normalized))
    throw new Error('Invalid archive path')
  return normalized
}

function inside(root: string, name: string, allowWindowsSeparators = false): string {
  const normalized = normalizeArchivePath(name, allowWindowsSeparators)
  const target = path.resolve(root, normalized)
  if (isOutsidePath(path.relative(root, target))) throw new Error('Archive path escapes installation directory')
  return target
}

export async function installBinaryAgent(
  executable: string,
  recipe: Extract<CliInstallPlan, { manager: 'binary' }>,
  signal: AbortSignal,
  expectedPath?: string,
  verify?: (executablePath: string) => Promise<void>
): Promise<string> {
  if (!recipe.sha256) throw new Error('Agent registry entry has no SHA-256; refusing to install an unverified archive')
  const previous = expectedPath ? await getBinaryAgentInstallation(executable, expectedPath) : undefined
  if (expectedPath && !previous) throw new Error('This binary installation cannot be upgraded automatically')
  const root = application.getPath('feature.acp.agents')
  const bin = application.getPath('external.acp.bin')
  await fs.mkdir(root, { recursive: true })
  const staging = await fs.mkdtemp(path.join(root, `${executable}-${recipe.version}-`))
  const archive = path.join(staging, 'download')
  const content = path.join(staging, 'files')
  const commandPath = recipe.cmd.replace(/\\/g, '/')
  let published = false
  try {
    const response = await fetch(recipe.archive, { signal })
    if (!response.ok || !response.body) throw new Error(`Agent download failed: HTTP ${response.status}`)
    const hash = createHash('sha256')
    let bytes = 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length
        if (bytes > MAX_ARCHIVE_BYTES) return callback(new Error('Agent archive is too large'))
        hash.update(chunk)
        callback(null, chunk)
      }
    })
    await pipeline(
      Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
      meter,
      createWriteStream(archive, { flags: 'wx' }),
      { signal }
    )
    const checksum = hash.digest('hex')
    if (checksum !== recipe.sha256.toLowerCase()) throw new Error('Agent archive SHA-256 mismatch')
    await fs.mkdir(content)
    const name = new URL(recipe.archive).pathname.toLowerCase()
    if (name.endsWith('.zip')) {
      const zip = new StreamZip.async({ file: archive, skipEntryNameValidation: true })
      try {
        const entries = Object.values(await zip.entries())
        const normalizedEntries = entries.map((entry) => ({
          entry,
          normalizedName: normalizeArchivePath(entry.name, true),
          target: inside(content, entry.name, true)
        }))
        assertZipEntriesWithin(
          normalizedEntries.map((item) => item.normalizedName),
          content
        )
        if (entries.reduce((size, entry) => size + entry.size, 0) > MAX_ARCHIVE_BYTES * 2)
          throw new Error('Agent archive expands beyond limit')
        for (const { entry } of normalizedEntries) {
          if (((entry.attr >>> 16) & 0o170000) === 0o120000) throw new Error('Archive contains a symbolic link')
        }
        for (const { entry, target } of normalizedEntries) {
          if (entry.isDirectory) {
            await fs.mkdir(target, { recursive: true })
          } else {
            await fs.mkdir(path.dirname(target), { recursive: true })
            await zip.extract(entry.name, target)
            if (process.platform !== 'win32' && (entry.attr >>> 16) & 0o111) await fs.chmod(target, 0o755)
          }
        }
      } finally {
        await zip.close()
      }
    } else if (/\.(tar\.gz|tgz|tar\.bz2|tbz2|tar)$/.test(name)) {
      let unpacked = 0
      let invalidEntry: Error | undefined
      const extract = tar.x({
        cwd: content,
        strict: true,
        preservePaths: false,
        filter: (entryPath, entry) => {
          if (invalidEntry) return false
          try {
            inside(content, entryPath)
            if (!('type' in entry) || (entry.type !== 'File' && entry.type !== 'Directory'))
              throw new Error('Unsupported archive entry type')
            unpacked += entry.size
            if (unpacked > MAX_ARCHIVE_BYTES * 2) throw new Error('Agent archive expands beyond limit')
            return true
          } catch (error) {
            invalidEntry = error instanceof Error ? error : new Error(String(error))
            return false
          }
        }
      })
      if (/\.(tar\.bz2|tbz2)$/.test(name)) await pipeline(createReadStream(archive), unbzip2(), extract, { signal })
      else await pipeline(createReadStream(archive), extract, { signal })
      if (invalidEntry) throw invalidEntry
    } else {
      const target = inside(content, commandPath)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.copyFile(archive, target)
    }
    signal.throwIfAborted()
    const command = inside(content, commandPath)
    if (!(await fs.stat(command)).isFile()) throw new Error('Agent executable is missing from archive')
    await fs.chmod(command, 0o755)
    await fs.rm(archive)
    if (verify) await verify(command)
    signal.throwIfAborted()
    await fs.mkdir(bin, { recursive: true })
    const entry = systemAgentEntry(executable)
    // Keep retired resources for running terminals; explicit uninstall reclaims proven bundles.
    if (previous) await writeBinaryManifest(executable, previous.bundle, previous.retired)
    await writeBinaryManifest(
      executable,
      staging,
      previous ? [...previous.retired, path.basename(previous.bundle)] : []
    )
    if (previous) {
      const temporary = `${entry}.${randomUUID()}.tmp`
      try {
        await fs.writeFile(temporary, systemAgentWrapper(command), { flag: 'wx', mode: 0o755 })
        if ((await fs.readFile(entry, 'utf8')) !== previous.wrapper)
          throw new Error('Agent installation changed during upgrade')
        await fs.rename(temporary, entry)
      } finally {
        await fs.rm(temporary, { force: true })
      }
    } else {
      await fs.writeFile(entry, systemAgentWrapper(command), { flag: 'wx', mode: 0o755 })
    }
    published = true
    return entry
  } finally {
    if (!published) await fs.rm(staging, { recursive: true, force: true })
  }
}
