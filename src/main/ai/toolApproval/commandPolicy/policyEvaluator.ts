import { loggerService } from '@logger'
import { t } from '@main/i18n'
import { joinCommandRuleLabels } from '@shared/ai/commandApproval'
import type { CommandApprovalSummary } from '@shared/data/types/uiParts'

import { detectBuiltinDestructiveCommand } from './builtinDestructiveDetector'
import bundledPolicy from './command-policy.json'
import {
  type CommandAnalysis,
  type CommandDialect,
  type CommandHeredoc,
  type CommandRange,
  type CommandRedirection,
  type CommandWord,
  type ExecutableCommand,
  initializeCommandParser,
  MAX_COMMAND_NESTING,
  parseCommandSyntax
} from './commandParser'
import {
  canonicalOption,
  type CommandSemantics,
  discardsGitWorktree,
  executedCommandWords,
  findHeredocConsumer,
  interpretCommand,
  isStdinForwardingCat,
  redirectionTargetsCommand,
  sharesPipeline
} from './commandSemantics'
import { type FileTasksCall, type FileTasksContext, inspectFileTasksCall } from './fileTasks'
import { findOutsideWorkspaceMove, movesFiles } from './outsideWorkspaceMove'
import { findOutsideWorkspaceOverwrite, type OverwriteScope } from './outsideWorkspaceOverwrite'
import { commandPolicySchema, type CommandPolicyRule, type CommandSelector } from './policySchema'

export interface CommandPolicyInput extends OverwriteScope {
  command: string
  dialect: CommandDialect
  builtinRole?: string
  /** Present when this shell can run the script of the `cherry-file-tasks` skill. */
  fileTasks?: FileTasksContext
}
export interface CommandPolicyHit {
  ruleId: string
  reasonCode: CommandPolicyRule['reasonCode']
  evidence: string
  range?: CommandRange
}
export interface CommandPolicyDecision {
  effect: 'allow' | 'ask' | 'deny'
  revision: string
  hits: CommandPolicyHit[]
  reason?: string
  /** What the invocation does, when Main can tell. */
  summary?: CommandApprovalSummary
  /** The decision read the file system, so it holds only for this check. */
  dependsOnFiles?: boolean
  /**
   * Set when the command names the script of the `cherry-file-tasks` skill. `report` and `change` are one direct call
   * of the unchanged script on the bundled Bun, whose output never holds file contents.
   */
  fileTasksCall?: FileTasksCall['kind']
}

const logger = loggerService.withContext('CommandPolicy')
const defaultSnapshot = commandPolicySchema.safeParse(bundledPolicy)
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash'])
const OUTPUT_REDIRECT_OPERATORS = new Set(['>', '>>', '>|', '>&', '&>', '&>>'])
const INTERPRETERS = new Set([
  ...SHELLS,
  'node',
  'nodejs',
  'python',
  'python3',
  'py',
  'powershell',
  'pwsh',
  'ruby',
  'perl'
])

const ruleReasons = {
  'builtin-destructive-command': () => t('command_approval.builtin-destructive-command'),
  'container-removal': () => t('command_approval.container-removal'),
  'disk-operation': () => t('command_approval.disk-operation'),
  'download-to-shell': () => t('command_approval.download-to-shell'),
  'file-tasks': () => t('command_approval.file-tasks'),
  'file-tasks-unseen-plan': () => t('command_approval.file-tasks-unseen-plan'),
  'find-deletion': () => t('command_approval.find-deletion'),
  'forced-overwrite': () => t('command_approval.forced-overwrite'),
  'git-discard-worktree': () => t('command_approval.git-discard-worktree'),
  'git-executable-configuration': () => t('command_approval.git-executable-configuration'),
  'git-force-push': () => t('command_approval.git-force-push'),
  'git-refspec-rewrite': () => t('command_approval.git-refspec-rewrite'),
  'home-path': () => t('command_approval.home-path'),
  'inline-interpreter': () => t('command_approval.inline-interpreter'),
  'mass-process-termination': () => t('command_approval.mass-process-termination'),
  'outside-workspace-move': () => t('command_approval.outside-workspace-move'),
  'outside-workspace-overwrite': () => t('command_approval.outside-workspace-overwrite'),
  'package-publish': () => t('command_approval.package-publish'),
  'permanent-deletion': () => t('command_approval.permanent-deletion'),
  'privilege-escalation': () => t('command_approval.privilege-escalation'),
  'recursive-permissions': () => t('command_approval.recursive-permissions'),
  'service-mutation': () => t('command_approval.service-mutation'),
  truncation: () => t('command_approval.truncation')
} satisfies Record<CommandPolicyRule['reasonCode'], () => string>

