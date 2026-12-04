import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, unlink } from 'node:fs/promises'
import path from 'node:path'

import * as z from 'zod'

import { latestMemoryBackup, MemoryError, type MemoryBackupStorage, type MemoryStorage } from '@cherrystudio/memory'

import {
  assertMemoryPath,
  assertMemoryTarget,
  listMemoryFiles,
  memoryHash,
  readMemoryBytes,
  writeMemoryBytes
} from './memoryFiles'

const proofSchema = z.object({ identity: z.string(), deleting: z.boolean(), confirmed: z.boolean() })
const journalSchema = z.object({
  legacyPending: z.record(z.uuid(), z.array(z.string())),
  publications: z.record(z.uuid(), z.record(z.string(), proofSchema))
})
type Journal = z.infer<typeof journalSchema>

async function fileIdentity(target: string): Promise<string | undefined> {
  try {
    const stat = await lstat(target, { bigint: true })
    if (!stat.isFile()) throw new MemoryError('invalid-path', 'Memory target must be a regular file')
    return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

export function desktopMemoryBackups(directory: string, dataRoot = path.dirname(directory)): MemoryBackupStorage {
  const root = () => assertMemoryPath(dataRoot, path.relative(dataRoot, directory))
  return {
    now: Date.now,
    createId: randomUUID,
    sha256: memoryHash,
    list: async () => readdir(await root()),
    read: async (name) => readMemoryBytes(await root(), name),
    write: async (name, bytes) => writeMemoryBytes(await root(), name, Buffer.from(bytes)),
    remove: async (name) => unlink(await assertMemoryPath(await root(), name))
  }
}

export class DesktopMemoryStorage implements MemoryStorage {
  readonly backups: MemoryBackupStorage
  private ready?: Promise<void>
  private journal!: Journal
  private membership = ''
  private revision = 0

  constructor(
    readonly directory: string,
    private readonly backupDirectory: string,
    private readonly dataRoot: string
  ) {
    const relative = path.relative(directory, backupDirectory)
    if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)))
      throw new MemoryError('invalid-path', 'Memory backups must be outside the active scope')
    const backups = desktopMemoryBackups(backupDirectory, dataRoot)
    this.backups = {
      ...backups,
      write: async (name, bytes, replacedBatchId) => {
        await backups.write(name, bytes)
        if (replacedBatchId) await this.forgetBatch(replacedBatchId)
      },
      remove: async (name, batchId) => {
        await backups.remove(name)
        if (batchId) await this.forgetBatch(batchId)
      }
    }
  }

  private async forgetBatch(id: string) {
    delete this.journal.legacyPending[id]
    delete this.journal.publications[id]
    await this.persist()
  }

  private journalName() {
    return path.join(
      path.dirname(path.relative(this.dataRoot, this.backupDirectory)),
      `.${path.basename(this.backupDirectory)}-write-receipts.json`
    )
  }

  private persist() {
    return writeMemoryBytes(this.dataRoot, this.journalName(), Buffer.from(JSON.stringify(this.journal)))
  }

  initialize(): Promise<void> {
    return (this.ready ??= this.open().catch((error) => {
      this.ready = undefined
      throw error
    }))
  }

  private async open() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    await assertMemoryPath(this.directory, '')
    await mkdir(await assertMemoryPath(this.dataRoot, path.relative(this.dataRoot, this.backupDirectory)), {
      recursive: true,
      mode: 0o700
    })
    await assertMemoryPath(this.backupDirectory, '')
    const bytes = await readMemoryBytes(this.dataRoot, this.journalName())
    if (bytes) {
      this.journal = journalSchema.parse(JSON.parse(bytes.toString('utf8')))
    } else {
      this.journal = { legacyPending: {}, publications: {} }
      for (const name of await this.backups.list()) {
        const id = /^\d+-([0-9a-f-]{36})\.json$/.exec(name)?.[1]
        if (!id) continue
        const batch = await latestMemoryBackup(this.backups, id)
        const pending = batch?.steps.filter((step) => step.outcome === 'pending').map((step) => step.path)
        if (pending?.length && batch?.version === 1) this.journal.legacyPending[id] = pending
      }
      await this.persist()
    }
    for (const [batchId, paths] of Object.entries(this.journal.publications))
      for (const [name, proof] of Object.entries(paths)) if (proof.deleting) await this.finishDeletion(batchId, name)
  }

  async list() {
    await this.initialize()
    return listMemoryFiles(this.directory)
  }

  read(name: string, maxBytes: number) {
    // The shared store also revalidates the original during a trusted legacy FACT migration.
    if (!/^memory\/fact\.md$/i.test(name)) assertMemoryTarget(name)
    return readMemoryBytes(this.directory, name, maxBytes)
  }

  async identity(name: string) {
    assertMemoryTarget(name)
    return (
      (await fileIdentity(await assertMemoryPath(this.directory, name))) ??
      `missing:${process.platform === 'win32' ? name.toLowerCase() : name}`
    )
  }

  async fileSetVersion() {
    const paths = await this.list()
    const signature = JSON.stringify(await Promise.all(paths.map(async (name) => [name, await this.identity(name)])))
    if (signature !== this.membership) {
      this.membership = signature
      this.revision++
    }
    return String(this.revision)
  }

  private deletedName(id: string, name: string) {
    return `.pending-delete-${id}-${memoryHash(Buffer.from(name))}`
  }

  private async finishDeletion(id: string, name: string) {
    const proof = this.journal.publications[id][name]
    const witness = await assertMemoryPath(this.backupDirectory, this.deletedName(id, name))
    if ((await fileIdentity(witness)) !== proof.identity) return
    if (!proof.confirmed) {
      proof.confirmed = true
      try {
        await this.persist()
      } catch (error) {
        proof.confirmed = false
        throw error
      }
    }
    await unlink(witness)
  }

  async applied(id: string, name: string) {
    await this.initialize()
    if (this.journal.legacyPending[id]?.includes(name)) return true
    const proof = this.journal.publications[id]?.[name]
    if (!proof) return false
    if (!proof.deleting) return (await this.identity(name)) === proof.identity
    await this.finishDeletion(id, name)
    return proof.confirmed
  }

  async replace(
    name: string,
    expectedHash: string | null,
    bytes: Uint8Array | null,
    check: () => void,
    expected: Parameters<MemoryStorage['replace']>[4]
  ) {
    assertMemoryTarget(name)
    const validate = async () => {
      if (
        (await this.fileSetVersion()) !== expected.fileSetVersion ||
        JSON.stringify(await this.list()) !== JSON.stringify(expected.paths) ||
        (await this.identity(name)) !== expected.identity ||
        memoryHash(await this.read(name, 20 * 1024 * 1024)) !== expectedHash
      )
        throw new MemoryError('conflict', 'Memory changed after approval')
      for (const dependency of expected.dependencies)
        if (memoryHash(await this.read(dependency.path, 20 * 1024 * 1024)) !== dependency.hash)
          throw new MemoryError('conflict', 'A memory transfer dependency changed')
    }
    const deletedFile = await assertMemoryPath(this.backupDirectory, this.deletedName(expected.batchId, name))
    await writeMemoryBytes(this.directory, name, bytes === null ? null : Buffer.from(bytes), check, {
      deletedFile,
      before: async (staged) => {
        const identity = await fileIdentity(staged)
        if (!identity) throw new MemoryError('conflict', 'The staged memory file is missing')
        const batch = (this.journal.publications[expected.batchId] ??= {})
        batch[name] = { identity, deleting: bytes === null, confirmed: false }
        await this.persist()
        await validate()
      }
    })
    if (bytes === null) await this.finishDeletion(expected.batchId, name)
    return this.fileSetVersion()
  }
}
