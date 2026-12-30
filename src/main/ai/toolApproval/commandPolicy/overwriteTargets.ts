/** Reads from a command's arguments which existing files it would replace. */
import { isWin } from '@main/core/platform'

import type { CommandWord } from './commandParser'
import type { CommandSemantics } from './commandSemantics'
import { ANY, LISTED, nameOf, type Texts } from './outsideWorkspaceMove'

export interface FileWrite {
  /** The written file; undefined when only running the command can tell. */
  target: Texts
  /** Names the files get when `target` is a directory. */
  names?: Texts[]
  /** Fills or mirrors the directory `target` with files that are not known. */
  tree?: boolean
  /** Replaces a link at `target` instead of writing through it. */
  keepsLink?: boolean
}

interface Argument {
  raw: string
  texts: Texts
  /** Separator that attaches a PowerShell word to the one before it. */
  joint?: ',' | ':'
}
type Reader = (args: readonly Argument[]) => FileWrite[]

/** The names that `sources` get inside a directory. */
function namesOf(sources: readonly Texts[]): Texts[] {
  return sources.map(
    (source) =>
      source?.map((text) => {
        const name = (isWin ? /[^\\/]*$/ : /[^/]*$/).exec(text)![0]
        // `dir/`, `.` and `..` stand for what the directory holds.
        return !name || /^\.\.?$/.test(name) || name.includes(LISTED) ? ANY : name
      }) ?? [ANY]
  )
}

function commonStart([first, ...others]: readonly string[]): string {
  let length = first.length
  for (const other of others) while (!other.startsWith(first.slice(0, length))) length--
  return first.slice(0, length)
}

interface OptionSpec {
  /** Short options that take a value. */
  short?: string
  /** Short options whose value, if any, is part of the same word. */
  attached?: string
  /** Long options that take a value. */
  long?: readonly string[]
  /** Other long options that matter, or that are known to take no value. */
  flags?: readonly string[]
  /** BSD versions read an option after the first operand as a file name. */
  stopsEarly?: boolean
}

