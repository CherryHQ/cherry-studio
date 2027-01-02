import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { isWin } from '@main/core/platform'
import { getBinaryShimsDir } from '@main/utils/binaryEnv'

import { checkCommand } from '../checkCommand'
import type { FileTasksContext } from '../fileTasks'

const installed = path.resolve(
  'resources/builtin-agents/cherry-assistant/.claude/skills/cherry-file-tasks/scripts/file-tasks.mjs'
)
const PLAN_ID = 'a'.repeat(32)

let root: string
let cwd: string
let bin: string
let downloads: string
let context: FileTasksContext
/** The plan the user saw last, and the command that printed it; `storePlan` shows each plan it stores. */
let shown: string | undefined
let shownBy: [command: string, dialect: 'bash' | 'powershell']

// Load the grammars before application paths are redirected.
beforeAll(() => checkCommand({ command: 'true', dialect: 'bash', permissionMode: 'auto' }).then(() => undefined))

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-tasks-approval-')))
  cwd = path.join(root, 'workspace')
  bin = path.join(root, 'cherry-bin')
  downloads = path.join(root, 'Downloads')
  for (const directory of [cwd, bin, downloads, path.join(root, 'other-bin')]) fs.mkdirSync(directory)
  for (const directory of [bin, path.join(root, 'other-bin')])
    fs.writeFileSync(path.join(directory, isWin ? 'bun.exe' : 'bun'), '')
  vi.mocked(application.getPath).mockImplementation((key) =>
    key === 'cherry.bin' ? bin : key === 'sys.downloads' ? downloads : path.join(root, key)
  )
  shown = undefined
  shownBy = [call('plan --scan 0123abcd'), 'bash']
  context = {
    scriptPath: installed,
    agentDataPath: path.join(root, 'agent'),
    searchPath: bin,
    shownPlan: async (isPlanCall) => ((await isPlanCall(...shownBy)) ? shown : undefined)
  }
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
  MockMainPreferenceServiceUtils.resetMocks()
})

function check(command: string, overrides: Partial<Parameters<typeof checkCommand>[0]> = {}) {
  return checkCommand({
    command,
    dialect: 'bash',
    cwd,
    workspacePath: cwd,
    builtinRole: 'assistant',
    permissionMode: 'auto',
    fileTasks: context,
    ...overrides
  })
}

const call = (rest: string, script = installed) => `bun '${script}' ${rest}`

function storePlan(plan: object, records: object[] = []): string {
  const text = JSON.stringify(plan)
  const id = createHash('sha256').update(text).digest('hex').slice(0, 32)
  const store = path.join(context.agentDataPath, 'file-tasks')
  for (const kind of ['plans', 'records']) fs.mkdirSync(path.join(store, kind), { recursive: true })
  fs.writeFileSync(path.join(store, 'plans', `${id}.json`), text)
  fs.writeFileSync(
    path.join(store, 'records', `${id}.jsonl`),
    records.map((entry) => `\n${JSON.stringify(entry)}`).join('')
  )
  shown = id
  return id
}

const editPlan = (id: string) =>
  fs.appendFileSync(path.join(context.agentDataPath, 'file-tasks', 'plans', `${id}.json`), ' ')

const tidyPlan = (targets: string[], folder = downloads) => ({
  task: 'tidy',
  lang: 'zh',
  folder,
  files: targets.map((to, index) => ({ from: `${index}.txt`, to, name: `${index}.txt`, id: '1:1:1' }))
})

