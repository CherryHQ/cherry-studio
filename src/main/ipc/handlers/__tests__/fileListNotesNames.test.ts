import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { WindowId } from '@shared/ipc/types'
import type { AbsoluteFilePath } from '@shared/types/file'

vi.mock('@application', () => ({ application: { get: vi.fn() } }))
vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn() }) }
}))
vi.mock('@main/core/logger/logFailure', () => ({ logFailure: vi.fn() }))
vi.mock('@main/i18n', () => ({ t: (key: string) => key }))
vi.mock('@main/services/file', () => ({
  assertOutsideManagedStorageMutation: vi.fn(),
  classifyFileFailure: vi.fn(),
  copyFileToClipboard: vi.fn(),
  getClipboardCopyStatus: vi.fn(),
  dispatchHandle: vi.fn(),
  getMetadataByPath: vi.fn(),
  isInsideManagedStorage: vi.fn(),
  readByPath: vi.fn(),
  readChunkByPath: vi.fn(),
  safeOpen: vi.fn(),
  showInFolder: vi.fn(),
  writeIfUnchangedByPath: vi.fn()
}))
vi.mock('@main/services/notesDirectory', () => ({ validateNotesDirectory: vi.fn() }))

import { fileHandlers } from '../file'

const ctx = { senderId: 'win-1' as WindowId }

describe('file.list_notes_names', () => {
  let dir: string

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'notes-names-'))
  })

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('returns every regular filename from exact filesystem enumeration', async () => {
    await fs.writeFile(path.join(dir, 'Review.md'), 'a')
    await fs.writeFile(path.join(dir, 'Review1.md'), 'b')
    await fs.mkdir(path.join(dir, 'Subfolder'))

    const names = await fileHandlers['file.list_notes_names'](dir as AbsoluteFilePath, ctx)
    expect(names.sort()).toEqual(['Review.md', 'Review1.md'])
  })
})
