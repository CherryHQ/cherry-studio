/**
 * Fixed script behind the `cherry-file-tasks` skill. Runs on the bundled Bun with Node built-ins only.
 *
 * Contract:
 * - It never overwrites or deletes a file and never follows a link.
 * - About a file it prints only its name, size, date and whether it is a duplicate. Everything else it
 *   prints is a count or a fixed code, so contents, hashes and system messages never reach the model.
 * - A plan is stored under the digest of its own text. Main and this script both recompute the digest.
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'

const MAX_FILES = 500
/**
 * The shell tool cuts output off at 50 KB, and the model gets only an excerpt of more than 20,000 characters.
 * `costOf` counts both, so output within this limit arrives whole.
 */
const MAX_OUTPUT = 36_000
const costOf = (text) => Math.max(Buffer.byteLength(text), 2 * text.length)
const MAX_INPUT_BYTES = 4_000_000
const MAX_COMPARE_MS = 60_000
const LARGE_FILE_BYTES = 10_000_000n
/** How many names the user reads: per subfolder, per list and in a table of old and new places. */
const EXAMPLES = 5
const MAX_LISTED = 20
const MAX_ROWS = 60
const COPY =
  'Copy the text between the two JSON lines into your reply, unchanged. Write no JSON and no other file names or paths.'
const isWindows = process.platform === 'win32'

const DOWNLOADING =
  /\.(?:crdownload|part|partial|download|downloading|opdownload|filepart|aria2|!ut|bc!|td|tdl|xltd|qkdownloading|tmp)$/i
const SYSTEM_FILES = new Set(['desktop.ini', 'thumbs.db', 'ehthumbs.db', 'icon\r'])
const RESERVED_NAMES = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i

const TEXT = {
  zh: {
    tidyList: '整理清单',
    renameList: '改名对照表',
    invoices: '发票汇总',
    listHeader: ['文件', '原来的位置', '现在的位置', '结果'],
    moved: '已移动',
    renamed: '已改名',
    kept: '未处理',
    sheetHeader: ['日期', '项目', '合计', '税额', '来源文件名'],
    check: '需要核对',
    sum: '合计',
    plan: {
      tidy: (files, subfolders) =>
        `把 ${files} 个文件移到 ${subfolders} 个子文件夹。不删除，不覆盖，之后可以放回原处。`,
      rename: (files) => `给 ${files} 个文件改名。不删除，不覆盖，之后可以改回原来的名字。`,
      tidyHeader: ['子文件夹', '数量', '文件举例'],
      renameHeader: ['原来的名字', '新名字'],
      largest: '占用空间最大的文件',
      duplicates: (count) => `重复文件（${count} 个，内容和另一个更早的文件相同）`,
      staying: (count) => `留在原处的文件（${count} 个）`,
      unlisted: (count) => `还有 ${count} 个没有列在这里。`,
      remaining: (files, count) => `这一轮只处理最早的 ${files} 个文件，还剩 ${count} 个。`
    },
    result: {
      tidied: (files, subfolders) => `已把 ${files} 个文件移到 ${subfolders} 个子文件夹。没有删除或覆盖任何文件。`,
      renamed: (files) => `已给 ${files} 个文件改名。没有删除或覆盖任何文件。`,
      putBack: (files) => `已把 ${files} 个文件放回原处。没有删除或覆盖任何文件。`,
      stopped: (done, left, why) =>
        `中途停下了：完成了 ${done} 个文件，还有 ${left} 个没有动。没有删除或覆盖任何文件。原因：${why}。`,
      status: (files, moved, restored, waiting) =>
        `这份计划一共 ${files} 个文件：已完成 ${moved} 个，已放回 ${restored} 个，还没处理 ${waiting} 个。`,
      unclear: (count) => `有 ${count} 个文件没法核对，因为子文件夹打不开。`,
      moved: '已经完成的文件',
      movedHeader: ['原来的名字', '现在的位置'],
      left: (count) => `没有动的文件（${count} 个）`,
      foldersLeft: (count) => `有 ${count} 个子文件夹没有移除，里面可能还有别的文件。`,
      remaining: (count) => `还有 ${count} 个文件要在下一轮处理。`,
      undo: '想放回原处时，说一声就行。',
      list: '清单写明了每个文件原来在哪、现在在哪',
      noList: '这次没有写成清单文件。',
      reasons: {
        in_use: '正在被使用',
        changed: '计划之后有改动',
        name_taken: '名字已被占用',
        still_downloading: '还在下载',
        no_permission: '没有权限',
        missing: '已经不在了',
        disk_full: '磁盘满了',
        read_only_volume: '这个磁盘不能写入',
        path_too_long: '路径太长',
        folder_name_taken: '子文件夹的名字已被占用',
        folder_replaced: '原来的子文件夹被换掉了',
        unsupported_volume: '这个磁盘不支持安全地移动文件',
        unexpected: '出现了意外的问题'
      }
    },
    invoiceReply: {
      done: (rows, total, tax) => `表格做好了：${rows} 张发票，合计 ${total}，税额 ${tax}。`,
      missing: '看不清的金额没有算进去。',
      check: (count) => `标黄的格子有 ${count} 个，请对照发票核对。`,
      csv: '这次没有写成 Excel，是一个 CSV 文件；要核对的格子写在「需要核对」一列。',
      sheet: '表格'
    },
    marks: '文件名里的 `␣` 表示空格，`↵` 表示换行，`⇥` 表示制表符，`<U+…>` 表示看不见的字符。',
    location: '位置',
    colon: '：',
    comma: '、',
    more: ' 等'
  },
  en: {
    tidyList: 'Tidy list',
    renameList: 'Rename list',
    invoices: 'Invoices',
    listHeader: ['File', 'Original location', 'Current location', 'Result'],
    moved: 'Moved',
    renamed: 'Renamed',
    kept: 'Not changed',
    sheetHeader: ['Date', 'Item', 'Total', 'Tax', 'Source file'],
    check: 'Needs checking',
    sum: 'Total',
    plan: {
      tidy: (files, subfolders) =>
        `Files to move: ${files}. Subfolders: ${subfolders}. Nothing is deleted or overwritten, and it can be undone.`,
      rename: (files) => `Files to rename: ${files}. Nothing is deleted or overwritten, and it can be undone.`,
      tidyHeader: ['Subfolder', 'Files', 'Examples'],
      renameHeader: ['Old name', 'New name'],
      largest: 'Largest files',
      duplicates: (count) => `Duplicates (${count}, each with the same contents as an older file)`,
      staying: (count) => `Staying where they are (${count})`,
      unlisted: (count) => `Not listed here: ${count} more.`,
      remaining: (files, count) => `This round covers the oldest ${files} files. Left for later: ${count}.`
    },
    result: {
      tidied: (files, subfolders) =>
        `Files moved: ${files}. Subfolders: ${subfolders}. Nothing was deleted or overwritten.`,
      renamed: (files) => `Files renamed: ${files}. Nothing was deleted or overwritten.`,
      putBack: (files) => `Files put back: ${files}. Nothing was deleted or overwritten.`,
      stopped: (done, left, why) =>
        `This stopped halfway. Files done: ${done}. Files left alone: ${left}. Nothing was deleted or overwritten. Reason: ${why}.`,
      status: (files, moved, restored, waiting) =>
        `Files in this plan: ${files}. Done: ${moved}. Put back: ${restored}. Not done yet: ${waiting}.`,
      unclear: (count) => `Files that could not be checked, because their subfolder does not open: ${count}.`,
      moved: 'Files done so far',
      movedHeader: ['Old name', 'Current place'],
      left: (count) => `Files left alone (${count})`,
      foldersLeft: (count) => `Subfolders not removed, because they may hold other files: ${count}.`,
      remaining: (count) => `Files left for the next round: ${count}.`,
      undo: 'Say so if you want everything put back.',
      list: 'The list shows where each file was and where it is now',
      noList: 'No list file could be written this time.',
      reasons: {
        in_use: 'in use',
        changed: 'changed after the plan',
        name_taken: 'the name is taken',
        still_downloading: 'still downloading',
        no_permission: 'no permission',
        missing: 'no longer there',
        disk_full: 'the disk is full',
        read_only_volume: 'this disk cannot be written to',
        path_too_long: 'the path is too long',
        folder_name_taken: 'the name of a subfolder is taken',
        folder_replaced: 'the subfolder was replaced',
        unsupported_volume: 'this disk does not support moving files safely',
        unexpected: 'something unexpected went wrong'
      }
    },
    invoiceReply: {
      done: (rows, total, tax) => `The sheet is ready. Invoices: ${rows}. Total: ${total}. Tax: ${tax}.`,
      missing: 'Amounts that could not be read are not included.',
      check: (count) => `Yellow cells to check against the invoices: ${count}.`,
      csv: 'This is a CSV file, because no Excel file could be written. The cells to check are in the column "Needs checking".',
      sheet: 'Sheet'
    },
    marks:
      'In file names, `␣` stands for a space, `↵` for a line break, `⇥` for a tab and `<U+…>` for an invisible character.',
    location: 'Location',
    colon: ': ',
    comma: ', ',
    more: ', …'
  }
}

