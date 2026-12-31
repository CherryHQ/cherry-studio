import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { isWin } from '@main/core/platform'

import { checkCommand } from '../checkCommand'
import type { CommandDialect } from '../commandParser'

let root: string
let workspace: string
let documents: string
let temp: string
let userData: string
let agentData: string

const directoryLink = (target: string, link: string) => symlinkSync(target, link, isWin ? 'junction' : 'dir')
const write = (...segments: string[]) => {
  const file = path.join(...segments)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, 'original')
}

beforeAll(async () => {
  // Load the grammars before application paths are redirected.
  await checkCommand({ command: 'true', dialect: 'bash', permissionMode: 'default' })
  root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'cherry-overwrite-')))
  const home = path.join(root, 'home')
  workspace = path.join(home, 'work space')
  documents = path.join(home, 'Documents')
  temp = path.join(root, 'temp')
  userData = path.join(temp, 'profile')
  agentData = path.join(userData, 'Data', 'Agents', 'agent-1')
  for (const file of ['a.txt', 'b c.txt', 'src/x.txt', 'src/deep/y.txt', 'out/old.txt', 'a.tgz', 'a.zip'])
    write(workspace, file)
  for (const file of ['report.txt', '1', 'b c.txt', 'full/x.txt', 'full/src/x.txt', 'archive.tgz'])
    write(documents, file)
  mkdirSync(path.join(documents, 'empty'))
  write(temp, 'old.txt')
  write(temp, 'full', 'old.txt')
  write(temp, 'CherryStudio', 'backup', 'cherrystudio.sqlite')
  write(userData, 'Data', 'cherrystudio.sqlite')
  write(userData, 'config.json')
  write(userData, 'Data', 'Agents', '.claude', 'settings.json')
  write(userData, 'Data', 'Agents', 'agent-2', 'SOUL.md')
  write(agentData, 'SOUL.md')
  write(home, '.cherrystudio', 'boot-config.json')
  directoryLink(documents, path.join(workspace, 'escape'))
  directoryLink(documents, path.join(temp, 'escape'))
  directoryLink(documents, path.join(agentData, 'escape'))
  if (!isWin) {
    symlinkSync(path.join(documents, 'report.txt'), path.join(workspace, 'linked.txt'))
    symlinkSync(path.join(documents, 'report.txt'), path.join(temp, 'linked.txt'))
    symlinkSync(path.join(documents, 'report.txt'), path.join(workspace, 'out', 'a.txt'))
  }
  const paths: Record<string, string> = {
    'sys.home': home,
    'sys.temp': temp,
    'sys.temp.shared': temp,
    'app.temp': path.join(temp, 'CherryStudio'),
    'feature.sandbox.temp': path.join(temp, 'CherryStudio', 'sandbox'),
    'app.userdata': userData,
    'app.session': userData,
    'cherry.home': path.join(home, '.cherrystudio')
  }
  const getPath = vi.mocked(application.getPath).getMockImplementation()!
  vi.mocked(application.getPath).mockImplementation((key, file) => paths[key] ?? getPath(key, file))
  vi.stubEnv('TMPDIR', temp)
})

