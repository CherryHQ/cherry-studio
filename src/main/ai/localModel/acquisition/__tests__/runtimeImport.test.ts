import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let installDir: string

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  result.application.getPath.mockImplementation((_key: string, filename = '') =>
    path.join(installDir, 'runtime', filename)
  )
  return result
})

const { importArchiveFiles, isArtifactInstalled } = await import('../runtimeStorage')
const { getSharedArtifact, getRuntimeRelease } = await import('../runtimeArtifacts')

const artifact = getSharedArtifact('onnxruntime-node')

function baseArchive() {
  const release = getRuntimeRelease(artifact)
  if (!release) throw new Error('onnxruntime-node has no archive for this platform')
  return release.base
}

/** A header the architecture probe accepts on this machine; the import only inspects the entry file. */
function nativeEntryHeader(): Buffer {
  const arm64 = process.arch === 'arm64'
  if (process.platform === 'win32') {
    const header = Buffer.alloc(512)
    header.write('MZ', 0, 'latin1')
    header.writeUInt32LE(0x80, 0x3c)
    header.write('PE\0\0', 0x80, 'latin1')
    header.writeUInt16LE(arm64 ? 0xaa64 : 0x8664, 0x84)
    return header
  }
  if (process.platform === 'darwin') {
    const header = Buffer.alloc(32)
    header.writeUInt32LE(0xfeedfacf, 0)
    header.writeUInt32LE(arm64 ? 0x0100000c : 0x01000007, 4)
    return header
  }
  const header = Buffer.alloc(64)
  header.write('\x7fELF', 0, 'latin1')
  header[4] = 2
  header[5] = 1
  header.writeUInt16LE(arm64 ? 0xb7 : 0x3e, 18)
  return header
}

function writeArtifactFolder(dir: string, entry: Buffer): void {
  const archive = baseArchive()
  mkdirSync(dir, { recursive: true })
  for (const file of archive.supportFiles) writeFileSync(path.join(dir, file), file)
  writeFileSync(path.join(dir, archive.entryFile), entry)
}

beforeEach(() => {
  installDir = mkdtempSync(path.join(tmpdir(), 'runtime-import-test-'))
})

afterEach(() => {
  rmSync(installDir, { recursive: true, force: true })
})

describe('offline runtime import', () => {
  it('copies an archive from the folder that holds its platform subdirectory', async () => {
    const archive = baseArchive()
    const sourceDir = path.join(installDir, 'source', archive.installSubdir)
    writeArtifactFolder(sourceDir, nativeEntryHeader())
    expect(isArtifactInstalled(artifact)).toBe(false)

    await importArchiveFiles(artifact, path.join(installDir, 'source'), archive)

    expect(isArtifactInstalled(artifact)).toBe(true)
  })

  it('accepts the artifact folder itself, not only its parent', async () => {
    const archive = baseArchive()
    const sourceDir = path.join(installDir, 'artifact-folder')
    writeArtifactFolder(sourceDir, nativeEntryHeader())

    await importArchiveFiles(artifact, sourceDir, archive)

    expect(isArtifactInstalled(artifact)).toBe(true)
  })

  it('names the missing files when the folder does not hold them', async () => {
    const archive = baseArchive()
    const sourceDir = path.join(installDir, 'empty')
    mkdirSync(sourceDir, { recursive: true })

    await expect(importArchiveFiles(artifact, sourceDir, archive)).rejects.toThrow(/missing/)
    expect(isArtifactInstalled(artifact)).toBe(false)
  })

  it('names only the files that are really absent from a half-populated platform folder', async () => {
    const archive = baseArchive()
    const parent = path.join(installDir, 'half')
    const platformDir = path.join(parent, archive.installSubdir)
    mkdirSync(platformDir, { recursive: true })
    writeFileSync(path.join(platformDir, archive.entryFile), nativeEntryHeader())

    const error = (await importArchiveFiles(artifact, parent, archive).catch((thrown: Error) => thrown)) as Error
    // The entry file sits in the platform subdirectory, so only the support file is missing.
    expect(error.message).toContain(archive.supportFiles[0])
    expect(error.message).not.toContain(archive.entryFile)
  })

  it('refuses a folder whose entry file is not a native binary for this machine', async () => {
    const archive = baseArchive()
    const sourceDir = path.join(installDir, 'text-entry')
    writeArtifactFolder(sourceDir, Buffer.from(`${archive.entryFile} placeholder`))

    await expect(importArchiveFiles(artifact, sourceDir, archive)).rejects.toThrow(/not a native/)
    expect(isArtifactInstalled(artifact)).toBe(false)
  })
})
