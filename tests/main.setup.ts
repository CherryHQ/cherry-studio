import { vi } from 'vitest'

// Electron Vite turns `?nodeWorker` imports into Worker factories in production.
// Vitest otherwise evaluates the worker entry as a regular Node module, where
// `parentPort` is unavailable. Tests that invoke the factory must mock it locally.
vi.mock('@main/services/readableContent/readableContentWorker?nodeWorker', () => ({
  default: vi.fn(() => {
    throw new Error('Readable content worker factory must be mocked by tests that invoke it')
  })
}))

vi.mock('@main/ai/messages/attachmentWorker?nodeWorker', () => ({
  default: vi.fn(() => {
    throw new Error('Attachment worker factory must be mocked by tests that invoke it')
  })
}))

vi.mock('@main/data/db/databaseUpgradeWorker?nodeWorker', async () => {
  const { Worker } = await import('node:worker_threads')
  const { resolve } = await import('node:path')
  return {
    default: (options: ConstructorParameters<typeof Worker>[1]) =>
      new Worker("require('tsx/cjs'); require('./src/main/data/db/databaseUpgradeWorker.ts')", {
        ...options,
        eval: true,
        env: { ...process.env, TSX_TSCONFIG_PATH: resolve('tsconfig.node.json') }
      })
  }
})

vi.mock('@main/services/file/watcherWorker?nodeWorker', async () => {
  const { Worker } = await import('node:worker_threads')
  return {
    default: (options: ConstructorParameters<typeof Worker>[1]) =>
      new Worker("require('tsx/cjs'); require('./src/main/services/file/watcherWorker.ts')", { ...options, eval: true })
  }
})

// Mock LoggerService globally for main process tests
vi.mock('@logger', async () => {
  const { MockMainLoggerService, mockMainLoggerService } = await import('./__mocks__/MainLoggerService')
  return {
    LoggerService: MockMainLoggerService,
    loggerService: mockMainLoggerService
  }
})

// Mock service modules globally for main tests.
// These mocks export both the class and instance names for backward compat.
vi.mock('@main/data/PreferenceService', async () => {
  const { MockMainPreferenceServiceExport } = await import('./__mocks__/main/PreferenceService')
  return {
    ...MockMainPreferenceServiceExport,
    PreferenceService: (
      await vi.importActual<typeof import('@main/data/PreferenceService')>('@main/data/PreferenceService')
    ).PreferenceService
  }
})

vi.mock('@main/data/DataApiService', async () => {
  const { MockMainDataApiServiceExport } = await import('./__mocks__/main/DataApiService')
  return {
    ...MockMainDataApiServiceExport,
    DataApiService: vi.fn() // Class export for serviceRegistry
  }
})

vi.mock('@main/data/CacheService', async () => {
  const { MockMainCacheServiceExport } = await import('./__mocks__/main/CacheService')
  return {
    ...MockMainCacheServiceExport,
    CacheService: vi.fn() // Class export for serviceRegistry
  }
})

vi.mock('@main/data/db/DbService', async () => {
  const { MockMainDbServiceExport } = await import('./__mocks__/main/DbService')
  return {
    ...MockMainDbServiceExport,
    DbService: vi.fn() // Class export for serviceRegistry
  }
})

// Mock application globally - provides type-safe service access via application.get()
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('./__mocks__/main/application')
  return mockApplicationFactory()
})

