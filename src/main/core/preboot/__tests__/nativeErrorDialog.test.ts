import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

const { getLocale, isReady, openExternal, showMessageBox, whenReady, writeText } = vi.hoisted(() => ({
  getLocale: vi.fn(() => 'en-US'),
  isReady: vi.fn(() => true),
  openExternal: vi.fn(),
  showMessageBox: vi.fn(),
  whenReady: vi.fn(() => Promise.resolve()),
  writeText: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getLocale, isReady, whenReady },
  clipboard: { writeText },
  dialog: { showMessageBox },
  shell: { openExternal }
}))

import { setDownloadPageResolver, showSupportedMessageBox } from '../nativeErrorDialog'

const box = {
  type: 'error' as const,
  title: 'Database Unavailable',
  message: 'Cherry Studio could not access its local database.',
  detail: 'Retry after checking the disk.',
  buttons: ['Retry', 'Quit'],
  defaultId: 0,
  cancelId: 1
}

describe('showSupportedMessageBox', () => {
  beforeEach(() => {
    showMessageBox.mockReset()
    writeText.mockReset()
    openExternal.mockReset().mockResolvedValue(undefined)
    isReady.mockReset().mockReturnValue(true)
    whenReady.mockReset().mockResolvedValue(undefined)
    getLocale.mockReset().mockReturnValue('en-US')
    setDownloadPageResolver(undefined)
    vi.mocked(application.get).mockClear()
  })

  it('copies the technical detail, opens feedback, then returns the original retry index', async () => {
    showMessageBox.mockResolvedValueOnce({ response: 2 }).mockResolvedValueOnce({ response: 0 })

    const response = await showSupportedMessageBox({
      box,
      technicalDetail: 'SQLITE_READONLY at /Users/private/cherrystudio.sqlite'
    })

    expect(response).toBe(0)
    expect(writeText).toHaveBeenCalledWith('SQLITE_READONLY at /Users/private/cherrystudio.sqlite')
    expect(openExternal).toHaveBeenCalledWith(expect.stringMatching(/^mailto:/))
    expect(writeText.mock.invocationCallOrder[0]).toBeLessThan(openExternal.mock.invocationCallOrder[0])
    expect(JSON.stringify(showMessageBox.mock.calls[0][0])).not.toContain('/Users/private')
    expect(showMessageBox.mock.calls[0][0].buttons).toEqual([
      'Retry',
      'Quit',
      'Copy error and send feedback…',
      'Open download page'
    ])
  })

  it('still opens feedback when the copy fails, and reports the failure on the same dialog', async () => {
    writeText.mockImplementationOnce(() => {
      throw new Error('clipboard unavailable')
    })
    showMessageBox.mockResolvedValueOnce({ response: 2 }).mockResolvedValueOnce({ response: 1 })

    const response = await showSupportedMessageBox({
      box,
      technicalDetail: 'SQLITE_READONLY at /Users/private/cherrystudio.sqlite'
    })

    expect(response).toBe(1)
    expect(openExternal).toHaveBeenCalledOnce()
    expect(showMessageBox.mock.calls[1][0].detail).toContain('That action failed.')
    expect(showMessageBox.mock.calls[1][0].detail).not.toContain('clipboard unavailable')
    expect(JSON.stringify(showMessageBox.mock.calls[1][0])).not.toContain('/Users/private')
  })

  it('keeps the copy and returns to the original dialog when feedback cannot be opened', async () => {
    openExternal.mockRejectedValueOnce(new Error('no handler'))
    showMessageBox.mockResolvedValueOnce({ response: 2 }).mockResolvedValueOnce({ response: 1 })

    const response = await showSupportedMessageBox({ box, technicalDetail: 'SQLITE_READONLY' })

    expect(response).toBe(1)
    expect(writeText).toHaveBeenCalledWith('SQLITE_READONLY')
    const detail = showMessageBox.mock.calls[1][0].detail
    expect(detail).toContain('The error was copied')
    expect(detail).toContain('support@cherry-ai.com')
    expect(detail).not.toContain('no handler')
    expect(showMessageBox).toHaveBeenCalledTimes(2)
  })

  it('opens the download page the registered resolver names', async () => {
    showMessageBox.mockResolvedValueOnce({ response: 3 }).mockResolvedValueOnce({ response: 1 })
    setDownloadPageResolver(() => 'https://cherryai.com.cn/download')

    await showSupportedMessageBox({ box })

    expect(openExternal).toHaveBeenCalledWith('https://cherryai.com.cn/download')
  })

  it.each([
    ['no resolver is registered', undefined],
    [
      'the edition cannot be resolved yet',
      () => {
        throw new Error('app root not readable')
      }
    ]
  ])('falls back to the global download page when %s', async (_case, resolve) => {
    showMessageBox.mockResolvedValueOnce({ response: 3 }).mockResolvedValueOnce({ response: 1 })
    setDownloadPageResolver(resolve)

    await expect(showSupportedMessageBox({ box })).resolves.toBe(1)

    expect(openExternal).toHaveBeenCalledWith('https://cherryai.com/download')
    expect(showMessageBox.mock.calls[1][0].detail).not.toContain('That action failed')
  })

  it('uses the supplied app language for support chrome when the OS locale is en-US', async () => {
    getLocale.mockReturnValue('en-US')
    showMessageBox.mockResolvedValue({ response: 0 })

    await showSupportedMessageBox({
      language: 'zh-CN',
      box: {
        type: 'error',
        title: '错误',
        message: 'Cherry Studio 无法在主窗口中显示此错误。',
        buttons: ['关闭']
      }
    })

    expect(getLocale).not.toHaveBeenCalled()
    expect(application.get).not.toHaveBeenCalled()
    expect(showMessageBox.mock.calls[0][0]).toMatchObject({
      title: '错误',
      message: 'Cherry Studio 无法在主窗口中显示此错误。',
      buttons: ['关闭', '复制错误并反馈…', '打开官网下载页']
    })
    expect(showMessageBox.mock.calls[0][0].detail).toBeUndefined()
  })

  it('waits until Electron is ready before showing the dialog', async () => {
    isReady.mockReturnValue(false)
    let markReady: () => void = () => undefined
    whenReady.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          markReady = () => {
            isReady.mockReturnValue(true)
            resolve()
          }
        })
    )
    showMessageBox.mockResolvedValue({ response: 1 })

    const pending = showSupportedMessageBox({ box, technicalDetail: 'SQLITE_READONLY at /Users/private/db' })
    await Promise.resolve()
    expect(showMessageBox).not.toHaveBeenCalled()
    expect(getLocale).not.toHaveBeenCalled()

    markReady()
    await expect(pending).resolves.toBe(1)
    expect(showMessageBox.mock.calls[0][0].detail).toBe(box.detail)
    expect(JSON.stringify(showMessageBox.mock.calls[0][0])).not.toContain('/Users/private')
  })

  it('uses the catalog OK button when the caller does not supply one', async () => {
    showMessageBox.mockResolvedValue({ response: 0 })

    await expect(
      showSupportedMessageBox({ box: { type: 'error', title: 'Restore failed', message: 'Previous data was kept.' } })
    ).resolves.toBe(0)
    expect(showMessageBox.mock.calls[0][0].buttons[0]).toBe('OK')
    expect(showMessageBox.mock.calls[0][0].buttons[0]).not.toBe('dialog.support.ok')
  })

  it('treats Escape as the caller cancel button instead of a support action', async () => {
    // Electron's rule when cancelId is omitted: defaultId 0 with several buttons cancels to index 1.
    showMessageBox
      .mockImplementationOnce(async (options: Electron.MessageBoxOptions) => ({
        response: options.cancelId ?? (options.defaultId === 0 && (options.buttons?.length ?? 0) > 1 ? 1 : 0)
      }))
      .mockResolvedValue({ response: 0 })

    await expect(
      showSupportedMessageBox({
        box: { type: 'error', title: 'Screenshot failed', message: 'Capture failed.', buttons: ['OK'], defaultId: 0 },
        technicalDetail: 'capture error'
      })
    ).resolves.toBe(0)
    expect(writeText).not.toHaveBeenCalled()
    expect(openExternal).not.toHaveBeenCalled()
    expect(showMessageBox).toHaveBeenCalledTimes(1)
  })

  it('keeps the primary button before the support choices on Windows', async () => {
    // Electron on Windows moves common labels to the footer and shows the rest as command links first.
    const windowsOrder = ({ buttons = [], noLink }: Electron.MessageBoxOptions) => {
      if (noLink) return buttons
      const common = buttons.filter((label) =>
        ['ok', 'close', 'cancel', 'yes', 'no', 'retry'].includes(label.toLowerCase())
      )
      return [...buttons.filter((label) => !common.includes(label)), ...common]
    }
    showMessageBox.mockResolvedValue({ response: 0 })

    await showSupportedMessageBox({
      box: { type: 'error', title: 'Restore failed', message: 'Kept.', buttons: ['OK'] }
    })

    expect(windowsOrder(showMessageBox.mock.calls[0][0])).toEqual([
      'OK',
      'Copy error and send feedback…',
      'Open download page'
    ])
  })

  it('returns the original cancel button when the response is outside the dialog', async () => {
    showMessageBox.mockResolvedValue({ response: 99 })

    await expect(showSupportedMessageBox({ box })).resolves.toBe(1)
    expect(showMessageBox).toHaveBeenCalledTimes(1)
  })

  it.each([
    {
      locale: 'en-US',
      ok: 'OK',
      support: 'Copy error and send feedback…',
      releases: 'Open download page'
    },
    {
      locale: 'zh-CN',
      ok: '确定',
      support: '复制错误并反馈…',
      releases: '打开官网下载页'
    }
  ])(
    'reads $locale only after Electron is ready and shows that catalog without PreferenceService',
    async ({ locale, ok, support, releases }) => {
      isReady.mockReturnValue(false)
      getLocale.mockImplementation(() => {
        expect(isReady()).toBe(true)
        return locale
      })
      let markReady: () => void = () => undefined
      whenReady.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            markReady = () => {
              isReady.mockReturnValue(true)
              resolve()
            }
          })
      )
      showMessageBox.mockResolvedValue({ response: 0 })

      const pending = showSupportedMessageBox({
        box: { type: 'error', title: 'Database Unavailable', message: 'The caller supplied this sentence.' }
      })
      await Promise.resolve()
      expect(getLocale).not.toHaveBeenCalled()
      expect(showMessageBox).not.toHaveBeenCalled()
      expect(application.get).not.toHaveBeenCalled()

      markReady()
      await expect(pending).resolves.toBe(0)

      expect(getLocale).toHaveBeenCalledTimes(1)
      expect(application.get).not.toHaveBeenCalled()
      expect(showMessageBox).toHaveBeenCalledTimes(1)
      expect(showMessageBox.mock.calls[0][0]).toMatchObject({
        title: 'Database Unavailable',
        message: 'The caller supplied this sentence.',
        buttons: [ok, support, releases]
      })
      expect(JSON.stringify(showMessageBox.mock.calls[0][0])).not.toContain('[to be translated]')
      expect(showMessageBox.mock.calls[0][0].buttons[0]).not.toBe('dialog.support.ok')
    }
  )
})
