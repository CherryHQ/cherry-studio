import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { promisify } from 'node:util'

import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type { PaCatchUpDigest, PaCatchUpProjectUpdate, WorkCardData } from '@shared/data/api/schemas/personalAssistant'

const execFileAsync = promisify(execFile)

const MAX_ACTIVE_PROJECTS = 8
const GIT_TIMEOUT_MS = 1000
const GIT_MAX_BUFFER = 256 * 1024
const MAX_PROJECT_COMMITS = 3

async function runGit(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', [...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER
    })
    return stdout
  } catch {
    return null
  }
}

function summarizeWork(
  work: WorkCardData
): Pick<WorkCardData, 'workRef' | 'workspaceId' | 'title' | 'status' | 'createdAt'> {
  return {
    workRef: work.workRef,
    ...(work.workspaceId !== undefined ? { workspaceId: work.workspaceId } : {}),
    title: work.title,
    status: work.status,
    createdAt: work.createdAt
  }
}

async function inspectActiveProjectUpdate(
  workspaceId: string,
  name: string,
  since?: number
): Promise<PaCatchUpProjectUpdate | null> {
  let dirPath: string
  try {
    dirPath = agentWorkspaceService.getById(workspaceId).path
    const info = await stat(dirPath)
    if (!info.isDirectory()) return null
  } catch {
    return null
  }

  const logArgs = [
    'log',
    ...(since !== undefined ? [`--since=${new Date(since).toISOString()}`] : []),
    '-n',
    String(MAX_PROJECT_COMMITS),
    '--oneline'
  ]
  const [branchOut, statusOut, logOut] = await Promise.all([
    runGit(dirPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(dirPath, ['status', '--porcelain']),
    runGit(dirPath, logArgs)
  ])

  if (branchOut === null && statusOut === null && logOut === null) return null

  const dirtyFileCount = statusOut ? statusOut.split(/\r?\n/).filter((line) => line.trim().length > 0).length : 0
  const recentCommits = logOut
    ? logOut
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, MAX_PROJECT_COMMITS)
    : []

  if (dirtyFileCount === 0 && recentCommits.length === 0) return null

  const branch = branchOut?.trim() || undefined
  return {
    workspaceId,
    name,
    ...(branch ? { branch } : {}),
    dirtyFileCount,
    recentCommits
  }
}

export async function buildPaCatchUpDigest(since?: number): Promise<PaCatchUpDigest> {
  const generatedAt = Date.now()

  let allWorks: WorkCardData[] = []
  try {
    allWorks = assistantPublicationService.works()
  } catch (error) {
    if (!isDataApiNotFoundError(error)) throw error
  }

  const unmergedWorktrees = allWorks
    .filter(
      (work) =>
        work.worktree &&
        work.worktree.releasedAt === null &&
        (work.status === 'completed' || work.status === 'blocked' || work.blocker === 'needs_review')
    )
    .map(summarizeWork)

  const stalledWorks = allWorks
    .filter(
      (work) => work.stalled === true || work.blocker === 'awaiting_approval' || work.blocker === 'awaiting_answer'
    )
    .map(summarizeWork)

  const activeProjects = personalAssistantService
    .listProjects()
    .filter((project) => project.state === 'active')
    .slice(0, MAX_ACTIVE_PROJECTS)

  const rawUpdates = await Promise.all(
    activeProjects.map((project) => inspectActiveProjectUpdate(project.workspaceId, project.name, since))
  )
  const projectUpdates = rawUpdates.filter((update): update is PaCatchUpProjectUpdate => update !== null)

  return {
    generatedAt,
    ...(since !== undefined ? { since } : {}),
    unmergedWorktrees,
    stalledWorks,
    projectUpdates,
    totalItems: unmergedWorktrees.length + stalledWorks.length + projectUpdates.length
  }
}