/** Read options as getopt does. */
function readOptions(
  args: readonly Argument[],
  { short = '', attached = '', long = [], flags = [], stopsEarly = false }: OptionSpec
) {
  const names = [...long, ...flags]
  const found: { name: string; value: Texts; certain: boolean }[] = []
  /** The word before is a long option that might take this one as its value. */
  let mayBeValue = false
  const operands: Texts[] = []
  for (let index = 0; index < args.length; index++) {
    const { raw, texts } = args[index]
    // An option can be read even when its attached value cannot.
    const text = texts?.length ? commonStart(texts) : /^["']?([\w=-]*)/.exec(raw)![1]
    if (text === '--') {
      operands.push(...args.slice(index + 1).map((argument) => argument.texts))
      break
    }
    const certain = !mayBeValue && !(stopsEarly && operands.length)
    mayBeValue = false
    if (!/^-./.test(text)) {
      operands.push(texts)
      continue
    }
    if (text.startsWith('--')) {
      const [typed] = text.split('=')
      const name = names.find((known) => known === typed) ?? names.find((known) => known.startsWith(typed)) ?? typed
      const value = text.includes('=')
        ? texts?.map((whole) => whole.slice(typed.length + 1))
        : long.includes(name)
          ? args[++index]?.texts
          : []
      mayBeValue = !names.includes(name) && !text.includes('=')
      found.push({ name, value, certain })
      continue
    }
    for (let offset = 1; offset < text.length; offset++) {
      const takesValue = short.includes(text[offset])
      const endsWord = takesValue || attached.includes(text[offset])
      const hasValue = !texts || texts.every((whole) => whole.length > offset + 1)
      const rest = texts?.map((whole) => whole.slice(offset + 1))
      found.push({
        name: `-${text[offset]}`,
        value: !endsWord ? [] : hasValue || !takesValue ? rest : args[++index]?.texts,
        certain
      })
      if (endsWord) break
    }
  }
  return {
    operands,
    has: (...wanted: string[]) => found.some(({ name }) => wanted.includes(name)),
    /** Whether an option is given for sure; use this for options that keep existing files. */
    surely: (...wanted: string[]) => found.some(({ name, certain }) => certain && wanted.includes(name)),
    values: (...wanted: string[]) => found.filter(({ name }) => wanted.includes(name)).map(({ value }) => value)
  }
}

/** Sources followed by a file or directory that receives them. */
function lastOperand(operands: readonly Texts[]): FileWrite[] {
  const target = operands.at(-1)
  if (operands.length > 1) return [{ target, names: namesOf(operands.slice(0, -1)) }]
  if (!operands.length) return []
  // `file{,.bak}` is one word here but two for the command.
  if (target && !target.some((text) => text.includes(ANY) || text.includes(LISTED)))
    return target.length > 1 ? [{ target: target.slice(-1), names: namesOf([target.slice(0, -1)]) }] : []
  return [{ target }]
}

const isRemote = ({ target }: FileWrite) => target?.every((text) => /^[^/]*:/.test(text)) ?? false

const copy: Reader = (args) => {
  const { operands, has, surely, values } = readOptions(args, {
    short: 'tS',
    long: ['--target-directory', '--suffix'],
    flags: [
      '--no-clobber',
      '--no-target-directory',
      '--update',
      '--parents',
      '--force',
      '--interactive',
      '--remove-destination'
    ]
  })
  const updates = values('--update')
  const keeps = surely('-n', '--no-clobber') || updates.length > 0
  // The last of these options wins, so a mixture can still overwrite.
  const overwrites =
    has('-f', '-i', '-u', '--force', '--interactive', '--remove-destination') ||
    updates.some((value) => value?.[0] !== 'none')
  if (keeps && !overwrites) return []
  const rename = (names?: Texts[]) => (has('--parents') ? [[ANY]] : names)
  const directory = values('-t', '--target-directory')
  if (directory.length) return directory.map((target) => ({ target, names: rename(namesOf(operands)) }))
  return lastOperand(operands).map(({ target, names }) => ({
    target,
    names: has('-T', '--no-target-directory') ? undefined : rename(names)
  }))
}

/** Programs that swap in a new file leave alone what a link at that place leads to. */
const replacing =
  (read: Reader): Reader =>
  (args) =>
    read(args).map((write) => ({ ...write, keepsLink: true }))

const install: Reader = (args) => {
  const { operands, has, values } = readOptions(args, {
    short: 'mogtSfBlNMh',
    long: ['--mode', '--owner', '--group', '--target-directory', '--suffix'],
    flags: ['--directory']
  })
  if (has('-d', '--directory')) return []
  const directory = values('-t', '--target-directory')
  return directory.length ? directory.map((target) => ({ target, names: namesOf(operands) })) : lastOperand(operands)
}

const link: Reader = (args) => {
  const { operands, has, values } = readOptions(args, {
    short: 'tS',
    long: ['--target-directory', '--suffix'],
    flags: ['--force', '--no-dereference', '--no-target-directory']
  })
  if (!has('-f', '-F', '--force')) return []
  const directory = values('-t', '--target-directory')
  if (directory.length) return directory.map((target) => ({ target, names: namesOf(operands), keepsLink: true }))
  // With one operand the link gets that name in the current directory.
  if (operands.length === 1) return [{ target: namesOf(operands)[0], keepsLink: true }]
  const entersLink = !has('-n', '-h', '-T', '--no-dereference', '--no-target-directory')
  return lastOperand(operands).map(({ target, names }) => ({
    target,
    names: entersLink ? names : undefined,
    keepsLink: true
  }))
}

const rsync: Reader = (args) => {
  const { operands, has, surely } = readOptions(args, {
    short: 'efBMT@',
    long: [
      ...['--exclude', '--include', '--filter', '--exclude-from', '--include-from', '--files-from', '--rsh'],
      ...['--rsync-path', '--temp-dir', '--compare-dest', '--copy-dest', '--link-dest', '--backup-dir', '--suffix'],
      ...['--partial-dir', '--max-size', '--min-size', '--max-delete', '--max-alloc', '--block-size', '--bwlimit'],
      ...['--modify-window', '--timeout', '--contimeout', '--port', '--address', '--sockopts', '--password-file'],
      ...['--protocol', '--iconv', '--log-file', '--log-file-format', '--out-format', '--outbuf', '--info', '--debug'],
      ...['--remote-option', '--chmod', '--chown', '--usermap', '--groupmap', '--compress-level', '--compress-choice'],
      ...['--skip-compress', '--checksum-choice', '--checksum-seed', '--stop-after', '--stop-at', '--write-batch']
    ],
    flags: [
      ...['--dry-run', '--list-only', '--ignore-existing', '--relative', '--archive', '--recursive', '--verbose'],
      ...['--delete', '--delete-after', '--delete-before', '--delete-during', '--delete-excluded', '--progress'],
      ...['--human-readable', '--itemize-changes', '--stats', '--checksum', '--compress', '--update', '--partial']
    ]
  })
  const deletes = args.some(({ raw }) => /^["']?--del/.test(raw))
  if (operands.length < 2 || surely('-n', '--dry-run', '--list-only') || (surely('--ignore-existing') && !deletes))
    return []
  return lastOperand(operands)
    .filter((write) => !isRemote(write))
    .map(({ target, names }) =>
      deletes ? { target, tree: true } : { target, names: has('-R', '--relative', '--files-from') ? [[ANY]] : names }
    )
}

const secureCopy: Reader = (args) =>
  lastOperand(readOptions(args, { short: 'cDFiJloPSX' }).operands).filter((write) => !isRemote(write))

const ditto: Reader = (args) => {
  const { operands, has } = readOptions(args, { long: ['--arch', '--bom', '--zlibCompressionLevel'] })
  const target = operands.at(-1)
  if (operands.length < 2) return []
  if (has('-c')) return [{ target }]
  return [has('-x') ? { target, tree: true } : { target, names: [[ANY]] }]
}

const tee: Reader = (args) => {
  const { operands, surely } = readOptions(args, { flags: ['--append'], stopsEarly: true })
  return surely('-a', '--append') ? [] : operands.map((target) => ({ target }))
}

const sed: Reader = (args) => {
  const { operands, has } = readOptions(args, {
    short: 'efl',
    attached: 'i',
    long: ['--expression', '--file', '--line-length'],
    flags: ['--in-place', '--follow-symlinks']
  })
  if (!has('-i', '--in-place')) return []
  const hasScript = has('-e', '-f', '--expression', '--file')
  // BSD takes the backup suffix as a word of its own.
  const [suffix] = operands
  if (suffix?.length === 1 && (!suffix[0] || (!hasScript && operands.length > 2 && suffix[0].startsWith('.'))))
    operands.shift()
  return operands.slice(hasScript ? 0 : 1).map((target) => ({ target, keepsLink: !has('--follow-symlinks') }))
}

/** The file name at the end of a URL, as curl derives it. */
const urlName = (url: Texts): Texts =>
  url
    ?.map((text) => text.replace(/^[a-z][\w+.-]*:\/\//i, '').replace(/[?#].*$/, ''))
    .flatMap((text) => {
      const name = text.slice(text.lastIndexOf('/') + 1)
      // Curl expands braces and ranges in URLs by itself.
      return !text.includes('/') || !name || /[[{]/.test(name) ? [ANY] : [name]
    })

const curl: Reader = (args) => {
  const { operands, has, surely, values } = readOptions(args, {
    short: 'AbcCdDeEFHKmoPQrtTuUwxXyYz',
    long: [
      ...['--output', '--output-dir', '--dump-header', '--cookie-jar', '--trace', '--trace-ascii', '--stderr'],
      ...['--etag-save', '--libcurl', '--url', '--header', '--data', '--user', '--request']
    ],
    flags: ['--remote-name', '--remote-name-all', '--remote-header-name', '--no-clobber', '--clobber']
  })
  const others = values(
    ...['-c', '-D', '--cookie-jar', '--dump-header', '--trace', '--trace-ascii', '--stderr', '--etag-save', '--libcurl']
  )
  const outputs = values('-o', '--output').map((target) => target?.map((text) => text.replace(/#\d/g, ANY)))
  if (has('-O', '--remote-name', '--remote-name-all')) {
    const urls = [...operands, ...values('--url')]
    outputs.push(...(has('-J', '--remote-header-name') ? [[ANY]] : urls.map(urlName)))
  }
  const [directory] = values('--output-dir').slice(-1)
  const inDirectory = (target: Texts): FileWrite =>
    has('--output-dir') && target?.[0] !== '-' ? { target: directory, names: [target] } : { target }
  const keeps = surely('--no-clobber') && !has('--clobber')
  return [...others.map((target) => ({ target })), ...(keeps ? [] : outputs.map(inDirectory))]
}

const wget: Reader = (args) => {
  const { operands, has, surely, values } = readOptions(args, {
    short: 'OoaPeiBtTwQUlARDIXn',
    long: ['--output-document', '--output-file', '--directory-prefix', '--append-output', '--save-cookies'],
    flags: [
      ...['--recursive', '--mirror', '--page-requisites', '--timestamping'],
      ...['--no-clobber', '--clobber', '--spider', '--no-spider']
    ]
  })
  const logs = values('-o', '--output-file', '--save-cookies').map((target) => ({ target }))
  // `-nc` is `-n` with the value `c`.
  const keeps = surely('--no-clobber', '--spider') || values('-n').some((value) => value?.[0].includes('c'))
  if ((keeps && !has('--clobber', '--no-spider')) || !operands.length) return logs
  const documents = values('-O', '--output-document').map((target) => ({ target }))
  // Otherwise wget picks an unused name, unless it mirrors.
  const mirrors = has('-r', '-m', '-p', '-N', '--recursive', '--mirror', '--page-requisites', '--timestamping')
  if (documents.length || !mirrors) return [...logs, ...documents]
  return [...logs, { target: values('-P', '--directory-prefix').at(-1) ?? ['.'], tree: true }]
}

const TAR_VALUES = 'fCbTXKNVgHIFL'

const tar: Reader = (args) => {
  const bundle = args[0]?.texts?.[0]
  const rest = args.slice(1)
  // `tar czf file` takes the values of the letters from the words that follow.
  const words =
    bundle && /^[a-zA-Z]/.test(bundle)
      ? [
          ...[...bundle].flatMap((letter) => [
            { raw: `-${letter}`, texts: [`-${letter}`] },
            ...(TAR_VALUES.includes(letter) ? rest.splice(0, 1) : [])
          ]),
          ...rest
        ]
      : args
  const { has, surely, values } = readOptions(words, {
    stopsEarly: true,
    short: TAR_VALUES,
    long: ['--file', '--directory', '--files-from', '--exclude-from', '--exclude', '--transform', '--strip-components'],
    flags: [
      ...['--create', '--extract', '--get', '--delete', '--keep-old-files', '--skip-old-files', '--to-stdout'],
      ...['--absolute-names', '--overwrite', '--overwrite-dir', '--unlink-first', '--recursive-unlink'],
      '--keep-newer-files'
    ]
  })
  if (has('-c', '--create', '--delete')) return values('-f', '--file').map((target) => ({ target }))
  if (!has('-x', '--extract', '--get')) return []
  const overwrites = has('-U', '--overwrite', '--unlink-first', '--recursive-unlink', '--keep-newer-files')
  if (surely('-O', '--to-stdout')) return []
  if (surely('-k', '--keep-old-files', '--skip-old-files') && !overwrites) return []
  const directories = values('-C', '--directory')
  // Each `-C` starts from the one before it, and `-P` keeps absolute names.
  if (directories.length > 1 || has('-P', '--absolute-names')) return [{ target: undefined }]
  return [{ target: directories.length ? directories[0] : ['.'], tree: true }]
}

const unzip: Reader = (args) => {
  const { has, surely, values } = readOptions(args, { short: 'dxP' })
  if (surely('-n', '-l', '-p', '-c', '-t', '-z', '-Z', '-v')) return []
  return [{ target: has('-d') ? values('-d').at(-1) : ['.'], tree: true }]
}

const sevenZip: Reader = (args) => {
  const { operands } = readOptions(args, {})
  const switches = args.map(({ raw, texts }) => ({ text: texts?.[0] ?? raw, texts }))
  if (['a', 'u', 'd'].includes(operands[0]?.[0] ?? '')) return [{ target: operands[1] }]
  if (!['x', 'e'].includes(operands[0]?.[0] ?? '')) return []
  if (switches.some(({ text }) => /^-(?:aos|so)$/.test(text))) return []
  const output = switches.find(({ text }) => text.startsWith('-o'))
  return [{ target: output ? output.texts?.map((text) => text.slice(2)) : ['.'], tree: true }]
}

/** `gzip -f` and its relatives replace a file next to the one they are given. */
const compress: Reader = (args) => {
  const { operands, has, surely, values } = readOptions(args, {
    short: 'SoT',
    long: ['--suffix'],
    flags: ['--force', '--stdout']
  })
  if (!has('-f', '--force')) return []
  // `zstd -o` names a file even when `-c` is given too.
  const kept = surely('-c', '-t', '-l', '--stdout')
  return [...(kept ? [] : operands), ...values('-o')].map((target) => ({ target }))
}

const zip: Reader = (args) =>
  readOptions(args, { short: 'xibtnP' })
    .operands.slice(0, 1)
    .map((target) => ({ target }))

const windowsCopy: Reader = (args) => {
  const isSwitch = ({ raw }: Argument) => /^\/[a-z]+(?::.*)?$/i.test(raw)
  if (args.some(({ raw }) => /^\/l$/i.test(raw))) return []
  const target = args.filter((argument) => !isSwitch(argument))[1]
  return target ? [{ target: target.texts, tree: true }] : []
}

const READERS: Readonly<Record<string, Reader>> = {
  ...{
    cp: copy,
    gcp: copy,
    install: replacing(install),
    ginstall: replacing(install),
    ln: link,
    gln: link,
    rsync: replacing(rsync),
    scp: secureCopy,
    ditto: replacing(ditto)
  },
  ...{ tee, gtee: tee, sed, gsed: sed, curl, wget, tar, gtar: tar, bsdtar: tar, unzip, zip },
  ...{ '7z': sevenZip, '7za': sevenZip, '7zz': sevenZip, '7zr': sevenZip, robocopy: windowsCopy, xcopy: windowsCopy },
  ...{
    gzip: replacing(compress),
    gunzip: replacing(compress),
    bzip2: replacing(compress),
    bunzip2: replacing(compress),
    xz: replacing(compress),
    unxz: replacing(compress)
  },
  ...{ zstd: replacing(compress), unzstd: replacing(compress) }
}

/** PowerShell parameters that take a value; the first match completes an abbreviation. */
const VALUE_PARAMETERS = [
  ...['path', 'literalpath', 'destination', 'destinationpath', 'filepath', 'outfile', 'name', 'value', 'itemtype'],
  ...['encoding', 'erroraction', 'errorvariable', 'exclude', 'include', 'inputobject', 'filter', 'credential'],
  ...['stream', 'source', 'delimiter', 'depth', 'width', 'variable', 'compressionlevel', 'outvariable', 'outbuffer'],
  ...['pipelinevariable', 'warningaction', 'warningvariable', 'informationaction', 'informationvariable'],
  'progressaction'
]
const SWITCH_PARAMETERS = [
  ...['append', 'noclobber', 'whatif', 'confirm', 'force', 'update', 'recurse', 'passthru', 'nonewline'],
  'notypeinformation'
]
const PARAMETER_ALIASES: Readonly<Record<string, string>> = {
  ...{ pspath: 'literalpath', lp: 'literalpath', type: 'itemtype', nti: 'notypeinformation', wi: 'whatif' },
  ...{ cf: 'confirm', ea: 'erroraction', ev: 'errorvariable', wa: 'warningaction', wv: 'warningvariable' },
  ...{
    ov: 'outvariable',
    ob: 'outbuffer',
    pv: 'pipelinevariable',
    infa: 'informationaction',
    iv: 'informationvariable'
  }
}

function readParameters(args: readonly Argument[]) {
  const named = new Map<string, Texts>()
  const positional: Texts[] = []
  let add = (_: Texts) => {}
  for (let index = 0; index < args.length; index++) {
    const { raw, texts, joint } = args[index]
    if (joint === ',') {
      add(texts)
      continue
    }
    const typed = /^-([a-z]+)(?::(.*))?$/is.exec(raw)
    if (!typed) {
      const position = positional.push(texts) - 1
      add = (more) => (positional[position] = positional[position] && more && [...positional[position], ...more])
      continue
    }
    const short = typed[1].toLowerCase()
    const startsWithShort = (name: string) => name.startsWith(short)
    const name =
      PARAMETER_ALIASES[short] ??
      VALUE_PARAMETERS.find(startsWithShort) ??
      SWITCH_PARAMETERS.find(startsWithShort) ??
      short
    const next = args[index + 1]
    const attached = typed[2] ? texts?.map((text) => text.slice(typed[1].length + 2)) : undefined
    if (VALUE_PARAMETERS.includes(name)) {
      if (!typed[2]) index++
      named.set(name, typed[2] ? attached : next?.texts)
      add = (more) => {
        const known = named.get(name)
        named.set(name, known && more && [...known, ...more])
      }
      continue
    }
    if (!typed[2] && next?.joint === ':') index++
    const setting = typed[2] || (next?.joint === ':' ? next.raw : '$true')
    // A switch can be turned off, or set to a value that only running the command can tell.
    if (!/^\$false$/i.test(setting)) named.set(name, /^\$true$/i.test(setting) ? [] : undefined)
  }
  const bind = (...slots: string[][]) => {
    const rest = [...positional]
    // A named argument leaves its position to the next parameter.
    return slots.map((names) => {
      const name = names.find((candidate) => named.has(candidate))
      if (name) return { texts: named.get(name) }
      return rest.length ? { texts: rest.shift() } : undefined
    })
  }
  /** Whether a switch is on for sure; use this for switches that keep existing files. */
  const surely = (...names: string[]) => names.some((name) => named.get(name)?.length === 0)
  return { bind, named, surely, has: (...names: string[]) => names.some((name) => named.has(name)) }
}

type CmdletReader = (parameters: ReturnType<typeof readParameters>) => FileWrite[]
const PATH = ['literalpath', 'path']

const toPath =
  (...names: string[]): CmdletReader =>
  ({ bind, surely }) =>
    surely('append', 'noclobber') ? [] : [{ target: bind(names)[0]?.texts }]

const CMDLETS: Readonly<Record<string, CmdletReader>> = {
  'copy-item': ({ bind }) => {
    const [source, target] = bind(PATH, ['destination'])
    return [{ target: target ? target.texts : ['.'], names: namesOf([source?.texts]) }]
  },
  'set-content': toPath(...PATH),
  'out-file': toPath('filepath', ...PATH),
  'tee-object': (parameters) => (parameters.has('variable') ? [] : toPath('filepath', ...PATH)(parameters)),
  'export-csv': toPath(...PATH),
  'export-clixml': toPath(...PATH),
  'invoke-webrequest': ({ named, has }) => (has('outfile') ? [{ target: named.get('outfile') }] : []),
  'start-bitstransfer': ({ bind }) => {
    const [source, target] = bind(['source'], ['destination'])
    return [{ target: target ? target.texts : ['.'], names: [urlName(source?.texts) ?? [ANY]] }]
  },
  'expand-archive': ({ bind, has }) =>
    has('force') ? [{ target: bind(PATH, ['destinationpath'])[1]?.texts ?? ['.'], tree: true }] : [],
  'compress-archive': ({ bind, has }) => {
    const target = bind(PATH, ['destinationpath'])[1]?.texts
    // The cmdlet adds a missing extension.
    return has('force', 'update') ? [{ target: target?.flatMap((text) => [text, `${text}.zip`]) }] : []
  },
  'new-item': ({ bind, named, has }) => {
    const [parent] = bind(['path'])
    if (!has('force') || /^dir/i.test(named.get('itemtype')?.[0] ?? '')) return []
    return has('name')
      ? [{ target: parent ? parent.texts : ['.'], names: [named.get('name')] }]
      : [{ target: parent?.texts }]
  }
}
const CMDLET_ALIASES: Readonly<Record<string, string>> = {
  ...{ cp: 'copy-item', sc: 'set-content', tee: 'tee-object', epcsv: 'export-csv', ni: 'new-item' },
  ...{ iwr: 'invoke-webrequest', irm: 'invoke-webrequest', 'invoke-restmethod': 'invoke-webrequest' },
  ...{ curl: 'invoke-webrequest', wget: 'invoke-webrequest' }
}

const cmdletOf = (command: CommandSemantics) => {
  if (command.node.dialect !== 'powershell') return undefined
  return CMDLETS[CMDLET_ALIASES[nameOf(command)] ?? nameOf(command)]
}

/** Whether a command can write files that its arguments name. */
export function canOverwrite(command: CommandSemantics): boolean {
  return Object.hasOwn(READERS, nameOf(command)) || cmdletOf(command) !== undefined
}

/** Read the arguments, with the paths that `find`, `fd` or `xargs` fills in. */
function readArguments(command: CommandSemantics, expand: (word: CommandWord) => Texts, filled: Texts): Argument[] {
  const { node, wrappers } = command
  const xargs = wrappers.find(({ executable }) => executable === 'xargs')
  const executed = node.pipeline.includes(':exec:')
  let placeholder: RegExp | string | undefined
  if (executed) placeholder = /\{(?:\/\/|\/?\.|\/)?\}/
  else if (xargs) {
    const index = xargs.args.findIndex((option) => /^(?:-[IJi]|--replace)/.test(option))
    const option = xargs.args[index] ?? ''
    const attached = option.replace(/^(?:-[IJi]|--replace=?)/, '')
    const token = attached || (/^-[IJ]$/.test(option) ? xargs.args[index + 1] : '{}')
    if (option) placeholder = token
  }
  let isFilled = false
  let end = 0
  const args = command.args.map((word): Argument => {
    const between = node.raw.slice(end - node.range.start, word.range.start - node.range.start + 1)
    end = word.range.end
    const joint = node.dialect === 'powershell' ? /^\s*([,:])/.exec(between)?.[1] : undefined
    const texts = expand(word)?.flatMap((text) => {
      const parts = placeholder ? text.split(placeholder) : [text]
      if (parts.length < 2) return [text]
      isFilled = true
      return parts.length > 2 ? [undefined] : (filled?.map((path) => parts.join(path)) ?? [undefined])
    })
    return {
      raw: word.raw,
      texts: texts?.every((text) => text !== undefined) ? texts : undefined,
      ...(joint ? { joint: joint as Argument['joint'] } : {})
    }
  })
  // Without a placeholder the paths come last.
  if ((xargs && !placeholder) || (executed && !isFilled)) args.push({ raw: '', texts: filled })
  return args
}

/** The files that `command` replaces if they exist. `filled` are the paths that another command passes to it. */
export function fileWrites(
  command: CommandSemantics,
  expand: (word: CommandWord) => Texts,
  filled: Texts
): FileWrite[] {
  const args = readArguments(command, expand, filled)
  const cmdlet = cmdletOf(command)
  const parameters = cmdlet && readParameters(args)
  if (parameters?.surely('whatif')) return []
  // Outside Windows, names such as `cp` and `tee` run the program instead of the cmdlet.
  return [
    ...(parameters ? cmdlet(parameters) : []),
    ...(Object.hasOwn(READERS, nameOf(command)) ? READERS[nameOf(command)](args) : [])
  ]
}
