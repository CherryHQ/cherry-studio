import { afterEach, describe, expect, it, vi } from 'vitest'

import ObsidianVaultService from '@main/services/ObsidianVaultService'

const { exportToWordMock } = vi.hoisted(() => ({ exportToWordMock: vi.fn() }))

vi.mock('@main/services/ExportService', () => ({
  ExportService: vi.fn(function ExportServiceMock() {
    return { exportToWord: exportToWordMock }
  })
}))

import { exportHandlers } from '../export'

const ctx = { senderId: 'w1' }

afterEach(() => vi.restoreAllMocks())

describe('exportHandlers', () => {
  it('to_word delegates the markdown + filename to ExportService', async () => {
    await exportHandlers['export.word.from_markdown']({ markdown: '# hi', fileName: 'doc' }, ctx)
    expect(exportToWordMock).toHaveBeenCalledWith('# hi', 'doc', 'w1')
  })

  it('uses the registered vault ID to scan the selected folder when names match', async () => {
    vi.spyOn(ObsidianVaultService.prototype, 'getVaults').mockReturnValue([
      { id: 'personal', name: 'Notes', path: '/Personal/Notes' },
      { id: 'work', name: 'Notes', path: '/Work/Notes' }
    ])
    const scan = vi.spyOn(ObsidianVaultService.prototype, 'getVaultStructure').mockResolvedValue([])
    await exportHandlers['export.obsidian.get_files']({ vaultId: 'work' }, ctx)
    expect(scan).toHaveBeenCalledWith('/Work/Notes')
  })
})