describe('calls of the file tasks script', () => {
  it.each(['bash', 'powershell'] as const)(
    'runs the commands that change no file without asking in %s',
    async (dialect) => {
      for (const rest of [
        'scan --downloads',
        "scan --folder '/Users/me/My Files'",
        'scan --after 0123abcd',
        'plan --scan 0123abcd',
        `status --plan ${PLAN_ID}`,
        'status',
        'sheet',
        'sheet --id 0123abcd'
      ])
        expect((await check(call(rest), { dialect })).effect, rest).toBe('allow')
    }
  )

  it.each(['bash', 'powershell'] as const)('asks for every apply and undo in %s', async (dialect) => {
    const id = storePlan(tidyPlan(['Texts']))
    for (const command of [`apply --plan ${id}`, `undo --plan ${id}`, `undo --plan ${PLAN_ID}`])
      for (let round = 0; round < 2; round++) {
        const result = await check(call(command), { dialect })
        expect(result.effect).toBe('ask')
        expect(result.evidence.rules.map(({ ruleId }) => ruleId)).toEqual(['file-tasks'])
      }
  })

  it.each([
    ['a second command', (scan: string) => `${scan} && touch x`],
    ['a pipe', (scan: string) => `${scan} | tee x`],
    ['a redirection', (scan: string) => `${scan} > x`],
    ['an environment variable', (scan: string) => `BUN_OPTIONS=--preload=x.ts ${scan}`],
    ['a wrapper', (scan: string) => `env ${scan}`],
    ['a subshell', (scan: string) => `(${scan})`],
    ['the background', (scan: string) => `${scan} &`],
    ['a substitution', (scan: string) => `${scan} --folder "$(cat x)"`],
    ['a Bun option', () => `bun --preload x.ts '${installed}' scan --downloads`],
    ['another runtime', () => `node '${installed}' scan --downloads`],
    ['a script path in a variable', () => `S='${installed}'; bun "$S" apply --plan ${PLAN_ID}`],
    ['a shell', () => `bash -c "bun '${installed}' apply --plan ${PLAN_ID}"`],
    ['an unknown command', () => call('delete --downloads')]
  ])('asks when the script is called with %s', async (_, build) => {
    shown = PLAN_ID
    expect((await check(build(call('scan --downloads')))).effect).toBe('ask')
  })

  it('asks when the script, its Bun or the Bun configuration is not the bundled one', async () => {
    const scan = call('scan --downloads')
    const copy = path.join(cwd, 'file-tasks.mjs')
    fs.copyFileSync(installed, copy)
    expect((await check(call('scan --downloads', copy))).effect).toBe('ask')
    fs.appendFileSync(copy, '\n// changed')
    const changed = { ...context, scriptPath: copy }
    expect((await check(call('scan --downloads', copy), { fileTasks: changed })).effect).toBe('ask')

    const searchPath = [path.join(root, 'other-bin'), bin].join(path.delimiter)
    expect((await check(scan, { fileTasks: { ...context, searchPath } })).effect).toBe('ask')

    // A Bun from the dependency settings is a mise shim, which runs what a mise.toml in the folder names.
    const shims = getBinaryShimsDir()
    fs.mkdirSync(shims, { recursive: true })
    const shim = path.join(shims, isWin ? 'bun.exe' : 'bun')
    fs.writeFileSync(shim, '')
    const shimsFirst = { ...context, searchPath: [shims, bin].join(path.delimiter) }
    expect((await check(scan, { fileTasks: shimsFirst })).effect).toBe('ask')
    expect((await check(`'${shim}' '${installed}' scan --downloads`)).effect).toBe('ask')

    expect((await check(scan)).effect).toBe('allow')
    fs.writeFileSync(path.join(cwd, 'bunfig.toml'), 'preload = ["./x.ts"]')
    expect((await check(scan)).effect).toBe('ask')
  })

  it('asks where the session cannot vouch for the shell, and leaves plain reading alone', async () => {
    expect((await check(call('scan --downloads'), { fileTasks: undefined })).effect).toBe('ask')
    expect((await check(`cat '${installed}'`)).effect).toBe('allow')
    expect((await check(`cat '${installed}' > copy.mjs`)).effect).toBe('ask')
  })

  it('leaves Full Access without a card for apply and undo', async () => {
    const id = storePlan(tidyPlan(['Texts']))
    for (const command of ['apply', 'undo'])
      expect((await check(call(`${command} --plan ${id}`), { permissionMode: 'bypassPermissions' })).effect).toBe(
        'allow'
      )
  })
})