export function commandRuleLabel(reasonCode: CommandPolicyRule['reasonCode']): string {
  return ruleReasons[reasonCode]()
}

export function matchesCommandSelector(selector: CommandSelector, command: CommandSemantics): boolean {
  if (!selector.executables.includes(command.executable)) return false
  if (selector.subcommands?.some((part, index) => command.subcommands[index] !== part)) return false
  const has = (option: string) => command.options.has(canonicalOption(command, option))
  return (
    (!selector.options?.allOf || selector.options.allOf.every(has)) &&
    (!selector.options?.anyOf || selector.options.anyOf.some(has)) &&
    (!selector.options?.noneOf || !selector.options.noneOf.some(has))
  )
}

function isOutputOnlyRedirection(redirection: CommandRedirection): boolean {
  return OUTPUT_REDIRECT_OPERATORS.has(redirection.operator) && !/^0+[<>]/.test(redirection.raw.trimStart())
}

function appendSource(
  analysis: CommandAnalysis,
  text: string,
  dialect: CommandDialect,
  depth: number,
  origin?: CommandRange
): CommandSemantics[] {
  const source = analysis.sources.length
  analysis.sources.push({ text, dialect, ...(origin ? { origin } : {}) })
  if (depth > MAX_COMMAND_NESTING || source >= 64) {
    analysis.diagnostics.push({ reason: 'nesting-limit', range: origin ?? { start: 0, end: text.length, source } })
    return []
  }
  const parsed = parseCommandSyntax(text, dialect, source)
  if (parsed.hasPowerShellAssignment) analysis.hasPowerShellAssignment = true
  analysis.assignments.push(...parsed.assignments)
  analysis.variables?.push(...(parsed.variables ?? []))
  analysis.redirections.push(...parsed.redirections)
  analysis.heredocs.push(...parsed.heredocs)
  analysis.diagnostics.push(...parsed.diagnostics)
  const commands: CommandSemantics[] = []
  const visit = (node: ExecutableCommand) => {
    const command = interpretCommand(node)
    if (!command) {
      const [name, ...args] = node.words.map(({ value }) => value)
      const inspection =
        (['command', 'builtin'].includes(name ?? '') && ['-v', '-V'].includes(args[0] ?? '')) ||
        (name === 'env' &&
          args.every(
            (value) =>
              value !== undefined &&
              (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value) || ['-i', '--ignore-environment', '-0', '--null'].includes(value))
          )) ||
        (args.length === 0 && ['command', 'builtin'].includes(name ?? ''))
      if (!inspection) analysis.diagnostics.push({ reason: 'unresolved-wrapper', range: node.range })
      return
    }
    commands.push(command)
    if (command.incomplete) analysis.diagnostics.push({ reason: 'incomplete-command', range: node.range })
    if (command.inline?.code !== undefined && ['bash', 'powershell'].includes(command.inline.language))
      commands.push(
        ...appendSource(
          analysis,
          command.inline.code,
          command.inline.language as CommandDialect,
          depth + 1,
          command.inline.word.range
        )
      )
    // `find -exec` runs an argv of its own; give it a separate pipeline so it is not read as stdin.
    for (const [index, words] of executedCommandWords(command).entries()) {
      const execPipeline = `${node.pipeline}:exec:${index}`
      visit({ ...node, pipeline: execPipeline, pipelines: [execPipeline], words })
    }
  }
  for (const node of parsed.commands) {
    node.id = analysis.commands.length
    analysis.commands.push(node)
    visit(node)
  }
  const shells = commands.filter(
    (command) => command.node.range.source === source && SHELLS.has(command.executable) && !command.inline
  )
  const directStdinCommands = new Set<ExecutableCommand>()
  for (const heredoc of parsed.heredocs) {
    const resolved = findHeredocConsumer(parsed, heredoc)
    const consumer = resolved && commands.find(({ node }) => node === resolved.node)
    if (
      !consumer ||
      !INTERPRETERS.has(consumer.executable) ||
      consumer.args.some(({ value }) => value !== undefined && value !== '-' && !value.startsWith('-'))
    )
      continue
    if (heredoc.owner === consumer.node.range.start) directStdinCommands.add(consumer.node)
    consumer.inline = {
      language: SHELLS.has(consumer.executable)
        ? 'bash'
        : consumer.executable === 'pwsh'
          ? 'powershell'
          : consumer.executable,
      code: heredoc.body,
      word: { raw: heredoc.body, value: heredoc.body, quoted: heredoc.quoted, range: heredoc.range }
    }
    if (consumer.inline.language === 'bash' || consumer.inline.language === 'powershell')
      commands.push(...appendSource(analysis, heredoc.body, consumer.inline.language, depth + 1, heredoc.range))
  }
  for (const command of shells) {
    const pipelineRedirects = parsed.redirections.filter((redirect) =>
      redirectionTargetsCommand(parsed, redirect, command.node)
    )
    let hasUnresolvedInput = false
    for (const redirect of pipelineRedirects) {
      if (redirect.operator === '<<<') {
        if (redirect.owner === command.node.range.start) directStdinCommands.add(command.node)
        if (redirect.target?.value !== undefined) {
          command.inline = { language: 'bash', code: redirect.target.value, word: redirect.target }
          commands.push(...appendSource(analysis, redirect.target.value, 'bash', depth + 1, redirect.range))
        } else {
          hasUnresolvedInput = true
        }
      } else if (!isOutputOnlyRedirection(redirect)) {
        hasUnresolvedInput = true
      }
    }
    const upstream = commands.filter(
      (other) =>
        other !== command &&
        other.node.range.end <= command.node.range.start &&
        sharesPipeline(other.node, command.node)
    )
    if (
      hasUnresolvedInput ||
      (!command.inline && commands.some((other) => other !== command && sharesPipeline(other.node, command.node))) ||
      (command.inline &&
        !directStdinCommands.has(command.node) &&
        upstream.some((other) => !isStdinForwardingCat(other)))
    ) {
      analysis.diagnostics.push({ reason: 'unresolved-interpreter-input', range: command.node.range })
    }
  }
  return commands
}

