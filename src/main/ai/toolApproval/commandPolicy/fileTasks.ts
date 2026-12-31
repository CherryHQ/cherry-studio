import { createHash } from 'node:crypto'
import { type BigIntStats, existsSync } from 'node:fs'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'

import * as z from 'zod'

import { application } from '@application'
import { loggerService } from '@logger'
import { isWin } from '@main/core/platform'
import { t } from '@main/i18n'
import type { CommandApprovalSummary } from '@shared/data/types/uiParts'

// oxlint-disable-next-line import/default -- Vite exports the file text for ?raw.
import bundledScript from '../../../../../resources/builtin-agents/cherry-assistant/.claude/skills/cherry-file-tasks/scripts/file-tasks.mjs?raw'
import { type CommandAnalysis, type CommandDialect, parseCommand } from './commandParser'
import type { CommandSemantics } from './commandSemantics'

/** What Main knows about the session whose shell may run the script of the `cherry-file-tasks` skill. */
export interface FileTasksContext {
  scriptPath: string
  agentDataPath: string
  /** The PATH that the shell resolves `bun` on when a command names the script. */
  searchPath?: string
  /** An open terminal can have its own PATH, aliases and working directory, so no call in it is recognized. */
  openTerminal?: boolean
  /**
   * The ID of the newest plan that the user saw before their latest message. `isPlanCall` tells whether a shell
   * command is a call of the script that saves a plan, with nothing else that could have printed its output.
   */
  shownPlan(isPlanCall: (command: string, dialect: CommandDialect) => Promise<boolean>): Promise<string | undefined>
}

export interface FileTasksCall {
  /** `report` leaves the user's files alone, `change` moves or renames them, `unknown` could be either. */
  kind: 'report' | 'change' | 'unknown'
  command: CommandSemantics
  /** The call would apply a plan other than the newest one that the user saw, or one that was edited since. */
  unseenPlan?: true
  /** What a `change` does, taken from the stored plan. Absent when that plan cannot be read. */
  summary?: CommandApprovalSummary
}

const logger = loggerService.withContext('FileTasksPolicy')

const MENTION = /cherry-file-tasks|file-tasks\.mjs/i
const SCRIPT_WORD = /(?:^|[\\/])file-tasks(?:\.mjs)?$/i
const PLAN_ID = /^[0-9a-f]{32}$/
const REPORT_COMMANDS = new Set(['scan', 'plan', 'status', 'sheet'])
const BUN_NAMES = isWin ? ['bun.exe', 'bun.cmd', 'bun.bat', 'bun'] : ['bun']
const MAX_PLAN_BYTES = 4_000_000
const MAX_LISTED_FILES = 500

const planSchema = z.object({
  task: z.enum(['tidy', 'rename']),
  folder: z.string().min(1),
  files: z.array(z.object({ from: z.string(), to: z.string().nullable(), name: z.string(), id: z.string() })).min(1)
})
type Plan = z.infer<typeof planSchema>
const recordSchema = z.object({
  command: z.enum(['apply', 'undo']),
  file: z.number().int(),
  step: z.enum(['start', 'done', 'skip'])
})
type RecordEntry = z.infer<typeof recordSchema>

/** Whether a shell command names the script. Such a command has to run with the PATH in `FileTasksContext`. */
export const namesFileTasksScript = (command: string) => MENTION.test(command)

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
  if (await appliesUnseenPlan(text, commands, analysis, context, cwd))
    return { kind: 'unknown', command, unseenPlan: true }
  if (!context || !cwd || context.openTerminal || commands.length !== 1) return { kind: 'unknown', command }
  const call = await readScriptCall(analysis, context, cwd)
  // Bun runs the preload scripts that a bunfig.toml in the working directory names.
  if (!call || existsSync(path.join(cwd, 'bunfig.toml'))) return { kind: 'unknown', command }
  const [name, ...args] = call
  if (REPORT_COMMANDS.has(name)) return { kind: 'report', command }
  if ((name !== 'apply' && name !== 'undo') || args.length !== 2 || args[0] !== '--plan')
    return { kind: 'unknown', command }
  const summary = await summarize(name, args[1], context.agentDataPath)
  return { kind: 'change', command, ...(summary ? { summary } : {}) }
}

