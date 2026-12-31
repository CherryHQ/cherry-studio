import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const projectRoot = path.resolve(import.meta.dirname, '../..')
const script = path.join(
  projectRoot,
  'resources/builtin-agents/cherry-assistant/.claude/skills/cherry-file-tasks/scripts/file-tasks.mjs'
)
// The app runs the script on its bundled Bun. Set this to a Bun binary to run the same cases there.
const runtime = process.env.CHERRY_FILE_TASKS_RUNTIME ?? process.execPath
const ExcelJS = createRequire(path.join(projectRoot, 'packages/file-preview/package.json'))('exceljs')
const MARKER = 'SECRET-MARKER-7f3a'
/** The shell tool cuts output at 50 KB, and a longer text than this reaches the model only as an excerpt. */
const MAX_TOOL_RESULT_CHARACTERS = 20_000

let root: string
let downloads: string
let workspace: string
let agentData: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-tasks-')))
  downloads = path.join(root, 'home', 'Downloads')
  workspace = path.join(root, 'workspace')
  agentData = path.join(root, 'agent')
  for (const directory of [downloads, workspace, agentData, path.join(root, 'userdata')])
    fs.mkdirSync(directory, { recursive: true })
})

afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

interface Result {
  status: number | null
  text: string
  /** Every printed object, merged; the names used below occur once per run. */
  facts: Record<string, any>
  rows: any[][]
  /** Every line that is not JSON. The model copies all of them, so the user sees them. */
  shown: string[]
}

