import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { BrowserWindow } from 'electron'
import { vi } from 'vitest'

import type { CliConfigTarget } from '@shared/cliConfig'
import type { NotificationRecord, TaskResultNotificationInput } from '@shared/data/types/notification'
import type { NotificationSource } from '@shared/types/notification'

import { mockAttachmentPresenceService } from './AttachmentPresenceService'
import { MockMainCacheServiceExport } from './CacheService'
import { MockMainDataApiServiceExport } from './DataApiService'
import { MockMainDbServiceExport } from './DbService'
import { mockFileIntakeService } from './FileIntakeService'
import { MockMainFileManagerExport } from './FileManager'
import { MockMainPreferenceServiceExport } from './PreferenceService'

/**
 * Unified mock application factory for main process testing.
 *
 * Usage in vi.mock():
 *   vi.mock('@application', async () => {
 *     const { mockApplicationFactory } = await import('@test-mocks/main/application')
 *     return mockApplicationFactory()
 *   })
 *
 * With service overrides:
 *   vi.mock('@application', async () => {
 *     const { mockApplicationFactory } = await import('@test-mocks/main/application')
 *     return mockApplicationFactory({
 *       DbService: { getDb: () => customMockDb }
 *     })
 *   })
 */

/** Minimal MainWindowService mock for tests that access application.get('MainWindowService') */
const mockMainWindowService = {
  getMainWindow: vi.fn(() => null),
  openWebsite: vi.fn(async () => undefined),
  openBrowserTab: vi.fn(),
  showMainWindow: vi.fn(),
  toggleMainWindow: vi.fn(),
  quoteToMainWindow: vi.fn()
}

/**
 * Minimal WindowManager mock — consumers that used to read
 * `application.get('MainWindowService').getMainWindow()?.webContents.send(...)`
 * now go through `WindowManager.broadcastToType(WindowType.Main, ...)`.
 * Tests can assert on these spies directly.
 */
const mockWindowManager = {
  broadcast: vi.fn(),
  broadcastToType: vi.fn(),
  getWindow: vi.fn(() => undefined),
  getWindowsByType: vi.fn(() => []),
  getAllWindows: vi.fn(() => []),
  getWindowInfo: vi.fn(() => undefined),
  getWindowId: vi.fn(() => undefined),
  getWindowIdByWebContents: vi.fn(() => undefined),
  open: vi.fn(() => 'mock-window-id'),
  close: vi.fn(() => true),
  suspendPool: vi.fn(() => 0),
  resumePool: vi.fn(),
  show: vi.fn(() => true),
  hide: vi.fn(() => true),
  focus: vi.fn(() => true),
  onWindowCreated: vi.fn(() => ({ dispose: vi.fn() })),
  onWindowDestroyed: vi.fn(() => ({ dispose: vi.fn() })),
  onWindowRendererReset: vi.fn(() => ({ dispose: vi.fn() })),
  onWindowCreatedByType: vi.fn(() => ({ dispose: vi.fn() })),
  onWindowDestroyedByType: vi.fn(() => ({ dispose: vi.fn() })),
  onWindowReleasedToPool: vi.fn(() => ({ dispose: vi.fn() })),
  onWindowReleasedToPoolByType: vi.fn(() => ({ dispose: vi.fn() }))
}

/**
 * Minimal IpcApiService mock — services push main→renderer events via
 * `application.get('IpcApiService').send(windowId, event, payload)` (directed),
 * `.broadcast(event, payload)` (all windows), or
 * `.broadcastToType(windowType, event, payload)` (one window type). Tests can assert on these spies.
 */
const mockIpcApiService = {
  send: vi.fn(),
  broadcast: vi.fn(),
  broadcastToType: vi.fn()
}

/** Minimal JobManager mock for handler registration and startup enqueues. */
export const mockJobManager = {
  registerHandler: vi.fn(),
  enqueue: vi.fn(() => ({ id: 'mock-job-id', snapshot: {}, finished: Promise.resolve({}) })),
  enqueueTx: vi.fn((_tx: unknown, _type: string, _input: unknown) => ({
    id: 'mock-job-id',
    snapshot: {},
    finished: Promise.resolve({})
  })),
  cancel: vi.fn(async (_jobId: string, _reason?: string) => ({ outcome: 'cancelled' as const })),
  suspendQueue: vi.fn(() => ({ dispose: vi.fn() })),
  waitForLocalExecution: vi.fn(async () => true)
}