/** An expected failure, reported as a fixed code. */
class Stop extends Error {
  constructor(code, details = {}) {
    super(code)
    this.code = code
    this.details = details
  }
}

const ERROR_CODES = {
  EACCES: 'no_permission',
  EPERM: 'no_permission',
  EBUSY: 'in_use',
  ETXTBSY: 'in_use',
  EEXIST: 'name_taken',
  ENOENT: 'missing',
  ENOSPC: 'disk_full',
  EDQUOT: 'disk_full',
  EROFS: 'read_only_volume',
  ENAMETOOLONG: 'path_too_long',
  EXDEV: 'other_volume',
  ENOTSUP: 'unsupported_volume',
  EOPNOTSUPP: 'unsupported_volume',
  ENOSYS: 'unsupported_volume'
}
/** These concern one file, so the run goes on without it. Any other failure stops the run. */
const SKIPPABLE = new Set([
  'no_permission',
  'in_use',
  'name_taken',
  'missing',
  'changed',
  'still_downloading',
  'folder_replaced'
])

const codeOf = (error) => (error instanceof Stop ? error.code : (ERROR_CODES[error?.code] ?? 'unexpected'))

// ---------------------------------------------------------------------------------------------------------------------
// Output

const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)

/** Prints rows until the output budget is used up and says how many are left out. */
function printRows(rows, budget) {
  let used = 0
  for (const [index, row] of rows.entries()) {
    used += costOf(`${JSON.stringify(row)}\n`)
    if (used > budget) return print({ not_shown: rows.length - index })
    print(row)
  }
}