// Mock electron modules that are commonly used in main process
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  const partitionSessions = new Map<string, object>()
  const mock = {
    app: {
      commandLine: {
        hasSwitch: vi.fn(() => false),
        getSwitchValue: vi.fn(() => '')
      },
      getPath: vi.fn((key: string) => {
        switch (key) {
          case 'userData':
            return '/mock/userData'
          case 'temp':
            return '/mock/temp'
          case 'logs':
            return '/mock/logs'
          default:
            return '/mock/unknown'
        }
      }),
      getAppPath: vi.fn(() => '/mock/app'),
      getVersion: vi.fn(() => '1.0.0'),
      whenReady: vi.fn().mockResolvedValue(undefined),
      runningUnderARM64Translation: false,
      getLocale: vi.fn(() => 'en-US'),
      getLocaleCountryCode: vi.fn(() => 'US'),
      getPreferredSystemLanguages: vi.fn(() => ['en-US']),
      // Explicit false (matching the previous `undefined` semantics) so the
      // dev-only logs diversion in core/paths/constants.ts stays exercised.
      isPackaged: false,
      setAppLogsPath: vi.fn(),
      // The real `app` is an EventEmitter, and code that hardens every web contents
      // subscribes to `web-contents-created` through it.
      on: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn()
    },
    ipcMain: {
      handle: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      removeHandler: vi.fn(),
      removeListener: vi.fn(),
      removeAllListeners: vi.fn()
    },
    powerMonitor: {
      on: vi.fn(),
      removeListener: vi.fn()
    },
    autoUpdater: Object.assign(new EventEmitter(), {
      checkForUpdates: vi.fn(),
      quitAndInstall: vi.fn(),
      setFeedURL: vi.fn()
    }),
    BrowserWindow: vi.fn(),
    dialog: {
      showErrorBox: vi.fn(),
      showMessageBox: vi.fn(),
      showOpenDialog: vi.fn(),
      showSaveDialog: vi.fn()
    },
    shell: {
      openExternal: vi.fn(),
      openPath: vi.fn(),
      showItemInFolder: vi.fn(),
      trashItem: vi.fn()
    },
    session: {
      defaultSession: {
        clearCache: vi.fn(),
        clearStorageData: vi.fn(),
        webRequest: {
          onBeforeSendHeaders: vi.fn()
        }
      },
      // Memoised per partition, because the real one is too: callers key WeakMaps and
      // WeakSets on the session object, and a fresh stub each call makes every such
      // lookup miss while every individual assertion still passes.
      fromPartition: vi.fn((partition: string) => {
        const cached = partitionSessions.get(partition)
        if (cached) return cached
        const created = Object.assign(new EventEmitter(), {
          fetch: vi.fn(),
          clearCache: vi.fn(),
          clearData: vi.fn(),
          clearStorageData: vi.fn(),
          clearCodeCaches: vi.fn(),
          setProxy: vi.fn(async () => {}),
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          setDisplayMediaRequestHandler: vi.fn(),
          setDevicePermissionHandler: vi.fn(),
          protocol: { handle: vi.fn(), unhandle: vi.fn() },
          webRequest: {
            onBeforeRequest: vi.fn(),
            onBeforeSendHeaders: vi.fn(),
            onHeadersReceived: vi.fn()
          }
        })
        partitionSessions.set(partition, created)
        return created
      })
    },
    webContents: {
      getAllWebContents: vi.fn(() => []),
      fromId: vi.fn(() => undefined)
    },
    systemPreferences: {
      getMediaAccessStatus: vi.fn(),
      askForMediaAccess: vi.fn()
    },
    nativeTheme: {
      themeSource: 'system',
      shouldUseDarkColors: false,
      on: vi.fn(),
      removeListener: vi.fn()
    },
    screen: {
      getPrimaryDisplay: vi.fn(),
      getAllDisplays: vi.fn()
    },
    Notification: vi.fn(),
    safeStorage: {
      isAsyncEncryptionAvailable: vi.fn().mockResolvedValue(false),
      isEncryptionAvailable: vi.fn(() => false),
      getSelectedStorageBackend: vi.fn(() => 'basic_text'),
      encryptStringAsync: vi.fn().mockRejectedValue(new Error('Test key store is unavailable')),
      decryptStringAsync: vi.fn().mockRejectedValue(new Error('Test key store is unavailable'))
    },
    net: {
      fetch: vi.fn(),
      isOnline: vi.fn(() => true),
      request: vi.fn()
    }
  }

  return { __esModule: true, ...mock, default: mock }
})

// Mock Winston for LoggerService dependencies
vi.mock('winston', () => ({
  createLogger: vi.fn(() => ({
    log: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    level: 'info',
    on: vi.fn(),
    end: vi.fn()
  })),
  format: {
    combine: vi.fn(),
    splat: vi.fn(),
    timestamp: vi.fn(),
    errors: vi.fn(),
    json: vi.fn()
  },
  transports: {
    Console: vi.fn(),
    File: vi.fn()
  }
}))

// Mock winston-daily-rotate-file
vi.mock('winston-daily-rotate-file', () => {
  return vi.fn().mockImplementation(function DailyRotateFileMock() {
    return {
      on: vi.fn(),
      log: vi.fn()
    }
  })
})

// Mock Node.js modules
//
// The fs/os/path modules are passed through to their real implementations
// (`...await vi.importActual(...)`) so that third-party libraries such as
// `drizzle-orm/better-sqlite3/migrator` can read files from disk. Historically these
// modules were replaced wholesale with vi.fn() stubs, which caused any code
// reading migration files, tmp directories, or real paths to silently break.
//
// Individual tests that require controlled fs/os/path behaviour should spy
// on the specific method(s) they need (`vi.spyOn(fs, 'existsSync')`) or
// declare a local `vi.mock(..., factory)` inside the test file.
//
// `os.homedir()` is still stubbed to `/mock/home` because many existing
// tests assume this deterministic value when building expected paths.
vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os')
  const { resolve } = await vi.importActual<typeof import('node:path')>('node:path')
  return {
    ...actual,
    homedir: vi.fn(() => resolve('/mock/home')),
    default: {
      ...actual,
      homedir: () => resolve('/mock/home')
    }
  }
})

vi.mock('node:path', async () => {
  const actual = await vi.importActual<typeof import('node:path')>('node:path')
  return {
    ...actual,
    default: actual
  }
})

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  return {
    ...actual,
    default: actual
  }
})
