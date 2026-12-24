import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

import { evaluateUserDataSqliteGuard, isSameOrInsidePath, USER_DATA_SQLITE_GUARD_REASON } from '../userDataSqliteGuard'

const DENIAL = {
  ruleId: 'user-data-sqlite-write',
  reason: USER_DATA_SQLITE_GUARD_REASON
} as const

const PI_UNICODE_SPACE_CASES = [
  0x00a0, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x202f, 0x205f, 0x3000
].map(
  (codePoint) =>
    [`U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`, String.fromCodePoint(codePoint)] as const
)

const defaultGetPath = vi.mocked(application.getPath).getMockImplementation()!

let root: string
let homePath: string
let userDataPath: string
let databaseFile: string
let workspacePath: string
let outsideWorkspace: string

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'user-data-sqlite-guard-'))
  homePath = path.join(root, 'home')
  userDataPath = path.join(homePath, 'Library', 'Application Support', 'Cherry Studio')
  databaseFile = path.join(userDataPath, 'Data', 'cherrystudio.sqlite')
  workspacePath = path.join(userDataPath, 'Data', 'Agents', 'system', 'session-1')
  outsideWorkspace = path.join(root, 'workspace')
  await Promise.all([
    mkdir(path.dirname(databaseFile), { recursive: true }),
    mkdir(workspacePath, { recursive: true }),
    mkdir(outsideWorkspace, { recursive: true })
  ])
  await writeFile(databaseFile, '')
})

beforeEach(() => {
  vi.mocked(application.getPath).mockImplementation((key, filename) => {
    const base =
      key === 'app.userdata'
        ? userDataPath
        : key === 'app.database.file'
          ? databaseFile
          : key === 'sys.home'
            ? homePath
            : undefined
    if (base === undefined) return defaultGetPath(key, filename)
    return filename ? path.join(base, filename) : base
  })
})

afterAll(async () => {
  vi.mocked(application.getPath).mockReset()
  await rm(root, { recursive: true, force: true })
})

function evaluate(
  overrides: Partial<Parameters<typeof evaluateUserDataSqliteGuard>[0]> = {}
): ReturnType<typeof evaluateUserDataSqliteGuard> {
  return evaluateUserDataSqliteGuard({
    runtime: 'claude-code',
    toolName: 'Write',
    args: { file_path: databaseFile },
    cwd: workspacePath,
    workspacePath,
    ...overrides
  })
}

