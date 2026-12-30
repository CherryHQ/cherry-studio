import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { isWin } from '@main/core/platform'

import { checkCommand } from '../checkCommand'
import type { CommandDialect } from '../commandParser'

let root: string
let home: string
let workspace: string

const directoryLink = (target: string, link: string) => symlinkSync(target, link, isWin ? 'junction' : 'dir')

beforeAll(async () => {
  // Load the grammars before the home directory is redirected.
  await checkCommand({ command: 'true', dialect: 'bash', permissionMode: 'default' })
  root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'cherry-move-')))
  home = path.join(root, 'home')
  workspace = path.join(home, 'work space')
  for (const directory of ['sub', 'other', 'nested/deep', '日志'])
    mkdirSync(path.join(workspace, directory), { recursive: true })
  mkdirSync(path.join(home, 'Downloads'))
  for (const file of ['a.txt', 'b c.txt', 'sub/x.txt', 'nested/deep/y.txt'])
    writeFileSync(path.join(workspace, file), file)
  writeFileSync(path.join(home, 'Downloads', 'a.txt'), 'a')
  directoryLink(path.join(home, 'Downloads'), path.join(workspace, 'escape'))
  directoryLink(path.join(workspace, 'nested'), path.join(workspace, 'inner'))
  const getPath = vi.mocked(application.getPath).getMockImplementation()!
  vi.mocked(application.getPath).mockImplementation((key, file) => (key === 'sys.home' ? home : getPath(key, file)))
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

/** `WS` and `HOME_DIR` stand for the absolute workspace and home paths. */
const check = (command: string, dialect: CommandDialect = 'bash', scope: { cwd?: string } = {}) =>
  checkCommand({
    command: command.replaceAll('WS', () => workspace).replaceAll('HOME_DIR', () => home),
    dialect,
    cwd: workspace,
    workspacePath: workspace,
    builtinRole: 'assistant',
    permissionMode: 'auto',
    ...scope
  })
const ruleIds = async (...args: Parameters<typeof check>) =>
  (await check(...args)).evidence.rules.map(({ ruleId }) => ruleId)

