import path from 'node:path'

import { application } from '@application'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { loggerService } from '@logger'
import { ensureAgentStorageDirectory } from '@main/ai/agents/agentDataDirectory'
import { t } from '@main/i18n'
import { getPathStatus, type PathStatus } from '@main/utils/file'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, parseMigratedSystemWorkspaceUri } from '@shared/data/api/schemas/agentWorkspaces'

const logger = loggerService.withContext('AgentSessionWorkspace')
const WORKSPACE_PROBE_TIMEOUT_MS = 5_000
const RETRYABLE_WORKSPACE_ERROR_CODES = new Set(['EBUSY', 'EIO', 'EMFILE', 'ENFILE', 'ENOSPC', 'ESTALE', 'ETIMEDOUT'])
const workspacePathProbes = new Map<string, Promise<PathStatus>>()
function assertRelocationReady(cwd: string): void {
  if (application.get('AgentWorkspaceStorageService').isRelocationBlocked(cwd)) {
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
  let workspacePath = workspace.path
  if (!session.environment && workspace.type === AGENT_WORKSPACE_TYPE.SYSTEM) {
    const deferred = parseMigratedSystemWorkspaceUri(workspacePath)
    if (deferred) {
      const root = path.resolve(application.getPath('feature.agents.system_workspaces'))
      const materialized = path.join(root, deferred.date, deferred.id)
      application.get('DbService').withWriteTx((tx) => {
        agentWorkspaceService.relocateSystemWorkspaceTx(tx, workspace.id, workspacePath, materialized)
      })
      workspacePath = materialized
    }
  }
  const cwd = session.environment ? getSessionWorkingDirectory(session) : workspacePath
  assertRelocationReady(cwd)
  if (!session.environment) {
    switch (workspace.type) {
      case AGENT_WORKSPACE_TYPE.SYSTEM:
        // System workspaces are app-owned session directories; user workspaces
        // must already exist, so auto-creating them would mask a bad user path.
        await ensureSystemWorkspaceDirectory(workspacePath)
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
    await ensureAgentStorageDirectory(root, target)
  } catch (error) {
    logger.warn(`Failed to validate or create system workspace directory: ${cwd}`, { error })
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
