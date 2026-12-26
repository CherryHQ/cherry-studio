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

it.for([
  'win32',
  'linux',
  'darwin',
  'portable',
  'blocked',
  'pipe',
  'date-token',
  'readonly',
  'linked-log',
  'future-linked-log',
  'future-linked-shard',
  'audit-regex'
] as const)('writes through preboot logger contexts to the active %s profile log paths', async (platform, { skip }) => {
  if (process.platform === 'win32' && (platform === 'pipe' || platform.includes('linked'))) skip()
  if (platform === 'readonly' && process.getuid?.() === 0) skip()
  vi.resetModules()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-profile-logs-'))
  vi.spyOn(os, 'homedir').mockReturnValue(root)
  const profile = path.join(
    root,
    platform === 'pipe'
      ? 'Cherry|Work'
      : platform === 'date-token'
        ? 'Cherry-%DATE%'
        : platform === 'audit-regex'
          ? 'Cherry['
          : 'data'
  )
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
      platform: {
        value:
          portable || platform === 'blocked'
            ? 'win32'
            : [
                  'pipe',
                  'date-token',
                  'readonly',
                  'linked-log',
                  'future-linked-log',
                  'future-linked-shard',
                  'audit-regex'
                ].includes(platform)
              ? 'linux'
              : platform
      },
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
  fs.writeFileSync(BOOT_CONFIG_PATH, JSON.stringify({ 'app.user_data_path': portable ? {} : { [paths.exe]: profile } }))
  let readonlyFile: string | undefined
  if (platform === 'readonly' || platform.includes('linked')) {
    const now = new Date()
    if (platform.startsWith('future-')) now.setDate(now.getDate() + 1)
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    fs.mkdirSync(path.join(profile, 'logs'))
    const errorLog = path.join(
      profile,
      'logs',
      `app-error.${today}${platform === 'future-linked-shard' ? '.1' : ''}.log`
    )
    readonlyFile = platform.includes('linked') ? path.join(root, 'other.log') : errorLog
    fs.writeFileSync(readonlyFile, 'preserve this log')
    if (platform.includes('linked')) fs.symlinkSync(readonlyFile, errorLog)
    else fs.chmodSync(readonlyFile, 0o444)
  }
  if (platform === 'audit-regex') {
    const { default: DailyRotateFile } = await import('winston-daily-rotate-file')
    const { MAX_LOG_RETENTION_DAYS } = await import('@shared/types/logger')
    const seed = new DailyRotateFile({
      level: 'warn',
      filename: path.join(profile, 'logs', 'app-error.%DATE%'),
      extension: '.log',
      datePattern: 'YYYY-MM-DD',
      maxSize: '10m',
      maxFiles: `${MAX_LOG_RETENTION_DAYS}d`
    })
    await new Promise<void>((resolve) => {
      seed.once('finish', resolve)
      seed.close?.()
    })
  }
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
    const expected = [
      'darwin',
      'blocked',
      'pipe',
      'date-token',
      'readonly',
      'linked-log',
      'future-linked-log',
      'future-linked-shard',
      'audit-regex'
    ].includes(platform)
      ? original
      : path.join(profile, 'logs')
    expect(registry['app.userdata']).toBe(profile)
    expect(paths.logs).toBe(expected)
    expect(registry['app.logs']).toBe(expected)
    expect(registry['feature.mini_app.logs']).toBe(path.join(expected, 'mini-apps'))
    expect(early.getLogsDir()).toBe(expected)
    if (readonlyFile) expect(fs.readFileSync(readonlyFile, 'utf8')).toBe('preserve this log')
    if (platform === 'date-token')
      expect(fs.readdirSync(root).filter((name) => name.startsWith('Cherry-'))).toEqual(['Cherry-%DATE%'])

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
    if (readonlyFile) fs.chmodSync(readonlyFile, 0o644)
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})
