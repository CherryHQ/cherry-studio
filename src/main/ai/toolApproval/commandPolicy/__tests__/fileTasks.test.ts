import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { isWin } from '@main/core/platform'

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
  context = { scriptPath: installed, agentDataPath: path.join(root, 'agent'), searchPath: bin }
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
  return id
}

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
    for (const command of [`apply --plan ${id}`, `undo --plan ${id}`, `apply --plan ${PLAN_ID}`])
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

    expect((await check(scan)).effect).toBe('allow')
    fs.writeFileSync(path.join(cwd, 'bunfig.toml'), 'preload = ["./x.ts"]')
    expect((await check(scan)).effect).toBe('ask')
  })

  it('asks where the session cannot vouch for the shell, and leaves plain reading alone', async () => {
    expect((await check(call('scan --downloads'), { fileTasks: undefined })).effect).toBe('ask')
    expect((await check(`cat '${installed}'`)).effect).toBe('allow')
    expect((await check(`cat '${installed}' > copy.mjs`)).effect).toBe('ask')
  })

  it('leaves Full Access without a card', async () => {
    const id = storePlan(tidyPlan(['Texts']))
    expect((await check(call(`apply --plan ${id}`), { permissionMode: 'bypassPermissions' })).effect).toBe('allow')
  })
})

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

  it('keeps a folder name from rearranging the sentence', async () => {
    const id = storePlan(tidyPlan(['Texts'], path.join(root, `a\u202e\n${'b'.repeat(200)}`)))
    const text = (await summaryOf(`apply --plan ${id}`))?.text ?? ''
    expect(text).not.toMatch(/[\n\u202e]/)
    expect(text.length).toBeLessThan(200)
  })

  it('is absent when the plan is missing, changed or not a plan', async () => {
    const id = storePlan(tidyPlan(['Texts']))
    fs.appendFileSync(path.join(context.agentDataPath, 'file-tasks', 'plans', `${id}.json`), ' ')
    for (const plan of [PLAN_ID, id, storePlan({ task: 'tidy', folder: downloads, files: [] })]) {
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
    fs.appendFileSync(path.join(context.agentDataPath, 'file-tasks', 'plans', `${id}.json`), ' ')
    expect((await check(call(`apply --plan ${id}`))).context).not.toBe(before.context)
  })
})
