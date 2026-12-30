import { execFile } from 'node:child_process'
import { open, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import type { ProjectOnboardingRecon } from '@shared/data/api/schemas/personalAssistant'

const execFileAsync = promisify(execFile)

const GIT_TIMEOUT_MS = 1500
const GIT_MAX_BUFFER = 256 * 1024
const MAX_FILE_BYTES = 8 * 1024
const MAX_TOTAL_BYTES = 32 * 1024
const MAX_README_SUMMARY_CHARS = 240
const MAX_RECENT_COMMITS = 5
const MAX_OPEN_TODOS = 5

const AGENT_INSTRUCTION_FILES = new Set(['agents.md', 'claude.md'])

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

async function readBoundedFile(filePath: string, budget: { remaining: number }): Promise<string | null> {
  if (budget.remaining <= 0) return null
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(filePath, 'r')
    const info = await handle.stat()
    if (!info.isFile()) return null
    const limit = Math.min(MAX_FILE_BYTES, budget.remaining, info.size)
    if (limit <= 0) return ''
    const buffer = Buffer.alloc(limit)
    const { bytesRead } = await handle.read(buffer, 0, limit, 0)
    budget.remaining -= bytesRead
    return buffer.subarray(0, bytesRead).toString('utf8')
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function findEntryCaseInsensitive(entries: readonly string[], targetLower: string): string | undefined {
  return entries.find((entry) => entry.toLowerCase() === targetLower)
}

function extractReadmeSummary(content: string): string | undefined {
  const lines = content.split(/\r?\n/)
  const paragraph: string[] = []
  let inFence = false

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.startsWith('```') || line.startsWith('~~~')) {
      if (paragraph.length > 0) break
      inFence = !inFence
      continue
    }
    if (inFence) continue

    if (!line) {
      if (paragraph.length > 0) break
      continue
    }

    if (
      line.startsWith('#') ||
      line.startsWith('![') ||
      line.startsWith('[![') ||
      line.startsWith('<!--') ||
      /^<[/!]?[a-zA-Z]/.test(line) ||
      /^[-*_]{3,}$/.test(line)
    ) {
      if (paragraph.length > 0) break
      continue
    }

    if (/^[-*+]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      if (paragraph.length > 0) break
      continue
    }

    paragraph.push(line)
  }

  if (paragraph.length === 0) return undefined
  const summary = paragraph.join(' ').replace(/\s+/g, ' ').trim()
  if (!summary) return undefined
  if (summary.length <= MAX_README_SUMMARY_CHARS) return summary
  return `${summary.slice(0, MAX_README_SUMMARY_CHARS - 1).trimEnd()}…`
}

function extractOpenTodos(content: string): string[] {
  const todos: string[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const match = /^\s*[-*]\s+\[\s\]\s+(.+)$/.exec(rawLine)
    if (!match) continue
    const text = match[1].trim()
    if (!text) continue
    todos.push(text)
    if (todos.length >= MAX_OPEN_TODOS) break
  }
  return todos
}

function detectPackageJsonStack(content: string, stack: Set<string>): void {
  stack.add('Node.js')
  try {
    const parsed = JSON.parse(content) as {
      dependencies?: Record<string, unknown>
      devDependencies?: Record<string, unknown>
      peerDependencies?: Record<string, unknown>
    }
    const deps = new Set([
      ...Object.keys(parsed.dependencies ?? {}),
      ...Object.keys(parsed.devDependencies ?? {}),
      ...Object.keys(parsed.peerDependencies ?? {})
    ])
    if (deps.has('typescript')) stack.add('TypeScript')
    if (deps.has('react')) stack.add('React')
    if (deps.has('electron')) stack.add('Electron')
    if (deps.has('next')) stack.add('Next.js')
    if (deps.has('vue')) stack.add('Vue')
    if (deps.has('svelte')) stack.add('Svelte')
    if (deps.has('vite')) stack.add('Vite')
  } catch {
    // Ignore malformed or truncated package.json while retaining Node.js marker.
  }
}

export async function inspectDirectoryOnboarding(
  workspaceId: string,
  name: string,
  dirPath: string
): Promise<ProjectOnboardingRecon> {
  try {
    const info = await stat(dirPath)
    if (!info.isDirectory()) {
      return {
        workspaceId,
        name,
        isGitRepo: false,
        dirtyFileCount: 0,
        recentCommits: [],
        stack: [],
        hasAgentInstructions: false,
        openTodos: []
      }
    }
  } catch {
    return {
      workspaceId,
      name,
      isGitRepo: false,
      dirtyFileCount: 0,
      recentCommits: [],
      stack: [],
      hasAgentInstructions: false,
      openTodos: []
    }
  }

  const [branchOut, statusOut, logOut, entries] = await Promise.all([
    runGit(dirPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(dirPath, ['status', '--porcelain']),
    runGit(dirPath, ['log', '-n', String(MAX_RECENT_COMMITS), '--oneline']),
    readdir(dirPath).catch(() => [] as string[])
  ])

  const isGitRepo = branchOut !== null || statusOut !== null || logOut !== null
  const branch = branchOut?.trim() || undefined
  const dirtyFileCount = statusOut ? statusOut.split(/\r?\n/).filter((line) => line.trim().length > 0).length : 0
  const recentCommits = logOut
    ? logOut
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, MAX_RECENT_COMMITS)
    : []

  const lowerEntries = new Set(entries.map((entry) => entry.toLowerCase()))
  const hasAgentInstructions = [...AGENT_INSTRUCTION_FILES].some((file) => lowerEntries.has(file))

  const stack = new Set<string>()
  const budget = { remaining: MAX_TOTAL_BYTES }

  const packageJsonEntry = findEntryCaseInsensitive(entries, 'package.json')
  if (packageJsonEntry) {
    const pkgContent = await readBoundedFile(path.join(dirPath, packageJsonEntry), budget)
    if (pkgContent !== null) detectPackageJsonStack(pkgContent, stack)
    else stack.add('Node.js')
  }
  if (lowerEntries.has('tsconfig.json')) stack.add('TypeScript')
  if (lowerEntries.has('pyproject.toml') || lowerEntries.has('requirements.txt')) stack.add('Python')
  if (lowerEntries.has('cargo.toml')) stack.add('Rust')
  if (lowerEntries.has('go.mod')) stack.add('Go')

  let readmeSummary: string | undefined
  const readmeEntry = findEntryCaseInsensitive(entries, 'readme.md')
  if (readmeEntry) {
    const readmeContent = await readBoundedFile(path.join(dirPath, readmeEntry), budget)
    if (readmeContent) readmeSummary = extractReadmeSummary(readmeContent)
  }

  let openTodos: string[] = []
  const todoEntry = findEntryCaseInsensitive(entries, 'todo.md')
  if (todoEntry) {
    const todoContent = await readBoundedFile(path.join(dirPath, todoEntry), budget)
    if (todoContent) openTodos = extractOpenTodos(todoContent)
  }

  return {
    workspaceId,
    name,
    isGitRepo,
    ...(branch ? { branch } : {}),
    dirtyFileCount,
    recentCommits,
    stack: [...stack],
    hasAgentInstructions,
    ...(readmeSummary ? { readmeSummary } : {}),
    openTodos
  }
}

export async function inspectProjectOnboarding(workspaceId: string): Promise<ProjectOnboardingRecon> {
  const workspace = agentWorkspaceService.getById(workspaceId)
  return inspectDirectoryOnboarding(workspace.id, workspace.name, workspace.path)
}