const MARKS = { '\n': '↵', '\r': '↵', '\u2028': '↵', '\u2029': '↵', '\t': '⇥' }
/** A name with marks for what a page would hide or swallow. Joiners stay, because emoji and some scripts need them. */
const visibleName = (name) =>
  name
    .replace(
      /(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
      (character) => MARKS[character] ?? `<U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`
    )
    .replace(/^\s+|\s+$|\s{2,}/g, (spaces) => '␣'.repeat(spaces.length))

/** Inline code keeps Markdown from reading anything into a name. */
function inlineCode(text) {
  const runs = text.match(/`+/g) ?? []
  const fence = '`'.repeat(Math.max(0, ...runs.map((run) => run.length)) + 1)
  const space = /^`|`$/.test(text) ? ' ' : ''
  return `${fence}${space}${text}${space}${fence}`
}

/** Text from a document, without what Markdown would read into it. */
const plainText = (text) => visibleName(text).replace(/[\\`*_~[\]<>|$&!#]/g, '\\$&')

/** Collects what the user reads. The model only copies it, because names that it writes out itself come out wrong. */
class Reply {
  #blocks = []
  // The rest is for the JSON lines around the text.
  #budget = MAX_OUTPUT - 4_000
  #hasMarks = false

  constructor(lang) {
    this.text = TEXT[lang]
  }

  /** A name, or a path whose parts are marked one by one. */
  name(name) {
    const visible = name.split('/').map(visibleName).join('/')
    this.#hasMarks ||= visible !== name
    return inlineCode(visible)
  }

  cell(name) {
    return this.name(name).replaceAll('|', '\\|')
  }

  /** The lines that fit in what is left of the output limit. */
  fit(lines) {
    return lines.filter((line) => (this.#budget -= costOf(line)) >= 0)
  }

  add(...blocks) {
    this.#blocks.push(...blocks)
  }

  #addUnlisted(count) {
    if (count > 0) this.add(this.text.plan.unlisted(count))
  }

  addTable(header, rows) {
    this.add([header, header.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n'))
  }

  /** A table of files that stops at the limit and says how many files are left out. */
  addFiles(header, files, cellsOf) {
    const rows = files.slice(0, MAX_ROWS).map(cellsOf)
    const shown = rows.filter((cells) => this.fit([cells.join('')]).length)
    this.addTable(header, shown)
    this.#addUnlisted(files.length - shown.length)
  }

  /** Old and new places, each on one row. */
  addPairs(header, pairs) {
    this.addFiles(header, pairs, (names) => names.map((name) => this.cell(name)))
  }

  /** `entries` holds a name and what to say about it. */
  addList(title, entries) {
    const lines = this.fit(entries.slice(0, MAX_LISTED).map(([name, note = '']) => `- ${this.name(name)}${note}`))
    this.add(`**${title}**`)
    if (lines.length) this.add(lines.join('\n'))
    this.#addUnlisted(entries.length - lines.length)
  }

  addFile(label, file) {
    const { colon, location } = this.text
    this.add(`${label}${colon}${this.name(path.basename(file))}`, `${location}${colon}${this.name(file)}`)
  }

  /** The JSON lines before and after are the only borders, because models also copy lines made just to mark the text. */
  print() {
    if (this.#hasMarks) this.add(this.text.marks)
    process.stdout.write(`\n${this.#blocks.join('\n\n')}\n\n`)
  }
}

const quote = (text) => (text.includes("'") ? `"${text}"` : `'${text}'`)
const commandLine = (...args) => ['bun', quote(process.argv[1]), ...args].join(' ')

function formatSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = Number(bytes)
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit++
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

const pad = (value) => String(value).padStart(2, '0')
function formatDate(ms) {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// ---------------------------------------------------------------------------------------------------------------------
// Files and names

const lstat = (file) => fs.lstatSync(file, { bigint: true })
function lstatOrNull(file) {
  try {
    return lstat(file)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  }
}

/** Changes when a file is edited or replaced, and stays the same when it is moved or renamed. */
const identity = (stat) => `${stat.size}:${stat.mtimeNs}:${stat.ino}`
/** A file that takes up no disk space is stored in the cloud. Opening it could download it. */
const isCloudOnly = (stat) => stat.size > 4096n && stat.blocks === 0n
const isFileWith = (stat, id) => stat !== null && stat.isFile() && identity(stat) === id
/** Tells a folder from another one that has its name later. Contents do not matter. */
const folderIdentity = (stat) => `${stat.ino}:${stat.birthtimeNs}`

/** Whether `matches` holds for what is at `file`, or `null` when that cannot be looked at. */
function lookAt(file, matches) {
  try {
    const stat = lstatOrNull(file)
    return stat !== null && matches(stat)
  } catch {
    return null
  }
}

/** File systems may treat names as equal that differ only in case or Unicode form. */
const foldName = (name) => name.normalize('NFC').toUpperCase().toLowerCase()

/** Checks a name chosen by the model. Every system gets the Windows rules, so results can be copied anywhere. */
function isPlainName(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 200 &&
    Buffer.byteLength(name) <= 255 &&
    // oxlint-disable-next-line no-control-regex -- control characters are not allowed in file names
    !/[\u0000-\u001f\u007f<>:"/\\|?*]/.test(name) &&
    !/^[.\s]|[.\s]$/.test(name) &&
    !RESERVED_NAMES.test(name)
  )
}

/** An existing name read back from a stored plan: one path component and nothing else. */
const isComponent = (name) =>
  typeof name === 'string' &&
  name !== '' &&
  name !== '.' &&
  name !== '..' &&
  !/[/\0]/.test(name) &&
  !(isWindows && /[\\:]/.test(name))

const extensionOf = (name) => /\.tar\.[a-z0-9]+$/i.exec(name)?.[0] ?? path.extname(name)
const tooLong = (file) => (isWindows ? file.length > 259 : Buffer.byteLength(file) > 1000)

const isDownloading = (name, names) =>
  DOWNLOADING.test(name) || names.has(foldName(`${name}.part`)) || names.has(foldName(`${name}.aria2`))

const foldPath = (file) => (process.platform === 'linux' ? file : foldName(file))
const samePath = (a, b) => foldPath(a) === foldPath(b)
const isInside = (file, root) =>
  samePath(file, root) || foldPath(file).startsWith(foldPath(root.endsWith(path.sep) ? root : root + path.sep))

function realOrNull(file) {
  try {
    return file ? fs.realpathSync(file) : null
  } catch {
    return null
  }
}

/** The disk root, the home folder itself, system folders and Cherry Studio's own data are off limits. */
function assertAllowedFolder(folder) {
  const home = realOrNull(os.homedir())
  const exact = [path.parse(folder).root, home, home && path.dirname(home)]
  const trees = [process.env.CHERRY_STUDIO_USER_DATA_DIR, home && path.join(home, '.cherrystudio')]
  if (isWindows) {
    const { SystemRoot, ProgramFiles, ProgramData, APPDATA, LOCALAPPDATA } = process.env
    trees.push(SystemRoot, ProgramFiles, process.env['ProgramFiles(x86)'], ProgramData, APPDATA)
    if (!isInside(folder, realOrNull(os.tmpdir()) ?? os.tmpdir())) trees.push(LOCALAPPDATA)
  } else {
    exact.push(
      '/Users',
      '/home',
      '/Volumes',
      '/mnt',
      '/media',
      '/private',
      '/var',
      '/private/var',
      '/tmp',
      '/private/tmp'
    )
    trees.push('/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/etc', '/private/etc', '/dev', '/opt')
    trees.push('/lib', '/lib64', '/boot', '/proc', '/sys', '/root', '/cores', home && path.join(home, 'Library'))
  }
  if (
    exact.some((file) => file && samePath(folder, file)) ||
    trees.some((file) => file && isInside(folder, realOrNull(file) ?? file))
  )
    throw new Stop('folder_not_allowed')
}

function openFolder(requested) {
  if (!path.isAbsolute(requested)) throw new Stop('folder_not_found')
  let folder
  try {
    folder = fs.realpathSync(requested)
    if (!fs.statSync(folder).isDirectory()) throw new Stop('folder_not_found')
  } catch (error) {
    const code = codeOf(error)
    throw new Stop(code === 'no_permission' ? 'folder_no_permission' : 'folder_not_found')
  }
  assertAllowedFolder(folder)
  return folder
}

function listFolder(folder) {
  try {
    return fs.readdirSync(folder)
  } catch (error) {
    throw new Stop(codeOf(error) === 'no_permission' ? 'folder_no_permission' : 'folder_not_found')
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Stored scans, requests, plans and records

function storePath(kind, name) {
  const root = process.env.CHERRY_STUDIO_AGENT_DATA_DIR
  if (!root || !path.isAbsolute(root)) throw new Stop('not_available')
  const directory = path.join(root, 'file-tasks', kind)
  fs.mkdirSync(directory, { recursive: true })
  return path.join(directory, name)
}

const digestOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 32)
const newId = () => randomBytes(4).toString('hex')

function readStored(kind, name, missing, broken) {
  const file = storePath(kind, name)
  let text
  try {
    if (fs.statSync(file).size > MAX_INPUT_BYTES) throw new Stop(broken)
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    throw error instanceof Stop ? error : new Stop(codeOf(error) === 'missing' ? missing : broken)
  }
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ''))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Stop(broken)
    return { text, value }
  } catch {
    throw new Stop(broken)
  }
}

const SCAN_ID = /^[0-9a-f]{8}$/

function readScan(id) {
  if (!SCAN_ID.test(id)) throw new Stop('scan_not_found')
  return readStored('scans', `${id}.json`, 'scan_not_found', 'scan_broken').value
}

/** Reads a stored plan and rejects anything `plan` could not have written. */
function readPlan(id) {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Stop('plan_not_found')
  const { text, value: plan } = readStored('plans', `${id}.json`, 'plan_not_found', 'plan_broken')
  if (digestOf(text) !== id) throw new Stop('plan_changed')
  const valid =
    ['tidy', 'rename'].includes(plan.task) &&
    Object.hasOwn(TEXT, plan.lang) &&
    typeof plan.folder === 'string' &&
    Array.isArray(plan.files) &&
    plan.files.length > 0 &&
    plan.files.length <= MAX_FILES &&
    plan.files.every(
      (file) =>
        isComponent(file?.from) &&
        isComponent(file.name) &&
        typeof file.id === 'string' &&
        (plan.task === 'tidy' ? isPlainName(file.to) && file.name === file.from : file.to === null)
    ) &&
    (plan.rest === undefined || (Number.isInteger(plan.rest?.files) && SCAN_ID.test(plan.rest.scan)))
  if (!valid) throw new Stop('plan_broken')
  if (openFolder(plan.folder) !== plan.folder) throw new Stop('folder_not_found')
  return plan
}

const sourceOf = (plan, file) => path.join(plan.folder, file.from)
const targetOf = (plan, file) => path.join(plan.folder, ...(file.to === null ? [] : [file.to]), file.name)
/** The new place as shown to the user, relative to the folder. */
const targetLabel = (file) => (file.to === null ? file.name : `${file.to}/${file.name}`)

/** The record of what `apply` and `undo` did. A line is written before and after each move. */
class Journal {
  constructor(planId) {
    this.file = storePath('records', `${planId}.jsonl`)
    this.last = new Map()
    /** The identity of each subfolder that `apply` created, by name. */
    this.folders = new Map()
    this.exists = fs.existsSync(this.file)
    if (!this.exists) return
    for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
      // A crash can cut the last line short.
      let entry
      try {
        entry = JSON.parse(line)
      } catch {
        continue
      }
      if (Number.isInteger(entry?.file)) this.last.set(entry.file, entry)
      if (typeof entry?.folder === 'string') this.folders.set(entry.folder, entry.id)
    }
  }

  write(entry) {
    // The leading line break separates this entry from one that a crash cut short.
    fs.appendFileSync(this.file, `\n${JSON.stringify(entry)}`)
    if (Number.isInteger(entry.file)) this.last.set(entry.file, entry)
    if (typeof entry.folder === 'string') this.folders.set(entry.folder, entry.id)
  }
}

/** Whether the file is in its new place, or `null` when its subfolder does not open. A link there is not followed. */
function isInNewPlace(plan, file) {
  const isFolder = file.to === null || lookAt(path.join(plan.folder, file.to), (stat) => stat.isDirectory())
  return isFolder && lookAt(targetOf(plan, file), (stat) => isFileWith(stat, file.id))
}

/**
 * Where each planned file is now: `waiting` or `restored` at its old place, `moved` to its new one, or `unclear`.
 * Main lists the same files on the approval card, so `isAffected` in `fileTasks.ts` has to follow the same rules.
 */
function fileStates(plan, journal) {
  return plan.files.map((file, index) => {
    const entry = journal.last.get(index)
    if (!entry) return { state: 'waiting' }
    const isUndo = entry.command === 'undo'
    const notMoved = { state: isUndo ? 'restored' : 'waiting' }
    const isAtOldPlace = lookAt(sourceOf(plan, file), (stat) => isFileWith(stat, file.id))
    const isAtNewPlace = isInNewPlace(plan, file)
    // The user may have moved the file back by hand. A place that cannot be looked at leaves the record as it is.
    const isBack = isAtOldPlace && isAtNewPlace === false
    if (entry.step === 'done') return isUndo || isBack ? notMoved : { state: 'moved' }
    // A run that ended between its two lines, or could not finish a file, leaves the answer to the file system.
    if (isAtNewPlace) return { state: 'moved', unfinished: isAtOldPlace }
    if (isAtNewPlace === null && entry.step === 'start') return { state: 'unclear' }
    return isUndo && !isBack ? { state: 'moved' } : notMoved
  })
}

const O_EXLOCK = 0x20
/** macOS lets a file be moved while another app has it locked, so ask for the lock first. This reads nothing. */
function assertNotLocked(file, stat) {
  if (process.platform !== 'darwin' || isCloudOnly(stat)) return
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants
  let handle
  try {
    handle = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_EXLOCK)
  } catch (error) {
    if (error?.code === 'EAGAIN') throw new Stop('in_use')
  } finally {
    if (handle !== undefined) fs.closeSync(handle)
  }
}

