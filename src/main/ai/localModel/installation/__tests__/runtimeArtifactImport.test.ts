import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as RuntimeStorageModule from '../../acquisition/runtimeStorage'
import type * as TarballArtifactModule from '../../acquisition/tarballArtifact'

let installDir: string

const { importArchiveFiles, platformFilesInstalled, installRuntimeArchive } = vi.hoisted(() => ({
  importArchiveFiles: vi.fn(async () => {}),
  platformFilesInstalled: vi.fn(() => false),
  installRuntimeArchive: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  result.application.getPath.mockImplementation((_key: string, filename = '') =>
    path.join(installDir, 'runtime', filename)
  )
  return result
})

vi.mock('../../acquisition/tarballArtifact', async (importOriginal) => ({
  ...(await importOriginal<typeof TarballArtifactModule>()),
  installRuntimeArchive
}))

vi.mock('../../acquisition/runtimeStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof RuntimeStorageModule>()),
  importArchiveFiles,
  platformFilesInstalled
}))

const { runtimeArtifactManager } = await import('../RuntimeArtifactManager')
const { getSharedArtifact, getRuntimeRelease } = await import('../../acquisition/runtimeArtifacts')

function baseArchive() {
  const artifact = getSharedArtifact('onnxruntime-node')
  const release = getRuntimeRelease(artifact)
  if (!release) throw new Error('onnxruntime-node has no archive for this platform')
  return { artifact, archive: release.base }
}

beforeEach(() => {
  vi.clearAllMocks()
  platformFilesInstalled.mockReturnValue(false)
  importArchiveFiles.mockReset().mockResolvedValue(undefined)
  installRuntimeArchive.mockReset().mockResolvedValue(undefined)
  installDir = mkdtempSync(path.join(tmpdir(), 'runtime-import-manager-test-'))
})

afterEach(() => {
  rmSync(installDir, { recursive: true, force: true })
})

describe('offline import through the artifact manager', () => {
  it('imports the archives the runtime still needs', async () => {
    const { artifact, archive } = baseArchive()

    await runtimeArtifactManager.import('onnxruntime-node', '/offline/runtime')

    expect(importArchiveFiles).toHaveBeenCalledTimes(1)
    expect(importArchiveFiles).toHaveBeenCalledWith(artifact, '/offline/runtime', archive)
    expect(installRuntimeArchive).not.toHaveBeenCalled()
  })

  it('skips every archive whose receipt already shows it installed', async () => {
    platformFilesInstalled.mockReturnValue(true)

    await runtimeArtifactManager.import('onnxruntime-node', '/offline/runtime')

    expect(importArchiveFiles).not.toHaveBeenCalled()
  })
})
