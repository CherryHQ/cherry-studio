import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import path from 'node:path'

import * as z from 'zod'

import { application } from '@application'
import { isWin } from '@main/core/platform'
import { t } from '@main/i18n'
import { getBinarySearchDirs } from '@main/utils/binaryEnv'
import type { CommandApprovalSummary } from '@shared/data/types/uiParts'

// oxlint-disable-next-line import/default -- Vite exports the file text for ?raw.
import bundledScript from '../../../../../resources/builtin-agents/cherry-assistant/.claude/skills/cherry-file-tasks/scripts/file-tasks.mjs?raw'
import type { CommandAnalysis } from './commandParser'
import type { CommandSemantics } from './commandSemantics'

/** What Main knows about the session whose shell may run the script of the `cherry-file-tasks` skill. */
export interface FileTasksContext {
  scriptPath: string
  agentDataPath: string
  /** The PATH that the session's shell resolves `bun` on. */
  searchPath?: string
}

export interface FileTasksCall {
  /** `report` leaves the user's files alone, `change` moves or renames them, `unknown` could be either. */
  kind: 'report' | 'change' | 'unknown'
  command: CommandSemantics
  /** What a `change` does, taken from the stored plan. Absent when that plan cannot be read. */
  summary?: CommandApprovalSummary
}

const MENTION = /cherry-file-tasks|file-tasks\.mjs/i
const REPORT_COMMANDS = new Set(['scan', 'plan', 'status', 'sheet'])
const BUN_NAMES = isWin ? ['bun.exe', 'bun.cmd', 'bun.bat', 'bun'] : ['bun']
const MAX_PLAN_BYTES = 4_000_000

const planSchema = z.object({
  task: z.enum(['tidy', 'rename']),
  folder: z.string().min(1),
  files: z.array(z.object({ to: z.string().nullable() })).min(1)
})
const recordSchema = z.object({
  command: z.enum(['apply', 'undo']),
  file: z.number().int(),
  step: z.enum(['start', 'done', 'skip'])
})

/** Recognizes a call of the script. Anything but one direct call of the unchanged script is `unknown`. */
export async function inspectFileTasksCall(
  text: string,
  commands: readonly CommandSemantics[],
  analysis: CommandAnalysis,
  context: FileTasksContext | undefined,
  cwd: string | undefined
): Promise<FileTasksCall | undefined> {
  if (!MENTION.test(text) || !commands.length) return undefined
  const command = commands.find(({ node }) => MENTION.test(node.raw)) ?? commands[0]
  const words = directCallWords(commands, analysis)
  if (!context || !cwd || !words) return { kind: 'unknown', command }
  const [program, script, name, ...args] = words
  if (!script || !isManagedBun(program, context.searchPath, cwd) || !(await isBundledScript(script, context, cwd)))
    return { kind: 'unknown', command }
  if (REPORT_COMMANDS.has(name)) return { kind: 'report', command }
  if ((name !== 'apply' && name !== 'undo') || args.length !== 2 || args[0] !== '--plan')
    return { kind: 'unknown', command }
  const summary = await summarize(name, args[1], context.agentDataPath)
  return { kind: 'change', command, ...(summary ? { summary } : {}) }
}

/** The words of an invocation that is exactly one command, with nothing around it and nothing left to expand. */
function directCallWords(commands: readonly CommandSemantics[], analysis: CommandAnalysis): string[] | undefined {
  const node = commands[0].node
  const isDirect =
    commands.length === 1 &&
    analysis.commands.length === 1 &&
    analysis.sources.length === 1 &&
    !analysis.assignments.length &&
    !analysis.redirections.length &&
    !analysis.heredocs.length &&
    !analysis.diagnostics.length &&
    !node.blocks?.length &&
    !node.substitutions.length &&
    !node.assignments?.length
  const words = node.words.flatMap(({ value }) => (value === undefined ? [] : [value]))
  return isDirect && words.length === node.words.length ? words : undefined
}

const foldPath = (file: string) => (isWin ? path.normalize(file).toLowerCase() : path.normalize(file))
const isSamePath = (a: string, b: string) => foldPath(a) === foldPath(b)