/**
 * Moves a file without ever replacing another one: creating the second name fails when it is taken, so the check and
 * the claim are one file system operation. The old name goes only after both names are known to be the same file.
 */
function moveFile(from, to, id) {
  const existing = lstatOrNull(to)
  const stat = lstatOrNull(from)
  if (!isFileWith(stat, id)) throw new Stop(stat ? 'changed' : 'missing')
  assertNotLocked(from, stat)
  // A run that ended halfway leaves the file under both names.
  if (!isFileWith(existing, id)) {
    if (existing) throw new Stop('name_taken')
    // Windows reports a file in use only when its name goes away. Try that before adding a second name.
    if (isWindows) fs.renameSync(from, from)
    fs.linkSync(from, to)
  }
  try {
    if (!isFileWith(lstatOrNull(to), id) || !isFileWith(lstatOrNull(from), id)) throw new Stop('changed')
    fs.unlinkSync(from)
  } catch (error) {
    const [old, added] = [lstatOrNull(from), lstatOrNull(to)]
    if (old && added && old.ino === added.ino && old.dev === added.dev && added.nlink > 1n) fs.unlinkSync(to)
    throw error
  }
}

/** Runs one step per file, keeps the record, and stops at the first failure that is not about a single file. */
function moveAll(command, plan, journal, indexes, moveOne) {
  const skipped = []
  for (const index of indexes) {
    const wasCutOff = journal.last.get(index)?.step === 'start'
    journal.write({ command, file: index, step: 'start' })
    try {
      moveOne(index)
      journal.write({ command, file: index, step: 'done' })
    } catch (error) {
      const code = codeOf(error)
      // A cut-off move stays open in the record until its new place can be looked at. `undo` would miss it otherwise.
      if (!wasCutOff || isInNewPlace(plan, plan.files[index]) !== null)
        journal.write({ command, file: index, step: 'skip', code })
      if (!SKIPPABLE.has(code)) return { skipped, stopped: code }
      skipped.push([index, code])
    }
  }
  return { skipped }
}

// ---------------------------------------------------------------------------------------------------------------------
// scan

/** Marks every copy except the oldest. Returns `null` for files that were not compared. */
function findDuplicates(folder, files) {
  const result = new Map(files.map((file) => [file, false]))
  const deadline = Date.now() + MAX_COMPARE_MS
  const bySize = Map.groupBy(files, (file) => file.stat.size)
  for (const [size, group] of bySize) {
    if (size === 0n || group.length < 2) continue
    const seen = new Set()
    for (const file of group) {
      const hash = isCloudOnly(file.stat) ? null : hashFile(path.join(folder, file.name), deadline)
      if (hash === null) result.set(file, null)
      else if (seen.has(hash)) result.set(file, true)
      else seen.add(hash)
    }
  }
  return result
}

function hashFile(file, deadline) {
  let handle
  try {
    handle = fs.openSync(file, 'r')
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(1 << 20)
    for (;;) {
      if (Date.now() > deadline) return null
      const length = fs.readSync(handle, buffer, 0, buffer.length, null)
      if (length === 0) return hash.digest('hex')
      hash.update(buffer.subarray(0, length))
    }
  } catch {
    return null
  } finally {
    if (handle !== undefined) fs.closeSync(handle)
  }
}

/** Names that Finder hides although they do not start with a dot. Node does not report this mark. */
function listHidden(folder) {
  if (process.platform !== 'darwin') return new Set()
  const options = { encoding: 'utf8', timeout: 20_000, maxBuffer: 64_000_000 }
  const { stdout } = spawnSync('/usr/bin/find', [folder, '-maxdepth', '1', '-flags', '+hidden', '-print0'], options)
  return new Set((stdout ?? '').split('\0').map((file) => path.basename(file)))
}

function scan({ folder: requested, downloads, after, of, from }) {
  if ([requested, downloads, after, of].filter(Boolean).length !== 1 || !of !== !from) throw new Stop('bad_command')
  if (of) return printFiles(of, readScan(of).files, Number(from) - 1, 0)
  const earlier = after ? readScan(after) : undefined
  const source = earlier?.folder ?? (downloads ? process.env.CHERRY_STUDIO_DOWNLOADS_DIR : requested)
  if (!source) throw new Stop('not_available')
  const folder = openFolder(source)
  const names = listFolder(folder)
  const folded = new Set(names.map(foldName))
  const hidden = listHidden(folder)
  const files = []
  const left = { folders: 0, links: 0, hidden: 0, still_downloading: [], no_permission: [] }
  for (const name of names) {
    let stat
    try {
      stat = lstat(path.join(folder, name))
    } catch (error) {
      if (codeOf(error) !== 'missing') left.no_permission.push(name)
      continue
    }
    if (stat.isSymbolicLink()) left.links++
    else if (stat.isDirectory()) left.folders++
    else if (!stat.isFile() || name.startsWith('.') || hidden.has(name) || SYSTEM_FILES.has(name.toLowerCase()))
      left.hidden++
    else if (isDownloading(name, folded)) left.still_downloading.push(name)
    else files.push({ name, stat })
  }
  files.sort((a, b) => Number(a.stat.mtimeNs - b.stat.mtimeNs) || (a.name < b.name ? -1 : 1))
  const duplicates = findDuplicates(folder, files)
  // An earlier round may have moved the original away, so what it found out about copies still counts.
  const knownCopies = new Set(earlier?.copies)
  for (const file of files) if (knownCopies.has(identity(file.stat))) duplicates.set(file, true)
  // Renamed files are still in the folder, so a later round has to leave out what earlier ones listed.
  const done = new Set(earlier ? [...earlier.done, ...(earlier.lists ?? []), ...earlier.files.map(({ id }) => id)] : [])
  const waiting = files.filter((file) => !done.has(identity(file.stat)))

  const id = newId()
  const listed = waiting.slice(0, MAX_FILES).map((file) => ({
    name: file.name,
    id: identity(file.stat),
    size: formatSize(file.stat.size),
    date: formatDate(Number(file.stat.mtimeMs)),
    duplicate: duplicates.get(file) ?? 'not_compared'
  }))
  const remaining = waiting.length - listed.length
  const largest = waiting
    .filter((file) => file.stat.size >= LARGE_FILE_BYTES)
    .sort((a, b) => Number(b.stat.size - a.stat.size))
    .slice(0, 10)
    .map((file) => [file.name, formatSize(file.stat.size), formatDate(Number(file.stat.mtimeMs))])
  const copies = waiting.filter((file) => duplicates.get(file) === true)
  fs.writeFileSync(
    storePath('scans', `${id}.json`),
    JSON.stringify({
      folder,
      files: listed,
      remaining,
      largest,
      done: [...done],
      copies: copies.map((file) => identity(file.stat))
    }),
    { flag: 'wx' }
  )

  const facts = {
    ok: true,
    command: 'scan',
    scan: id,
    folder: path.basename(folder),
    files: waiting.length,
    listed: listed.length,
    remaining,
    duplicates: copies.length,
    not_compared: waiting.filter((file) => duplicates.get(file) === null).length,
    left_alone: {
      folders: left.folders,
      links: left.links,
      hidden: left.hidden,
      still_downloading: left.still_downloading.length,
      no_permission: left.no_permission.length
    }
  }
  print(facts)
  printRows(
    [
      ...left.still_downloading.map((name) => ['still_downloading', name]),
      ...left.no_permission.map((name) => ['no_permission', name])
    ],
    2_000
  )
  if (largest.length) print({ largest })
  if (listed.length) printFiles(id, listed, 0, costOf(JSON.stringify([facts, largest])) + 2_000)
}