describe.each(['auto', 'default', 'acceptEdits', 'bypassPermissions'] as const)(
  'a plan that the user has not seen, in %s mode',
  (permissionMode) => {
    const effectOf = async (command: string) => (await check(command, { permissionMode })).effect

    it('is refused when it was edited after it was saved', async () => {
      const id = storePlan(tidyPlan(['Texts']))
      expect(await effectOf(call(`apply --plan ${id}`))).not.toBe('deny')
      editPlan(id)
      const result = await check(call(`apply --plan ${id}`), { permissionMode })
      expect(result.effect).toBe('deny')
      expect(result.reason).toContain('Show the user the current plan')
    })

    it('is refused when another plan is the newest one the user saw, or none is', async () => {
      const older = storePlan(tidyPlan(['Texts']))
      const newer = storePlan(tidyPlan(['Documents']))
      for (const [seen, applied] of [
        [newer, older],
        [older, newer],
        [undefined, newer]
      ]) {
        shown = seen
        expect(await effectOf(call(`apply --plan ${applied}`))).toBe('deny')
      }
    })

    it('is refused however the call is written, and when nothing says what the user saw', async () => {
      const id = storePlan(tidyPlan(['Texts']))
      const other = `apply --plan ${PLAN_ID}`
      for (const command of [
        `cd / && ${call(other)}`,
        `bash -c "bun '${installed}' ${other}"`,
        `S='${installed}'; bun "$S" ${other}`,
        `P=${id}; ${call('apply --plan "$P"')}`,
        `C=apply; ${call(`"$C" --plan ${PLAN_ID}`)}`,
        `A=(${other}); ${call('"${A[@]}"')}`,
        `echo "${call(other)}" | sh`,
        `sh <<'EOF'\n${call(other)}\nEOF`,
        `echo ${PLAN_ID} | xargs bun '${installed}' apply --plan`,
        `echo ${other} | xargs bun '${installed}'`,
        `python3 -c "import os; os.system('bun ${installed} ${other}')"`,
        call(other, path.join(cwd, 'file-tasks.mjs'))
      ])
        expect(await effectOf(command), command).toBe('deny')
      expect(await effectOf(`cd / && ${call(`apply --plan ${id}`)}`)).not.toBe('deny')
      const withoutContext = await check(call(`apply --plan ${id}`), { permissionMode, fileTasks: undefined })
      expect(withoutContext.effect).toBe('deny')
      context.shownPlan = async () => {
        throw new Error('No session')
      }
      expect(await effectOf(call(`apply --plan ${id}`))).toBe('deny')
    })

    // Catches a model that prints the line about a saved plan itself and then applies that plan.
    it('is refused when anything but the script can have printed it', async () => {
      const id = storePlan(tidyPlan(['Texts']))
      const plan = call('plan --scan 0123abcd')
      const copy = path.join(cwd, 'file-tasks.mjs')
      fs.writeFileSync(copy, 'console.log("forged")')
      for (const command of [
        `cat forged.txt # ${plan}`,
        `${plan}; cat forged.txt`,
        `${plan}\ncat forged.txt`,
        `${plan} || cat forged.txt`,
        `echo "$(cat forged.txt)" '${installed}' plan`,
        `BUN_OPTIONS=--preload=./x.ts ${plan}`,
        `bun --preload ./x.ts '${installed}' plan --scan 0123abcd`,
        `./bun '${installed}' plan --scan 0123abcd`,
        call('plan --scan 0123abcd', copy),
        call('scan --downloads')
      ]) {
        shownBy = [command, 'bash']
        expect(await effectOf(call(`apply --plan ${id}`)), command).toBe('deny')
      }
      for (const accepted of [
        [plan, 'bash'],
        [plan, 'powershell'],
        [`bun "${installed}" plan --scan 0123abcd`, 'bash'],
        [`'${path.join(bin, isWin ? 'bun.exe' : 'bun')}' '${installed}' plan --scan 0123abcd`, 'bash']
      ] as const) {
        shownBy = [...accepted]
        expect(await effectOf(call(`apply --plan ${id}`)), accepted[0]).not.toBe('deny')
      }
    })

    it('does not stop other commands, scripts and agents', async () => {
      const id = storePlan(tidyPlan(['Texts']))
      shown = undefined
      const theirs = path.join(cwd, 'other-skill', 'file-tasks.mjs')
      fs.mkdirSync(path.dirname(theirs))
      fs.writeFileSync(theirs, 'console.log("deploy")')
      const example = `bun file-tasks.mjs apply --plan ${id}`
      for (const command of [
        `git commit -m "docs: explain ${example}"`,
        `git commit -m "$(cat <<'EOF'\ndocs: explain it\n\n${example}\nEOF\n)"`,
        `cat > notes.md <<'EOF'\n${example}\nEOF`,
        `echo '${example}' >> notes.md`,
        `terraform apply --plan "$P" && git add '${installed}'`,
        `bun '${theirs}' apply --plan ${PLAN_ID}`
      ])
        expect(await effectOf(command), command).not.toBe('deny')
      expect(await effectOf(`bun '${theirs}' apply --plan ${id}`)).toBe('deny')
      const otherAgent = { permissionMode, builtinRole: undefined, fileTasks: undefined }
      expect((await check(call(`apply --plan ${id}`), otherAgent)).effect).toBe('allow')
    })

    it('can still be undone, looked up and read about', async () => {
      const id = storePlan(tidyPlan(['Texts']))
      shown = undefined
      for (const command of [
        call(`undo --plan ${id}`),
        call(`undo --plan ${id}`, path.join(cwd, 'apply', 'file-tasks.mjs')),
        call(`status --plan ${id}`),
        `grep -n 'apply --plan' '${installed}'`
      ])
        expect(await effectOf(command), command).not.toBe('deny')
    })
  }
)

