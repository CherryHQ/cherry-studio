import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, expect, it, vi } from 'vitest'

vi.unmock('@logger')
vi.unmock('winston')
vi.unmock('winston-daily-rotate-file')

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it.each(['win32', 'linux', 'darwin', 'portable', 'blocked'] as const)(
  'writes through preboot logger contexts to the active %s profile log paths',
  async (platform) => {
    vi.resetModules()
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-profile-logs-'))
    vi.spyOn(os, 'homedir').mockReturnValue(root)
    const profile = path.join(root, 'data')
    const original = path.join(root, 'original', 'logs')
    const paths: Record<string, string> = {
      exe: path.join(root, 'app'),
      logs: original,
      userData: path.dirname(original)
    }
    const portable = platform === 'portable'
    vi.stubEnv('PORTABLE_EXECUTABLE_DIR', portable ? root : undefined)
    vi.stubEnv('APPIMAGE', undefined)
    vi.stubGlobal(
      'process',
      Object.defineProperties(Object.create(process), {
        platform: { value: portable || platform === 'blocked' ? 'win32' : platform },
        resourcesPath: { value: root }
      })
    )
    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getAppPath: () => root,
        getPath: (key: string) => paths[key] ?? root,
        setPath: (key: string, value: string) => {
          paths[key] = value
        },
        setAppLogsPath: (value: string) => {
          fs.mkdirSync(value, { recursive: true })
          paths.logs = value
        }
      },
      ipcMain: { handle: vi.fn() }
    }))

    const { BOOT_CONFIG_PATH } = await import('@main/core/paths/constants')
    expect(path.dirname(BOOT_CONFIG_PATH)).toBe(path.join(root, '.cherrystudio'))
    fs.mkdirSync(profile)
    if (platform === 'blocked') fs.writeFileSync(path.join(profile, 'logs'), 'keep me')
    fs.mkdirSync(path.dirname(BOOT_CONFIG_PATH))
    fs.writeFileSync(
      BOOT_CONFIG_PATH,
      JSON.stringify({ 'app.user_data_path': portable ? {} : { [paths.exe]: profile } })
    )
    const { loggerService } = await import('@logger')
    const early = loggerService.withContext('BeforeResolution')
    const { resolveUserDataLocation } = await import('../userDataLocation')
    const { buildPathRegistry } = await import('@main/core/paths/pathRegistry')
    try {
      early.info('before profile selection')
      resolveUserDataLocation()
      early.info('after profile selection')
      early.warn('warning after selection')
      const registry = buildPathRegistry()
      const expected = platform === 'darwin' || platform === 'blocked' ? original : path.join(profile, 'logs')
      expect(registry['app.userdata']).toBe(profile)
      expect(paths.logs).toBe(expected)
      expect(registry['app.logs']).toBe(expected)
      expect(registry['feature.mini_app.logs']).toBe(path.join(expected, 'mini-apps'))
      expect(early.getLogsDir()).toBe(expected)

      const read = (dir: string, prefix: string) =>
        fs
          .readdirSync(dir)
          .filter((name) => name.startsWith(prefix) && name.endsWith('.log'))
          .map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))
          .join('')
      await vi.waitFor(() => {
        expect(read(original, 'app.')).toContain('before profile selection')
        expect(read(expected, 'app.')).toContain('after profile selection')
        expect(read(expected, 'app-error.')).toContain('warning after selection')
      })
      if (expected !== original) expect(read(original, 'app.')).not.toContain('after profile selection')
    } finally {
      loggerService.getBaseLogger().close()
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    }
  }
)