describe('evaluateUserDataSqliteGuard', () => {
  it.each(['', '-wal', '-shm', '-journal'])('protects the main database%s', async (suffix) => {
    await expect(evaluate({ args: { file_path: `${databaseFile}${suffix}` } })).resolves.toEqual(DENIAL)
  })

  it.each(['knowledge.db', 'knowledge.sqlite', 'knowledge.db-journal', 'knowledge.sqlite-shm'])(
    'protects other SQLite files under user data: %s',
    async (filename) => {
      const target = path.join(userDataPath, 'Data', filename)
      await expect(evaluate({ args: { file_path: target } })).resolves.toEqual(DENIAL)
    }
  )

  it('allows workspace-local SQLite only for a workspace strictly below user data', async () => {
    const localDatabase = path.join(workspacePath, 'artifacts.sqlite')
    await expect(evaluate({ args: { file_path: localDatabase } })).resolves.toBeUndefined()
    await expect(evaluate({ workspacePath: userDataPath, args: { file_path: localDatabase } })).resolves.toEqual(DENIAL)
    await expect(evaluate({ workspacePath: homePath, args: { file_path: localDatabase } })).resolves.toEqual(DENIAL)
  })

  it('never exempts the main database family even when it is inside the workspace', async () => {
    await expect(
      evaluate({ cwd: path.dirname(databaseFile), workspacePath: path.dirname(databaseFile) })
    ).resolves.toEqual(DENIAL)
  })

  it('allows SQLite outside user data and leaves structured reads untouched', async () => {
    const outsideDatabase = path.join(outsideWorkspace, 'project.sqlite')
    await expect(
      evaluate({ cwd: outsideWorkspace, workspacePath: outsideWorkspace, args: { file_path: outsideDatabase } })
    ).resolves.toBeUndefined()
    await expect(evaluate({ toolName: 'Read' })).resolves.toBeUndefined()
    await expect(
      evaluate({ runtime: 'pi-durable', toolName: 'read', args: { path: databaseFile } })
    ).resolves.toBeUndefined()
  })

  it.each([
    ['claude-code', 'Write', 'file_path'],
    ['claude-code', 'Edit', 'file_path'],
    ['claude-code', 'MultiEdit', 'file_path'],
    ['claude-code', 'NotebookEdit', 'notebook_path'],
    ['pi-durable', 'write', 'path'],
    ['pi-durable', 'edit', 'path']
  ] as const)('binds %s %s.%s to the same policy', async (runtime, toolName, field) => {
    await expect(evaluate({ runtime, toolName, args: { [field]: databaseFile } })).resolves.toEqual(DENIAL)
  })

  it.each(['write', 'edit'] as const)('matches Pi %s handling of the @ path prefix', async (toolName) => {
    await expect(evaluate({ runtime: 'pi-durable', toolName, args: { path: `@${databaseFile}` } })).resolves.toEqual(
      DENIAL
    )

    const localDatabase = path.join(workspacePath, 'artifact.sqlite')
    await expect(
      evaluate({ runtime: 'pi-durable', toolName, args: { path: `@${localDatabase}` } })
    ).resolves.toBeUndefined()
  })

  it.each(PI_UNICODE_SPACE_CASES)('matches Pi handling of Unicode space %s', async (_name, unicodeSpace) => {
    const protectedPath = databaseFile.replace('Application Support', `Application${unicodeSpace}Support`)
    const localDirectory = path.join(workspacePath, 'artifact folder')
    const localPath = path
      .join(localDirectory, 'data.sqlite')
      .replace('artifact folder', `artifact${unicodeSpace}folder`)
    await mkdir(localDirectory, { recursive: true })

    for (const toolName of ['write', 'edit'] as const) {
      await expect(evaluate({ runtime: 'pi-durable', toolName, args: { path: protectedPath } })).resolves.toEqual(
        DENIAL
      )
      await expect(evaluate({ runtime: 'pi-durable', toolName, args: { path: localPath } })).resolves.toBeUndefined()
    }
  })

  it('does not apply Pi path spelling rules to other runtimes', async () => {
    await expect(evaluate({ args: { file_path: `@${databaseFile}` } })).resolves.toBeUndefined()
  })

  it('does not scan third-party MCP arguments', async () => {
    await expect(
      evaluate({ runtime: 'pi-durable', toolName: 'mcp__sqlite__execute', args: { path: databaseFile } })
    ).resolves.toBeUndefined()
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture creates file symlinks without special permissions.
  it.runIf(process.platform !== 'win32')('denies symlink escapes and aliases to the main database', async () => {
    const protectedDirectory = path.join(userDataPath, 'Data', 'KnowledgeBase')
    const directoryLink = path.join(workspacePath, 'knowledge-link')
    const databaseLink = path.join(workspacePath, 'live-database')
    await mkdir(protectedDirectory, { recursive: true })
    await symlink(protectedDirectory, directoryLink)
    await symlink(databaseFile, databaseLink)

    await expect(evaluate({ args: { file_path: path.join(directoryLink, 'new.sqlite') } })).resolves.toEqual(DENIAL)
    await expect(evaluate({ args: { file_path: databaseLink } })).resolves.toEqual(DENIAL)
  })

  it.each(['', '-wal', '-shm', '-journal'])('denies hard-link aliases to the main database%s', async (suffix) => {
    const source = `${databaseFile}${suffix}`
    const databaseLink = path.join(workspacePath, `workspace-artifact${suffix}`)
    if (suffix) await writeFile(source, '')
    await link(source, databaseLink)

    await expect(evaluate({ args: { file_path: databaseLink } })).resolves.toEqual(DENIAL)
    await expect(evaluate({ toolName: 'Bash', args: { command: `cat > "${databaseLink}"` } })).resolves.toEqual(DENIAL)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture creates file symlinks without special permissions.
  it.runIf(process.platform !== 'win32')('fails closed for dangling and cyclic symlinks', async () => {
    const dangling = path.join(workspacePath, 'dangling.sqlite')
    const cyclic = path.join(workspacePath, 'cyclic.sqlite')
    await symlink(path.join(workspacePath, 'missing.sqlite'), dangling)
    await symlink(path.basename(cyclic), cyclic)

    await expect(evaluate({ args: { file_path: dangling } })).resolves.toEqual(DENIAL)
    await expect(evaluate({ args: { file_path: cyclic } })).resolves.toEqual(DENIAL)
  })

  it('fails closed when cwd or root resolution is invalid', async () => {
    await expect(evaluate({ cwd: path.join(root, 'missing-cwd') })).resolves.toEqual(DENIAL)
    vi.mocked(application.getPath).mockImplementation((key) =>
      key === 'app.userdata'
        ? path.join(root, 'missing-user-data')
        : key === 'app.database.file'
          ? databaseFile
          : homePath
    )
    await expect(evaluate()).resolves.toEqual(DENIAL)
  })

  describe('literal shell scanning', () => {
    it.each([
      ['claude-code', 'Bash'],
      ['claude-code', 'PowerShell'],
      ['pi-durable', 'bash'],
      ['pi-durable', 'powershell']
    ] as const)('protects %s %s commands', async (runtime, toolName) => {
      await expect(evaluate({ runtime, toolName, args: { command: `sqlite3 "${databaseFile}"` } })).resolves.toEqual(
        DENIAL
      )
    })

    it('recognizes quoted paths, separators, initial-cwd relative paths, and sidecars', async () => {
      const relativeDatabase = path.relative(workspacePath, databaseFile)
      for (const command of [
        `sqlite3 '${databaseFile}' ; echo done`,
        `echo done | sqlite3 "${databaseFile}-wal"`,
        `sqlite3 ${relativeDatabase} && echo done`
      ]) {
        await expect(evaluate({ toolName: 'Bash', args: { command } })).resolves.toEqual(DENIAL)
      }
    })

    it.each([
      ['claude-code', 'Bash', (target: string) => `python -c "import sqlite3; sqlite3.connect('${target}')"`],
      ['claude-code', 'PowerShell', (target: string) => `python -c "import sqlite3; sqlite3.connect('${target}')"`],
      ['pi-durable', 'bash', (target: string) => `node -e "require('better-sqlite3')('${target}')"`]
    ] as const)(
      'checks protected SQLite literals inside %s %s interpreter code',
      async (runtime, toolName, command) => {
        await expect(evaluate({ runtime, toolName, args: { command: command(databaseFile) } })).resolves.toEqual(DENIAL)
      }
    )

    it('allows bundled interpreters when their command does not reference protected SQLite', async () => {
      const localDatabase = path.join(workspacePath, 'artifacts.sqlite')
      for (const command of [
        'python script.py',
        'node scripts/build.mjs',
        'bun run test',
        `python -c "import sqlite3; sqlite3.connect('${localDatabase}')"`
      ]) {
        await expect(evaluate({ toolName: 'Bash', args: { command } })).resolves.toBeUndefined()
      }
    })

    it('recognizes home literals, SQLite file URIs, and option values', async () => {
      const homeRelative = path.relative(homePath, databaseFile)
      const uri = pathToFileURL(databaseFile).toString()
      for (const command of [
        `sqlite3 "$HOME/${homeRelative}"`,
        `sqlite3 "\${HOME}/${homeRelative}"`,
        `sqlite3 "~/${homeRelative}"`,
        `sqlite3 "${uri}?mode=rw"`,
        `sqlite3 --database="${databaseFile}"`
      ]) {
        await expect(evaluate({ toolName: 'Bash', args: { command } })).resolves.toEqual(DENIAL)
      }
    })

    it('checks the full token so equals signs in filenames are preserved', async () => {
      const equalsDatabase = path.join(userDataPath, 'Data', 'name=value.sqlite')
      await expect(evaluate({ toolName: 'Bash', args: { command: `sqlite3 "${equalsDatabase}"` } })).resolves.toEqual(
        DENIAL
      )
    })

    it('checks redirection targets, assignments, and heredoc input', async () => {
      for (const command of [
        `echo x > "${databaseFile}-wal"`,
        `DB="${databaseFile}" python app.py`,
        `sqlite3 <<EOF\n.open "${databaseFile}"\nEOF`,
        `python3 - <<'EOF'\nimport sqlite3\nsqlite3.connect('${databaseFile}')\nEOF`
      ]) {
        await expect(evaluate({ toolName: 'Bash', args: { command } })).resolves.toEqual(DENIAL)
      }
    })

    it('checks standalone, declared, and array shell assignments in Bash and PowerShell', async () => {
      const homeRelative = path.relative(homePath, databaseFile)
      const stem = databaseFile.slice(0, -'lite'.length)
      const localDatabase = path.join(workspacePath, 'artifacts.sqlite')

      for (const command of [
        `DB="${databaseFile}"; sqlite3 "$DB"`,
        `export DB="${databaseFile}"; sqlite3 "$DB"`,
        `declare -r DB="${databaseFile}"; sqlite3 "$DB"`,
        `DB+="${databaseFile}"; sqlite3 "$DB"`,
        `DBS=("${databaseFile}"); sqlite3 "${'${DBS[0]}'}"`,
        `DB=$'${stem.replaceAll('\\', '\\\\')}\\x6cite'; sqlite3 "$DB"`,
        `DB="$HOME/${homeRelative}"; sqlite3 "$DB"`,
        `bash -c 'DB="${databaseFile}"; sqlite3 "$DB"'`
      ]) {
        await expect(evaluate({ toolName: 'Bash', args: { command } })).resolves.toEqual(DENIAL)
      }

      for (const command of [
        `$db = "${databaseFile}"; sqlite3 $db`,
        `$env:DB = '${databaseFile}'; sqlite3 $env:DB`,
        `$db = "${stem}\`lite"; sqlite3 $db`,
        `$dbs = @("${databaseFile}"); sqlite3 $dbs[0]`,
        `$db = "$HOME/${homeRelative}"; sqlite3 $db`
      ]) {
        await expect(evaluate({ toolName: 'PowerShell', args: { command } })).resolves.toEqual(DENIAL)
      }

      await expect(
        evaluate({ toolName: 'Bash', args: { command: `DB="${localDatabase}"; sqlite3 "$DB"` } })
      ).resolves.toBeUndefined()
      await expect(
        evaluate({ toolName: 'PowerShell', args: { command: `$db = "${localDatabase}"; sqlite3 $db` } })
      ).resolves.toBeUndefined()
    })

    it('decodes shell quoting and nested shells the way the shell executes them', async () => {
      const stem = databaseFile.slice(0, -'lite'.length)
      const cases = [
        ['Bash', `sqlite3 $'${stem}\\x6cite'`],
        ['Bash', `bash -c 'sqlite3 "${databaseFile}"'`],
        ['PowerShell', `sqlite3 "${stem}\`lite"`]
      ] as const
      for (const [toolName, command] of cases) {
        await expect(evaluate({ toolName, args: { command } })).resolves.toEqual(DENIAL)
      }
    })

    it('scans input the parser could not analyze', async () => {
      const command = `${'x'.repeat(65_536)}; sqlite3 "${databaseFile}"`
      await expect(evaluate({ toolName: 'Bash', args: { command } })).resolves.toEqual(DENIAL)
    })

    it('does not strip query or fragment characters from ordinary paths', async () => {
      const ordinary = path.join(outsideWorkspace, 'project.sqlite?mode=rw')
      await expect(
        evaluate({
          toolName: 'Bash',
          cwd: outsideWorkspace,
          workspacePath: outsideWorkspace,
          args: { command: `sqlite3 "${ordinary}"` }
        })
      ).resolves.toBeUndefined()
    })
  })
})

describe('path comparison semantics', () => {
  it('uses Windows case-insensitive UNC containment', () => {
    expect(
      isSameOrInsidePath(
        '\\\\SERVER\\Share\\Cherry Studio\\Data\\file.sqlite',
        '\\\\server\\share\\cherry studio',
        'win32'
      )
    ).toBe(true)
  })

  it('uses macOS case-insensitive and Linux case-sensitive containment', () => {
    expect(isSameOrInsidePath('/Users/me/Library/Data/file.sqlite', '/users/ME/library', 'darwin')).toBe(true)
    expect(isSameOrInsidePath('/Users/me/Library/Data/file.sqlite', '/users/ME/library', 'linux')).toBe(false)
  })
})