/** Holds for every way of writing the call, because a permission mode may run it without a card. */
async function appliesUnseenPlan(
  text: string,
  commands: readonly CommandSemantics[],
  analysis: CommandAnalysis,
  context: FileTasksContext | undefined,
  cwd: string | undefined
): Promise<boolean> {
  if (!/\bapply\b/.test(text) || !/--plan\b/.test(text)) return false
  const calls = [...commands.flatMap(applyCalls), ...applyCallsInCode(text, commands, analysis)]
  for (const { script, plan } of calls)
    if (!(await isShownPlan(plan, context, cwd)) && (await usesThisSkill(script, plan, context, cwd))) return true
  return false
}

/** A script or plan is undefined when it is only known once the shell runs the command. */
interface ApplyCall {
  script?: string
  plan?: string
}

/** Finds `<script> apply --plan <id>` among the words of a command, not inside a text such as a commit message. */
function applyCalls({ node }: CommandSemantics): ApplyCall[] {
  const words = node.words.map(({ value }) => value)
  return words.flatMap((script, index) => {
    const [name, ...args] = words.slice(index + 1)
    if (index + 1 >= words.length || (name !== undefined && name !== 'apply')) return []
    const plans = args.flatMap((word, at) =>
      word === '--plan' ? [args[at + 1]] : word?.startsWith('--plan=') ? [word.slice('--plan='.length)] : []
    )
    if (script === undefined ? !plans.length : !SCRIPT_WORD.test(script)) return []
    const isOpen = args.includes(undefined) || (name === undefined && !plans.length)
    return [...plans, ...(isOpen ? [undefined] : [])].map((plan) => ({ script, plan }))
  })
}