describe('outside-workspace-move', () => {
  describe.each<[string, string[]]>([
    [
      'every spelling of an outside path',
      [
        'mv ~/Downloads/a.txt ~/Downloads/b.txt',
        'mv $HOME/Downloads/a.txt sub/',
        'mv "${HOME}/Downloads/a.txt" sub/',
        'mv "HOME_DIR/Downloads/a.txt" "HOME_DIR/Downloads/b.txt"',
        "mv 'HOME_DIR/Downloads/a.txt' sub/",
        'mv HOME_DIR/Down""loads/a.txt sub/',
        'mv a.txt HOME_DIR/Downloads/',
        'mv ../Downloads/a.txt sub/',
        'mv sub/../../Downloads/a.txt sub/',
        'mv "$PWD/../Downloads/a.txt" sub/',
        'mv "$(pwd)/../Downloads/a.txt" sub/',
        'mv ~someone/a.txt sub/'
      ]
    ],
    [
      'a directory change before a relative path',
      [
        'cd .. && mv Downloads/a.txt Downloads/b.txt',
        'cd ~/Downloads; mv a.txt b.txt',
        'cd "HOME_DIR/Downloads"\nmv a.txt b.txt',
        'cd escape && mv a.txt b.txt',
        'pushd ../Downloads && mv a.txt b.txt',
        'cd "$UNKNOWN" && mv a.txt b.txt',
        'cd ../Downloads && cd - && mv a.txt b.txt',
        // The change may fail, run in the background or be skipped, which leaves the shell where it was.
        'cd missing; mv ../Downloads/a.txt b.txt',
        'cd missing && (ls); mv ../Downloads/a.txt b.txt',
        'cd missing && X=1; mv ../Downloads/a.txt b.txt',
        'cd sub & mv ../Downloads/a.txt b.txt',
        'false && cd sub; mv ../Downloads/a.txt b.txt',
        'if false; then cd sub; fi; mv ../Downloads/a.txt b.txt',
        'cd sub | cat; mv ../Downloads/a.txt b.txt',
        'for i in 1 2; do mv a.txt b.txt; cd ..; done',
        'f() { mv a.txt b.txt; }; cd ..; f',
        'env -C ../Downloads mv a.txt b.txt'
      ]
    ],
    [
      'a symbolic link that leads outside',
      [
        'mv escape/a.txt sub/',
        'mv a.txt escape/',
        'mv a.txt escape',
        'mv e*/a.txt sub/',
        'mv a.txt e*',
        'mv inner/../../Downloads/a.txt sub/',
        'ln -s ../Downloads fresh && mv a.txt fresh/'
      ]
    ],
    [
      'any command of a compound invocation',
      [
        'ls && mv ../Downloads/a.txt sub/',
        'ls; mv ../Downloads/a.txt sub/',
        'ls | grep a && mv ../Downloads/a.txt sub/',
        '(mv ../Downloads/a.txt sub/)',
        'echo "$(mv ../Downloads/a.txt sub/)"',
        'find ../Downloads -name "*.txt" -exec mv {} sub/ \\;',
        'find . -name "*.txt" -exec mv {} ../Downloads/ \\;',
        'find -L . -name "*.txt" -exec mv {} sub/ \\;',
        'find ../Downloads -name "*.txt" | xargs mv -t sub',
        'cat list.txt | xargs mv -t sub',
        // The lister names files of the directory it runs in, not of the workspace.
        'cd ../Downloads && ls | xargs mv -t "WS/sub"',
        'for f in $(find ../Downloads -name "*.txt"); do mv "$f" sub/; done',
        'find ../Downloads -name "*.txt" | while read -r f; do mv "$f" sub/; done',
        'for f in ../Downloads/*.txt; do mv "$f" sub/; done',
        'for f in a.txt HOME_DIR/Downloads/a.txt; do mv "$f" sub/; done',
        'while read -r f; do mv "$f" sub/; done < list.txt'
      ]
    ],
    [
      'a directory change that may not have happened',
      [
        'ls || cd sub && mv ../a.txt .',
        'ls || cd missing && mv ../a.txt .',
        '! cd missing && mv ../a.txt .',
        'false && # note\n cd sub; mv ../a.txt .',
        'false && \\\n cd sub; mv ../a.txt .',
        'cd missing # note &&\n mv ../a.txt .',
        'ls | cd sub && mv ../a.txt .',
        'cd sub & mv ../a.txt .',
        'cd .. && ls & mv a.txt b.txt',
        'mv sub other; cd sub; mv ../a.txt .',
        'for d in 1 2; do cd ..; done; mv a.txt b.txt',
        'up() { cd ..; }; up; mv a.txt b.txt',
        'pushd; mv a.txt b.txt',
        'cd -; mv a.txt b.txt',
        'CDPATH=..; cd Downloads; mv a.txt b.txt'
      ]
    ],
    [
      'a directory change that may follow a symlink or not happen as written',
      [
        'cd escape && cd -P .. && mv a.txt b.txt',
        'cd -P escape/.. && mv a.txt b.txt',
        'set -P; cd escape; cd ..; mv a.txt b.txt',
        'pushd -n sub; mv ../a.txt b.txt',
        'cd -e sub; mv ../a.txt b.txt'
      ]
    ],
    [
      'an edited value that may be empty or a dot segment',
      [
        'f=a; mv a.txt "${f%a}../b.txt"',
        'f=a; mv a.txt "${f#a}../b.txt"',
        'f=a; mv a.txt "${f:1}../b.txt"',
        'f=a; mv a.txt "${f/a/}../b.txt"',
        'f=a; mv a.txt ".${f%a}./b.txt"',
        'f=a; mv a.txt "${f/a/..}/b.txt"',
        'f=a; mv a.txt "${f:+..}/b.txt"',
        'f=...x; mv a.txt "${f%.x}/b.txt"',
        'mv a.txt "$(basename \'\')../b.txt"',
        'mv a.txt "$(basename "$PWD/..")/b.txt"',
        'mv a.txt "$(basename /)tmp/b.txt"',
        'mv a.txt {,x}../b.txt',
        'mv ..*/Downloads/a.txt sub/'
      ]
    ],
    [
      'paths held in variables or options',
      [
        'D="$HOME/Downloads"; mv "$D/a.txt" sub/',
        'D=sub; D=HOME_DIR/Downloads; mv "$D/a.txt" sub/',
        'D="a.txt ../Downloads/a.txt"; mv $D sub/',
        'mv "$UNKNOWN/a.txt" sub/',
        'false && D=sub; mv "$D/a.txt" b.txt',
        'false && \\\n D=sub; mv "$D/a.txt" b.txt',
        'ls && D=sub || mv "$D/a.txt" b.txt',
        '(D=sub); (mv "$D/a.txt" b.txt)',
        'D=sub & mv "$D/a.txt" b.txt',
        'D=sub | ls; mv "$D/a.txt" b.txt',
        'for a in $(ls); do D=sub; done; for b in 1; do mv "$D/a.txt" b.txt; done',
        'if ls; then D=sub; else mv "$D/a.txt" b.txt; fi',
        'D=sub; read -r D < list.txt; mv "$D/a.txt" sub/',
        'mv -t ../Downloads a.txt',
        'mv -t../Downloads a.txt',
        'mv --target-directory=../Downloads a.txt',
        'mv "--target-directory=../Downloads" a.txt',
        'mv {a.txt,../Downloads/a.txt} sub/'
      ]
    ],
    [
      'other programs that move or rename',
      [
        "rename 's/a/b/' ../Downloads/a.txt",
        'command mv ../Downloads/a.txt sub/',
        '/bin/mv ../Downloads/a.txt sub/',
        'trash ../Downloads/a.txt',
        'gio trash ../Downloads/a.txt',
        'git -C ../Downloads mv a.txt b.txt',
        'git mv ../Downloads/a.txt sub/',
        'git mv -n --no-dry-run ../Downloads/a.txt sub/',
        'git mv -n $OPTIONS ../Downloads/a.txt sub/',
        'git mv ../Downloads/a.txt -- -n',
        'git mv --end-of-options ../Downloads/a.txt -n',
        'git mv --unknown ../Downloads/a.txt -n',
        'git mv -fv ../Downloads/a.txt sub/',
        'git mv -n --no-d ../Downloads/a.txt sub/',
        'git -C mv -C -n mv ../Downloads/a.txt sub',
        'ls | xargs git mv -n ../Downloads/a.txt',
        'rsync -a --remove-source-files ../Downloads/ sub/'
      ]
    ]
  ])('asks for %s', (_name, commands) => {
    it.each(commands)('%s', async (command) => {
      expect(await ruleIds(command)).toContain('outside-workspace-move')
    })
  })

  it.each([
    'Move-Item ../Downloads/a.txt sub',
    'Move-Item ..\\Downloads\\a.txt sub',
    'Move-Item -Path a.txt -Destination ..\\Downloads',
    'Move-Item -Path:"$env:USERPROFILE\\Downloads\\a.txt" -Destination sub',
    'Move-Item "${env:USERPROFILE}\\Downloads\\a.txt" sub',
    'Move-Item "$HOME/Downloads/a.txt" sub',
    'Move-Item ~\\Downloads\\a.txt sub',
    'Move-Item "~/Downloads/a.txt" sub',
    'Move-Item -LiteralPath "HOME_DIR/Downloads/a.txt" -Destination sub',
    'Move-Item D:\\elsewhere\\a.txt sub',
    'Move-Item a.txt,../Downloads/a.txt sub',
    'Move-Item "a.txt","../Downloads/a.txt" sub',
    'Move-Item @("a.txt","../Downloads/a.txt") sub',
    'Move-Item a.txt,"../Downloads/b c.txt" sub',
    'Rename-Item ../Downloads/a.txt b.txt',
    'Rename-Item (Join-Path $HOME a.txt) b.txt',
    'ren ../Downloads/a.txt b.txt',
    'rni ../Downloads/a.txt b.txt',
    'mi ../Downloads/a.txt sub',
    'mv ../Downloads/a.txt sub',
    'Set-Location ../Downloads; Move-Item a.txt b.txt',
    'cd ..; Rename-Item Downloads other',
    'Get-ChildItem ../Downloads | Move-Item -Destination sub',
    'Move-Item escape/a.txt sub',
    'Move-Item -Path:../Downloads/a.txt -Destination:sub',
    'Move-Item a.txt -Destination:..\\Downloads',
    'Set-Location -Path:..; Move-Item a.txt b.txt',
    'git mv -n @options ../Downloads/a.txt sub',
    'git mv -n,--no-dry-run ../Downloads/a.txt sub'
  ])('asks in PowerShell: %s', async (command) => {
    expect(await ruleIds(command, 'powershell')).toContain('outside-workspace-move')
  })

  // The grammar cannot attach text to a bare variable, so these ask as incomplete analysis instead.
  it.each(['Move-Item $env:USERPROFILE\\Downloads\\a.txt sub', '$d = "../Downloads"; Move-Item $d\\a.txt sub'])(
    'asks in PowerShell for a path it cannot parse: %s',
    async (command) => {
      expect((await check(command, 'powershell')).effect).toBe('ask')
    }
  )

  it.each<[string, CommandDialect?]>([
    ['mv a.txt sub/'],
    ['mv "b c.txt" "sub/b c.txt"'],
    ['mv b\\ c.txt sub/'],
    ['mv "WS/a.txt" "WS/sub/a.txt"'],
    ['mv "$PWD/a.txt" "$(pwd)/sub/"'],
    ['mv sub/../a.txt nested/new/a.txt'],
    ['mv inner/deep/y.txt sub/'],
    ['mv *.txt sub/'],
    ['mv nested/*/y.txt sub/'],
    ['mv a.txt{,.bak}'],
    ['mv {a,b}.txt sub/'],
    ['mv -n -- a.txt sub/'],
    ['mv 日志 sub/'],
    ['cd sub && mv ../a.txt .'],
    ['cd sub; mv ../a.txt .'],
    ['cd sub || exit 1; mv ../a.txt .'],
    ['mkdir -p fresh && cd fresh && mv ../a.txt .'],
    ['(cd ../Downloads && ls); mv a.txt sub/'],
    ['ls && { cd sub; mv ../a.txt .; }'],
    ['ls && (cd sub; mv ../a.txt .)'],
    ['cd sub && \\\n mv ../a.txt .'],
    ['cd sub && mv x.txt y.txt && cd - && mv a.txt b.txt'],
    ['cd -P sub && mv ../a.txt .'],
    ['cd inner && mv ../deep/y.txt z.txt'],
    ['for f in *.txt; do mv "$f" "new_${f#old_}"; done'],
    ['for f in *.txt; do mv "$f" "${f// /_}.md"; done'],
    ['mv sub/*.{txt,md} nested/'],
    ['mv file_{1..3}.txt sub/'],
    ['Move-Item -Path:a.txt -Destination:sub', 'powershell'],
    ['mv a.txt sub/; cd sub; mv a.txt b.txt'],
    ['if [ -f a.txt ]; then mv a.txt b.txt; else mv x.txt b.txt; fi'],
    ['cd "WS/sub" && mv x.txt y.txt'],
    ['mkdir -p fresh && cd fresh && for f in *.txt; do mv "$f" ../sub/; done'],
    ['for d in s*/; do (cd "$d" && mv x.txt y.txt); done'],
    ['for f in *.txt; do mv "$f" "${f%.txt}.md"; done'],
    ['for f in ./sub/*.txt; do mv -- "$f" "${f%.txt}.md"; done'],
    ['for f in sub/*.txt; do mv "$f" "nested/${f##*/}"; done'],
    ['for f in *.txt; do mv "$f" "$(basename "$f" .txt).md"; done'],
    ['i=1; for f in *.txt; do mv "$f" "file_$i.txt"; i=$((i+1)); done'],
    ['D=sub && mkdir -p "$D" && mv a.txt "$D/"'],
    ['find . -name "*.txt" -exec mv {} sub/ \\;'],
    ['find . -name "*.txt" | xargs -I{} mv {} sub/'],
    ['mv a.txt "a-$(date +%F).txt"'],
    ['git mv a.txt sub/'],
    ['git -C nested mv deep/y.txt z.txt'],
    ['trash a.txt'],
    ['mv --help'],
    ["echo 'mv ../Downloads/a.txt b'"],
    ['Move-Item a.txt sub', 'powershell'],
    ['Move-Item a.txt,x.txt -Destination .\\sub', 'powershell'],
    ['Move-Item "a.txt","b c.txt" -Destination .\\sub', 'powershell'],
    ['Move-Item *.txt sub -ErrorAction Stop', 'powershell'],
    ['Rename-Item a.txt b.txt', 'powershell'],
    ["Get-ChildItem *.txt | Rename-Item -NewName { $_.Name -replace 'a', 'b' }", 'powershell'],
    ['Get-ChildItem *.txt | Where-Object { $_.Length -gt 1 } | Move-Item -Destination sub', 'powershell'],
    ['cd sub; Move-Item ..\\a.txt .', 'powershell']
  ])('keeps moves inside the workspace automatic: %s', async (command, dialect) => {
    expect((await check(command, dialect)).effect).toBe('allow')
  })

  // The grammar misreads a compound command after these words, which used to hide the commands inside it.
  it.each([
    '! { mv ../Downloads/a.txt sub/; }',
    '! if mv ../Downloads/a.txt sub/; then ls; fi',
    '! for f in 1; do mv ../Downloads/a.txt sub/; done',
    'time { mv ../Downloads/a.txt sub/; }',
    'coproc mv ../Downloads/a.txt sub/'
  ])('asks for a compound command it cannot parse: %s', async (command) => {
    expect((await check(command)).effect).toBe('ask')
  })

  it.each<[string, CommandDialect?]>([
    ['ls HOME_DIR/Downloads'],
    ['ls ~/Downloads'],
    ['find HOME_DIR/Downloads -name "*.txt"'],
    ['shasum -a 256 HOME_DIR/Downloads/a.txt'],
    ['cd HOME_DIR/Downloads && ls -la | sort'],
    ['git -C ../Downloads mv --dry-run a.txt b.txt'],
    ['git -C ../Downloads mv -nv a.txt b.txt'],
    ['git -C ../Downloads mv -fkn a.txt b.txt'],
    ['git -C ../Downloads mv --dry a.txt b.txt'],
    ['git -C ../Downloads mv --verbose a.txt b.txt -n'],
    ['git mv -n ../Downloads/a.txt sub/', 'powershell'],
    ['Get-ChildItem HOME_DIR/Downloads | Select-Object Name,Length', 'powershell']
  ])('keeps read-only commands outside the workspace automatic: %s', async (command, dialect) => {
    expect((await check(command, dialect)).effect).toBe('allow')
  })

  it('resolves relative paths from the directory the shell is in, not the workspace root', async () => {
    const sub = path.join(workspace, 'sub')
    expect((await check('mv ../a.txt .', 'bash', { cwd: sub })).effect).toBe('allow')
    expect(await ruleIds('mv a.txt b.txt', 'bash', { cwd: path.join(home, 'Downloads') })).toContain(
      'outside-workspace-move'
    )
  })

  it('follows the name the shell may know its directory by', async () => {
    const alias = path.join(home, 'Downloads', 'alias')
    directoryLink(workspace, alias)
    const name = path.basename(workspace)
    expect((await check('mv a.txt b.txt', 'bash', { cwd: alias })).effect).toBe('allow')
    expect((await check(`cd ../${name}; mv a.txt b.txt`, 'bash', { cwd: alias })).effect).toBe('ask')
    rmSync(alias)
  })

  // Catches a cached "allow" outliving the directory it was computed for.
  it('checks the file system again for the same command', async () => {
    const target = path.join(workspace, 'swap')
    mkdirSync(target)
    expect((await check('mv a.txt swap/')).effect).toBe('allow')
    rmSync(target, { recursive: true })
    directoryLink(path.join(home, 'Downloads'), target)
    expect((await check('mv a.txt swap/')).effect).toBe('ask')
    rmSync(target)
  })

  it('asks when the workspace cannot be resolved', async () => {
    expect((await check('mv a.txt b.txt', 'bash', { cwd: path.join(root, 'gone') })).effect).toBe('ask')
  })

  it.runIf(isWin)('reads drive paths on Windows', async () => {
    const drive = workspace[0].toLowerCase()
    const gitBash = `/${drive}${workspace.slice(2).replaceAll('\\', '/')}`
    expect((await check(`mv "${gitBash}/a.txt" "${gitBash}/sub/"`)).effect).toBe('allow')
    expect(await ruleIds(`mv "/${drive}/Users/a.txt" sub/`)).toContain('outside-workspace-move')
    expect((await check('Move-Item "WS\\a.txt" "WS\\sub"', 'powershell')).effect).toBe('allow')
  })

  // PowerShell list arguments used to drop the whole command from analysis.
  it('sees PowerShell commands with comma-separated arguments', async () => {
    expect((await check('Remove-Item a.txt,b.txt', 'powershell')).effect).toBe('deny')
  })
})