/** Prints the files of a round from `start` on. What does not fit is one more call away. */
function printFiles(id, files, start, used) {
  if (!(start >= 0 && start < files.length)) throw new Stop('bad_command')
  let budget = MAX_OUTPUT - 2_000 - used
  let end = start
  print(['id', 'name', 'size', 'modified', 'duplicate'])
  for (const { name, size, date, duplicate } of files.slice(start)) {
    const row = [end + 1, name, size, date, duplicate]
    budget -= costOf(`${JSON.stringify(row)}\n`)
    if (budget < 0) break
    print(row)
    end++
  }
  print({
    next: {
      ...(end < files.length ? { first_see_more_files: commandLine('scan', '--of', id, '--from', end + 1) } : {}),
      write_plan_to: storePath('requests', `${id}.json`),
      then_run: commandLine('plan', '--scan', id)
    }
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// plan

const isFileNumber = (value, files) => Number.isInteger(value) && value >= 1 && value <= files.length

function readNumbers(value, files, where) {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every((item) => isFileNumber(item, files)))
    throw new Stop('unknown_file', { where })
  return value.map((item) => item - 1)
}

function planTidy(request, files) {
  if (!Array.isArray(request.folders) || !request.folders.length || request.folders.length > 50)
    throw new Stop('bad_plan', { where: 'folders' })
  const stay = new Set(readNumbers(request.stay, files, 'stay'))
  const chosen = new Map()
  const rules = request.folders.map((rule, index) => {
    const where = `folders[${index}]`
    if (rule === null || typeof rule !== 'object') throw new Stop('bad_plan', { where })
    if (!isPlainName(rule.name)) throw new Stop('bad_name', { where })
    if (
      rule.types !== undefined &&
      !(Array.isArray(rule.types) && rule.types.every((type) => typeof type === 'string'))
    )
      throw new Stop('bad_plan', { where })
    for (const file of readNumbers(rule.files, files, where)) {
      if (chosen.has(file) && chosen.get(file) !== rule.name) throw new Stop('file_listed_twice', { file: file + 1 })
      chosen.set(file, rule.name)
    }
    const types = new Set((rule.types ?? []).map((type) => type.replace(/^\*?\./, '').toLowerCase()))
    return { name: rule.name, types, duplicates: rule.duplicates === true }
  })
  const copies = rules.find((rule) => rule.duplicates)
  return files.flatMap((file, index) => {
    if (stay.has(index)) return []
    const type = path.extname(file.name).slice(1).toLowerCase()
    const to =
      chosen.get(index) ??
      (file.duplicate === true ? copies?.name : undefined) ??
      rules.find((rule) => (type ? rule.types.has(type) : false))?.name
    return to ? [{ from: file.name, to, name: file.name, id: file.id }] : []
  })
}

function planRename(request, files, taken, isLaterRound) {
  const stay = new Set(readNumbers(request.stay, files, 'stay'))
  if (request.names !== undefined) {
    if (request.names === null || typeof request.names !== 'object' || Array.isArray(request.names))
      throw new Stop('bad_plan', { where: 'names' })
    return Object.entries(request.names).flatMap(([key, name]) => {
      const number = Number(key)
      if (!isFileNumber(number, files)) throw new Stop('unknown_file', { where: 'names' })
      const file = files[number - 1]
      if (!isPlainName(name)) throw new Stop('bad_name', { file: number })
      if (foldName(extensionOf(name)) !== foldName(extensionOf(file.name)))
        throw new Stop('extension_changed', { file: number })
      return stay.has(number - 1) || name === file.name ? [] : [{ from: file.name, to: null, name, id: file.id }]
    })
  }
  const pattern = request.pattern ?? '{date}-{number}'
  if (
    typeof pattern !== 'string' ||
    pattern.split('{number}').length !== 2 ||
    !isPlainName(pattern.replace(/[{}]/g, ''))
  )
    throw new Stop('bad_pattern')

  const candidates = files.flatMap((file, index) => {
    if (stay.has(index)) return []
    const extension = extensionOf(file.name)
    const stem = file.name.slice(0, file.name.length - extension.length)
    const [before, after] = pattern
      .replaceAll('{date}', file.date)
      .replaceAll('{yyyymmdd}', file.date.replaceAll('-', ''))
      .split('{number}')
      .map((part) => part.replaceAll('{name}', () => stem))
    if (!isPlainName(`${before}1${after}${extension}`)) throw new Stop('bad_pattern')
    const number =
      stem.startsWith(before) && stem.endsWith(after) ? stem.slice(before.length, stem.length - after.length) : ''
    // A file that already has the requested name keeps it.
    return /^\d{2,}$/.test(number) ? [] : [{ file, before, after, extension }]
  })
  const used = new Set(taken)
  const renamed = []
  for (const group of Map.groupBy(candidates, ({ before, after }) => `${before}/${after}`).values()) {
    const earlier = isLaterRound ? lastNumber(taken, group[0]) : ''
    let number = Number(earlier)
    const width = Math.max(2, earlier.length, String(number + group.length).length)
    for (const { file, before, after, extension } of group) {
      let name
      do name = `${before}${String(++number).padStart(width, '0')}${after}${extension}`
      while (used.has(foldName(name)))
      used.add(foldName(name))
      renamed.push({ from: file.name, to: null, name, id: file.id })
    }
  }
  return renamed
}

/** The digits of the highest number that earlier rounds gave out for the same pattern, so that this one goes on. */
function lastNumber(taken, { before, after }) {
  const [start, end] = [foldName(before), foldName(after)]
  let last = ''
  for (const name of taken) {
    const digits = name.startsWith(start) ? /^\d{2,}/.exec(name.slice(start.length))?.[0] : undefined
    if (digits && name.slice(start.length + digits.length).startsWith(`${end}.`) && Number(digits) > Number(last))
      last = digits
  }
  return last
}

/** Refuses a plan that would need to replace something or that this system cannot store. */
function checkTargets(folder, moves, taken, numberOf) {
  const conflicts = []
  const folders = new Map()
  const planned = new Set()
  for (const move of moves) {
    if (move.to !== null && !folders.has(foldName(move.to))) {
      const target = path.join(folder, move.to)
      const stat = lstatOrNull(target)
      if (stat && !stat.isDirectory()) throw new Stop('folder_name_taken')
      folders.set(foldName(move.to), { name: move.to, names: new Set(stat ? listFolder(target).map(foldName) : []) })
    }
    const inside = move.to === null ? undefined : folders.get(foldName(move.to))
    // Folder names that differ only in case are the same folder.
    if (inside) move.to = inside.name
    const target = path.join(folder, move.to ?? '', move.name)
    if (tooLong(target)) throw new Stop('path_too_long', { file: numberOf(move) })
    const key = `${move.to === null ? '' : foldName(move.to)}/${foldName(move.name)}`
    if ((inside?.names ?? taken).has(foldName(move.name)) || planned.has(key))
      conflicts.push([numberOf(move), move.from])
    planned.add(key)
  }
  if (conflicts.length) throw new Stop('target_exists', { files: conflicts.slice(0, 20), count: conflicts.length })
}

function plan({ scan: scanId }) {
  if (!scanId) throw new Stop('bad_command')
  const { folder, files, remaining, largest = [], done } = readScan(scanId)
  if (openFolder(folder) !== folder) throw new Stop('folder_not_found')
  const { value: request } = readStored('requests', `${scanId}.json`, 'plan_not_written', 'plan_not_json')
  if (!['tidy', 'rename'].includes(request.task)) throw new Stop('bad_plan', { where: 'task' })
  const lang = Object.hasOwn(TEXT, request.lang) ? request.lang : 'en'

  const taken = new Set(listFolder(folder).map(foldName))
  const moves = request.task === 'tidy' ? planTidy(request, files) : planRename(request, files, taken, done.length > 0)
  // Without the next command, a round in which every file stays would hide the files after it.
  if (!moves.length)
    throw new Stop(
      'nothing_to_do',
      remaining > 0 ? { remaining, next: { next_round: commandLine('scan', '--after', scanId) } } : undefined
    )
  const numbers = new Map(files.map((file, index) => [file.name, index + 1]))
  checkTargets(folder, moves, taken, (move) => numbers.get(move.from))

  // `rest` tells `apply`, and Cherry Studio, that this is not the last round.
  const rest = remaining > 0 ? { scan: scanId, files: remaining } : undefined
  const text = JSON.stringify({ task: request.task, lang, folder, files: moves, rest })
  const id = digestOf(text)
  const file = storePath('plans', `${id}.json`)
  if (!fs.existsSync(file)) fs.writeFileSync(file, text, { flag: 'wx' })

  const moving = new Set(moves.map((move) => move.from))
  const staying = files.filter((entry) => !moving.has(entry.name)).map((entry) => entry.name)
  const copies = files.filter((entry) => entry.duplicate === true).map((entry) => entry.name)
  print({
    ok: true,
    command: 'plan',
    plan: id,
    task: request.task,
    folder: path.basename(folder),
    files: moves.length,
    ...(request.task === 'tidy' ? { subfolders: new Set(moves.map((move) => move.to)).size } : {}),
    staying: staying.length,
    ...(rest ? { remaining } : {})
  })
  printPlan({ task: request.task, lang, moves, staying, copies, largest, scanned: files.length, remaining })
  print({
    next: {
      now: `${COPY} Ask whether the user agrees and end your reply. Nothing has been moved.`,
      after_the_user_agrees: commandLine('apply', '--plan', id)
    }
  })
}

function printPlan({ task, lang, moves, staying, copies, largest, scanned, remaining }) {
  const reply = new Reply(lang)
  const text = reply.text.plan
  if (task === 'tidy') {
    const groups = [...Map.groupBy(moves, (move) => move.to)].map(([to, group]) => [reply.cell(to), group])
    reply.fit(groups.map(([subfolder]) => subfolder))
    const rows = groups.map(([subfolder, group]) => {
      const examples = reply.fit(group.slice(0, EXAMPLES).map((move) => reply.cell(move.from)))
      const more = examples.length < group.length ? reply.text.more : ''
      return [subfolder, group.length, examples.join(reply.text.comma) + more]
    })
    reply.add(text.tidy(moves.length, groups.length))
    reply.addTable(text.tidyHeader, rows)
    if (largest.length)
      reply.addList(
        text.largest,
        largest.map(([name, size, date]) => [name, ` ${size}, ${date}`])
      )
    if (copies.length)
      reply.addList(
        text.duplicates(copies.length),
        copies.map((name) => [name])
      )
  } else {
    reply.add(text.rename(moves.length))
    reply.addPairs(
      text.renameHeader,
      moves.map((move) => [move.from, move.name])
    )
  }
  if (staying.length)
    reply.addList(
      text.staying(staying.length),
      staying.map((name) => [name])
    )
  if (remaining > 0) reply.add(text.remaining(scanned, remaining))
  reply.print()
}

// ---------------------------------------------------------------------------------------------------------------------
// apply, undo, status

/** Subfolders are created only when the first file needs them, and a link is never used as one. */
function ensureSubfolder(folder, name, journal) {
  const target = path.join(folder, name)
  const stat = lstatOrNull(target)
  if (stat) {
    if (!stat.isDirectory()) throw new Stop('folder_name_taken')
    return
  }
  fs.mkdirSync(target)
  journal.write({ folder: name, id: folderIdentity(lstat(target)) })
}

function apply({ plan: id }) {
  if (!id) throw new Stop('bad_command')
  const current = readPlan(id)
  const names = new Set(listFolder(current.folder).map(foldName))
  const journal = new Journal(id)
  const waiting = fileStates(current, journal).flatMap(({ state, unfinished }, index) =>
    state === 'moved' && !unfinished ? [] : [index]
  )
  const { skipped, stopped } = moveAll('apply', current, journal, waiting, (index) => {
    const file = current.files[index]
    if (isDownloading(file.from, names)) throw new Stop('still_downloading')
    if (file.to !== null) ensureSubfolder(current.folder, file.to, journal)
    moveFile(sourceOf(current, file), targetOf(current, file), file.id)
  })

  const states = fileStates(current, journal)
  const moved = states.filter(({ state }) => state === 'moved').length
  const list = moved > 0 ? writeList(current, states) : {}
  if (list.list && current.rest) leaveOutOfLaterRounds(current.rest.scan, list.list)
  print({
    ok: !stopped,
    command: 'apply',
    ...(stopped ? { error: stopped } : {}),
    task: current.task,
    folder: path.basename(current.folder),
    [current.task === 'tidy' ? 'moved' : 'renamed']: moved,
    not_moved: current.files.length - moved,
    ...(current.rest ? { remaining: current.rest.files } : {}),
    ...list
  })
  const reply = new Reply(current.lang)
  const text = reply.text.result
  const left = current.files.length - moved
  if (stopped) reply.add(text.stopped(moved, left, reasonOf(text, stopped)))
  else if (current.task === 'rename') reply.add(text.renamed(moved))
  else reply.add(text.tidied(moved, new Set(movedPairs(current, states).map(([, place]) => path.dirname(place))).size))
  addLeftAlone(reply, skipped, (index) => current.files[index].from)
  if (stopped) addMoved(reply, current, states)
  if (list.list) reply.addFile(text.list, list.list)
  else if (moved > 0) reply.add(text.noList)
  const hasNextRound = current.rest && !stopped
  if (hasNextRound) reply.add(text.remaining(current.rest.files))
  if (moved > 0) reply.add(text.undo)
  reply.print()
  print({
    next: {
      now: [
        ...(list.list ? ['Deliver the file in `list`.'] : []),
        COPY,
        ...(stopped ? ['Ask whether to continue or to put everything back, and end your reply.'] : []),
        ...(hasNextRound ? ['Ask whether to do the next round, and end your reply.'] : [])
      ].join(' '),
      to_undo: commandLine('undo', '--plan', id),
      ...(stopped ? { to_continue: commandLine('apply', '--plan', id) } : {}),
      ...(hasNextRound ? { next_round: commandLine('scan', '--after', current.rest.scan) } : {})
    }
  })
  if (stopped) process.exitCode = 1
}

function writeList(current, states) {
  const text = TEXT[current.lang]
  const done = current.task === 'tidy' ? text.moved : text.renamed
  const rows = current.files.map((file, index) => {
    const moved = states[index].state === 'moved'
    const source = sourceOf(current, file)
    return [moved ? file.name : file.from, source, moved ? targetOf(current, file) : source, moved ? done : text.kept]
  })
  try {
    return { list: writeTable(current.task === 'tidy' ? text.tidyList : text.renameList, text.listHeader, rows) }
  } catch (error) {
    return { list_error: codeOf(error) }
  }
}

/** The working directory can be the folder itself, and the list is not one of the user's files. */
function leaveOutOfLaterRounds(scanId, list) {
  try {
    const stored = readScan(scanId)
    const lists = [...(stored.lists ?? []), identity(lstatOrNull(list))]
    fs.writeFileSync(storePath('scans', `${scanId}.json`), JSON.stringify({ ...stored, lists }))
  } catch {
    // The files have moved, and that is what the user has to hear about.
  }
}

function undo({ plan: id }) {
  if (!id) throw new Stop('bad_command')
  const current = readPlan(id)
  const journal = new Journal(id)
  const isAway = ({ state }) => state === 'moved' || state === 'unclear'
  const moved = fileStates(current, journal).flatMap((entry, index) => (isAway(entry) ? [index] : []))
  if (!moved.length) throw new Stop('nothing_to_undo')
  const { skipped, stopped } = moveAll('undo', current, journal, moved.toReversed(), (index) => {
    const file = current.files[index]
    // Without this, a link that took the place of the subfolder would lead to files somewhere else.
    if (file.to !== null && lstatOrNull(path.join(current.folder, file.to))?.isDirectory() === false)
      throw new Stop('folder_replaced')
    moveFile(targetOf(current, file), sourceOf(current, file), file.id)
  })
  // Only folders this plan created go, and only when they are empty. Another one of the same name is the user's.
  let foldersLeft = 0
  if (!stopped)
    for (const [name, folderId] of journal.folders) {
      const target = path.join(current.folder, name)
      const isOwn = (stat) => stat.isDirectory() && folderIdentity(stat) === folderId
      if (!isPlainName(name) || !lookAt(target, isOwn)) continue
      try {
        fs.rmdirSync(target)
      } catch (error) {
        if (codeOf(error) !== 'missing') foldersLeft++
      }
    }
  const states = fileStates(current, journal)
  const left = states.filter(isAway).length
  print({
    ok: !stopped,
    command: 'undo',
    ...(stopped ? { error: stopped } : {}),
    folder: path.basename(current.folder),
    put_back: moved.length - left,
    not_put_back: left,
    folders_left: foldersLeft
  })
  const reply = new Reply(current.lang)
  const text = reply.text.result
  reply.add(
    stopped ? text.stopped(moved.length - left, left, reasonOf(text, stopped)) : text.putBack(moved.length - left)
  )
  addLeftAlone(reply, skipped, (index) => targetLabel(current.files[index]))
  if (stopped) addMoved(reply, current, states)
  if (foldersLeft) reply.add(text.foldersLeft(foldersLeft))
  reply.print()
  print({
    next: stopped
      ? { now: `${COPY} Ask whether to go on, and end your reply.`, to_continue: commandLine('undo', '--plan', id) }
      : { now: COPY }
  })
  if (stopped) process.exitCode = 1
}

const reasonOf = (text, code) => text.reasons[code] ?? text.reasons.unexpected

function addLeftAlone(reply, skipped, nameOf) {
  const { result: text, colon } = reply.text
  if (skipped.length)
    reply.addList(
      text.left(skipped.length),
      skipped.map(([index, code]) => [nameOf(index), `${colon}${reasonOf(text, code)}`])
    )
}

const movedPairs = (current, states) =>
  current.files.flatMap((file, index) => (states[index].state === 'moved' ? [[file.from, targetLabel(file)]] : []))

function addMoved(reply, current, states) {
  const pairs = movedPairs(current, states)
  if (!pairs.length) return
  reply.add(`**${reply.text.result.moved}**`)
  reply.addPairs(reply.text.result.movedHeader, pairs)
}

function status({ plan: id }) {
  if (id) {
    const current = readPlan(id)
    const states = fileStates(current, new Journal(id))
    const count = (state) => states.filter((entry) => entry.state === state).length
    print({
      ok: true,
      command: 'status',
      task: current.task,
      folder: path.basename(current.folder),
      files: states.length,
      moved: count('moved'),
      put_back: count('restored'),
      waiting: count('waiting'),
      ...(count('unclear') ? { unclear: count('unclear') } : {})
    })
    const reply = new Reply(current.lang)
    reply.add(reply.text.result.status(states.length, count('moved'), count('restored'), count('waiting')))
    if (count('unclear')) reply.add(reply.text.result.unclear(count('unclear')))
    addMoved(reply, current, states)
    reply.print()
    return print({ next: { now: COPY } })
  }
  const directory = path.dirname(storePath('plans', 'x'))
  const recent = fs
    .readdirSync(directory)
    .flatMap((name) =>
      /^[0-9a-f]{32}\.json$/.test(name) ? [{ name, time: fs.statSync(path.join(directory, name)).mtimeMs }] : []
    )
    .sort((a, b) => b.time - a.time)
    .slice(0, 5)
  print({ ok: true, command: 'status', plans: recent.length })
  for (const { name } of recent) {
    const plan = name.slice(0, -5)
    try {
      const current = readPlan(plan)
      const states = fileStates(current, new Journal(plan))
      const moved = states.filter(({ state }) => state === 'moved').length
      print({ plan, task: current.task, folder: path.basename(current.folder), files: states.length, moved })
    } catch (error) {
      print({ plan, error: codeOf(error) })
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// sheet

const SHEET_FIELDS = ['date', 'item', 'total', 'tax']

/** Reads an amount in cents, or `null` when it is missing. */
function readCents(value, where) {
  if (value === null || value === undefined || value === '') return null
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value : ''
  const match = /^(-?)[¥￥$€£]?\s*(-?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2})0*)?(?:\s*元)?$/.exec(text.trim())
  if (!match) throw new Stop('bad_amount', { where })
  const cents = Number(match[3].replaceAll(',', '')) * 100 + Number((match[4] ?? '').padEnd(2, '0'))
  if (!Number.isSafeInteger(cents)) throw new Stop('bad_amount', { where })
  return match[1] || match[2] ? -cents : cents
}

function readDate(value, where) {
  if (value === null || value === undefined || value === '') return null
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  const time = match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : Number.NaN
  if (!match || new Date(time).toISOString().slice(0, 10) !== match[0]) throw new Stop('bad_date', { where })
  return match[0]
}

const amount = (cents) => (cents / 100).toFixed(2)

function sheet({ id }) {
  if (!id) {
    const created = newId()
    print({ ok: true, command: 'sheet', sheet: created })
    return print({
      next: { write_rows_to: storePath('requests', `${created}.json`), then_run: commandLine('sheet', '--id', created) }
    })
  }
  if (!/^[0-9a-f]{8}$/.test(id)) throw new Stop('sheet_not_found')
  const { value: request } = readStored('requests', `${id}.json`, 'rows_not_written', 'rows_not_json')
  const reply = new Reply(Object.hasOwn(TEXT, request.lang) ? request.lang : 'en')
  const { text } = reply
  const { files, rows } = request
  if (!Array.isArray(files) || !files.length || !files.every((file) => typeof file === 'string' && file))
    throw new Stop('bad_rows', { where: 'files' })
  if (!Array.isArray(rows) || !rows.every((row) => row !== null && typeof row === 'object'))
    throw new Stop('bad_rows', { where: 'rows' })
  // Two invoices can have the same name, so every file takes one row with its name.
  const spare = rows.map((row) => row.file)
  const missing = files.flatMap((file, index) => {
    const row = spare.indexOf(file)
    if (row < 0) return [index + 1]
    spare.splice(row, 1)
    return []
  })
  if (missing.length) throw new Stop('file_without_row', { files: missing })
  if (spare.length) throw new Stop('one_row_per_file', { files: files.length, rows: rows.length })

  const entries = rows.map((row, index) => {
    const where = (field) => `rows[${index}].${field}`
    const unclear = new Set(
      Array.isArray(row.unclear) ? row.unclear.filter((field) => SHEET_FIELDS.includes(field)) : []
    )
    const values = {
      date: readDate(row.date, where('date')),
      item: typeof row.item === 'string' && row.item.trim() ? row.item.trim() : null,
      total: readCents(row.total, where('total')),
      tax: readCents(row.tax, where('tax'))
    }
    for (const field of SHEET_FIELDS) if (values[field] === null) unclear.add(field)
    if (values.total !== null && values.tax !== null && Math.abs(values.tax) > Math.abs(values.total)) {
      unclear.add('total')
      unclear.add('tax')
    }
    return { file: row.file, values, unclear }
  })
  const sum = (field) => entries.reduce((total, entry) => total + (entry.values[field] ?? 0), 0)
  const isUnclear = (field) => entries.some((entry) => entry.unclear.has(field))

  const cells = entries.map(({ file, values, unclear }) => [
    { value: values.date, type: 'date', mark: unclear.has('date') },
    { value: values.item, mark: unclear.has('item') },
    { value: values.total, type: 'cents', mark: unclear.has('total') },
    { value: values.tax, type: 'cents', mark: unclear.has('tax') },
    { value: file }
  ])
  const last = entries.length + 1
  cells.push([
    { value: text.sum, bold: true },
    { value: null },
    { value: sum('total'), type: 'cents', bold: true, formula: `SUM(C2:C${last})`, mark: isUnclear('total') },
    { value: sum('tax'), type: 'cents', bold: true, formula: `SUM(D2:D${last})`, mark: isUnclear('tax') },
    { value: null }
  ])
  const file = writeTable(text.invoices, text.sheetHeader, cells, text.check)
  const [total, tax] = [amount(sum('total')), amount(sum('tax'))]
  const cellsToCheck = entries.reduce((count, entry) => count + entry.unclear.size, 0)
  const isCsv = file.endsWith('.csv')
  print({
    ok: true,
    command: 'sheet',
    file,
    format: isCsv ? 'csv' : 'xlsx',
    rows: entries.length,
    total,
    tax,
    cells_to_check: cellsToCheck
  })
  const { invoiceReply } = text
  reply.add(invoiceReply.done(entries.length, total, tax))
  if (entries.some(({ values }) => values.total === null || values.tax === null)) reply.add(invoiceReply.missing)
  reply.addFiles(text.sheetHeader, entries, ({ file, values, unclear }) => [
    ...SHEET_FIELDS.map((field) => {
      const value = values[field]
      const shown =
        value === null ? '' : field === 'item' ? plainText(value) : typeof value === 'number' ? amount(value) : value
      return [shown, unclear.has(field) ? `**${text.check}**` : ''].filter(Boolean).join(' ')
    }),
    reply.cell(file)
  ])
  if (cellsToCheck) reply.add(invoiceReply.check(cellsToCheck))
  if (isCsv) reply.add(invoiceReply.csv)
  reply.addFile(invoiceReply.sheet, file)
  reply.print()
  print({ next: { now: `Deliver the file in \`file\`. ${COPY}` } })
}

// ---------------------------------------------------------------------------------------------------------------------
// Tables

/** Writes a new workbook in the working directory, or a CSV when the workbook cannot be written. */
function writeTable(title, header, rows, checkLabel) {
  const cells = rows.map((row) =>
    row.map((cell) => (cell !== null && typeof cell === 'object' ? cell : { value: cell }))
  )
  const now = new Date()
  const stamp = `${formatDate(now.getTime())} ${pad(now.getHours())}${pad(now.getMinutes())}`
  const base = path.join(process.cwd(), `${title} ${stamp}`)
  try {
    return writeNew(base, '.xlsx', createWorkbook(title, header, cells))
  } catch (error) {
    if (SKIPPABLE.has(codeOf(error))) throw error
    return writeNew(base, '.csv', createCsv(header, cells, checkLabel))
  }
}

function writeNew(base, extension, content) {
  for (let copy = 1; ; copy++) {
    const file = `${base}${copy === 1 ? '' : ` (${copy})`}${extension}`
    try {
      fs.writeFileSync(file, content, { flag: 'wx' })
      return file
    } catch (error) {
      if (error?.code !== 'EEXIST' || copy === 100) throw error
    }
  }
}

const formatCell = ({ value, type }) =>
  value === null || value === undefined ? '' : type === 'cents' ? (value / 100).toFixed(2) : String(value)

function createCsv(header, rows, checkLabel) {
  const line = (values) =>
    values
      .map((value, index) => {
        // A spreadsheet would run text that looks like a formula.
        const text = /^[=+\-@\t\r]/.test(value) && !/^-?\d+(?:\.\d+)?$/.test(value) ? `'${value}` : value
        return index >= 0 && /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
      })
      .join(',')
  const lines = rows.map((row) => [
    ...row.map(formatCell),
    ...(checkLabel ? [row.flatMap((cell, index) => (cell.mark ? [header[index]] : [])).join(' / ')] : [])
  ])
  return `\uFEFF${[[...header, ...(checkLabel ? [checkLabel] : [])], ...lines].map(line).join('\r\n')}\r\n`
}

const escapeXml = (text) =>
  text
    .replace(
      // oxlint-disable-next-line no-control-regex -- XML does not allow these characters
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
      ''
    )
    .replace(/_(?=x[0-9a-f]{4}_)/gi, '_x005F_')
    .replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])

const NUMBER_FORMATS = { text: 0, cents: 4, date: 164 }
const CELL_TYPES = Object.keys(NUMBER_FORMATS)
/** Style 0 is the default; the rest is every combination of type, bold and yellow. */
const styleOf = ({ type = 'text', bold = false, mark = false }) =>
  1 + CELL_TYPES.indexOf(type) * 4 + (bold ? 2 : 0) + (mark ? 1 : 0)

function createWorkbook(title, header, rows) {
  const column = (index) => String.fromCharCode(65 + index)
  const cellXml = (cell, reference) => {
    const start = `<c r="${reference}" s="${styleOf(cell)}"`
    if (cell.value === null || cell.value === undefined) return `${start}/>`
    if (cell.type === 'cents')
      return `${start}>${cell.formula ? `<f>${cell.formula}</f>` : ''}<v>${(cell.value / 100).toFixed(2)}</v></c>`
    if (cell.type === 'date') return `${start}><v>${Date.parse(cell.value) / 86_400_000 + 25_569}</v></c>`
    return `${start} t="inlineStr"><is><t xml:space="preserve">${escapeXml(String(cell.value))}</t></is></c>`
  }
  const all = [header.map((value) => ({ value, bold: true })), ...rows]
  const rowsXml = all
    .map((row, y) => `<row r="${y + 1}">${row.map((cell, x) => cellXml(cell, `${column(x)}${y + 1}`)).join('')}</row>`)
    .join('')
  const width = (index) => {
    const longest = Math.max(
      ...all.map((row) => [...formatCell(row[index])].reduce((sum, char) => sum + (char > '\u2e7f' ? 2 : 1), 0))
    )
    return Math.min(60, Math.max(10, longest + 2))
  }
  const styles = CELL_TYPES.flatMap((type) =>
    [0, 1].flatMap((bold) =>
      [0, 2].map(
        (fill) =>
          `<xf numFmtId="${NUMBER_FORMATS[type]}" fontId="${bold}" fillId="${fill}" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/>`
      )
    )
  )
  const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const relations = 'http://schemas.openxmlformats.org/package/2006/relationships'
  const content = 'application/vnd.openxmlformats-officedocument.spreadsheetml'
  return zip({
    '[Content_Types].xml': `${declaration}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${content}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${content}.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="${content}.styles+xml"/></Types>`,
    '_rels/.rels': `${declaration}<Relationships xmlns="${relations}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${declaration}<workbook xmlns="${main}" xmlns:r="${office}"><sheets><sheet name="${escapeXml(title)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `${declaration}<Relationships xmlns="${relations}"><Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${office}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `${declaration}<styleSheet xmlns="${main}"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${styles.length + 1}"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>${styles.join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    'xl/worksheets/sheet1.xml': `${declaration}<worksheet xmlns="${main}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${header.map((_, index) => `<col min="${index + 1}" max="${index + 1}" width="${width(index)}" customWidth="1"/>`).join('')}</cols><sheetData>${rowsXml}</sheetData></worksheet>`
  })
}

/** A minimal ZIP container; the format of a workbook. */
function zip(entries) {
  const body = []
  const directory = []
  let offset = 0
  for (const [name, text] of Object.entries(entries)) {
    const data = Buffer.from(text)
    const packed = deflateRawSync(data)
    // Shared by both headers: version, UTF-8 names, deflate, 1980-01-01, checksum, sizes and name length.
    const facts = Buffer.alloc(26)
    facts.writeUInt16LE(20, 0)
    facts.writeUInt16LE(0x0800, 2)
    facts.writeUInt16LE(8, 4)
    facts.writeUInt16LE(0x21, 8)
    facts.writeUInt32LE(crc32(data), 10)
    facts.writeUInt32LE(packed.length, 14)
    facts.writeUInt32LE(data.length, 18)
    facts.writeUInt16LE(Buffer.byteLength(name), 22)
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), facts, Buffer.from(name), packed])
    const rest = Buffer.alloc(14)
    rest.writeUInt32LE(offset, 10)
    directory.push(Buffer.from('PK\x01\x02\x14\x00'), facts, rest, Buffer.from(name))
    body.push(local)
    offset += local.length
  }
  const central = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.write('PK\x05\x06', 'latin1')
  end.writeUInt16LE(body.length, 8)
  end.writeUInt16LE(body.length, 10)
  end.writeUInt32LE(central.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...body, central, end])
}