export const mockNotificationService = {
  publishTaskResult: vi.fn(async (_input: TaskResultNotificationInput) => true),
  publish: vi.fn(
    async (_input: Partial<NotificationRecord>, _options?: { source?: NotificationSource; completion?: boolean }) =>
      true
  )
}

const serviceOverrides = new Map<string, unknown>()

export const MockApplicationUtils = {
  setService(name: string, service: unknown): void {
    serviceOverrides.set(name, service)
  },
  clearService(name: string): void {
    serviceOverrides.delete(name)
  },
  resetServices(): void {
    serviceOverrides.clear()
  }
}

/** Default service instances from existing mock files */
export const defaultServiceInstances = {
  // Tests that need encrypted storage use setupTestDatabase({ vault: true }).
  VaultService: {
    isLocked: false,
    canAccessSecrets: true,
    assertWritable: vi.fn(),
    getSecretTx: vi.fn((_tx, _target, value: string) => value),
    setSecretTx: vi.fn((_tx, _target, value, previous) => (value === undefined ? previous : (value ?? undefined))),
    getMaskedHintTx: vi.fn(() => null),
    deleteSecretTx: vi.fn(),
    deleteSecretScopeTx: vi.fn()
  },
  PreferenceService: MockMainPreferenceServiceExport.preferenceService,
  CacheService: MockMainCacheServiceExport.cacheService,
  DataApiService: MockMainDataApiServiceExport.dataApiService,
  DbService: MockMainDbServiceExport.dbService,
  FileManager: MockMainFileManagerExport.fileManager,
  FileIntakeService: mockFileIntakeService,
  AttachmentPresenceService: mockAttachmentPresenceService,
  MainWindowService: mockMainWindowService,
  WindowManager: mockWindowManager,
  IpcApiService: mockIpcApiService,
  NotificationService: mockNotificationService,
  JobManager: mockJobManager,
  CodeCliService: {
    openTerminal: vi.fn(async () => ({ success: true })),
    readConfigFiles: vi.fn(async (targets: readonly CliConfigTarget[]) =>
      targets.map((target) => ({ target, path: resolve('/mock', 'cli-config', target), content: null }))
    )
  },
  LocalAgentInstallService: {
    isUninstalling: vi.fn(() => false),
    acquirePresetLaunchLease: vi.fn(() => ({ dispose: vi.fn() })),
    onLocalAgentEnabled: vi.fn()
  },
  LocalAgentWebUiService: { isRunning: vi.fn(() => false), stop: vi.fn(async () => {}) },
  OpenClawService: {
    isRunning: vi.fn(() => false),
    stopGateway: vi.fn(async () => ({ success: true }))
  },
  DeepSeekHarnessService: {
    isRunning: vi.fn(() => false),
    getStatus: vi.fn(() => ({ status: 'stopped' as const })),
    stop: vi.fn(async () => {})
  },
  CodeBuddyWebUiService: {
    isRunning: vi.fn(() => false),
    getStatus: vi.fn(async () => ({ status: 'stopped' as const, owned: false })),
    stop: vi.fn(async () => {})
  },
  HermesDashboardService: {
    isRunning: vi.fn(() => false),
    getStatus: vi.fn(() => ({ status: 'stopped' as const })),
    stop: vi.fn(async () => {})
  },
  SchedulerService: {
    registerSchedule: vi.fn(() => ({ dispose: vi.fn() })),
    unregister: vi.fn()
  },
  AgentDelegationService: { cancelOwnedBy: vi.fn(async () => {}) },
  AgentSessionRuntimeService: {
    closeIdleSessions: vi.fn(async () => true),
    getConnectedLocalRuntime: vi.fn(() => undefined),
    getSessionBusyState: vi.fn(() => ({ busy: false })),
    listTrackedSessionIds: vi.fn(() => []),
    listClaimedResumeTokens: vi.fn(() => new Set<string>()),
    assertSessionEditable: vi.fn(),
    closeSessionForArchive: vi.fn(async () => {}),
    resolveOriginatingReplyId: vi.fn(() => undefined),
    getInteractionState: vi.fn(() => ({ currentTurn: 'none', userResponse: 'unavailable' })),
    onFollowupsChanged: vi.fn(() => ({ dispose: vi.fn() })),
    getFollowupQueueRevision: vi.fn(() => 0),
    canSteerFollowups: vi.fn(() => false),
    editFollowupAtomic: vi.fn(async () => ({ ok: false as const, reason: 'unavailable' as const }))
  },
  ComposerFollowupQueueService: {
    hasQueuedItemsForSession: vi.fn(() => false),
    hasRunnableItemsForSession: vi.fn(() => false),
    listQueuedAgentSessionIds: vi.fn(() => []),
    getSnapshot: vi.fn(() => ({ items: [], paused: false, queueRevision: 0 })),
    onSessionChanged: vi.fn(() => ({ dispose: vi.fn() }))
  },
  BinaryManager: { getToolSnapshots: vi.fn(async () => ({})) },
  AgentImportService: {
    pause: vi.fn(() => ({ dispose: vi.fn() })),
    drainInFlight: vi.fn(async () => ({ stragglerIds: [] })),
    listActiveWork: vi.fn(() => [])
  },
  AgentWorkspaceStorageService: {
    createOrphanSweep: vi.fn(() => async () => []),
    restoreWorkspaces: vi.fn(async (_workspaces: unknown[], activate: () => unknown) => activate()),
    reconcileWorkspace: vi.fn(async () => undefined),
    ensureActiveSystemWorkspace: vi.fn(async () => undefined),
    hasSystemWorkspaceUserContentsSync: vi.fn(() => false),
    isHealthyActiveSystemWorkspace: vi.fn(async () => false),
    isRelocationBlocked: vi.fn(() => false),
    acquireUsage: vi.fn(async () => crypto.randomUUID()),
    releaseUsage: vi.fn(),
    observeUsageCwd: vi.fn(),
    markUsageUnconfirmed: vi.fn()
  },
  AgentTaskNotificationService: {
    trackShellTask: vi.fn(),
    onShellCompletionReady: vi.fn(() => ({ dispose: vi.fn() })),
    publishShellReceipt: vi.fn(),
    claimActiveShellCompletions: vi.fn(() => undefined),
    peekNextShellWakeupOwner: vi.fn(() => undefined),
    listPendingShellWakeupSessions: vi.fn(() => []),
    nextShellWakeupRetryDelayMs: vi.fn(() => undefined),
    listInFlightIdleShellClaims: vi.fn(() => []),
    findIdleShellClaimBySubmission: vi.fn(() => undefined),
    claimIdleShellWakeups: vi.fn(() => undefined),
    confirmIdleShellClaimAdmitted: vi.fn(() => false),
    markIdleShellClaimAmbiguous: vi.fn(() => false),
    acknowledgeShellClaim: vi.fn(() => false),
    releaseActiveShellClaim: vi.fn(() => false),
    releaseIdleShellClaimUnadmitted: vi.fn(() => false),
    failIdleShellClaim: vi.fn(() => ({ status: 'ignored' as const })),
    cancelShellWakeups: vi.fn(() => 0),
    invalidateShellWakeups: vi.fn(() => 0),
    getShellWakeupState: vi.fn(() => undefined),
    pendingShellCompletions: vi.fn(() => []),
    acknowledgeShellCompletions: vi.fn()
  },
  TerminalService: {
    prepareReopenConversation: vi.fn(async () => {}),
    reopenConversation: vi.fn(async () => {}),
    closeConversation: vi.fn(async () => []),
    hasActiveResources: vi.fn(() => false)
  },
  PowerService: {
    preventSleep: vi.fn(() => ({ dispose: vi.fn() })),
    onResume: vi.fn(() => ({ dispose: vi.fn() }))
  },
  PluginRegistryService: {
    onDidActivate: vi.fn(() => ({ dispose: vi.fn() })),
    registerProtectedDataPathsProvider: vi.fn(() => ({ dispose: vi.fn() })),
    getProtectedDataPaths: vi.fn(() => []),
    observe: vi.fn(async () => {}),
    collect: vi.fn(async () => [])
  },
  RuntimeActivityService: { begin: vi.fn(() => ({ dispose: vi.fn() })), hasActiveTasks: vi.fn(() => false) }
} as const