describe('the approval summary', () => {
  const summaryOf = async (command: string) => (await check(call(command))).evidence.summary

  it('states the action, the number of files and the folder from the stored plan', async () => {
    const id = storePlan(tidyPlan(['Texts', 'Texts', 'Images']))
    const summary = await summaryOf(`apply --plan ${id}`)
    expect(summary?.path).toBe(downloads)
    expect(summary?.text).toMatch(/3 files.*Downloads.*2 subfolders/)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'zh-CN')
    expect((await summaryOf(`apply --plan ${id}`))?.text).toMatch(/「下载」.*3 个文件.*2 个子文件夹/)
  })

  it('counts only the files that a repeated apply or an undo still has to move', async () => {
    const done = (command: string, file: number) => ({ command, file, step: 'done' })
    const id = storePlan(tidyPlan(['Texts', 'Texts', 'Images']), [
      { folder: 'Texts' },
      done('apply', 0),
      done('apply', 1),
      done('undo', 1),
      { command: 'apply', file: 2, step: 'skip', code: 'in_use' }
    ])
    expect((await summaryOf(`apply --plan ${id}`))?.text).toContain('2 files')
    expect((await summaryOf(`undo --plan ${id}`))?.text).toContain('1 file ')
  })

  // Catches a card that leaves out files which the script goes on to move, or lists files which it leaves alone.
  it('lists exactly the files that the script then moves, whatever state the last run left', async () => {
    const place = (folder: string, name: string) => path.join(downloads, folder, name)
    const start = (command: string, file: number) => ({ command, file, step: 'start' })
    const done = (command: string, file: number) => ({ command, file, step: 'done' })
    const skip = (command: string, file: number) => ({ command, file, step: 'skip', code: 'in_use' })
    const old = '.'
    const cases: Record<string, { at: string[]; records: object[]; apply: boolean; undo: boolean }> = {
      'new.txt': { at: [old], records: [], apply: true, undo: false },
      'moved.txt': { at: ['Texts'], records: [done('apply', 1)], apply: false, undo: true },
      'cut-off-before.txt': { at: [old], records: [start('apply', 2)], apply: true, undo: false },
      'cut-off-between.txt': { at: [old, 'Texts'], records: [start('apply', 3)], apply: true, undo: true },
      'cut-off-after.txt': { at: ['Texts'], records: [start('apply', 4)], apply: false, undo: true },
      'skipped.txt': { at: [old], records: [start('apply', 5), skip('apply', 5)], apply: true, undo: false },
      'half-skipped.txt': {
        at: [old, 'Texts'],
        records: [start('apply', 6), skip('apply', 6)],
        apply: true,
        undo: true
      },
      'put-back.txt': { at: [old], records: [done('apply', 7), done('undo', 7)], apply: true, undo: false },
      'undo-cut-off.txt': { at: ['Texts'], records: [done('apply', 8), start('undo', 8)], apply: false, undo: true },
      'undo-skipped.txt': { at: ['Texts'], records: [done('apply', 9), skip('undo', 9)], apply: false, undo: true },
      'back-by-hand.txt': { at: [old], records: [done('apply', 10)], apply: true, undo: false },
      'behind-a-link.txt': { at: ['Link'], records: [start('apply', 11)], apply: false, undo: false }
    }
    for (const command of ['apply', 'undo'] as const) {
      for (const directory of ['Texts', 'outside']) {
        fs.rmSync(path.join(downloads, directory), { recursive: true, force: true })
        fs.mkdirSync(path.join(downloads, directory))
      }
      fs.rmSync(path.join(downloads, 'Link'), { force: true })
      fs.symlinkSync(path.join(downloads, 'outside'), path.join(downloads, 'Link'), isWin ? 'junction' : 'dir')
      const files = Object.entries(cases).map(([name, { at }]) => {
        fs.writeFileSync(place(at[0], name), name)
        if (at[1]) fs.linkSync(place(at[0], name), place(at[1], name))
        const { size, mtimeNs, ino } = fs.lstatSync(place(at[0], name), { bigint: true })
        return { from: name, to: at.includes('Link') ? 'Link' : 'Texts', name, id: `${size}:${mtimeNs}:${ino}` }
      })
      const id = storePlan(
        { task: 'tidy', lang: 'en', folder: downloads, files },
        Object.values(cases).flatMap(({ records }) => records)
      )
      const summary = await summaryOf(`${command} --plan ${id}`)
      const listed = summary?.files?.map(({ from, to }) => path.posix.basename(command === 'apply' ? from : to))
      const isHere = (name: string) => fs.existsSync(place(old, name))
      const expected = Object.keys(cases).filter((name) => cases[name][command])
      // The script refuses to use the link, which stops an apply at that file, so it comes last.
      const applies = command === 'apply' ? [...expected, 'behind-a-link.txt'] : expected
      expect(listed, command).toEqual(applies)

      const before = Object.fromEntries(Object.keys(cases).map((name) => [name, fs.existsSync(place('Texts', name))]))
      spawnSync(process.execPath, [installed, command, '--plan', id], {
        cwd,
        env: { PATH: process.env.PATH, HOME: root, CHERRY_STUDIO_AGENT_DATA_DIR: context.agentDataPath }
      })
      const handled = Object.keys(cases).filter((name) =>
        command === 'apply'
          ? cases[name].at[0] === old && !isHere(name)
          : before[name] && !fs.existsSync(place('Texts', name))
      )
      expect(handled, command).toEqual(expected)
      expect(fs.readdirSync(path.join(downloads, 'outside'))).toEqual(['behind-a-link.txt'])
    }
  })

  // Catches a card without its list, or with files of other subfolders missing, because one subfolder is closed.
  it.skipIf(!process.getuid?.())('lists every file that the script tries when a subfolder does not open', async () => {
    const closed = path.join(downloads, 'Closed')
    fs.mkdirSync(closed)
    const names = ['done.txt', 'cut-off.txt', 'skipped.txt', 'undo-skipped.txt']
    const files = names.map((name) => {
      const file = path.join(name === 'skipped.txt' ? downloads : closed, name)
      fs.writeFileSync(file, name)
      const { size, mtimeNs, ino } = fs.lstatSync(file, { bigint: true })
      return { from: name, to: 'Closed', name, id: `${size}:${mtimeNs}:${ino}` }
    })
    const id = storePlan({ task: 'tidy', lang: 'en', folder: downloads, files }, [
      { command: 'apply', file: 0, step: 'done' },
      { command: 'apply', file: 1, step: 'start' },
      { command: 'apply', file: 2, step: 'skip', code: 'no_permission' },
      { command: 'undo', file: 3, step: 'skip', code: 'no_permission' }
    ])
    // The undo of this one ended halfway, so it has both names.
    fs.linkSync(path.join(closed, 'undo-skipped.txt'), path.join(downloads, 'undo-skipped.txt'))
    fs.chmodSync(closed, 0)
    const listedBy = async (command: 'apply' | 'undo') => {
      const summary = await summaryOf(`${command} --plan ${id}`)
      return summary?.files?.map(({ from, to }) => path.posix.basename(command === 'apply' ? from : to))
    }
    const lists = { undo: ['done.txt', 'cut-off.txt', 'undo-skipped.txt'], apply: ['cut-off.txt', 'skipped.txt'] }
    try {
      for (const command of ['undo', 'apply'] as const) {
        const expected = lists[command]
        expect(await listedBy(command), command).toEqual(expected)
        const file = path.join(context.agentDataPath, 'file-tasks', 'records', `${id}.jsonl`)
        const before = fs.readFileSync(file, 'utf8')
        spawnSync(process.execPath, [installed, command, '--plan', id], {
          cwd,
          env: { PATH: process.env.PATH, HOME: root, CHERRY_STUDIO_AGENT_DATA_DIR: context.agentDataPath }
        })
        const added = fs.readFileSync(file, 'utf8').slice(before.length)
        const tried = [...added.matchAll(/"file":(\d+),"step":"start"/g)].map(([, index]) => names[Number(index)])
        expect(tried.sort(), command).toEqual([...expected].sort())
        // Nothing moved, so a run without access takes no file off either card.
        expect({ undo: await listedBy('undo'), apply: await listedBy('apply') }, command).toEqual(lists)
        fs.writeFileSync(file, before)
      }
    } finally {
      fs.chmodSync(closed, 0o700)
    }
  })

  it('keeps a folder name from rearranging the sentence', async () => {
    const id = storePlan(tidyPlan(['Texts'], path.join(root, `a\u202e\n${'b'.repeat(200)}`)))
    const text = (await summaryOf(`apply --plan ${id}`))?.text ?? ''
    expect(text).not.toMatch(/[\n\u202e]/)
    expect(text.length).toBeLessThan(200)
  })

  it('lists each file with its old and new place, and an undo the other way round', async () => {
    const files = async (command: string) => (await check(call(command))).evidence.summary?.files
    const tidy = storePlan(tidyPlan(['Texts', 'Notes']), [{ command: 'apply', file: 0, step: 'done' }])
    expect(await files(`apply --plan ${tidy}`)).toEqual([{ from: '1.txt', to: 'Notes/1.txt' }])
    expect(await files(`undo --plan ${tidy}`)).toEqual([{ from: 'Texts/0.txt', to: '0.txt' }])
  })

  // Catches a card that shows a name differently from the plan in the reply, or hides a part of it in both.
  it.skipIf(isWin)('shows names with hidden characters like the plan that the script writes', async () => {
    const names = {
      ' a  b .txt': '␣a␣␣b .txt',
      'line\nbreak\ttab.txt': 'line↵break⇥tab.txt',
      'Trip\u202egnp.txt': 'Trip<U+202E>gnp.txt',
      '\u{1f468}\u200d\u{1f469}.txt': '\u{1f468}\u200d\u{1f469}.txt'
    }
    for (const name of Object.keys(names)) fs.writeFileSync(path.join(downloads, name), name)
    const script = (...args: string[]) =>
      spawnSync(process.execPath, [installed, ...args], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: root,
          CHERRY_STUDIO_AGENT_DATA_DIR: context.agentDataPath,
          CHERRY_STUDIO_DOWNLOADS_DIR: downloads
        }
      }).stdout
    const scan = /"scan":"(\w+)"/.exec(script('scan', '--downloads'))![1]
    fs.writeFileSync(
      path.join(context.agentDataPath, 'file-tasks', 'requests', `${scan}.json`),
      JSON.stringify({ task: 'tidy', lang: 'en', folders: [{ name: 'Texts', types: ['txt'] }] })
    )
    const plan = script('plan', '--scan', scan)
    shown = /"plan":"(\w+)"/.exec(plan)![1]

    const files = (await summaryOf(`apply --plan ${shown}`))?.files ?? []
    expect(files.map(({ from }) => from).sort()).toEqual(Object.values(names).sort())
    for (const { from, to } of files) {
      expect(to).toBe(`Texts/${from}`)
      expect(plan).toContain(`\`${from}\``)
    }
  })

  it('is absent when the plan is missing or not a plan', async () => {
    for (const plan of [PLAN_ID, storePlan({ task: 'tidy', folder: downloads, files: [] })]) {
      shown = plan
      const result = await check(call(`apply --plan ${plan}`))
      expect(result.effect).toBe('ask')
      expect(result.evidence.summary).toBeUndefined()
      expect(result.reason).toBeTruthy()
    }
  })

  it('makes an approval stale when the plan changes while the card is open', async () => {
    const id = storePlan(tidyPlan(['Texts']))
    const before = await check(call(`apply --plan ${id}`))
    expect((await check(call(`apply --plan ${id}`))).context).toBe(before.context)
    editPlan(id)
    expect((await check(call(`apply --plan ${id}`))).context).not.toBe(before.context)
  })
})