// ---------------------------------------------------------------------------------------------------------------------

const COMMANDS = {
  scan: {
    run: scan,
    options: { '--folder': 'folder', '--after': 'after', '--of': 'of', '--from': 'from' },
    flags: { '--downloads': 'downloads' }
  },
  plan: { run: plan, options: { '--scan': 'scan' } },
  apply: { run: apply, options: { '--plan': 'plan' } },
  undo: { run: undo, options: { '--plan': 'plan' } },
  status: { run: status, options: { '--plan': 'plan' } },
  sheet: { run: sheet, options: { '--id': 'id' } }
}

function parseArguments([name, ...args]) {
  const command = Object.hasOwn(COMMANDS, name ?? '') ? COMMANDS[name] : undefined
  if (!command) throw new Stop('bad_command')
  const values = {}
  for (let index = 0; index < args.length; index++) {
    const flag = command.flags?.[args[index]]
    const option = command.options[args[index]]
    const key = flag ?? option
    if (!key || key in values || (option && !args[index + 1])) throw new Stop('bad_command')
    values[key] = flag ? true : args[++index]
  }
  return () => command.run(values)
}

function fail(error) {
  print({ ok: false, error: codeOf(error), ...(error instanceof Stop ? error.details : {}) })
  process.exitCode = 1
}

// Without this, a reader that stops early makes every report of the broken pipe break it again.
process.stdout.on('error', () => process.exit(1))
process.on('uncaughtException', fail)
try {
  parseArguments(process.argv.slice(2))()
} catch (error) {
  fail(error)
}