/** Type for per-service overrides */
export type ServiceOverrides = Partial<Record<keyof typeof defaultServiceInstances, unknown>>

/**
 * Create a mock application object with optional service overrides.
 * Services not overridden use the default mock from tests/__mocks__/main/.
 */
export function createMockApplication(overrides: ServiceOverrides = {}) {
  const serviceInstances = { ...defaultServiceInstances, ...overrides }

  // Mirror production: `application.get(name)` delegates to `container.get(name)`
  // (Application.get → this.container.get) and `getContainer()` returns the SAME
  // instance. `get` lives on the prototype (class method), so code that
  // temporarily overrides `container.get` and restores it by deleting the own
  // property behaves exactly as it does against the real ServiceContainer.
  class MockServiceContainer {
    get(name: string) {
      if (serviceOverrides.has(name)) return serviceOverrides.get(name)
      if (name in serviceInstances) {
        return serviceInstances[name as keyof typeof serviceInstances]
      }
      throw new Error(`[MockApplication] Unknown service: ${name}`)
    }
    // Mirror real ServiceContainer semantics: every default mock service is
    // non-conditional, so getOptional() on it THROWS (catches code that
    // wrongly "falls back" from get() to getOptional() for regular services);
    // unknown names return undefined, like an excluded/unregistered service.
    getOptional(name: string) {
      if (name in serviceInstances) {
        throw new Error(`[ServiceContainer] Service '${name}' is not conditional — use get('${name}').`)
      }
      return undefined
    }
    // Mirror real ServiceContainer semantics: resolve without creating, and
    // return undefined (never throw) for an unregistered service.
    getInstance(name: string) {
      if (serviceOverrides.has(name)) return serviceOverrides.get(name)
      return name in serviceInstances ? serviceInstances[name as keyof typeof serviceInstances] : undefined
    }
    has(name: string) {
      return serviceOverrides.has(name) || name in serviceInstances
    }
    register() {}
    setInstance() {}
  }
  const container = new MockServiceContainer()

  return {
    get: vi.fn((name: string) => container.get(name)),
    getOptional: vi.fn((name: string) => container.getOptional(name)),
    getExisting: vi.fn((name: string) => container.getInstance(name)),
    getContainer: vi.fn(() => container),
    // Keep registry paths absolute on every host, including a drive on Windows.
    // Override per-test with vi.spyOn when a fixture needs a specific location.
    getPath: vi.fn((key: string, filename?: string) => {
      if (key === 'feature.agents.command_parser_assets') {
        return resolve(dirname(createRequire(import.meta.url).resolve('@vscode/tree-sitter-wasm')), filename ?? '')
      }
      if (key === 'feature.agents.local_avatar_sources') {
        return resolve(fileURLToPath(new URL('../../../packages/ui/icons', import.meta.url)), filename ?? '')
      }
      return resolve('/mock', key, filename ?? '')
    }),
    registerAll: vi.fn(),
    initPathRegistry: vi.fn(),
    get startupPanel(): BrowserWindow | undefined {
      return undefined
    },
    remainingStartupFeedbackMs: 0,
    showStartupPanel: vi.fn(),
    dismissStartupPanel: vi.fn(),
    bootstrap: vi.fn().mockResolvedValue(undefined),
    isReady: vi.fn(() => true),
    shutdown: vi.fn().mockResolvedValue(undefined),
    relaunch: vi.fn(),
    forceExit: vi.fn(),
    // Graceful quit entry point (real Application.quit()). Tests can assert it was called.
    quit: vi.fn(),
    markQuitting: vi.fn(),
    preventQuit: vi.fn(() => ({ dispose: vi.fn() })),
    // Tests can mutate `application.isQuitting = true` to exercise quit-aware code paths.
    isQuitting: false
  }
}

/**
 * Create the full mock module for vi.mock('@application', ...).
 * Returns { application, serviceList }.
 */
export function mockApplicationFactory(overrides: ServiceOverrides = {}) {
  return {
    application: createMockApplication(overrides),
    serviceList: []
  }
}
