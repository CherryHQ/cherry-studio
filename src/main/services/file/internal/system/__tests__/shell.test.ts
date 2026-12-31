import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fileErrorCodes } from '@shared/ipc/errors/file'
import type { AbsoluteFilePath } from '@shared/types/file'

const openPathSpy = vi.fn(async () => '')
const showItemInFolderSpy = vi.fn(() => undefined)

vi.mock('electron', () => ({
  shell: {
    openPath: openPathSpy,
    showItemInFolder: showItemInFolderSpy
  }
}))

const { assertSafePathForDefaultOpen } = await import('../openGuard')
const { open, showInFolder } = await import('../shell')

describe('internal/system/shell', () => {
  beforeEach(() => {
    openPathSpy.mockReset()
    openPathSpy.mockResolvedValue('')
    showItemInFolderSpy.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('open delegates to shell.openPath', async () => {
    await open('/some/file.pdf' as AbsoluteFilePath)
    expect(openPathSpy).toHaveBeenCalledWith('/some/file.pdf')
  })

  it('open throws when shell.openPath returns a non-empty error string', async () => {
    openPathSpy.mockResolvedValueOnce('No application is associated with this file.')
    await expect(open('/x' as AbsoluteFilePath)).rejects.toThrow(/No application/)
  })

  it.each([
    ['trailing space', '/tmp/report.exe '],
    ['trailing dot', '/tmp/payload.exe.']
  ])('path default-open guard normalizes fallback extension with %s', (_label, physicalPath) => {
    try {
      assertSafePathForDefaultOpen(physicalPath as AbsoluteFilePath)
      throw new Error('expected unsafe default-open to be blocked')
    } catch (error) {
      expect(error).toMatchObject({ code: fileErrorCodes.OPEN_BLOCKED_UNSAFE_TYPE })
    }
  })

  it('path default-open guard blocks dangerous fallback extension', () => {
    try {
      assertSafePathForDefaultOpen('/tmp/payload.cmd' as AbsoluteFilePath)
      throw new Error('expected unsafe default-open to be blocked')
    } catch (error) {
      expect(error).toMatchObject({ code: fileErrorCodes.OPEN_BLOCKED_UNSAFE_TYPE })
    }
  })

  it.each(['/tmp/report.md', '/tmp/payload'])('path default-open guard allows safe path %s', (physicalPath) => {
    expect(() => assertSafePathForDefaultOpen(physicalPath as AbsoluteFilePath)).not.toThrow()
  })

  it('showInFolder delegates to shell.showItemInFolder', async () => {
    await showInFolder('/some/file.pdf' as AbsoluteFilePath)
    expect(showItemInFolderSpy).toHaveBeenCalledWith('/some/file.pdf')
  })

  it('showInFolder normalizes mixed separators on win32', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    await showInFolder('C:\\qa\\ws31188/references/control-doc.md' as AbsoluteFilePath)
    expect(showItemInFolderSpy).toHaveBeenCalledExactlyOnceWith('C:\\qa\\ws31188\\references\\control-doc.md')
  })

  it('showInFolder preserves POSIX paths unchanged on non-Windows platforms', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    await showInFolder('/some/dir/file.pdf' as AbsoluteFilePath)
    expect(showItemInFolderSpy).toHaveBeenCalledExactlyOnceWith('/some/dir/file.pdf')
  })
})