function matchesDetector(
  name: string,
  command: CommandSemantics,
  commands: readonly CommandSemantics[],
  analysis: CommandAnalysis
): boolean {
  const executable = command.executable
  const args = command.args.map(({ value, raw }) => value ?? raw)
  switch (name) {
    case 'find-deletion': {
      if (!['find', 'fd'].includes(executable)) return false
      const valueOptions = new Set([
        '-name',
        '-iname',
        '-path',
        '-ipath',
        '-regex',
        '-iregex',
        '-type',
        '-size',
        '-user',
        '-group',
        '-maxdepth',
        '-mindepth'
      ])
      for (let index = 0; index < args.length; index++) {
        if (valueOptions.has(args[index])) {
          index++
          continue
        }
        if (args[index] === '-delete') return true
        if (
          ['-exec', '-execdir', '-x', '--exec'].includes(args[index]) &&
          ['rm', 'unlink', 'shred'].includes(args[index + 1])
        )
          return true
      }
      return false
    }
    case 'disk-operation':
      return ['dd', 'mkfs', 'diskutil', 'fdisk', 'parted'].includes(executable) || executable.startsWith('mkfs.')
    case 'git-refspec-rewrite':
      return (
        executable === 'git' &&
        command.subcommands[0] === 'push' &&
        (command.options.has('--mirror') ||
          command.options.has('--delete') ||
          command.options.has('-d') ||
          command.operands.some((operand) => operand.startsWith('+') || operand.startsWith(':')))
      )
    case 'git-discard-worktree':
      return discardsGitWorktree(command)
    case 'mass-process-termination':
      return (
        ['killall', 'pkill'].includes(executable) ||
        (executable === 'kill' && args.includes('-9') && args.includes('-1'))
      )
    case 'service-mutation': {
      if (!['launchctl', 'systemctl', 'crontab', 'service'].includes(executable)) return false
      const operation =
        executable === 'service'
          ? args.filter((arg) => !arg.startsWith('-'))[1]
          : (command.subcommands[0] ?? args.find((arg) => !arg.startsWith('-')))
      return !operation || !/^(?:status|list[\w-]*|show|is-[\w-]+|cat|print)$/.test(operation)
        ? !command.options.has('-l') && !command.options.has('--status-all')
        : false
    }
    case 'container-removal': {
      if (!['docker', 'podman'].includes(executable)) return false
      const [group, operation] = command.subcommands
      if (['rm', 'rmi', 'prune'].includes(group)) return true
      return (
        ['system', 'container', 'image', 'volume', 'network', 'builder'].includes(group) &&
        ['rm', 'prune'].includes(operation)
      )
    }
    case 'home-path': {
      const words = [
        ...command.node.words,
        ...analysis.redirections
          .filter(({ pipeline }) => pipeline === command.node.pipeline)
          .flatMap(({ target }) => (target ? [target] : []))
      ]
      return words.some(
        ({ raw, quoted, value }) =>
          (!quoted && raw.startsWith('~/')) ||
          (value === undefined && !raw.startsWith("'") && /\$(?:HOME|\{HOME\})\//.test(raw))
      )
    }
    case 'privilege-escalation':
      return command.elevated
    case 'download-to-shell':
      return (
        INTERPRETERS.has(executable) &&
        commands.some(
          (other) => sharesPipeline(other.node, command.node) && ['curl', 'wget'].includes(other.executable)
        )
      )
    case 'inline-interpreter':
      return command.inline !== undefined
    case 'git-executable-configuration': {
      if (executable !== 'git') return false
      if (command.gitGlobalOptions.has('--exec-path') || command.gitGlobalOptions.has('--config-env')) return true
      if (
        [...command.node.words, ...(command.node.assignments ?? [])].some(({ raw }) =>
          /^(?:GIT_SSH_COMMAND|GIT_CONFIG(?:_[A-Z_]+)?)=/.test(raw)
        )
      )
        return true
      return command.gitConfigurations.some((config) =>
        /^(?:alias\.[^=]+=!|core\.(?:sshcommand|hookspath|pager|editor)=|diff\.external=|credential\.helper=|filter\.[^.]+\.(?:clean|smudge|process)=|pager\.)/i.test(
          config
        )
      )
    }
    default:
      return false
  }
}

function applies(rule: CommandPolicyRule, role: string | undefined): boolean {
  return !rule.appliesTo || (role !== undefined && (rule.appliesTo.builtinRoles as readonly string[]).includes(role))
}

/** An unknown option before the subcommand matters only when a rule could select a word after it. */
function hidesSelectedSubcommand(command: CommandSemantics, rules: readonly CommandPolicyRule[]): boolean {
  if (!command.uncertainSubcommand) return false
  const selected = new Set(
    rules.flatMap(({ selector }) =>
      selector.kind === 'command' && selector.subcommands && selector.executables.includes(command.executable)
        ? [selector.subcommands[0]]
        : []
    )
  )
  return command.args.some(({ value }) => value !== undefined && selected.has(value))
}

/**
 * Every command an invocation runs, including wrapped, substituted and nested-shell commands.
 * `complete` is false when any part could not be resolved, so a caller can fail closed.
 */
export async function resolveInvocationCommands(
  command: string,
  dialect: CommandDialect
): Promise<{
  commands: CommandSemantics[]
  assignments: CommandWord[]
  redirections: CommandRedirection[]
  heredocs: CommandHeredoc[]
  complete: boolean
  hasPowerShellAssignment: boolean
}> {
  await initializeCommandParser()
  const analysis: CommandAnalysis = {
    sources: [],
    commands: [],
    assignments: [],
    redirections: [],
    heredocs: [],
    diagnostics: []
  }
  const commands = appendSource(analysis, command, dialect, 0)
  return {
    commands,
    assignments: analysis.assignments,
    redirections: analysis.redirections,
    heredocs: analysis.heredocs,
    complete: analysis.diagnostics.length === 0,
    hasPowerShellAssignment: !!analysis.hasPowerShellAssignment
  }
}

/** Folds the whole invocation before callers may execute any constituent command. */
export async function evaluateCommandPolicy(
  input: CommandPolicyInput,
  document: unknown = bundledPolicy
): Promise<CommandPolicyDecision> {
  const snapshot = document === bundledPolicy ? defaultSnapshot : commandPolicySchema.safeParse(document)
  if (!snapshot.success) {
    logger.error('Invalid command policy snapshot', { issues: snapshot.error.issues })
    return { effect: 'deny', revision: 'invalid', hits: [], reason: t('command_approval.configuration_error') }
  }
  const { revision, rules, auto } = snapshot.data
  try {
    await initializeCommandParser()
  } catch (error) {
    logger.error('Command parser assets could not be loaded', error as Error)
    return { effect: 'deny', revision, hits: [], reason: t('command_approval.configuration_error') }
  }
  try {
    const analysis: CommandAnalysis = {
      sources: [],
      commands: [],
      assignments: [],
      variables: [],
      redirections: [],
      heredocs: [],
      diagnostics: []
    }
    const commands = appendSource(analysis, input.command, input.dialect, 0)
    const outsideMove = await findOutsideWorkspaceMove(commands, analysis, input)
    const overwrite = await findOutsideWorkspaceOverwrite(commands, analysis, input)
    const fileTasks = rules.some(
      (rule) =>
        rule.selector.kind === 'detector' && rule.selector.name === 'file-tasks' && applies(rule, input.builtinRole)
    )
      ? await inspectFileTasksCall(input.command, commands, analysis, input.fileTasks, input.cwd)
      : undefined
    if (fileTasks?.kind === 'report')
      return { effect: 'allow', revision, hits: [], dependsOnFiles: true, fileTasksCall: 'report' }
    for (const command of commands)
      if (hidesSelectedSubcommand(command, rules))
        analysis.diagnostics.push({ reason: 'incomplete-command', range: command.node.range })
    const hits: (CommandPolicyHit & { effect: 'ask' | 'deny' })[] = []
    for (const rule of rules) {
      if (!applies(rule, input.builtinRole)) continue
      if (rule.selector.kind === 'detector' && rule.selector.name === 'builtin-destructive-command') {
        // Every nested source is analyzed as written; the legacy detector resolves its own nesting.
        for (const [source, entry] of analysis.sources.entries()) {
          const script =
            entry.dialect === 'powershell' ? `powershell -Command '${entry.text.replace(/'/g, "'\\''")}'` : entry.text
          if (detectBuiltinDestructiveCommand(script)) {
            hits.push({
              effect: rule.effect,
              ruleId: rule.id,
              reasonCode: rule.reasonCode,
              evidence: entry.text.slice(0, 2048),
              range: entry.origin ?? { start: 0, end: entry.text.length, source }
            })
            break
          }
        }
        continue
      }
      if (rule.selector.kind === 'detector' && rule.selector.name === 'outside-workspace-overwrite') {
        if (overwrite.hit)
          hits.push({ effect: rule.effect, ruleId: rule.id, reasonCode: rule.reasonCode, ...overwrite.hit })
        continue
      }
      const command = commands.find((candidate) =>
        rule.selector.kind === 'command'
          ? matchesCommandSelector(rule.selector, candidate)
          : rule.selector.name === 'outside-workspace-move'
            ? candidate === outsideMove
            : rule.selector.name === 'file-tasks'
              ? candidate === fileTasks?.command
              : rule.selector.name === 'file-tasks-unseen-plan'
                ? fileTasks?.unseenPlan && candidate === fileTasks.command
                : matchesDetector(rule.selector.name, candidate, commands, analysis)
      )
      if (!command && rule.selector.kind === 'detector' && rule.selector.name === 'home-path') {
        const redirect = analysis.redirections.find(
          ({ target }) =>
            target &&
            ((!target.quoted && target.raw.startsWith('~/')) ||
              (target.value === undefined && !target.raw.startsWith("'") && /\$(?:HOME|\{HOME\})\//.test(target.raw)))
        )
        if (redirect)
          hits.push({
            effect: rule.effect,
            ruleId: rule.id,
            reasonCode: rule.reasonCode,
            evidence: redirect.raw,
            range: redirect.range
          })
      }
      if (command)
        hits.push({
          effect: rule.effect,
          ruleId: rule.id,
          reasonCode: rule.reasonCode,
          evidence: command.node.raw.slice(0, 2048),
          range: command.node.range
        })
    }
    const effect = hits.some((hit) => hit.effect === 'deny')
      ? 'deny'
      : hits.length
        ? 'ask'
        : analysis.diagnostics.length
          ? auto.incompleteAnalysisDecision
          : auto.defaultDecision
    const relevant = hits.filter((hit) => hit.effect === effect)
    return {
      effect,
      revision,
      hits: relevant.map(({ ruleId, reasonCode, evidence, range }) => ({ ruleId, reasonCode, evidence, range })),
      ...(fileTasks?.summary ? { summary: fileTasks.summary } : {}),
      ...(fileTasks ? { fileTasksCall: fileTasks.kind } : {}),
      ...(fileTasks || commands.some(movesFiles) || overwrite.readsFiles ? { dependsOnFiles: true } : {}),
      ...(effect !== 'allow'
        ? {
            reason: relevant.length
              ? joinCommandRuleLabels(relevant.map(({ reasonCode }) => commandRuleLabel(reasonCode)))
              : t('command_approval.incomplete')
          }
        : {})
    }
  } catch (error) {
    // A failure on one input is unsupported analysis, not a broken policy.
    logger.error('Command policy could not analyze an invocation', error as Error)
    return { effect: 'ask', revision, hits: [], reason: t('command_approval.incomplete') }
  }
}