afterAll(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

const shellPath = (name: string) => name.replaceAll('\\', '/')
/** `WS`, `OUT`, `TMP`, `DATA` and `PROFILE` stand for absolute paths. */
const check = (
  command: string,
  dialect: CommandDialect = 'bash',
  scope: { cwd?: string; workspacePath?: string; agentDataPath?: string } = {}
) =>
  checkCommand({
    command: command
      .replaceAll('WS', () => shellPath(workspace))
      .replaceAll('OUT', () => shellPath(documents))
      .replaceAll('TMP/', () => `${shellPath(temp)}/`)
      .replaceAll('DATA', () => shellPath(agentData))
      .replaceAll('PROFILE', () => shellPath(userData)),
    dialect,
    cwd: workspace,
    workspacePath: workspace,
    agentDataPath: agentData,
    builtinRole: 'assistant',
    permissionMode: 'auto',
    ...scope
  })
const ruleIds = async (...args: Parameters<typeof check>) =>
  (await check(...args)).evidence.rules.map(({ ruleId }) => ruleId)
const RULE = 'outside-workspace-overwrite'

describe('outside-workspace-overwrite', () => {
  describe.each<[string, string[]]>([
    [
      'a redirection',
      [
        'echo new > "OUT/report.txt"',
        'echo new >OUT/report.txt',
        'echo new >| OUT/report.txt',
        'ls 2> OUT/report.txt',
        'ls &> OUT/report.txt',
        'ls >& OUT/report.txt',
        '> OUT/report.txt',
        'cat <<EOF > OUT/report.txt\nnew\nEOF',
        "cat > OUT/report.txt <<'EOF'\nnew\nEOF",
        'ls | sort > OUT/report.txt',
        '{ ls; pwd; } > OUT/report.txt',
        'for f in *.txt; do echo "$f"; done > OUT/report.txt',
        'for f in report.txt; do echo new > "OUT/$f"; done',
        'echo "$(ls > OUT/report.txt)"',
        'ls > new.txt > OUT/report.txt',
        'exec > OUT/report.txt',
        'cd OUT && echo new > 1',
        '>OUT/report.txt cat a.txt',
        'cat a.txt | { cat > OUT/report.txt; }',
        'while :; do ls > OUT/report.txt; break; done',
        'write() { ls > OUT/report.txt; }; write',
        'write() { ls > "$1"; }; write OUT/report.txt',
        'ls > OUT/report.txt 2>&1 &'
      ]
    ],
    [
      'every spelling of the target',
      [
        'echo new > ../Documents/report.txt',
        'echo new > "$PWD/../Documents/report.txt"',
        'echo new > src/../../Documents/report.txt',
        'echo new > escape/report.txt',
        'echo new > OUT/rep*.txt',
        'D=OUT; echo new > "$D/report.txt"',
        'echo new > "$(dirname OUT/report.txt)/report.txt"',
        'cd OUT && echo new > report.txt',
        'cd ../Documents; echo new > report.txt',
        'cd OUT && ls | sort > report.txt',
        'cd OUT && { ls; } > report.txt',
        'cd missing; echo new > ../Documents/report.txt',
        'echo new > "$UNKNOWN"',
        'echo new > "$UNKNOWN/a.txt"',
        'echo new > "$(cat target.txt)"'
      ]
    ],
    [
      'a program that writes a named file',
      [
        'cp a.txt OUT/report.txt',
        'cp a.txt "OUT/b c.txt"',
        'cp -p a.txt OUT/report.txt',
        'cp -T a.txt OUT/report.txt',
        'cp -n -i a.txt OUT/report.txt',
        '/bin/cp a.txt OUT/report.txt',
        'command cp a.txt OUT/report.txt',
        'env -C OUT cp a.txt report.txt',
        'install -m 644 a.txt OUT/report.txt',
        'rsync a.txt OUT/report.txt',
        // The preview option may be the value of the option before it.
        'rsync -e -n a.txt OUT/report.txt',
        'rsync --some-option -n a.txt OUT/report.txt',
        'ditto a.txt OUT/report.txt',
        'ls | tee OUT/report.txt',
        // BSD programs read an option after a file name as another file.
        'ls | tee OUT/report.txt -a',
        'tar -xzf a.tgz -C OUT/full x.txt -k',
        'time cp a.txt OUT/report.txt',
        'timeout 5 cp a.txt OUT/report.txt',
        'if cp a.txt OUT/report.txt; then ls; fi',
        'cp OUT/report.txt{.bak,}',
        "cp a.txt $'OUT/report.txt'",
        'cp a.txt OUT//./report.txt',
        'cp a.txt "$(echo OUT/report.txt)"',
        'install -Dm644 a.txt OUT/report.txt',
        "sed -i -e 's/a/b/' -- OUT/report.txt",
        'curl -o a.txt https://example.com/a -o OUT/report.txt https://example.com/b',
        'curl --output-dir OUT -o report.txt https://example.com/a',
        'ls | tee new.txt OUT/report.txt >/dev/null',
        'ls > >(tee OUT/report.txt)',
        "sed -i 's/a/b/' OUT/report.txt",
        "sed -i '' 's/a/b/' OUT/report.txt",
        "sed -i.bak -e 's/a/b/' OUT/report.txt",
        "sed -Ei 's/a/b/' a.txt OUT/report.txt",
        "sed --in-place 's/a/b/' OUT/report.txt",
        "sed -n -i 's/a/b/p' OUT/report.txt",
        'ln -f a.txt OUT/report.txt',
        'ln -sf "$PWD/a.txt" OUT/report.txt',
        'ln -sfn WS/a.txt OUT/report.txt',
        'curl -o OUT/report.txt https://example.com/a',
        'curl -fsSLo OUT/report.txt https://example.com/a',
        'curl -oOUT/report.txt https://example.com/a',
        'curl --output OUT/report.txt https://example.com/a',
        'curl --output=OUT/report.txt https://example.com/a',
        'curl -D OUT/report.txt -o /dev/null https://example.com/a',
        'cd OUT && curl -O https://example.com/report.txt',
        'curl -O --output-dir OUT "https://example.com/report.txt?x=1"',
        'wget -O OUT/report.txt https://example.com/a',
        'wget -qO OUT/report.txt https://example.com/a',
        'wget --output-document=OUT/report.txt https://example.com/a',
        'tar -czf OUT/archive.tgz src',
        'tar czf OUT/archive.tgz src',
        'scp host:a.txt OUT/report.txt',
        'gunzip -f OUT/archive.tgz'
      ]
    ],
    [
      'a keeping option that another option undoes',
      [
        'cp -n -f a.txt OUT/report.txt',
        'curl --no-clobber --clobber -o OUT/report.txt https://example.com/a',
        'wget --no-clobber --clobber -O OUT/report.txt https://example.com/a',
        'wget --spider --no-spider -O OUT/report.txt https://example.com/a',
        'tar -xkf a.tgz -C OUT/full --overwrite',
        'tar -xkUf a.tgz -C OUT/full',
        'zstd -f -c a.txt -o OUT/report.txt'
      ]
    ],
    [
      'an existing directory that already holds the name',
      [
        'cp "b c.txt" OUT/',
        'cp "b c.txt" OUT',
        'cp a.txt src/x.txt OUT/full/',
        'cp -t OUT/full src/x.txt',
        'cp --target-directory=OUT/full src/x.txt',
        'cp *.txt OUT/',
        'cp -r src OUT/full',
        'install "b c.txt" OUT',
        'rsync -a src OUT/full',
        'ln -sf "$PWD/b c.txt" OUT/',
        'cp a.txt escape/report.txt'
      ]
    ],
    [
      'many files whose names are not known',
      [
        'cp -r src/. OUT/full',
        'cp -r src/ OUT/full',
        'cp "$UNKNOWN" OUT/full',
        'rsync -a src/ OUT/full/',
        'rsync -a --delete src/ OUT/full --exclude node_modules',
        'ditto src OUT/full',
        'tar -xzf a.tgz -C OUT/full',
        'tar xzf a.tgz -C OUT/full',
        'tar -C OUT/full -xf a.tgz',
        'tar -xPf a.tgz',
        'cd OUT && tar xzf "WS/a.tgz"',
        'unzip -o a.zip -d OUT/full',
        'unzip -qo a.zip -dOUT/full',
        'unzip a.zip -d OUT/full',
        '7z x a.zip -oOUT/full -y',
        'ditto -xk a.zip OUT/full',
        'wget -r -P OUT/full https://example.com/',
        'find . -name "*.txt" -exec cp {} OUT/full/ \\;',
        'ls | xargs -I{} cp {} OUT/full/'
      ]
    ],
    [
      'files that another command lists',
      [
        "find OUT -name '*.txt' -exec sed -i 's/a/b/' {} +",
        "find OUT -name '*.txt' | xargs sed -i 's/a/b/'",
        "grep -rl original OUT | xargs sed -i 's/a/b/'",
        "cat list.txt | xargs sed -i 's/a/b/'",
        "cd OUT && ls | xargs sed -i 's/a/b/'",
        'ls | xargs cp a.txt',
        'ls | xargs cp',
        'for f in $(ls OUT/*.txt); do sed -i \'s/a/b/\' "$f"; done',
        'find OUT -type f | while read -r f; do sed -i \'s/a/b/\' "$f"; done',
        'for f in $(ls); do echo new > "$f"; done',
        'cd OUT && for f in $(git ls-files); do echo new > "$f.bak"; done',
        'cat list.txt | while read -r f; do echo new > "$f"; done'
      ]
    ],
    [
      'a link that the same command makes',
      [
        'ln -s OUT fresh && echo new > fresh/report.txt',
        'ln -s OUT/report.txt fresh.txt; cp a.txt fresh.txt',
        'ln -s OUT/report.txt src/; echo new > src/report.txt',
        'ln -s "$UNKNOWN" "$OTHER"; echo new > a.txt'
      ]
    ]
  ])('asks for %s', (_name, commands) => {
    it.each(commands)('%s', async (command) => {
      expect(await ruleIds(command)).toContain(RULE)
    })
  })

  it.skipIf(isWin).each(['echo new > linked.txt', 'cp a.txt out/', 'cp a.txt linked.txt', 'cp *.txt out/'])(
    'asks when a linked file in the workspace leads outside: %s',
    async (command) => {
      expect(await ruleIds(command)).toContain(RULE)
    }
  )

  it.each([
    'Copy-Item a.txt OUT/report.txt',
    'Copy-Item -Path a.txt -Destination OUT/report.txt',
    'Copy-Item "b c.txt" -Destination:OUT',
    'Copy-Item src/x.txt,a.txt OUT/full',
    'Copy-Item src/* OUT/full -Recurse',
    'cpi a.txt OUT/report.txt',
    'copy a.txt OUT/report.txt',
    'Set-Content OUT/report.txt new',
    'Set-Content -Path OUT/report.txt -Value new',
    'Set-Content -LiteralPath "OUT/report.txt" new',
    'Set-Content a.txt,OUT/report.txt new',
    'Set-Content OUT/rep*.txt new',
    'Set-Content OUT/report.txt new -WhatIf:$false',
    'Set-Content OUT/report.txt new -WhatIf:$preview',
    'Get-Date | Out-File OUT/report.txt -NoClobber:$false',
    'Get-Date | Set-Content ../Documents/report.txt',
    'Get-Date | Out-File OUT/report.txt',
    'Get-Date | Out-File -FilePath OUT/report.txt -Encoding utf8',
    'Get-Date | Out-File -Encoding utf8 OUT/report.txt',
    'Get-Date | Tee-Object -FilePath OUT/report.txt',
    'Get-Process | Export-Csv OUT/report.txt -NoTypeInformation',
    'Get-Date > OUT/report.txt',
    'Get-Date >OUT/report.txt',
    'Get-Date > "OUT/b c.txt"',
    'Set-Location OUT; Get-Date > report.txt',
    'Invoke-WebRequest https://example.com/a -OutFile OUT/report.txt',
    'iwr https://example.com/a -OutF OUT/report.txt',
    'Expand-Archive a.zip OUT/full -Force',
    'Compress-Archive src -DestinationPath OUT/report.txt -Force',
    'New-Item OUT/report.txt -Force',
    'New-Item -Path OUT -Name report.txt -ItemType File -Force',
    '$p = "OUT/report.txt"; Set-Content $p new',
    '$p = "a.txt"; $p = "OUT/report.txt"; Set-Content $p new',
    '$p = "a.txt"; foreach ($p in $list) { Set-Content $p new }',
    'Set-Content $unknown new',
    'robocopy src OUT/full /E',
    '$script:p = "OUT/report.txt"; Set-Content $p new',
    '$p = "a.txt"; Set-Variable p OUT/report.txt; Set-Content $p new',
    '$p = "a.txt"; Get-Item OUT/report.txt -OutVariable p; Set-Content $p new',
    '$p = "a.txt"; function save($p) { Set-Content $p new }; save OUT/report.txt',
    '$p = "a.txt"; $p += "/../../Documents/report.txt"; Set-Content $p new',
    '$P = "a.txt"; if ($x) { $p = "OUT/report.txt" }; Set-Content $p new',
    'Get-ChildItem OUT | Set-Content -Value new',
    'Get-ChildItem OUT | ForEach-Object { Set-Content $_.FullName new }',
    'Get-ChildItem | Copy-Item -Destination OUT/full'
  ])('asks in PowerShell: %s', async (command) => {
    expect(await ruleIds(command, 'powershell')).toContain(RULE)
  })

  // Other rules already ask for these, wherever the file is.
  it.each([
    'dd if=a.txt of=OUT/report.txt',
    'truncate -s 0 OUT/report.txt',
    'cp -f a.txt OUT/report.txt',
    'echo new 1<> OUT/report.txt'
  ])('still asks for %s', async (command) => {
    expect((await check(command)).effect).toBe('ask')
  })

  describe.each<[string, [string, CommandDialect?][]]>([
    [
      'a new file outside the workspace',
      [
        ['echo new > OUT/new.txt'],
        ['cat <<EOF > OUT/new.txt\nnew\nEOF'],
        ['cd OUT && echo new > new.txt'],
        ['cp a.txt OUT/new.txt'],
        ['cp a.txt OUT/'],
        ['cp a.txt "b c.txt" OUT/full/'],
        ['cp -r src OUT/new'],
        ['cp -r src/. OUT/empty'],
        ['cp src/*.txt OUT/empty/'],
        ['mkdir -p OUT/new && cp *.txt OUT/new/'],
        ['rsync -a src/ OUT/new/'],
        ['ls | tee OUT/new.txt'],
        ['ln -sf "$PWD/a.txt" OUT/new.txt'],
        ['curl -fsSL -o OUT/new.txt https://example.com/a'],
        ['cd OUT && curl -O https://example.com/new.txt'],
        ['mkdir -p OUT/new && tar -xzf a.tgz -C OUT/new'],
        ['unzip a.zip -d OUT/empty'],
        ['tar -czf OUT/new.tgz src'],
        ['Copy-Item a.txt OUT/new.txt', 'powershell'],
        ['Copy-Item a.txt OUT', 'powershell'],
        ['Set-Content -Path OUT/new.txt -Value new', 'powershell'],
        ['$p = "OUT/new.txt"; Set-Content -Path $p -Value new', 'powershell'],
        ['Get-Date | Out-File "OUT/new.txt"', 'powershell'],
        ['Get-Date > OUT/new.txt', 'powershell']
      ]
    ],
    [
      'a command that certainly keeps the existing file',
      [
        ['cp -n a.txt OUT/report.txt'],
        ['cp --no-clobber a.txt OUT/report.txt'],
        ['cp --update=none a.txt OUT/report.txt'],
        ['ln -s a.txt OUT/report.txt'],
        ['rsync -a --ignore-existing src/ OUT/full/'],
        ['rsync -an src/ OUT/full/'],
        ['rsync -a --delete --dry-run src/ OUT/full/'],
        ['unzip -n a.zip -d OUT/full'],
        ['unzip -l a.zip'],
        ['tar -xkf a.tgz -C OUT/full'],
        ['tar -tzf OUT/archive.tgz'],
        ['tar -xOf OUT/archive.tgz'],
        ['echo more >> OUT/report.txt'],
        ['ls &>> OUT/report.txt'],
        ['ls | tee -a OUT/report.txt'],
        ["sed -n 's/a/b/p' OUT/report.txt"],
        ["sed 's/a/b/' OUT/report.txt > a.txt"],
        ['wget -nc -O OUT/report.txt https://example.com/a'],
        ['curl --no-clobber -o OUT/report.txt https://example.com/a'],
        ['Add-Content OUT/report.txt more', 'powershell'],
        ['Get-Date | Out-File OUT/report.txt -Append', 'powershell'],
        ['Get-Date | Out-File OUT/report.txt -NoClobber', 'powershell'],
        ['Get-Date >> OUT/report.txt', 'powershell'],
        ['Set-Content OUT/report.txt new -WhatIf', 'powershell'],
        ['Expand-Archive a.zip OUT/full', 'powershell']
      ]
    ],
    [
      'the system temporary directory and the Agent data directory',
      [
        ['echo new > TMP/old.txt'],
        ['echo new > "$TMPDIR/old.txt"'],
        ['echo new > "${TMPDIR:-/tmp}/old.txt"'],
        ['cp *.txt TMP/full/'],
        ['tar -xzf a.tgz -C TMP/full'],
        ['tmp=$(mktemp) && ls > "$tmp" && cp "$tmp" a.txt'],
        ['tmp=$(mktemp -d); curl -o "$tmp/a.tgz" https://example.com/a; tar xzf "$tmp/a.tgz" -C "$tmp"'],
        ["sed -i 's/a/b/' DATA/SOUL.md"],
        ['cat > DATA/SOUL.md <<EOF\nnew\nEOF'],
        ['Set-Content DATA/SOUL.md new', 'powershell']
      ]
    ],
    [
      'a write that stays inside the workspace',
      [
        ['echo new > a.txt'],
        ['echo new > "WS/a.txt"'],
        ['cp a.txt "b c.txt"'],
        ['cp *.txt src/'],
        ['cp OUT/report.txt a.txt'],
        ['cp OUT/report.txt "OUT/b c.txt" .'],
        ['cp -r OUT/full/. src'],
        ['cp a.txt{,.bak}'],
        ['rsync -a --delete OUT/full/ src/'],
        ["sed -i 's/a/b/' *.txt"],
        ['sed -i "s/$OLD/$NEW/" a.txt'],
        ["find . -name '*.txt' -exec sed -i 's/a/b/' {} +"],
        ["grep -rl original . | xargs sed -i 's/a/b/'"],
        ["grep -rl /api/v1 src | xargs sed -i '' 's/a/b/'"],
        ["rg -l original | xargs sed -i 's/a/b/'"],
        ["git ls-files '*.txt' | xargs sed -i 's/a/b/'"],
        ['for f in $(ls src/*.txt); do sed -i \'s/a/b/\' "$f"; done'],
        ["find . -name '*.txt' | while read -r f; do sed -i 's/a/b/' \"$f\"; done"],
        ['for f in $(find src -type f); do sort "$f" > "$f.sorted"; done'],
        ["find . -name '*.txt' -exec cp {} {}.bak \\;"],
        ['for f in *.txt; do sort "$f" > "out_$f"; done'],
        ['for i in $(seq 1 3); do echo "$i" > "out_$i.txt"; done'],
        ['ls > "list_$(date +%Y-%m-%d).txt"'],
        ['ls > "list_$$.txt"; ls > "list_$RANDOM.txt"'],
        ['cd src && ls > ../a.txt'],
        ['mkdir -p fresh && cd fresh && ls > list.txt'],
        ['tar -xzf a.tgz && unzip -o a.zip'],
        ['curl -LO https://example.com/a.tgz'],
        ['curl -o a.txt "$URL"'],
        ['git init -q; cd "$(git rev-parse --show-toplevel 2>/dev/null)" && ls > /dev/null'],
        ['cp a.txt OUT/../"work space"/src/a.txt'],
        ['ln -s a.txt fresh.txt && ls > "b c.txt"'],
        ['ln -sf OUT/new.txt a.txt'],
        ['ls -la > a.txt 2>&1'],
        ['Set-Content a.txt new', 'powershell'],
        ['$p = "a.txt"; Set-Content -Path $p -Value new', 'powershell'],
        ['$dir = "src"; Get-Date | Out-File "$dir\\x.txt"', 'powershell'],
        ['Copy-Item *.txt src', 'powershell'],
        ['Get-Date > a.txt', 'powershell']
      ]
    ],
    [
      'output that no file receives',
      [
        ['ls OUT 2>/dev/null'],
        ['ls OUT > /dev/null 2>&1'],
        ['ls OUT &>/dev/null || true'],
        ['ls OUT 2>&1 | tee /dev/stderr'],
        ['curl -sSf -o /dev/null -w "%{http_code}" https://example.com'],
        ['curl -s -o - https://example.com'],
        ['wget -qO- https://example.com'],
        ['ls 2>&-'],
        ['cd OUT && ls -la | sort'],
        ['rsync -a src/ host:OUT/full/'],
        ["echo 'cp a.txt OUT/report.txt > OUT/report.txt'"],
        ['Get-ChildItem OUT > $null', 'powershell'],
        ['Get-ChildItem OUT 2>$null', 'powershell'],
        ['Get-ChildItem OUT 2>&1 | Out-Null', 'powershell']
      ]
    ]
  ])('keeps %s automatic', (_name, commands) => {
    it.each(commands)('%s', async (command, dialect) => {
      expect(await check(command, dialect)).toMatchObject({ effect: 'allow' })
    })
  })

  describe('exceptions follow the real location', () => {
    it.each([
      'echo new > TMP/escape/report.txt',
      'cp "b c.txt" TMP/escape/',
      'echo new > DATA/escape/report.txt',
      'echo new > TMP/../home/Documents/report.txt',
      'mkdir -p TMP/fresh && ln -s OUT TMP/fresh/out && echo new > TMP/fresh/out/report.txt'
    ])('asks for a path that leaves the directory: %s', async (command) => {
      expect(await ruleIds(command)).toContain(RULE)
    })

    it.skipIf(isWin)('asks for a linked file in the temporary directory', async () => {
      expect(await ruleIds('echo new > TMP/linked.txt')).toContain(RULE)
      expect(await ruleIds('cp a.txt TMP/linked.txt')).toContain(RULE)
    })

    it('asks when a directory with an exception was replaced by a link', async () => {
      const sandbox = path.join(temp, 'CherryStudio', 'sandbox')
      write(sandbox, 'agent-x', 'a.txt')
      expect((await check('echo new > TMP/CherryStudio/sandbox/agent-x/a.txt')).effect).toBe('allow')
      rmSync(sandbox, { recursive: true })
      directoryLink(documents, sandbox)
      directoryLink(documents, path.join(userData, 'Data', 'Agents', 'linked-agent'))
      expect(await ruleIds('echo new > OUT/report.txt')).toContain(RULE)
      expect(
        await ruleIds('echo new > OUT/report.txt', 'bash', {
          agentDataPath: path.join(userData, 'Data', 'Agents', 'linked-agent')
        })
      ).toContain(RULE)
      rmSync(sandbox)
    })

    // Catches a profile, or a backup in progress, that is writable because it lies in the temporary directory.
    it.each([
      'echo {} > PROFILE/config.json',
      'echo {} > PROFILE/Data/Agents/.claude/settings.json',
      'echo new > PROFILE/Data/Agents/agent-2/SOUL.md',
      'cp a.txt TMP/CherryStudio/backup/cherrystudio.sqlite',
      'echo {} > "$HOME/.cherrystudio/boot-config.json"',
      'rsync -a --delete src/ TMP/'
    ])("asks before replacing Cherry Studio's own files: %s", async (command) => {
      expect(await ruleIds(command)).toContain(RULE)
    })
  })

  it('checks the file system again for the same command', async () => {
    const command = 'echo new > OUT/later.txt'
    expect((await check(command)).effect).toBe('allow')
    writeFileSync(path.join(documents, 'later.txt'), 'original')
    expect(await ruleIds(command)).toContain(RULE)
    rmSync(path.join(documents, 'later.txt'))
  })

  it('resolves relative targets from the directory the shell is in', async () => {
    expect(await ruleIds('echo new > report.txt', 'bash', { cwd: documents })).toContain(RULE)
    expect((await check('echo new > ../a.txt', 'bash', { cwd: path.join(workspace, 'src') })).effect).toBe('allow')
  })

  it('judges absolute targets even without a known working directory', async () => {
    const unknown = { cwd: undefined, workspacePath: undefined }
    expect(await ruleIds('echo new > OUT/report.txt', 'bash', unknown)).toContain(RULE)
    expect(await ruleIds('echo new > a.txt', 'bash', unknown)).toContain(RULE)
    // Nothing can be overwritten in a directory that does not exist.
    const missing = { cwd: path.join(documents, 'missing'), workspacePath: path.join(documents, 'missing') }
    expect((await check('echo new > a.txt', 'bash', missing)).effect).toBe('allow')
    expect(await ruleIds('echo new > OUT/report.txt', 'bash', missing)).toContain(RULE)
  })

  it('shows the redirection that caused the prompt', async () => {
    const { evidence } = await check('ls && echo new > OUT/report.txt')
    expect(evidence.rules).toMatchObject([{ ruleId: RULE, evidence: `> ${shellPath(documents)}/report.txt` }])
  })
})
