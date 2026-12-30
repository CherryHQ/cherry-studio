/**
 * Finds a command or redirection that could overwrite an existing file outside the workspace.
 *
 * New files are fine. A target that cannot be resolved without running the command counts as existing.
 */
import { lstat, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

import { application } from '@application'
import { isWin } from '@main/core/platform'
import { canonicalizePathForContainment, foldPathSegment, isSameOrInside } from '@main/utils/file'

import type { CommandAnalysis, CommandRange, CommandRedirection } from './commandParser'
import type { CommandSemantics } from './commandSemantics'
import {
  ANY,
  changesOwnDirectory,
  createsLink,
  everyPath,
  fileSuppliers,
  followPath,
  followShell,
  inRepeatedBlock,
  listedPaths,
  MAX_PATH_STEPS,
  type MoveScope,
  type ShellPlace,
  type ShellStep,
  type Texts
} from './outsideWorkspaceMove'
import { canOverwrite, type FileWrite, fileWrites } from './overwriteTargets'

export interface OverwriteScope extends MoveScope {
  /** The Agent's own data directory, which it may change without asking. */
  agentDataPath?: string
}
export interface OverwriteHit {
  evidence: string
  range: CommandRange
}

/** Targets that no file receives. */
const DEVICE = /^(?:-|\/dev\/(?:null|stdout|stderr|stdin|tty|fd\/\d+|(?:tcp|udp)\/.*))$/

/** The file a redirection empties before writing, if any. */
function redirectWrite({ operator, target }: CommandRedirection, { expand }: ShellPlace): FileWrite | undefined {
  // `>>` keeps what the file holds.
  if (!target || !/^(?:[\d*]?>\|?|&>|>&)$/.test(operator)) return undefined
  // `2>&1` and `> >(command)` name no file.
  if (operator === '>&' && /^\d+-?$/.test(target.raw)) return undefined
  if (/^(?:[\d*]>&\d|\$null|[<>]\(.*)$/is.test(target.raw)) return undefined
  // zsh reads `>! file` as `>| file`.
  return { target: target.raw === '!' ? undefined : expand(target) }
}

const isMissing = (error: NodeJS.ErrnoException) => error.code === 'ENOENT' || error.code === 'ENOTDIR'
const isDirectory = (location: string) =>
  stat(location).then(
    (entry) => entry.isDirectory(),
    () => false
  )

/** The real location of a directory, which may not exist yet; undefined when that is ambiguous. */
const canonical = (directory: string) => canonicalizePathForContainment(directory, { allowMissing: true })

/** Decides which locations may be overwritten without asking. */
async function overwriteRule(root: string | undefined, agentDataPath: string | undefined) {
  const systemTemp = application.getPath('sys.temp')
  const [home, realTemp, sharedTemp, agentParent] = await Promise.all([
    canonical(application.getPath('sys.home')),
    canonical(systemTemp),
    canonical(application.getPath('sys.temp.shared')),
    agentDataPath && canonical(path.dirname(agentDataPath))
  ])
  // A misconfigured temporary directory must not open up the user's files.
  const temporary = [realTemp, sharedTemp].filter(
    (directory): directory is string => !!directory && !!home && !isSameOrInside(home, directory)
  )
  // Cherry Studio keeps backups in progress in the temporary directory, and a profile can lie there too.
  const own = await Promise.all(
    (['app.temp', 'app.userdata', 'app.session', 'cherry.home'] as const).map(async (key) => {
      const directory = application.getPath(key)
      return (await canonical(directory)) ?? path.resolve(directory)
    })
  )
  // The last two are named from their parents, so that replacing one with a link opens nothing else.
  const open = [
    root,
    agentParent && path.join(agentParent, path.basename(agentDataPath!)),
    realTemp && path.join(realTemp, path.relative(systemTemp, application.getPath('feature.sandbox.temp')))
  ].filter((directory): directory is string => !!directory)
  const folded = own.map(foldPathSegment)
  const touchesOwn = (location: string) => {
    const name = foldPathSegment(location)
    return folded.some((directory) => isSameOrInside(name, directory) || isSameOrInside(directory, name))
  }
  /** Whether everything at and below `location` may be overwritten. */
  const acceptsAll = (location: string) =>
    open.some((directory) => isSameOrInside(location, directory)) ||
    (temporary.some((directory) => isSameOrInside(location, directory)) && !touchesOwn(location))

  const accepts = async (location: string): Promise<boolean> => {
    // A short Windows name can hide what the location is.
    if (!(isWin && location.includes('~')) && acceptsAll(location)) return true
    const entry = await lstat(location).catch((error: NodeJS.ErrnoException) =>
      isMissing(error) ? 'missing' : undefined
    )
    if (!entry || entry === 'missing') return entry === 'missing'
    const parent = await realpath(entry.isSymbolicLink() ? path.dirname(location) : location).catch(() => undefined)
    return (
      parent !== undefined && acceptsAll(entry.isSymbolicLink() ? path.join(parent, path.basename(location)) : parent)
    )
  }
  return { accepts, acceptsAll }
}

export async function findOutsideWorkspaceOverwrite(
  allCommands: readonly CommandSemantics[],
  analysis: CommandAnalysis,
  { cwd, workspacePath = cwd, agentDataPath }: OverwriteScope
): Promise<{ readsFiles: boolean; hit?: OverwriteHit }> {
  // Nested shell code already asks through the inline-interpreter rule.
  const commands = allCommands.filter(({ node }) => node.range.source === 0)
  if (!commands.some(canOverwrite) && !analysis.redirections.some(({ operator }) => operator.includes('>')))
    return { readsFiles: false }
  const { dialect = 'bash' } = analysis.sources[0]
  const [root, start] = await Promise.all([workspacePath && canonical(workspacePath), cwd && canonical(cwd)])
  // The shell may know its directory by a name that goes through a symlink.
  const initial = cwd ? [...new Set([start || path.resolve(cwd), path.resolve(cwd)])] : undefined
  const { accepts, acceptsAll } = await overwriteRule(root, agentDataPath)
  const budget = { steps: MAX_PATH_STEPS }
  const follow = (absolute: string, keepsLink = false, accept: typeof accepts = accepts) =>
    followPath(absolute, root, budget, { accepts: accept, acceptsAll, keepsLink })
  let readsFiles = false
  /** A link made by this script may lead anywhere, so later paths cannot be followed. */
  let linksOutside = false
  let lastWrite: ShellStep | undefined

  /** Whether every place that `write` can reach may be overwritten. */
  const allows = ({ target, names, tree, keepsLink }: FileWrite, directories: Texts) =>
    everyPath(target, directories, dialect, (absolute) =>
      follow(absolute, keepsLink, async (location) => {
        if (tree) return acceptsAll(location) || follow(location + path.sep + ANY, keepsLink)
        if (!names || !(await isDirectory(location))) return accepts(location)
        for (const name of names.flatMap((texts) => texts ?? [ANY]))
          if (!(await follow(location + path.sep + name, keepsLink))) return false
        return true
      })
    )

  const filledPaths = (command: CommandSemantics, { expand }: ShellPlace) => {
    const suppliers = fileSuppliers(command, commands)
    return suppliers && listedPaths(suppliers, expand)
  }

  /** Whether a link that this command makes could lead to a file that may not be overwritten. */
  const leadsOutside = async (link: CommandSemantics, { directories, expand }: ShellPlace) => {
    const operands = link.args.filter(({ raw }) => !raw.startsWith('-')).map((word) => expand(word))
    const place = operands.at(-1)?.[0]
    const namesPlace = /^g?ln$/.test(link.executable) && !link.args.some(({ raw }) => /^-(?:[a-zA-Z]*t|-t)/.test(raw))
    if (namesPlace && operands.length > 1) operands.pop()
    // The kernel reads a relative link from where the link is.
    const bases = place ? ['', `${place}/`, `${path.posix.dirname(place)}/`] : ['']
    for (const operand of operands)
      for (const base of bases) {
        const texts = operand?.map((text) => (path.isAbsolute(text) ? text : base + text))
        if (
          !(await everyPath(texts, directories, dialect, (absolute) =>
            follow(absolute, false, async (at) => acceptsAll(at))
          ))
        )
          return true
      }
    return false
  }

  const hit = await followShell(commands, analysis, initial, async (step, place) => {
    const { command, redirect } = step
    const found = {
      evidence: (redirect?.raw ?? command!.node.raw).slice(0, 2048),
      range: (redirect ?? command!.node).range
    }
    const writes = redirect
      ? [redirectWrite(redirect, place)]
      : canOverwrite(command!)
        ? fileWrites(command!, place.expand, filledPaths(command!, place))
        : []
    for (const write of writes) {
      if (!write || write.target?.every((text) => !text || DEVICE.test(text) || (isWin && /^nul$/i.test(text))))
        continue
      readsFiles = true
      lastWrite = step
      const directories = command && changesOwnDirectory(command) ? undefined : place.directories
      if (linksOutside || !(await allows(write, directories))) return found
    }
    if (command && createsLink(command) && (await leadsOutside(command, place))) {
      readsFiles = linksOutside = true
      if (lastWrite && inRepeatedBlock(lastWrite, step)) return found
    }
    return undefined
  })
  return { readsFiles, hit }
}