/** Whether the shell would start a Bun that Cherry Studio manages, not one found earlier on the PATH. */
function isManagedBun(program: string, searchPath: string | undefined, cwd: string): boolean {
  const managed = getBinarySearchDirs()
  if (path.isAbsolute(program))
    return managed.some((directory) => BUN_NAMES.some((name) => isSamePath(program, path.join(directory, name))))
  if (!BUN_NAMES.includes(program)) return false
  const found = (searchPath ?? '')
    .split(path.delimiter)
    .map((directory) => path.resolve(cwd, directory))
    .find((directory) => BUN_NAMES.some((name) => existsSync(path.join(directory, name))))
  return found !== undefined && managed.some((directory) => isSamePath(found, directory))
}

async function isBundledScript(script: string, context: FileTasksContext, cwd: string): Promise<boolean> {
  // Bun runs the preload scripts that a bunfig.toml in the working directory names.
  if (existsSync(path.join(cwd, 'bunfig.toml'))) return false
  try {
    const file = await realpath(path.resolve(cwd, script))
    return file === (await realpath(context.scriptPath)) && (await readFile(file, 'utf8')) === bundledScript
  } catch {
    return false
  }
}

async function readPlan(id: string, directory: string): Promise<z.infer<typeof planSchema> | undefined> {
  if (!/^[0-9a-f]{32}$/.test(id)) return undefined
  try {
    const content = await readFile(path.join(directory, 'plans', `${id}.json`))
    if (content.length > MAX_PLAN_BYTES) return undefined
    // The script stores a plan under the digest of its text, so an edited plan no longer matches the command.
    if (!createHash('sha256').update(content).digest('hex').startsWith(id)) return undefined
    return planSchema.safeParse(JSON.parse(content.toString('utf8'))).data
  } catch {
    return undefined
  }
}

/** Files the script has moved and not put back. A file whose move was cut off counts as not moved. */
async function readMoved(id: string, directory: string): Promise<Set<number>> {
  const moved = new Set<number>()
  const text = await readFile(path.join(directory, 'records', `${id}.jsonl`), 'utf8').catch(() => '')
  for (const line of text.split('\n')) {
    let entry: z.infer<typeof recordSchema> | undefined
    try {
      entry = recordSchema.safeParse(JSON.parse(line)).data
    } catch {
      continue
    }
    if (entry?.step !== 'done') continue
    if (entry.command === 'apply') moved.add(entry.file)
    else moved.delete(entry.file)
  }
  return moved
}

async function summarize(
  command: 'apply' | 'undo',
  id: string,
  agentDataPath: string
): Promise<CommandApprovalSummary | undefined> {
  const directory = path.join(agentDataPath, 'file-tasks')
  const plan = await readPlan(id, directory)
  if (!plan) return undefined
  const moved = await readMoved(id, directory)
  const affected = plan.files.filter((_, index) => moved.has(index) === (command === 'undo'))
  if (!affected.length) return undefined

  const files =
    affected.length === 1
      ? t('command_approval.file_tasks.file')
      : t('command_approval.file_tasks.files', { count: affected.length })
  const folder = await folderLabel(plan.folder)
  if (command === 'undo')
    return {
      text:
        plan.task === 'tidy'
          ? t('command_approval.file_tasks.undo_tidy', { files, folder })
          : t('command_approval.file_tasks.undo_rename', { files, folder }),
      path: plan.folder
    }
  if (plan.task === 'rename')
    return { text: t('command_approval.file_tasks.rename', { files, folder }), path: plan.folder }
  const count = new Set(affected.map(({ to }) => to)).size
  const subfolders =
    count === 1 ? t('command_approval.file_tasks.subfolder') : t('command_approval.file_tasks.subfolders', { count })
  return { text: t('command_approval.file_tasks.tidy', { files, folder, subfolders }), path: plan.folder }
}

async function folderLabel(folder: string): Promise<string> {
  const downloads = application.getPath('sys.downloads')
  if (isSamePath(folder, await realpath(downloads).catch(() => downloads)))
    return t('command_approval.file_tasks.downloads')
  // Line breaks and direction marks in a folder name must not rearrange the sentence.
  const name = path.basename(folder).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
  const characters = [...name]
  return t('command_approval.file_tasks.folder', {
    name: characters.length > 60 ? `${characters.slice(0, 59).join('')}…` : name
  })
}
