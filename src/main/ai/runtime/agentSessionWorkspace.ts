import path from 'node:path'

import { application } from '@application'
import { loggerService } from '@logger'
import { type AgentStorageRootErrorReason, ensureAgentStorageDirectory } from '@main/ai/agents/agentDataDirectory'
import { t } from '@main/i18n'
import { getPathStatus, isPathInside, type PathStatus } from '@main/utils/file'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

const logger = loggerService.withContext('AgentSessionWorkspace')
const WORKSPACE_PROBE_TIMEOUT_MS = 5_000
const RETRYABLE_WORKSPACE_ERROR_CODES = new Set(['EBUSY', 'EIO', 'EMFILE', 'ENFILE', 'ENOSPC', 'ESTALE', 'ETIMEDOUT'])
const workspacePathProbes = new Map<string, Promise<PathStatus>>()

// Kept local instead of importing isAgentStorageRootError so partial module mocks in settingsBuilder.test.ts stay intact.
function isStorageRootError(error: unknown): error is Error & { reason: AgentStorageRootErrorReason; code?: string } {
  return (
    error instanceof Error &&
    error.name === 'AgentStorageRootError' &&
    typeof (error as { reason?: unknown }).reason === 'string'
  )
}

function formatStorageRootWorkspaceError(reason: AgentStorageRootErrorReason): string {
  switch (reason) {
    case 'dangling_link':
    case 'unsafe_link_root':
      return t('agent.session.workspace_status.storage_root_invalid_link')
    case 'not_directory':
      return t('agent.session.workspace_status.storage_root_not_directory')
    case 'missing':
    case 'inaccessible':
      return t('agent.session.workspace_status.storage_root_inaccessible')
  }
}

function assertRelocationReady(cwd: string): void {
  const storage = application.get('AgentWorkspaceStorageService')
  const storageRootReason = storage.getStorageRootBlockReason?.(cwd)
  if (storageRootReason) {
    throw new AgentSessionWorkspaceError(formatStorageRootWorkspaceError(storageRootReason))
  }
  if (storage.isRelocationBlocked(cwd)) {
    throw new AgentSessionWorkspaceError(t('agent.session.workspace_status.relocation_pending', { path: cwd }))
  }
}

export class AgentSessionWorkspaceError extends Error {
  constructor(
    message: string,
    readonly retryable = false
  ) {
    super(message)
    this.name = 'AgentSessionWorkspaceError'
  }
}

export function isAgentSessionWorkspaceError(error: unknown): error is AgentSessionWorkspaceError {
  return error instanceof AgentSessionWorkspaceError
}

export async function prepareAgentSessionWorkspaceDirectory(session: AgentSessionEntity): Promise<void> {
  const workspace = session.workspace
  const cwd = getSessionWorkingDirectory(session)
  assertRelocationReady(cwd)
  if (!session.environment) {
    switch (workspace.type) {
      case AGENT_WORKSPACE_TYPE.SYSTEM:
        // System workspaces are app-owned session directories; user workspaces
        // must already exist, so auto-creating them would mask a bad user path.
        await ensureSystemWorkspaceDirectory(workspace.path)
        break
      case AGENT_WORKSPACE_TYPE.USER:
        break
      default: {
        const exhaustive: never = workspace.type
        throw new AgentSessionWorkspaceError(
          t('agent.session.workspace_status.unsupported_type', { type: String(exhaustive) })
        )
      }
    }
  }
  await assertAgentSessionWorkspaceDirectory(session.id, cwd)
}

async function ensureSystemWorkspaceDirectory(cwd: string): Promise<void> {
  const root = path.resolve(application.getPath('feature.agents.system_workspaces'))
  const target = path.resolve(cwd)
  const relative = path.relative(root, target)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new AgentSessionWorkspaceError(t('agent.session.workspace_status.outside_root', { path: cwd }))
  }
  try {
    const agentsDataRoot = path.resolve(application.getPath('feature.agents.data'))
    if (isPathInside(root, agentsDataRoot)) {
      // Validate through Data/Agents so a linked root is allowed while system and descendants stay non-linked.
      await ensureAgentStorageDirectory(agentsDataRoot, target, { allowLinkedRoot: true })
    } else {
      await ensureAgentStorageDirectory(root, target)
    }
  } catch (error) {
    logger.warn(`Failed to validate or create system workspace directory: ${cwd}`, { error })
    if (isStorageRootError(error)) {
      throw new AgentSessionWorkspaceError(
        formatStorageRootWorkspaceError(error.reason),
        isRetryableWorkspaceErrorCode(error.code)
      )
    }
    throw new AgentSessionWorkspaceError(
      workspacePathErrorMessage(cwd, { ok: false, reason: 'inaccessible' }),
      isRetryableWorkspaceErrorCode((error as NodeJS.ErrnoException)?.code)
    )
  }
}

export async function assertAgentSessionWorkspaceDirectory(sessionId: string, cwd: string): Promise<void> {
  assertRelocationReady(cwd)
  const status = await getWorkspacePathStatus(cwd)
  if (status.ok && status.kind === 'directory') return
  logger.warn(`Agent session ${sessionId} workspace invalid: ${cwd}`)
  throw new AgentSessionWorkspaceError(
    workspacePathErrorMessage(cwd, status),
    !status.ok && status.reason === 'inaccessible' && isRetryableWorkspaceErrorCode(status.code)
  )
}

async function getWorkspacePathStatus(cwd: string): Promise<PathStatus> {
  // Node's stat is not abortable; the race bounds scheduler ownership even if the OS call lingers.
  let probe = workspacePathProbes.get(cwd)
  if (!probe) {
    probe = getPathStatus(cwd).finally(() => {
      if (workspacePathProbes.get(cwd) === probe) workspacePathProbes.delete(cwd)
    })
    workspacePathProbes.set(cwd, probe)
  }
  let timeout: ReturnType<typeof setTimeout> | undefined
  const timeoutResult = new Promise<PathStatus>((resolve) => {
    timeout = setTimeout(
      () => resolve({ ok: false, reason: 'inaccessible', code: 'ETIMEDOUT' }),
      WORKSPACE_PROBE_TIMEOUT_MS
    )
    timeout.unref?.()
  })
  try {
    return await Promise.race([probe, timeoutResult])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

function isRetryableWorkspaceErrorCode(code: string | undefined): boolean {
  return code !== undefined && RETRYABLE_WORKSPACE_ERROR_CODES.has(code)
}

function workspacePathErrorMessage(workspacePath: string, status: PathStatus): string {
  if (status.ok) {
    return t('agent.session.workspace_status.not_directory', { path: workspacePath })
  }
  return status.reason === 'missing'
    ? t('agent.session.workspace_status.missing', { path: workspacePath })
    : t('agent.session.workspace_status.inaccessible', { path: workspacePath })
}