/** Python code, `xargs` or text piped to a shell cannot be read as words, so their text decides. */
function applyCallsInCode(text: string, commands: readonly CommandSemantics[], analysis: CommandAnalysis): ApplyCall[] {
  const isUnread = analysis.diagnostics.length > 0 || commands.some(({ node }) => node.words[0]?.value === 'xargs')
  const code = commands.flatMap(({ inline }) =>
    inline && !['bash', 'powershell'].includes(inline.language) ? [inline.code ?? text] : []
  )
  return [...(isUnread ? [text] : []), ...code]
    .filter((source) => MENTION.test(source) && /\bapply\b/.test(source))
    .flatMap((source) => [...source.matchAll(/--plan\b(?:[\s='",]+([0-9a-f]{32})\b)?/g)])
    .map(([, plan]) => ({ plan }))
}

async function isShownPlan(
  plan: string | undefined,
  context: FileTasksContext | undefined,
  cwd: string | undefined
): Promise<boolean> {
  if (!context || !plan || !cwd) return false
  const isPlanCall = async (command: string, dialect: CommandDialect) =>
    (await readScriptCall(await parseCommand(command, dialect), context, cwd))?.[0] === 'plan'
  try {
    if ((await context.shownPlan(isPlanCall)) !== plan) return false
  } catch (error) {
    logger.warn('The plan that the user saw could not be looked up', error as Error)
    return false
  }
  const content = await readPlanFile(plan, context.agentDataPath)
  return content === undefined || isUnchanged(content, plan)
}

/** Another skill may have a script of the same name; it is left alone unless it is given a plan of this skill. */
async function usesThisSkill(
  script: string | undefined,
  plan: string | undefined,
  context: FileTasksContext | undefined,
  cwd: string | undefined
): Promise<boolean> {
  if (script === undefined || !cwd) return true
  try {
    const file = await realpath(path.resolve(cwd, script))
    if (context && file === (await realpath(context.scriptPath))) return true
    if ((await readFile(file, 'utf8')) === bundledScript) return true
  } catch {
    return true
  }
  return !!context && !!plan && (await readPlanFile(plan, context.agentDataPath)) !== undefined
}

/** What follows the script in one direct call of the unchanged script by the bundled Bun. */
async function readScriptCall(
  analysis: CommandAnalysis,
  context: FileTasksContext,
  cwd: string
): Promise<string[] | undefined> {
  const [program, script, ...call] = directCallWords(analysis) ?? []
  const isScriptCall =
    !!script && isBundledBun(program, context.searchPath, cwd) && (await isBundledScript(script, context, cwd))
  return isScriptCall ? call : undefined
}

/** The words of an invocation that is exactly one command, with nothing around it and nothing left to expand. */
function directCallWords(analysis: CommandAnalysis): string[] | undefined {
  const node = analysis.commands.at(0)
  const isDirect =
    node !== undefined &&
    analysis.commands.length === 1 &&
    analysis.sources.length === 1 &&
    !analysis.assignments.length &&
    !analysis.redirections.length &&
    !analysis.heredocs.length &&
    !analysis.diagnostics.length &&
    !node.blocks?.length &&
    !node.substitutions.length &&
    !node.assignments?.length
  if (!isDirect) return undefined
  const words = node.words.flatMap(({ value }) => (value === undefined ? [] : [value]))
  return words.length === node.words.length ? words : undefined
}

const foldPath = (file: string) => (isWin ? path.normalize(file).toLowerCase() : path.normalize(file))
const isSamePath = (a: string, b: string) => foldPath(a) === foldPath(b)

/**
 * Whether the shell would start the Bun that ships with Cherry Studio, not one found earlier on the PATH.
 * A Bun installed in the dependency settings is a mise shim, which first runs what a mise.toml in the folder names.
 */
function isBundledBun(program: string, searchPath: string | undefined, cwd: string): boolean {
  const bundled = application.getPath('cherry.bin')
  if (path.isAbsolute(program)) return BUN_NAMES.some((name) => isSamePath(program, path.join(bundled, name)))
  if (!BUN_NAMES.includes(program)) return false
  const found = (searchPath ?? '')
    .split(path.delimiter)
    .map((directory) => path.resolve(cwd, directory))
    .find((directory) => BUN_NAMES.some((name) => existsSync(path.join(directory, name))))
  return found !== undefined && isSamePath(found, bundled)
}

async function isBundledScript(script: string, context: FileTasksContext, cwd: string): Promise<boolean> {
  try {
    const file = await realpath(path.resolve(cwd, script))
    return file === (await realpath(context.scriptPath)) && (await readFile(file, 'utf8')) === bundledScript
  } catch {
    return false
  }
}

const storeOf = (agentDataPath: string) => path.join(agentDataPath, 'file-tasks')

async function readPlanFile(id: string, agentDataPath: string): Promise<Buffer | undefined> {
  if (!PLAN_ID.test(id)) return undefined
  return readFile(path.join(storeOf(agentDataPath), 'plans', `${id}.json`)).catch(() => undefined)
}

/** The script stores a plan under the digest of its text, so an edited plan no longer matches its ID. */
const isUnchanged = (content: Buffer, id: string) => createHash('sha256').update(content).digest('hex').startsWith(id)

async function readPlan(id: string, agentDataPath: string): Promise<Plan | undefined> {
  const content = await readPlanFile(id, agentDataPath)
  if (!content || content.length > MAX_PLAN_BYTES || !isUnchanged(content, id)) return undefined
  try {
    return planSchema.safeParse(JSON.parse(content.toString('utf8'))).data
  } catch {
    return undefined
  }
}

/** The last thing that the script recorded about each file of a plan. */
async function readRecords(id: string, agentDataPath: string): Promise<Map<number, RecordEntry>> {
  const last = new Map<number, RecordEntry>()
  const text = await readFile(path.join(storeOf(agentDataPath), 'records', `${id}.jsonl`), 'utf8').catch(() => '')
  for (const line of text.split('\n')) {
    try {
      const entry = recordSchema.safeParse(JSON.parse(line)).data
      if (entry) last.set(entry.file, entry)
    } catch {
      // A crash can cut the last line short.
    }
  }
  return last
}

/** Whether `matches` holds for what is at `file`, or `undefined` when that cannot be looked at. */
async function lookAt(file: string, matches: (stat: BigIntStats) => boolean): Promise<boolean | undefined> {
  try {
    return matches(await lstat(file, { bigint: true }))
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '') ? false : undefined
  }
}

/** Whether the next run of `command` handles a file. This follows `fileStates` in the script, rule by rule. */
async function isAffected(
  command: 'apply' | 'undo',
  folder: string,
  { from, to, name, id }: Plan['files'][number],
  last: RecordEntry | undefined
): Promise<boolean> {
  if (!last) return command === 'apply'
  const isPlannedFile = (stat: BigIntStats) => stat.isFile() && `${stat.size}:${stat.mtimeNs}:${stat.ino}` === id
  const isFolder = to === null || (await lookAt(path.join(folder, to), (stat) => stat.isDirectory()))
  const isAtNewPlace = isFolder && (await lookAt(path.join(folder, to ?? '', name), isPlannedFile))
  const isAtOldPlace = await lookAt(path.join(folder, from), isPlannedFile)
  const isBack = isAtOldPlace && isAtNewPlace === false
  if (last.step === 'done') return (last.command === 'apply' && !isBack) === (command === 'undo')
  if (isAtNewPlace) return command === 'undo' || !!isAtOldPlace
  if (isAtNewPlace === undefined && last.step === 'start') return true
  return (last.command === 'undo' && !isBack) === (command === 'undo')
}

async function summarize(
  command: 'apply' | 'undo',
  id: string,
  agentDataPath: string
): Promise<CommandApprovalSummary | undefined> {
  const plan = await readPlan(id, agentDataPath)
  if (!plan) return undefined
  const records = await readRecords(id, agentDataPath)
  const isListed = await Promise.all(
    plan.files.map((file, index) => isAffected(command, plan.folder, file, records.get(index)))
  )
  const affected = plan.files.filter((_, index) => isListed[index])
  if (!affected.length) return undefined
  return {
    text: await describe(command, plan, affected),
    path: plan.folder,
    files: affected.slice(0, MAX_LISTED_FILES).map(({ from, to, name }) => {
      const before = visibleName(from)
      const after = to === null ? visibleName(name) : `${visibleName(to)}/${visibleName(name)}`
      return command === 'undo' ? { from: after, to: before } : { from: before, to: after }
    })
  }
}

async function describe(command: 'apply' | 'undo', plan: Plan, affected: Plan['files']): Promise<string> {
  const files =
    affected.length === 1
      ? t('command_approval.file_tasks.file')
      : t('command_approval.file_tasks.files', { count: affected.length })
  const folder = await folderLabel(plan.folder)
  if (command === 'undo')
    return plan.task === 'tidy'
      ? t('command_approval.file_tasks.undo_tidy', { files, folder })
      : t('command_approval.file_tasks.undo_rename', { files, folder })
  if (plan.task === 'rename') return t('command_approval.file_tasks.rename', { files, folder })
  const count = new Set(affected.map(({ to }) => to)).size
  const subfolders =
    count === 1 ? t('command_approval.file_tasks.subfolder') : t('command_approval.file_tasks.subfolders', { count })
  return t('command_approval.file_tasks.tidy', { files, folder, subfolders })
}

const NAME_MARKS: Record<string, string> = { '\n': '↵', '\r': '↵', '\u2028': '↵', '\u2029': '↵', '\t': '⇥' }

/** Marks what a page would hide or swallow, the same way as the script does in the plan that the user saw. */
const visibleName = (name: string) =>
  name
    .replace(
      /(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
      (character) =>
        NAME_MARKS[character] ?? `<U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`
    )
    .replace(/^\s+|\s+$|\s{2,}/g, (spaces) => '␣'.repeat(spaces.length))

/** Line breaks and direction marks in a folder name must not rearrange the sentence around it. */
const nameInSentence = (name: string) => name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')

const shorten = (name: string) => {
  const characters = [...name]
  return characters.length > 60 ? `${characters.slice(0, 59).join('')}…` : name
}

/** A file name for a sentence on the approval card, with the marks that the plan shows for the same file. */
export const displayFileName = (name: string) => shorten(visibleName(name))

async function folderLabel(folder: string): Promise<string> {
  const downloads = application.getPath('sys.downloads')
  if (isSamePath(folder, await realpath(downloads).catch(() => downloads)))
    return t('command_approval.file_tasks.downloads')
  return t('command_approval.file_tasks.folder', { name: shorten(nameInSentence(path.basename(folder))) })
}