const isJson = (line: string) => /^[{[]/.test(line)

function run(args: string[], runtimeArgs: string[] = []): Result {
  const home = path.join(root, 'home')
  const { status, stdout, stderr } = spawnSync(runtime, [...runtimeArgs, script, ...args], {
    cwd: workspace,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TMPDIR: process.env.TMPDIR,
      HOME: home,
      USERPROFILE: home,
      CHERRY_STUDIO_AGENT_DATA_DIR: agentData,
      CHERRY_STUDIO_DOWNLOADS_DIR: downloads,
      CHERRY_STUDIO_USER_DATA_DIR: path.join(root, 'userdata')
    }
  })
  const printed = stdout.split('\n').filter(Boolean)
  const shown = printed.filter((line) => !isJson(line))
  const lines = printed.filter(isJson).map((line) => JSON.parse(line))
  return {
    status,
    text: stdout + stderr,
    facts: Object.assign({}, ...lines.filter((line) => !Array.isArray(line))),
    rows: lines.filter((line) => Array.isArray(line)),
    shown
  }
}

/** Creates a file whose modification day is `day` of March 2026. */
function put(name: string, content = name, day = 1, directory = downloads): string {
  const file = path.join(directory, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  const time = new Date(2026, 2, day, 12)
  fs.utimesSync(file, time, time)
  return file
}

/** Every path below a folder with its kind and content. */
function snapshot(folder = downloads): Record<string, string> {
  return Object.fromEntries(
    fs
      .readdirSync(folder, { recursive: true, withFileTypes: true })
      .map((entry): [string, string] => {
        const file = path.join(entry.parentPath, entry.name)
        const value = entry.isSymbolicLink()
          ? `link to ${fs.readlinkSync(file)}`
          : entry.isDirectory()
            ? 'folder'
            : `file ${fs.readFileSync(file, 'utf8')}`
        return [path.relative(folder, file).split(path.sep).join('/'), value]
      })
      .sort(([a], [b]) => (a < b ? -1 : 1))
  )
}

function makePlan(request: object, scanArguments = ['--downloads']): Result {
  const scan = run(['scan', ...scanArguments])
  expect(scan.facts.ok).toBe(true)
  fs.writeFileSync(scan.facts.next.write_plan_to, JSON.stringify({ lang: 'en', ...request }))
  return run(['plan', '--scan', scan.facts.scan])
}

const byType = (name: string, ...types: string[]) => ({ name, types })
const tidy = (...folders: object[]) => makePlan({ task: 'tidy', folders })
/** The arguments of the scan that `apply` names when files are left for another round. */
const nextRound = ({ facts }: Result): string[] => facts.next.next_round?.match(/--after \w+$/)?.[0].split(' ') ?? []
/** How a result names the list file that `apply` wrote. */
const listLines = ({ facts }: Result) => [
  `The list shows where each file was and where it is now: \`${path.basename(facts.list)}\``,
  `Location: \`${facts.list}\``
]
const storedPlan = (id: string) => path.join(agentData, 'file-tasks', 'plans', `${id}.json`)
const record = (id: string) => path.join(agentData, 'file-tasks', 'records', `${id}.jsonl`)

async function readSheet(file: string) {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.readFile(file)
  return workbook.worksheets[0]
}

describe('tidying a folder', () => {
  it('moves only what the plan names, lists every file, and puts everything back', async () => {
    put('photo one.jpg')
    put("it's $HOME & 发票 (1).jpg")
    put('report.pdf', 'same', 1)
    put('report copy.pdf', 'same', 2)
    put('notes.txt')
    put('.hidden')
    put('sub/inner.jpg')
    const before = snapshot()

    const plan = tidy(byType('Pictures', 'jpg'), byType('Documents', 'pdf'), { name: 'Duplicates', duplicates: true })
    expect(snapshot()).toEqual(before)

    const applied = run(['apply', '--plan', plan.facts.plan])
    expect(applied.facts).toMatchObject({ ok: true, moved: 4, not_moved: 0 })
    expect(snapshot()).toEqual({
      '.hidden': 'file .hidden',
      Documents: 'folder',
      'Documents/report.pdf': 'file same',
      Duplicates: 'folder',
      'Duplicates/report copy.pdf': 'file same',
      Pictures: 'folder',
      "Pictures/it's $HOME & 发票 (1).jpg": "file it's $HOME & 发票 (1).jpg",
      'Pictures/photo one.jpg': 'file photo one.jpg',
      'notes.txt': 'file notes.txt',
      sub: 'folder',
      'sub/inner.jpg': 'file sub/inner.jpg'
    })

    const sheet = await readSheet(applied.facts.list)
    expect(path.dirname(applied.facts.list)).toBe(workspace)
    const listed = new Map<string, string>()
    sheet.eachRow((row: any, index: number) => {
      if (index > 1) listed.set(row.getCell(2).value, row.getCell(3).value)
    })
    expect(listed.size).toBe(4)
    for (const [from, to] of listed) {
      expect(fs.existsSync(from)).toBe(false)
      expect(fs.existsSync(to)).toBe(true)
    }

    expect(run(['undo', '--plan', plan.facts.plan]).facts).toMatchObject({ ok: true, put_back: 4, not_put_back: 0 })
    expect(snapshot()).toEqual(before)
  })

  it('refuses a plan whose target names are taken, also in another case or Unicode form', () => {
    put('Caf\u00e9.TXT', 'new')
    put('Texts/cafe\u0301.txt', 'old')
    const before = snapshot()
    expect(tidy(byType('Texts', 'txt')).facts).toMatchObject({ ok: false, error: 'target_exists', count: 1 })
    expect(snapshot()).toEqual(before)
  })

  it('keeps both files when a target name is taken after the plan was made', () => {
    put('a.txt', 'mine')
    put('b.txt', 'other')
    const { plan } = tidy(byType('Texts', 'txt')).facts
    put('Texts/a.txt', 'came later')
    const applied = run(['apply', '--plan', plan])
    expect(applied.facts).toMatchObject({ ok: true, moved: 1, not_moved: 1 })
    expect(applied.shown).toContain('- `a.txt`: the name is taken')
    expect(snapshot()).toMatchObject({ 'a.txt': 'file mine', 'Texts/a.txt': 'file came later' })
  })

  // Catches a check followed by a separate replacing move, which loses a file that arrives in between.
  it.skipIf(process.env.CHERRY_FILE_TASKS_RUNTIME)('keeps a file that takes the target name at the last moment', () => {
    put('a.txt', 'mine')
    const { plan } = tidy(byType('Texts', 'txt')).facts
    const preload = path.join(root, 'race.mjs')
    fs.writeFileSync(
      preload,
      `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
for (const name of ['linkSync', 'renameSync', 'copyFileSync']) {
  const original = fs[name]
  fs[name] = (from, to, ...rest) => {
    fs.writeFileSync(to, 'came first')
    return original(from, to, ...rest)
  }
}
syncBuiltinESMExports()`
    )
    const applied = run(['apply', '--plan', plan], ['--import', `file://${preload}`])
    expect(applied.shown).toContain('- `a.txt`: the name is taken')
    expect(snapshot()).toMatchObject({ 'a.txt': 'file mine', 'Texts/a.txt': 'file came first' })
  })

  it('leaves downloads in progress and files changed since the scan alone, and names them', () => {
    put('movie.mkv', 'half')
    put('movie.mkv.part', '')
    put('setup.exe.crdownload')
    put('draft.txt', 'first')
    put('done.txt')
    const scan = run(['scan', '--downloads'])
    expect(scan.facts.left_alone.still_downloading).toBe(3)
    fs.writeFileSync(
      scan.facts.next.write_plan_to,
      JSON.stringify({ task: 'tidy', folders: [byType('Texts', 'txt'), byType('Videos', 'mkv')] })
    )
    const { plan } = run(['plan', '--scan', scan.facts.scan]).facts
    fs.writeFileSync(path.join(downloads, 'draft.txt'), 'second version')
    const applied = run(['apply', '--plan', plan])
    expect(applied.shown).toContain('- `draft.txt`: changed after the plan')
    expect(snapshot()).toMatchObject({
      'Texts/done.txt': 'file done.txt',
      'draft.txt': 'file second version',
      'movie.mkv': 'file half',
      'movie.mkv.part': 'file ',
      'setup.exe.crdownload': 'file setup.exe.crdownload'
    })
  })

  it('leaves links where they are', () => {
    const target = put('target.txt', 'outside', 1, path.join(root, 'outside'))
    put('a.txt')
    fs.symlinkSync(target, path.join(downloads, 'link.txt'))
    const scan = run(['scan', '--downloads'])
    expect(scan.facts).toMatchObject({ files: 1, left_alone: { links: 1 } })
    expect(scan.text).not.toContain('link.txt')
    run(['apply', '--plan', tidy(byType('Texts', 'txt')).facts.plan])
    expect(snapshot()).toEqual({ Texts: 'folder', 'Texts/a.txt': 'file a.txt', 'link.txt': `link to ${target}` })
  })

  it('does not move a file through a link that took the place of a subfolder', () => {
    const outside = path.join(root, 'outside')
    put('target.txt', 'outside', 1, outside)
    put('a.txt')
    const { plan } = tidy(byType('Texts', 'txt')).facts
    fs.symlinkSync(outside, path.join(downloads, 'Texts'), process.platform === 'win32' ? 'junction' : 'dir')
    const applied = run(['apply', '--plan', plan])
    expect(applied.facts).toMatchObject({ ok: false, error: 'folder_name_taken', moved: 0 })
    expect(applied.status).toBe(1)
    expect(fs.readdirSync(outside)).toEqual(['target.txt'])
    expect(snapshot()).toMatchObject({ 'a.txt': 'file a.txt' })
  })

  // Catches an undo that takes files out of a folder elsewhere, because a link has the name of the subfolder.
  it.each(['done', 'start'])('does not undo through a link that took the place of a subfolder (%s)', (step) => {
    put('a.txt')
    const { plan } = tidy(byType('Texts', 'txt')).facts
    run(['apply', '--plan', plan])
    const outside = path.join(root, 'outside')
    fs.renameSync(path.join(downloads, 'Texts'), outside)
    fs.symlinkSync(outside, path.join(downloads, 'Texts'), process.platform === 'win32' ? 'junction' : 'dir')
    if (step === 'start') fs.appendFileSync(record(plan), '\n{"command":"undo","file":0,"step":"start"}')
    const undone = run(['undo', '--plan', plan])
    expect(undone.facts).toMatchObject({ ok: true, put_back: 0, not_put_back: 1 })
    expect(undone.shown).toContain('- `Texts/a.txt`: the subfolder was replaced')
    expect(fs.readdirSync(outside)).toEqual(['a.txt'])
    expect(fs.readdirSync(downloads)).toEqual(['Texts'])
  })

  // Catches a look at files outside the folder: the reason would then depend on what the link leads to.
  it.each(['the file', 'nothing', 'a closed folder'])('names a replaced subfolder whose link leads to %s', (what) => {
    put('a.txt')
    const { plan } = tidy(byType('Texts', 'txt')).facts
    run(['apply', '--plan', plan])
    const outside = path.join(root, 'outside')
    fs.renameSync(path.join(downloads, 'Texts'), outside)
    fs.symlinkSync(outside, path.join(downloads, 'Texts'), process.platform === 'win32' ? 'junction' : 'dir')
    if (what === 'nothing') fs.rmSync(path.join(outside, 'a.txt'))
    if (what === 'a closed folder') fs.chmodSync(outside, 0)
    const { shown } = run(['undo', '--plan', plan])
    fs.chmodSync(outside, 0o700)
    expect(shown).toContain('- `Texts/a.txt`: the subfolder was replaced')
  })

  // Catches an undo that takes a folder for its own because an earlier run created one of the same name.
  it('leaves an empty folder that the user created under the name of an earlier subfolder', () => {
    put('a.txt')
    const plans = [1, 2].map((round) => {
      const { plan } = tidy(byType('Texts', 'txt')).facts
      if (round === 2) fs.mkdirSync(path.join(downloads, 'Texts'))
      expect(run(['apply', '--plan', plan]).facts).toMatchObject({ ok: true, moved: 1 })
      const undone = run(['undo', '--plan', plan])
      expect(undone.facts).toMatchObject({ ok: true, put_back: 1, folders_left: 0 })
      expect(fs.existsSync(path.join(downloads, 'Texts'))).toBe(round === 2)
      return plan
    })
    expect(plans[0]).toBe(plans[1])
  })

  // Catches a plan that counts as done because an equal one was applied before the user moved the file back.
  it('moves a file again that the user moved back by hand', () => {
    put('a.txt')
    const first = tidy(byType('Texts', 'txt')).facts.plan
    run(['apply', '--plan', first])
    fs.renameSync(path.join(downloads, 'Texts', 'a.txt'), path.join(downloads, 'a.txt'))
    fs.rmdirSync(path.join(downloads, 'Texts'))
    expect(run(['status', '--plan', first]).facts).toMatchObject({ moved: 0, waiting: 1 })
    expect(run(['undo', '--plan', first]).facts).toMatchObject({ ok: false, error: 'nothing_to_undo' })
    const { plan } = tidy(byType('Texts', 'txt')).facts
    expect(run(['apply', '--plan', plan]).facts).toMatchObject({ ok: true, moved: 1 })
    expect(snapshot()).toEqual({ Texts: 'folder', 'Texts/a.txt': 'file a.txt' })
    expect(run(['undo', '--plan', plan]).facts).toMatchObject({ put_back: 1 })
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- Other systems have neither the lock nor the mark.
  it.runIf(process.platform === 'darwin')('leaves a file that another app has locked, and moves it later', () => {
    const file = put('a.txt')
    put('b.txt')
    const { plan } = tidy(byType('Texts', 'txt')).facts
    const O_EXLOCK = 0x20
    const handle = fs.openSync(file, fs.constants.O_RDONLY | O_EXLOCK)
    try {
      const applied = run(['apply', '--plan', plan])
      expect(applied.facts).toMatchObject({ ok: true, moved: 1, not_moved: 1 })
      expect(applied.shown).toContain('- `a.txt`: in use')
      expect(snapshot()).toMatchObject({ 'a.txt': 'file a.txt', 'Texts/b.txt': 'file b.txt' })
    } finally {
      fs.closeSync(handle)
    }
    expect(run(['apply', '--plan', plan]).facts).toMatchObject({ ok: true, moved: 2 })
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- Other systems have neither the lock nor the mark.
  it.runIf(process.platform === 'darwin')(
    'leaves out files that Finder hides although no dot starts their name',
    () => {
      put('a.txt')
      spawnSync('/usr/bin/chflags', ['hidden', put('line\nbreak.txt'), put('hidden.txt')])
      const scan = run(['scan', '--downloads'])
      expect(scan.facts).toMatchObject({ files: 1, left_alone: { hidden: 2 } })
      expect(scan.text).not.toContain('hidden.txt')
    }
  )

  it('stays within 500 files a round, oldest first, and says how many remain', () => {
    for (let index = 0; index < 505; index++) put(`f${index}.txt`, `${index}`, index < 5 ? 20 : 1)
    const first = tidy(byType('Texts', 'txt'))
    expect(first.facts.files).toBe(500)
    expect(run(['apply', '--plan', first.facts.plan]).facts).toMatchObject({ moved: 500 })
    expect(Object.keys(snapshot()).filter((name) => !name.startsWith('Texts'))).toHaveLength(5)
    expect(snapshot()).toMatchObject({ 'f0.txt': 'file 0' })
    expect(run(['scan', '--downloads']).facts).toMatchObject({ files: 5, remaining: 0 })
  })

  it('goes on after the first 500 files, although some stay and the original of a copy has moved', () => {
    for (let index = 100; index < 610; index++) put(`f${index}${index < 400 ? '' : '.txt'}`, `${index}`)
    put('new.txt', '400', 20)
    const before = snapshot()
    const plans: string[] = []
    let from = ['--downloads']
    for (const [moved, remaining] of [
      [200, 11],
      [11, undefined]
    ]) {
      const plan = makePlan(
        { task: 'tidy', folders: [byType('Texts', 'txt'), { name: 'Copies', duplicates: true }] },
        from
      )
      const applied = run(['apply', '--plan', plan.facts.plan])
      expect(applied.facts).toMatchObject({ ok: true, moved })
      expect(applied.facts.remaining).toBe(remaining)
      plans.push(plan.facts.plan)
      from = nextRound(applied)
    }
    expect(from).toEqual([])
    expect(snapshot()).toMatchObject({ 'Texts/f400.txt': 'file 400', 'Copies/new.txt': 'file 400', f100: 'file 100' })
    for (const plan of plans.toReversed()) run(['undo', '--plan', plan])
    expect(snapshot()).toEqual(before)
  })

  // Catches a first round without a change that hides the files after it.
  it('goes on to the next files when all of the first 500 stay', () => {
    for (let index = 0; index < 500; index++) put(`f${index}.log`)
    put('new.txt', 'new', 20)
    const first = tidy(byType('Texts', 'txt'))
    expect(first.facts).toMatchObject({ ok: false, error: 'nothing_to_do', remaining: 1 })
    const second = makePlan({ task: 'tidy', folders: [byType('Texts', 'txt')] }, nextRound(first))
    expect(second.facts).toMatchObject({ ok: true, files: 1 })
    const last = makePlan({ task: 'tidy', folders: [byType('Pictures', 'jpg')] }, nextRound(first))
    expect(last.facts).toEqual({ ok: false, error: 'nothing_to_do' })
  })

  it('does not take its own list for a file of the next round', () => {
    workspace = downloads
    for (let index = 0; index < 501; index++) put(`f${index}.txt`)
    const first = run(['apply', '--plan', tidy(byType('Texts', 'txt')).facts.plan])
    expect(path.dirname(first.facts.list)).toBe(downloads)
    expect(run(['scan', ...nextRound(first)]).facts).toMatchObject({ files: 1, listed: 1 })
  })

  // Catches a list of files that the model gets only as an excerpt, and then plans without the rest.
  it.each([
    ['wide', '长'.repeat(60)],
    ['narrow', 'n'.repeat(80)]
  ])('prints all 500 files of a round in parts that reach the model whole (%s names)', (_, name) => {
    for (let index = 0; index < 505; index++) put(`${name}${index}.txt`)
    let part = run(['scan', '--downloads'])
    const { scan } = part.facts
    expect(part.facts).toMatchObject({ listed: 500, remaining: 5 })
    const listed: any[][] = []
    for (let parts = 1; ; parts++) {
      expect(part.text.length).toBeLessThan(MAX_TOOL_RESULT_CHARACTERS)
      expect(Buffer.byteLength(part.text)).toBeLessThan(50_000)
      listed.push(...part.rows.filter(([id]) => typeof id === 'number'))
      expect(part.facts.next.then_run).toContain(`plan --scan ${scan}`)
      const more = part.facts.next.first_see_more_files?.match(/--of \w+ --from \d+$/)?.[0]
      if (!more) break
      expect(parts).toBeLessThan(10)
      part = run(['scan', ...more.split(' ')])
    }
    expect(listed.map(([id]) => id)).toEqual(Array.from({ length: 500 }, (_, index) => index + 1))
    expect(new Set(listed.map(([, file]) => file)).size).toBe(500)
    for (const from of ['0', '501', 'x'])
      expect(run(['scan', '--of', scan, '--from', from]).facts).toEqual({ ok: false, error: 'bad_command' })
  })
})

// The model copies these lines into its reply, so a wrong name or number here is what the user agrees to.
describe('the plan that the user sees', () => {
  it('lists real names, counts, duplicates, large files and what stays', () => {
    for (let index = 1; index <= 7; index++) put(`p${index}.jpg`, `${index}`, index)
    put('b.pdf', 'same', 1)
    put('b (1).pdf', 'same', 2)
    put('untitled 26')
    fs.truncateSync(put('setup.dmg'), 12_000_000)
    const plan = tidy(byType('Pictures', 'jpg'), byType('Documents', 'pdf'), byType('Installers', 'dmg'), {
      name: 'Copies',
      duplicates: true
    })
    expect(plan.text).toMatch(/^\{"ok":true,"command":"plan","plan":"[0-9a-f]{32}"/)
    expect(plan.shown).toEqual([
      'Files to move: 10. Subfolders: 4. Nothing is deleted or overwritten, and it can be undone.',
      '| Subfolder | Files | Examples |',
      '| --- | --- | --- |',
      '| `Documents` | 1 | `b.pdf` |',
      '| `Pictures` | 7 | `p1.jpg`, `p2.jpg`, `p3.jpg`, `p4.jpg`, `p5.jpg`, … |',
      '| `Copies` | 1 | `b (1).pdf` |',
      '| `Installers` | 1 | `setup.dmg` |',
      '**Largest files**',
      expect.stringMatching(/^- `setup\.dmg` 12(?:\.0)? MB, \d{4}-\d\d-\d\d$/),
      '**Duplicates (1, each with the same contents as an older file)**',
      '- `b (1).pdf`',
      '**Staying where they are (1)**',
      '- `untitled 26`'
    ])
  })

  it('pairs every old name with its new one, and counts those beyond the first 60', () => {
    for (let index = 1; index <= 62; index++) put(`IMG_${index}.jpg`, `${index}`, 1 + (index % 28))
    const plan = makePlan({ task: 'rename', lang: 'zh', pattern: '{date}-{number}', stay: [1] })
    const stored = JSON.parse(fs.readFileSync(storedPlan(plan.facts.plan), 'utf8')).files
    expect(stored).toHaveLength(61)
    expect(plan.shown.slice(0, 3)).toEqual([
      '给 61 个文件改名。不删除，不覆盖，之后可以改回原来的名字。',
      '| 原来的名字 | 新名字 |',
      '| --- | --- |'
    ])
    expect(plan.shown.slice(3, 63)).toEqual(
      stored.slice(0, 60).map(({ from, name }: any) => `| \`${from}\` | \`${name}\` |`)
    )
    expect(plan.shown.slice(63)).toEqual([
      '还有 1 个没有列在这里。',
      '**留在原处的文件（1 个）**',
      expect.stringMatching(/^- `IMG_\d+\.jpg`$/)
    ])
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- Windows does not allow these file names.
  it.skipIf(process.platform === 'win32').each([
    ['spaces that a page collapses', ' a  b.txt', '`␣a␣␣b.txt`', true],
    ['a line break', 'a\nb.txt', '`a↵b.txt`', true],
    ['a tab', 'a\tb.txt', '`a⇥b.txt`', true],
    ['a direction mark', 'a\u202eb.txt', '`a<U+202E>b.txt`', true],
    ['a column separator', 'a|b.txt', '`a\\|b.txt`', false],
    ['backticks', '`a``b.txt', '``` `a``b.txt ```', false],
    ['Markdown', '**a** [b](c) <d>.txt', '`**a** [b](c) <d>.txt`', false],
    ['joined emoji', '\u{1f468}\u200d\u{1f469}.txt', '`\u{1f468}\u200d\u{1f469}.txt`', false]
  ])('keeps %s in a name readable', (_, name, shown, isMarked) => {
    put(name)
    const plan = tidy(byType('Texts', 'txt'))
    expect(plan.shown[3]).toBe(`| \`Texts\` | 1 | ${shown} |`)
    expect(plan.shown.some((line) => line.startsWith('In file names, '))).toBe(isMarked)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- Windows does not allow these file names.
  it.skipIf(process.platform === 'win32')('marks the same names when it reports what did not move', () => {
    const file = put('a\nb.txt')
    put('c\td.txt')
    put(' e.txt')
    const { plan } = tidy(byType('Texts', 'txt')).facts
    fs.writeFileSync(file, 'changed since the plan')
    const applied = run(['apply', '--plan', plan]).shown
    expect(applied).toContain('- `a↵b.txt`: changed after the plan')
    expect(applied.at(-1)).toMatch(/^In file names, /)
    const { shown } = run(['status', '--plan', plan])
    expect(shown).toContain('| `c⇥d.txt` | `Texts/c⇥d.txt` |')
    expect(shown).toContain('| `␣e.txt` | `Texts/␣e.txt` |')
    put('c\td.txt', 'taken')
    expect(run(['undo', '--plan', plan]).shown).toContain('- `Texts/c⇥d.txt`: the name is taken')
  })

  it('stays below the shell output limit with the longest names in many subfolders', () => {
    const types = Array.from({ length: 45 }, (_, index) => `t${index + 10}`)
    for (let index = 0; index < 135; index++) put(`${'长'.repeat(82)}${index + 100}.${types[index % 45]}`, 'same')
    const plan = tidy(...types.map((type) => byType(`${'夹'.repeat(84)}${type}`, type)))
    expect(plan.facts).toMatchObject({ ok: true, files: 135, subfolders: 45 })
    expect(Buffer.byteLength(plan.text)).toBeLessThan(50_000)
    expect(plan.text.length).toBeLessThan(MAX_TOOL_RESULT_CHARACTERS)
    expect(plan.shown.filter((line) => /^\| `夹+t\d\d` \| 3 \| /.test(line))).toHaveLength(45)
    const duplicates = plan.shown.filter((line) => line.startsWith('- `长')).length
    expect(plan.shown).toContain(`Not listed here: ${134 - duplicates} more.`)
    expect(plan.facts.next.after_the_user_agrees).toContain(plan.facts.plan)
  })
})

// Names in Latin letters reach the number of characters long before the number of bytes.
it('reports a rename of the longest names in texts that reach the model whole', () => {
  for (let index = 0; index < 120; index++) put(`${'n'.repeat(190)}${index}.txt`)
  const names = Object.fromEntries(
    Array.from({ length: 119 }, (_, index) => [index + 1, `${'m'.repeat(190)}${index}.txt`])
  )
  const plan = makePlan({ task: 'rename', names })
  const applied = run(['apply', '--plan', plan.facts.plan])
  const status = run(['status', '--plan', plan.facts.plan])
  expect(applied.facts).toMatchObject({ ok: true, renamed: 119 })
  for (const { text, shown } of [plan, status]) {
    expect(text.length).toBeLessThan(MAX_TOOL_RESULT_CHARACTERS)
    const listed = shown.filter((line) => line.startsWith('| `n')).length
    expect(listed).toBeGreaterThan(20)
    expect(shown).toContain(`Not listed here: ${119 - listed} more.`)
  }
})

// These lines end the reply. A name that the model writes from memory instead comes out wrong now and then.
describe('the result that the user sees', () => {
  it('counts what moved and names what did not, the list with its path, and what is put back', () => {
    for (const name of ['a.txt', 'b.txt', 'c.jpg']) put(name)
    const request = { task: 'tidy', lang: 'zh', folders: [byType('文本', 'txt'), byType('图片', 'jpg')] }
    const { plan } = makePlan(request).facts
    put('文本/a.txt', 'came later')
    const applied = run(['apply', '--plan', plan])
    expect(path.dirname(applied.facts.list)).toBe(workspace)
    expect(applied.facts.next.now).toMatch(/^Deliver the file in `list`\. Copy the text between the two JSON lines /)
    expect(applied.shown).toEqual([
      '已把 2 个文件移到 2 个子文件夹。没有删除或覆盖任何文件。',
      '**没有动的文件（1 个）**',
      '- `a.txt`：名字已被占用',
      `清单写明了每个文件原来在哪、现在在哪：\`${path.basename(applied.facts.list)}\``,
      `位置：\`${applied.facts.list}\``,
      '想放回原处时，说一声就行。'
    ])
    put('图片/later.jpg')
    expect(run(['undo', '--plan', plan]).shown).toEqual([
      '已把 2 个文件放回原处。没有删除或覆盖任何文件。',
      '有 1 个子文件夹没有移除，里面可能还有别的文件。'
    ])
  })

  // Models copied the two lines that once marked this text, so users read them in the reply.
  it('stands between two JSON lines in every command, and nothing else is printed around it', () => {
    put('a.txt')
    const planned = tidy(byType('Texts', 'txt'))
    const results = [planned, ...['apply', 'status', 'undo'].map((name) => run([name, '--plan', planned.facts.plan]))]
    const { sheet, next } = run(['sheet']).facts
    const row = { file: 'a.pdf', date: '2026-03-01', item: 'Paper', total: 1, tax: 0 }
    fs.writeFileSync(next.write_rows_to, JSON.stringify({ lang: 'en', files: ['a.pdf'], rows: [row] }))
    results.push(run(['sheet', '--id', sheet]))

    const firstLines = results.map(({ text }) => {
      const [facts, first, ...rest] = text.split('\n\n')
      expect(JSON.parse(facts)).toMatchObject({ ok: true })
      expect(JSON.parse(rest.at(-1) ?? '')).toEqual({ next: expect.objectContaining({ now: expect.any(String) }) })
      expect([first, ...rest.slice(0, -1)].filter(isJson)).toEqual([])
      return first
    })
    expect(firstLines).toEqual([
      'Files to move: 1. Subfolders: 1. Nothing is deleted or overwritten, and it can be undone.',
      'Files moved: 1. Subfolders: 1. Nothing was deleted or overwritten.',
      'Files in this plan: 1. Done: 1. Put back: 0. Not done yet: 0.',
      'Files put back: 1. Nothing was deleted or overwritten.',
      'The sheet is ready. Invoices: 1. Total: 1.00. Tax: 0.00.'
    ])
  })

  // Root ignores permission bits, and Windows does not have them.
  it.skipIf(!process.getuid?.())('says how many files are left, and that no list could be written', () => {
    for (let index = 0; index < 501; index++) put(`f${index}.txt`)
    const { plan } = makePlan({ task: 'rename', pattern: '{date}-{number}' }).facts
    fs.chmodSync(workspace, 0o500)
    const applied = run(['apply', '--plan', plan])
    expect(applied.facts.next).toMatchObject({ now: expect.stringContaining('the next round') })
    expect(applied.shown).toEqual([
      'Files renamed: 500. Nothing was deleted or overwritten.',
      'No list file could be written this time.',
      'Files left for the next round: 1.',
      'Say so if you want everything put back.'
    ])
  })

  it('stays below the shell output limit when a run with the longest names stops at its end', () => {
    for (let index = 0; index < 120; index++) put(`${'长'.repeat(80)}${index + 100}.txt`, `${index}`, 1)
    put('last.jpg', 'last', 2)
    const { plan } = tidy(byType('夹'.repeat(85), 'txt'), byType('Pictures', 'jpg')).facts
    fs.writeFileSync(path.join(downloads, 'Pictures'), 'a file where the folder should go')
    for (let index = 0; index < 20; index++) put(`${'长'.repeat(80)}${index + 100}.txt`, 'changed since the plan')
    const applied = run(['apply', '--plan', plan])
    expect(applied.facts).toMatchObject({ ok: false, moved: 100, not_moved: 21 })
    expect(Buffer.byteLength(applied.text)).toBeLessThan(50_000)
    const listed = applied.shown.filter((line) => line.startsWith('| `长')).length
    expect(listed).toBeGreaterThan(0)
    expect(applied.shown).toContain(`Not listed here: ${100 - listed} more.`)
  })
})

describe('an interrupted run', () => {
  it('stops at the first unexpected failure, reports what moved, and undoes it', () => {
    put('1.txt', '1', 1)
    put('2.jpg', '2', 2)
    put('3.txt', '3', 3)
    const before = snapshot()
    const { plan } = tidy(byType('Texts', 'txt'), byType('Pictures', 'jpg')).facts
    fs.writeFileSync(path.join(downloads, 'Pictures'), 'a file where the folder should go')
    const applied = run(['apply', '--plan', plan])
    expect(applied.facts).toMatchObject({ ok: false, moved: 1, not_moved: 2 })
    expect(applied.facts.next.to_continue).toContain(`apply --plan ${plan}`)
    const done = [
      '**Files done so far**',
      '| Old name | Current place |',
      '| --- | --- |',
      '| `1.txt` | `Texts/1.txt` |'
    ]
    expect(applied.shown).toEqual([
      'This stopped halfway. Files done: 1. Files left alone: 2. Nothing was deleted or overwritten. Reason: the name of a subfolder is taken.',
      ...done,
      ...listLines(applied),
      'Say so if you want everything put back.'
    ])

    const status = run(['status', '--plan', plan])
    expect(status.facts).toMatchObject({ moved: 1, waiting: 2 })
    expect(status.shown).toEqual(['Files in this plan: 3. Done: 1. Put back: 0. Not done yet: 2.', ...done])

    fs.rmSync(path.join(downloads, 'Pictures'))
    expect(run(['undo', '--plan', plan]).facts).toMatchObject({ ok: true, put_back: 1 })
    expect(snapshot()).toEqual(before)
  })

  /** The state a crash leaves between adding the new name and removing the old one. */
  function crashHalfway(): { plan: string; before: Record<string, string> } {
    put('1.txt', '1', 1)
    put('2.txt', '2', 2)
    const before = snapshot()
    const { plan } = tidy(byType('Texts', 'txt')).facts
    fs.mkdirSync(path.join(downloads, 'Texts'))
    fs.linkSync(path.join(downloads, '1.txt'), path.join(downloads, 'Texts', '1.txt'))
    fs.mkdirSync(path.dirname(record(plan)), { recursive: true })
    const { ino, birthtimeNs } = fs.lstatSync(path.join(downloads, 'Texts'), { bigint: true })
    const entries = [
      { folder: 'Texts', id: `${ino}:${birthtimeNs}` },
      { command: 'apply', file: 0, step: 'start' }
    ]
    fs.writeFileSync(record(plan), `${entries.map((entry) => `\n${JSON.stringify(entry)}`).join('')}\n{"command":"app`)
    return { plan, before }
  }

  it('finishes a move that a crash cut in half', () => {
    const { plan } = crashHalfway()
    expect(run(['status', '--plan', plan]).facts).toMatchObject({ moved: 1, waiting: 1 })
    expect(run(['apply', '--plan', plan]).facts).toMatchObject({ ok: true, moved: 2 })
    expect(snapshot()).toEqual({ Texts: 'folder', 'Texts/1.txt': 'file 1', 'Texts/2.txt': 'file 2' })
  })

  it('undoes a move that a crash cut in half', () => {
    const { plan, before } = crashHalfway()
    expect(run(['undo', '--plan', plan]).facts).toMatchObject({ ok: true, not_put_back: 0 })
    expect(snapshot()).toEqual(before)
  })

  // Root ignores permission bits, and Windows does not have them.
  describe.skipIf(!process.getuid?.())('with a subfolder that does not open', () => {
    const access = (mode: number) => fs.chmodSync(path.join(downloads, 'Texts'), mode)
    afterEach(() => {
      if (fs.existsSync(path.join(downloads, 'Texts'))) access(0o700)
    })

    // Catches one closed subfolder that takes the report and the undo of all other files with it.
    it('moves, reports and undoes the other files', () => {
      put('a.txt')
      put('b.jpg')
      fs.mkdirSync(path.join(downloads, 'Texts'))
      const { plan } = tidy(byType('Texts', 'txt'), byType('Images', 'jpg')).facts
      access(0)
      const applied = run(['apply', '--plan', plan])
      expect(applied.facts).toMatchObject({ ok: true, moved: 1, not_moved: 1 })
      expect(applied.shown).toContain('- `a.txt`: no permission')
      expect(run(['status', '--plan', plan]).facts).toMatchObject({ moved: 1, waiting: 1 })
      expect(run(['undo', '--plan', plan]).facts).toMatchObject({ ok: true, put_back: 1, not_put_back: 0 })
      expect(fs.readdirSync(downloads).sort()).toEqual(['Texts', 'a.txt', 'b.jpg'])
    })

    it('puts back the other files after a full run, and the rest once it opens again', () => {
      put('a.txt')
      put('b.jpg')
      const before = snapshot()
      const { plan } = tidy(byType('Texts', 'txt'), byType('Images', 'jpg')).facts
      expect(run(['apply', '--plan', plan]).facts).toMatchObject({ moved: 2 })
      access(0)
      expect(run(['status', '--plan', plan]).facts).toMatchObject({ moved: 2 })
      const undone = run(['undo', '--plan', plan])
      expect(undone.facts).toMatchObject({ ok: true, put_back: 1, not_put_back: 1 })
      expect(undone.shown).toContain('- `Texts/a.txt`: no permission')
      access(0o700)
      expect(run(['undo', '--plan', plan]).facts).toMatchObject({ ok: true, put_back: 1, not_put_back: 0 })
      expect(snapshot()).toEqual(before)
    })

    it('names the closed subfolder, not a missing file, when a cut-off run had moved the file', () => {
      const { plan } = crashHalfway()
      fs.rmSync(path.join(downloads, '1.txt'))
      access(0)
      const applied = run(['apply', '--plan', plan])
      expect(applied.facts).toMatchObject({ ok: true, moved: 0, not_moved: 2 })
      expect(applied.shown).toContain('- `1.txt`: no permission')
      access(0o700)
      expect(run(['apply', '--plan', plan]).facts).toMatchObject({ ok: true, moved: 2 })
    })

    it('says which files of a cut-off run it cannot check, and settles them later', () => {
      const { plan, before } = crashHalfway()
      access(0)
      const status = run(['status', '--plan', plan])
      expect(status.facts).toMatchObject({ moved: 0, waiting: 1, unclear: 1 })
      expect(status.shown).toContain('Files that could not be checked, because their subfolder does not open: 1.')
      const undone = run(['undo', '--plan', plan])
      expect(undone.facts).toMatchObject({ ok: true, put_back: 0, not_put_back: 1 })
      expect(undone.shown).toContain('- `Texts/1.txt`: no permission')
      access(0o700)
      expect(run(['undo', '--plan', plan]).facts).toMatchObject({ ok: true, put_back: 1, not_put_back: 0 })
      expect(snapshot()).toEqual(before)
    })

    // Catches a retry that records an unsettled file as left alone, so that `undo` finds nothing to put back.
    it.each(['both names', 'only the new name'])('keeps a cut-off file with %s unclear through retries', (names) => {
      const { plan, before } = crashHalfway()
      if (names === 'only the new name') fs.rmSync(path.join(downloads, '1.txt'))
      access(0)
      const unclear = { moved: 0, waiting: 1, unclear: 1 }
      expect(run(['status', '--plan', plan]).facts).toMatchObject(unclear)
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(run(['apply', '--plan', plan]).facts).toMatchObject({ ok: true, moved: 0, not_moved: 2 })
        expect(run(['status', '--plan', plan]).facts).toMatchObject(unclear)
      }
      expect(run(['undo', '--plan', plan]).facts).toMatchObject({ ok: true, put_back: 0, not_put_back: 1 })
      access(0o700)
      expect(run(['undo', '--plan', plan]).facts).toMatchObject({ ok: true, put_back: 1, not_put_back: 0 })
      expect(snapshot()).toEqual(before)
    })

    // Catches a record that stays open for good, although a retry saw that the file had never moved.
    it('settles a cut-off file once a retry has seen its new place', () => {
      const { plan } = crashHalfway()
      fs.rmSync(path.join(downloads, 'Texts', '1.txt'))
      put('Texts/1.txt', 'another file')
      const applied = run(['apply', '--plan', plan])
      expect(applied.shown).toContain('- `1.txt`: the name is taken')
      access(0)
      const { facts } = run(['status', '--plan', plan])
      expect(facts).toMatchObject({ moved: 1, waiting: 1 })
      expect(facts).not.toHaveProperty('unclear')
    })
  })

  it('leaves a file in place when its old name was taken again, and says so', () => {
    put('a.txt', 'mine')
    const { plan } = tidy(byType('Texts', 'txt')).facts
    run(['apply', '--plan', plan])
    put('a.txt', 'newer')
    const undone = run(['undo', '--plan', plan])
    expect(undone.facts).toMatchObject({ put_back: 0, not_put_back: 1 })
    expect(undone.shown).toContain('- `Texts/a.txt`: the name is taken')
    expect(snapshot()).toMatchObject({ 'a.txt': 'file newer', 'Texts/a.txt': 'file mine' })
  })
})

describe('renaming files', () => {
  it('numbers files by date without reusing a taken name, and restores the names', () => {
    put('IMG_1.JPG', 'one', 1)
    put('scan.tar.gz', 'two', 1)
    put('2026-03-01-01.jpg', 'already named', 1)
    put('later.png', 'three', 2)
    const before = snapshot()
    const { plan } = makePlan({ task: 'rename', pattern: '{date}-{number}' }, ['--folder', downloads]).facts
    expect(run(['apply', '--plan', plan]).facts).toMatchObject({ ok: true, renamed: 3 })
    const after = snapshot()
    expect(Object.values(after).sort()).toEqual(Object.values(before).sort())
    expect(after).toMatchObject({ '2026-03-01-01.jpg': 'file already named', '2026-03-02-01.png': 'file three' })
    expect(Object.keys(after).every((name) => /^2026-03-0[12]-\d{2}\.(?:jpg|JPG|tar\.gz|png)$/.test(name))).toBe(true)
    run(['undo', '--plan', plan])
    expect(snapshot()).toEqual(before)
  })

  it('leaves out what the first round renamed and goes on with its numbers', () => {
    for (let index = 0; index < 505; index++) put(`IMG_${index}.${index % 2 ? 'jpg' : 'png'}`)
    const request = { task: 'rename', pattern: '{date}-{number}' }
    const first = run(['apply', '--plan', makePlan(request, ['--folder', downloads]).facts.plan])
    expect(first.facts).toMatchObject({ renamed: 500, remaining: 5 })
    const second = run(['apply', '--plan', makePlan(request, nextRound(first)).facts.plan])
    expect(second.facts).toMatchObject({ renamed: 5, not_moved: 0 })
    const numbers = Object.keys(snapshot()).map((name) => /^2026-03-01-(\d{3})\.(?:jpg|png)$/.exec(name)?.[1])
    expect(new Set(numbers).size).toBe(505)
    expect(numbers).toContain('505')
  })

  it.each([
    ['another extension', { 1: 'a.exe' }, 'extension_changed'],
    ['a path', { 1: '../a.txt' }, 'bad_name'],
    ['a reserved Windows name', { 1: 'con.txt' }, 'bad_name'],
    ['a trailing dot', { 1: 'a.txt.' }, 'bad_name'],
    ['one name for two files', { 1: 'c.txt', 2: 'C.txt' }, 'target_exists']
  ])('refuses %s', (_, names, error) => {
    put('a.txt', 'a', 1)
    put('b.txt', 'b', 2)
    expect(makePlan({ task: 'rename', names }).facts).toMatchObject({ ok: false, error })
  })
})

describe('stored plans', () => {
  it('does not run a plan that changed after it was stored', () => {
    put('a.txt')
    put('b.txt')
    const { plan } = tidy({ name: 'Texts', files: [1] }).facts
    const before = snapshot()
    const file = storedPlan(plan)
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('a.txt', 'b.txt'))
    expect(run(['apply', '--plan', plan]).facts).toMatchObject({ ok: false, error: 'plan_changed' })
    expect(snapshot()).toEqual(before)
  })

  it('does not run a plan that reaches outside its folder, even under a matching digest', () => {
    const stat = fs.lstatSync(put('a.txt'), { bigint: true })
    const text = JSON.stringify({
      task: 'rename',
      lang: 'en',
      folder: downloads,
      files: [{ from: 'a.txt', to: null, name: '../a.txt', id: `${stat.size}:${stat.mtimeNs}:${stat.ino}` }]
    })
    const id = createHash('sha256').update(text).digest('hex').slice(0, 32)
    fs.mkdirSync(path.dirname(storedPlan(id)), { recursive: true })
    fs.writeFileSync(storedPlan(id), text)
    expect(run(['apply', '--plan', id]).facts).toMatchObject({ ok: false, error: 'plan_broken' })
    expect(fs.existsSync(path.join(downloads, 'a.txt'))).toBe(true)
  })
})

describe('folders', () => {
  it('refuses the disk root, the home folder and the data of Cherry Studio', () => {
    const inside = path.join(root, 'userdata', 'Files')
    fs.mkdirSync(inside)
    for (const folder of [path.parse(root).root, path.join(root, 'home'), path.join(root, 'userdata'), inside])
      expect(run(['scan', '--folder', folder]).facts, folder).toEqual({ ok: false, error: 'folder_not_allowed' })
  })

  // Root ignores permission bits, and Windows does not have them.
  it.skipIf(!process.getuid?.())('says that a folder cannot be read without quoting the system', () => {
    fs.chmodSync(downloads, 0)
    try {
      const scan = run(['scan', '--downloads'])
      expect(scan.text.trim()).toBe('{"ok":false,"error":"folder_no_permission"}')
    } finally {
      fs.chmodSync(downloads, 0o700)
    }
  })
})

describe('what leaves the script', () => {
  // Catches a script that spins forever, holding the shell, once `| head` has read enough.
  it('ends when its reader stops early', async () => {
    for (let index = 0; index < 400; index++) put(`${'n'.repeat(80)}${index}.txt`)
    const child = spawn(runtime, [script, 'scan', '--downloads'], {
      env: { PATH: process.env.PATH, CHERRY_STUDIO_AGENT_DATA_DIR: agentData, CHERRY_STUDIO_DOWNLOADS_DIR: downloads },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000
    })
    child.stdout.destroy()
    const signal = await new Promise((resolve) => child.on('exit', (_code, name) => resolve(name)))
    expect(signal).toBeNull()
  })

  async function textOf(file: string): Promise<string> {
    if (!file.endsWith('.xlsx')) return fs.readFileSync(file, 'utf8')
    const { files } = await JSZip.loadAsync(fs.readFileSync(file))
    return (await Promise.all(Object.values(files).map((entry) => entry.async('string')))).join('\n')
  }

  it('never carries file contents, hashes or broken input into output, records or lists', async () => {
    const content = `${MARKER} in the contents`
    const secrets = [MARKER, createHash('sha256').update(content).digest('hex')]
    put('a.txt', content, 1)
    put('b.txt', content, 2)
    put('c.txt', `${MARKER} other`, 3)
    if (process.platform === 'darwin')
      spawnSync('/usr/bin/xattr', ['-w', 'com.apple.metadata:kMDItemWhereFroms', MARKER, path.join(downloads, 'a.txt')])

    const outputs: string[] = []
    const keep = (result: Result) => {
      outputs.push(result.text)
      return result
    }
    const scan = keep(run(['scan', '--downloads'])).facts
    expect(scan.duplicates).toBe(1)
    const planning = ['plan', '--scan', scan.scan]
    for (const broken of [`{"task": ${MARKER}`, `[${JSON.stringify(MARKER)}]`, JSON.stringify({ task: MARKER })]) {
      fs.writeFileSync(scan.next.write_plan_to, broken)
      expect(keep(run(planning)).facts.ok).toBe(false)
    }
    fs.writeFileSync(
      scan.next.write_plan_to,
      JSON.stringify({ task: 'tidy', note: MARKER, folders: [byType('Texts', 'txt')] })
    )
    const { plan } = keep(run(planning)).facts
    put('Texts/c.txt', 'taken', 1)
    keep(run(['apply', '--plan', plan]))
    keep(run(['status', '--plan', plan]))
    keep(run(['undo', '--plan', plan]))
    keep(run(['undo', '--plan', plan]))
    fs.appendFileSync(storedPlan(plan), MARKER)
    for (const command of ['apply', 'undo', 'status']) expect(keep(run([command, '--plan', plan])).facts.ok).toBe(false)
    keep(run(['status']))
    keep(run([MARKER]))
    keep(run(['scan', '--folder', path.join(root, MARKER)]))
    const sheet = keep(run(['sheet'])).facts
    fs.writeFileSync(sheet.next.write_rows_to, `{"files": ["${MARKER}"`)
    keep(run(['sheet', '--id', sheet.sheet]))

    const written = [record(plan), ...fs.readdirSync(workspace).map((name) => path.join(workspace, name))]
    expect(written.length).toBeGreaterThan(1)
    for (const text of [...outputs, ...(await Promise.all(written.map(textOf)))])
      for (const secret of secrets) expect(text).not.toContain(secret)
  })
})

describe('the invoice sheet', () => {
  const rows = [
    { file: 'a.pdf', date: '2026-03-01', item: '办公用品', total: 0.1, tax: 0.01 },
    { file: 'b.pdf', date: '2026-03-02', item: '=1+1', total: '¥1,234.20', tax: null },
    { file: 'c.pdf', date: null, item: null, total: null, tax: null },
    { file: 'd.pdf', date: '2026-03-04', item: '餐费 *a|b*', total: 0.2, tax: 0.02, unclear: ['total'] }
  ]
  const files = rows.map(({ file }) => file)

  function write(request: object, runtimeArgs?: string[]): Result {
    const { sheet, next } = run(['sheet']).facts
    fs.writeFileSync(next.write_rows_to, JSON.stringify({ lang: 'zh', ...request }))
    return run(['sheet', '--id', sheet], runtimeArgs)
  }

  it('writes one row per invoice, exact totals, and yellow for what needs checking', async () => {
    const result = write({ files, rows })
    expect(result.shown).toEqual([
      '表格做好了：4 张发票，合计 1234.50，税额 0.03。',
      '看不清的金额没有算进去。',
      '| 日期 | 项目 | 合计 | 税额 | 来源文件名 |',
      '| --- | --- | --- | --- | --- |',
      '| 2026-03-01 | 办公用品 | 0.10 | 0.01 | `a.pdf` |',
      '| 2026-03-02 | =1+1 | 1234.20 | **需要核对** | `b.pdf` |',
      '| **需要核对** | **需要核对** | **需要核对** | **需要核对** | `c.pdf` |',
      '| 2026-03-04 | 餐费 \\*a\\|b\\* | 0.20 **需要核对** | 0.02 | `d.pdf` |',
      '标黄的格子有 6 个，请对照发票核对。',
      `表格：\`${path.basename(result.facts.file)}\``,
      `位置：\`${result.facts.file}\``
    ])
    expect(result.facts).toMatchObject({ ok: true, rows: 4, total: '1234.50', tax: '0.03', cells_to_check: 6 })
    const sheet = await readSheet(result.facts.file)
    const yellow: string[] = []
    sheet.eachRow((row: any) =>
      row.eachCell({ includeEmpty: true }, (cell: any) => {
        if (cell.fill?.fgColor?.argb === 'FFFFFF00') yellow.push(cell.address)
      })
    )
    expect(yellow).toEqual(['D3', 'A4', 'B4', 'C4', 'D4', 'C5', 'C6', 'D6'])
    expect(sheet.getCell('A2').value).toEqual(new Date(Date.UTC(2026, 2, 1)))
    expect(sheet.getCell('B3').value).toBe('=1+1')
    expect(sheet.getCell('C3').value).toBe(1234.2)
    expect(sheet.getCell('C6').value).toMatchObject({ formula: 'SUM(C2:C5)', result: 1234.5 })
    expect([2, 3, 4, 5].map((row) => sheet.getCell(`E${row}`).value)).toEqual(['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'])
  })

  it.each([
    ['an invoice without a row', { files: ['a.pdf', 'x.pdf'], rows: [rows[0]] }, 'file_without_row'],
    ['a name that is written in two ways', { files: ['a 1.pdf'], rows: [rows[0]] }, 'file_without_row'],
    ['two rows for one invoice', { files: ['a.pdf'], rows: [rows[0], rows[0]] }, 'one_row_per_file'],
    ['an amount that is not a number', { files: ['a.pdf'], rows: [{ ...rows[0], total: '12?4' }] }, 'bad_amount'],
    ['a date that does not exist', { files: ['a.pdf'], rows: [{ ...rows[0], date: '2026-02-30' }] }, 'bad_date']
  ])('refuses %s', (_, request, error) => {
    expect(write(request).facts).toMatchObject({ ok: false, error })
    expect(fs.readdirSync(workspace)).toEqual([])
  })

  it('takes two invoices with the same name, one row each', async () => {
    const same = [rows[0], { ...rows[1], file: 'a.pdf' }]
    const result = write({ files: ['a.pdf', 'a.pdf'], rows: same })
    expect(result.facts).toMatchObject({ ok: true, rows: 2, total: '1234.30' })
    expect(write({ files: ['a.pdf', 'a.pdf'], rows: [rows[0]] }).facts).toMatchObject({ error: 'file_without_row' })
    expect(write({ files: ['a.pdf', 'b.pdf'], rows: same }).facts).toMatchObject({ error: 'file_without_row' })
  })

  it('never replaces an earlier sheet', () => {
    const request = { files: ['a.pdf'], rows: [rows[0]] }
    const first = write(request).facts.file
    const content = fs.readFileSync(first)
    expect(write(request).facts.file).not.toBe(first)
    expect(fs.readFileSync(first)).toEqual(content)
  })

  it.skipIf(process.env.CHERRY_FILE_TASKS_RUNTIME)(
    'writes a CSV that names the cells to check when it cannot write a workbook',
    () => {
      const preload = path.join(root, 'no-deflate.mjs')
      fs.writeFileSync(
        preload,
        `import zlib from 'node:zlib'
import { syncBuiltinESMExports } from 'node:module'
zlib.deflateRawSync = () => { throw new Error('${MARKER}') }
syncBuiltinESMExports()`
      )
      const result = write({ files, rows }, ['--import', `file://${preload}`])
      expect(result.facts).toMatchObject({ ok: true, format: 'csv', rows: 4 })
      expect(result.shown).toContain('这次没有写成 Excel，是一个 CSV 文件；要核对的格子写在「需要核对」一列。')
      const lines = fs.readFileSync(result.facts.file, 'utf8').split('\r\n')
      expect(lines[2]).toBe("2026-03-02,'=1+1,1234.20,,b.pdf,税额")
      expect(lines[3]).toBe(',,,,c.pdf,日期 / 项目 / 合计 / 税额')
      expect(result.text).not.toContain(MARKER)
    }
  )
})
