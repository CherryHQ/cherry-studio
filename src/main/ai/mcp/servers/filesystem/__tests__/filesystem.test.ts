import fs from 'fs/promises'
import { utimesSync, writeFileSync } from 'node:fs'
import os from 'os'
import path from 'path'

import iconv from 'iconv-lite'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { tryTestRipgrepPath } from '@main/services/file/tree/__tests__/ripgrepTestUtils'
import * as binaryResolver from '@main/utils/binaryResolver'
import { PRESET_MCP_SERVERS } from '@shared/data/presets/mcpServers'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'

import { callBuiltinTool, toolText } from '../../__tests__/builtinMcpClient'
import { resolveFilesystemBaseDir } from '../config'
import { createFileSystemServer } from '../server'
import * as types from '../types'
import { validatePath } from '../types'

async function callFsTool(name: string, args: Record<string, unknown>, root: string) {
  const result = await callBuiltinTool(() => createFileSystemServer(root), name, args)
  if (result.isError) throw new Error(toolText(result))
  return result
}

const globTool = (args: Record<string, unknown>, root: string) => callFsTool('glob', args, root)
const lsTool = (args: Record<string, unknown>, root: string) => callFsTool('ls', args, root)
const readTool = (args: Record<string, unknown>, root: string) => callFsTool('read', args, root)
const editTool = (args: Record<string, unknown>, root: string) => callFsTool('edit', args, root)
const writeTool = (args: Record<string, unknown>, root: string) => callFsTool('write', args, root)
const deleteTool = (args: Record<string, unknown>, root: string) => callFsTool('delete', args, root)

const tempDirs: string[] = []

function loneSurrogateCount(text: string): number {
  let count = 0
  for (const char of text) {
    const code = char.charCodeAt(0)
    if (char.length === 1 && code >= 0xd800 && code <= 0xdfff) count++
  }
  return count
}

async function createTempDir(prefix: string) {
  const tempRoot = path.join(process.cwd(), '.context', 'vitest-temp')
  await fs.mkdir(tempRoot, { recursive: true })
  const tempDir = await fs.mkdtemp(path.join(tempRoot, prefix))
  tempDirs.push(tempDir)
  return tempDir
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(tempDirs.splice(0).map((tempDir) => fs.rm(tempDir, { recursive: true, force: true })))
})

describe('filesystem MCP preset root', () => {
  it('serves the workspace for an unconfigured built-in filesystem server', async () => {
    const workspace = await createTempDir('filesystem-preset-workspace-')
    await fs.writeFile(path.join(workspace, 'workspace-note.txt'), 'workspace note')
    vi.spyOn(application, 'getPath').mockImplementation((key: string) =>
      key === 'feature.mcp.workspace' ? workspace : `/mock/${key}`
    )

    const result = await callBuiltinTool(
      () =>
        createFileSystemServer(
          resolveFilesystemBaseDir(
            [...(PRESET_MCP_SERVERS.find((s) => s.name === BuiltinMcpServerNames.filesystem)?.args ?? [])],
            {}
          )
        ),
      'read',
      { file_path: 'workspace-note.txt' }
    )

    expect(toolText(result)).toContain('workspace note')
  })

  it('uses an explicitly configured absolute path over the workspace', async () => {
    const configuredDir = await createTempDir('filesystem-configured-root-')
    const workspace = await createTempDir('filesystem-configured-workspace-')
    await fs.writeFile(path.join(configuredDir, 'configured-note.txt'), 'configured note')
    vi.spyOn(application, 'getPath').mockImplementation((key: string) =>
      key === 'feature.mcp.workspace' ? workspace : `/mock/${key}`
    )

    const result = await callBuiltinTool(
      () => createFileSystemServer(resolveFilesystemBaseDir([configuredDir], {})),
      'read',
      { file_path: 'configured-note.txt' }
    )

    expect(toolText(result)).toContain('configured note')
  })
})

describe('filesystem MCP glob results', () => {
  const rgPath = tryTestRipgrepPath()

  it.skipIf(!rgPath)('returns the newest matching files before applying the result limit', async () => {
    vi.spyOn(binaryResolver, 'getBinaryPath').mockResolvedValue(rgPath!)
    const root = await createTempDir('glob-order-')
    // Make the default traversal order deterministic across filesystems.
    const config = path.join(root, 'ripgrep.conf')
    await fs.writeFile(config, '--sort=path\n')
    vi.stubEnv('RIPGREP_CONFIG_PATH', config)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const reports = path.join(root, 'reports')
    await fs.mkdir(reports)
    const paths: string[] = []
    for (let i = 0; i < 105; i++) {
      const file = path.join(reports, `report-${String(i).padStart(3, '0')}.${i < 100 ? 'md' : 'txt'}`)
      await fs.writeFile(file, '')
      const time = new Date(Date.UTC(2025, 0, 1, 0, i))
      await fs.utimes(file, time, time)
      paths.push(file)
    }

    const exactLimit = await globTool({ pattern: '*.md', path: reports }, root)
    expect(toolText(exactLimit).split('\n')).toEqual(paths.slice(0, 100).reverse())

    const [matches, notice] = toolText(await globTool({ pattern: 'report-*' }, root)).split('\n\n')
    expect(matches.split('\n')).toEqual(paths.slice(-100).reverse())
    expect(notice).toContain('truncated to 100')
  })
})

describe('filesystem MCP read', () => {
  it.each(['utf16-le', 'utf16-be', 'gbk'])('decodes %s before selecting lines', async (encoding) => {
    const root = await createTempDir('read-encoding-')
    const error = 'ERROR: 备份失败，请检查目标目录是否存在。'
    const bytes = iconv.encode(`start\r\n${error}\r\nretry=1`, encoding, { addBOM: encoding !== 'gbk' })
    await fs.writeFile(path.join(root, 'report.log'), bytes)

    const result = await readTool({ file_path: 'report.log', offset: 2, limit: 1 }, root)
    expect(toolText(result)).toContain(`2\t${error}`)
  })

  it('rejects a file above the read limit even when only the first lines are requested', async () => {
    const workspace = await createTempDir('read-size-limit-')
    const hugeFile = path.join(workspace, 'huge.log')
    await fs.writeFile(hugeFile, 'first line\n')
    await fs.truncate(hugeFile, types.MAX_READ_FILE_BYTES + 1)

    await expect(readTool({ file_path: 'huge.log', limit: 1 }, workspace)).rejects.toThrow(/read limit/)
  })
})

describe('filesystem MCP long line truncation', () => {
  it('does not split a surrogate pair when truncating a long read line', async () => {
    const workspace = await createTempDir('read-surrogate-')
    const prefix = 'a'.repeat(types.MAX_LINE_LENGTH - 1)
    await fs.writeFile(path.join(workspace, 'long.txt'), `${prefix}😀tail`, 'utf-8')

    const content = toolText(await readTool({ file_path: 'long.txt' }, workspace))

    expect(content).toContain(`${prefix}...`)
    expect(loneSurrogateCount(content)).toBe(0)
  })
})

describe('filesystem MCP security', () => {
  it('prefers WORKSPACE_ROOT and falls back to args for filesystem root', () => {
    expect(resolveFilesystemBaseDir(['C:/args-root'], {})).toBe('C:/args-root')
    expect(resolveFilesystemBaseDir(['C:/args-root'], { WORKSPACE_ROOT: 'C:/env-root' })).toBe('C:/env-root')
    expect(resolveFilesystemBaseDir([], {})).toBeUndefined()
  })

  it('allows paths inside the configured root and rejects paths outside it', async () => {
    const workspaceRoot = await createTempDir('filesystem-root-')
    const outsideRoot = await createTempDir('filesystem-outside-')
    const insideFile = path.join(workspaceRoot, 'inside.txt')
    const outsideFile = path.join(outsideRoot, 'outside.txt')

    await fs.writeFile(insideFile, 'inside')
    await fs.writeFile(outsideFile, 'outside')

    await expect(validatePath(insideFile, workspaceRoot)).resolves.toBe(insideFile)
    await expect(validatePath(outsideFile, workspaceRoot)).rejects.toThrow('outside the configured workspace root')
  })

  it('rejects symlink escapes outside the configured root', async () => {
    const workspaceRoot = await createTempDir('filesystem-symlink-root-')
    const outsideRoot = await createTempDir('filesystem-symlink-outside-')
    const outsideFile = path.join(outsideRoot, 'secret.txt')
    const symlinkPath = path.join(workspaceRoot, 'escape-link')

    await fs.writeFile(outsideFile, 'top-secret')
    await fs.symlink(outsideFile, symlinkPath)

    await expect(validatePath(symlinkPath, workspaceRoot)).rejects.toThrow('outside the configured workspace root')
  })

  it('rejects relative path traversal outside the configured root', async () => {
    const workspaceRoot = await createTempDir('filesystem-relative-root-')
    const outsideFile = path.join(path.dirname(workspaceRoot), 'outside.txt')

    await fs.writeFile(outsideFile, 'outside')

    await expect(validatePath('../outside.txt', workspaceRoot)).rejects.toThrow('outside the configured workspace root')
  })

  it('rejects home expansion outside the configured root', async () => {
    const workspaceRoot = await createTempDir('filesystem-home-root-')

    await expect(validatePath('~/sensitive-file', workspaceRoot)).rejects.toThrow(
      'outside the configured workspace root'
    )
  })

  it('falls back to process.cwd() when baseDir is omitted', async () => {
    const workspaceRoot = await createTempDir('filesystem-cwd-root-')
    const allowedFile = path.join(workspaceRoot, 'allowed.txt')
    const outsideFile = path.join(path.dirname(workspaceRoot), 'outside.txt')

    await fs.writeFile(allowedFile, 'allowed')
    await fs.writeFile(outsideFile, 'outside')

    vi.spyOn(process, 'cwd').mockReturnValue(workspaceRoot)

    await expect(validatePath('allowed.txt')).resolves.toBe(allowedFile)
    await expect(validatePath('../outside.txt')).rejects.toThrow('outside the configured workspace root')
  })

  it('glob excludes files reached via symlinked directories outside root', async () => {
    const workspaceRoot = await createTempDir('glob-symlink-root-')
    const outsideRoot = await createTempDir('glob-symlink-outside-')

    // Create a file inside the workspace and one outside
    const legitFile = path.join(workspaceRoot, 'legit.txt')
    const secretFile = path.join(outsideRoot, 'secret.txt')
    await fs.writeFile(legitFile, 'legit')
    await fs.writeFile(secretFile, 'secret')

    // Create a symlink inside workspace pointing to the outside directory
    await fs.symlink(outsideRoot, path.join(workspaceRoot, 'escape-dir'))

    // Mock ripgrep to return both files (simulating --follow traversing the symlink)
    vi.spyOn(types, 'streamRipgrep').mockImplementation(async () => ({
      lines: (async function* () {
        yield* [legitFile, secretFile]
      })(),
      result: Promise.resolve({ started: true, exitCode: 0, stderr: '', timedOut: false })
    }))

    const result = await globTool({ pattern: '*.txt' }, workspaceRoot)
    const content = result.content[0]
    expect(content.type).toBe('text')
    if (content.type !== 'text') throw new Error('Expected text content')
    const text = content.text

    expect(text).toContain('legit.txt')
    expect(text).not.toContain('secret.txt')
  })

  it('ls excludes symlinked directories outside root in recursive mode', async () => {
    const workspaceRoot = await createTempDir('ls-symlink-root-')
    const outsideRoot = await createTempDir('ls-symlink-outside-')

    await fs.writeFile(path.join(workspaceRoot, 'legit.txt'), 'legit')
    await fs.mkdir(path.join(outsideRoot, 'private'))
    await fs.writeFile(path.join(outsideRoot, 'private', 'secret.txt'), 'secret')

    // Create a symlink inside workspace pointing to the outside directory
    await fs.symlink(outsideRoot, path.join(workspaceRoot, 'escape-dir'))

    const result = await lsTool({ recursive: true }, workspaceRoot)
    const content = result.content[0]
    expect(content.type).toBe('text')
    if (content.type !== 'text') throw new Error('Expected text content')
    const text = content.text

    expect(text).toContain('legit.txt')
    // The symlink entry itself may appear, but its children should not be listed
    expect(text).not.toContain('secret.txt')
  })

  describe('ls reports why a path cannot be listed instead of calling it empty', () => {
    it('rejects a directory that does not exist', async () => {
      const workspaceRoot = await createTempDir('ls-missing-root-')
      const missing = path.join(workspaceRoot, 'does-not-exist')

      await expect(lsTool({ path: missing }, workspaceRoot)).rejects.toThrow('Directory not found')
    })

    it('rejects a file path', async () => {
      const workspaceRoot = await createTempDir('ls-file-root-')
      const filePath = path.join(workspaceRoot, 'note.txt')
      await fs.writeFile(filePath, 'not a directory')

      await expect(lsTool({ path: filePath }, workspaceRoot)).rejects.toThrow('Path is not a directory')
    })

    it('still lists a real empty directory as empty', async () => {
      const workspaceRoot = await createTempDir('ls-empty-root-')
      await fs.mkdir(path.join(workspaceRoot, 'empty-dir'))

      const result = await lsTool({ path: path.join(workspaceRoot, 'empty-dir') }, workspaceRoot)

      expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('(empty directory)') })
    })
  })

  describe('write/edit/delete/read reject escapes before mutating the filesystem', () => {
    const ESCAPE_ERROR = 'outside the configured workspace root'

    it('write rejects ../escape and a symlink pointing outside the root', async () => {
      const workspaceRoot = await createTempDir('write-escape-root-')
      const outsideRoot = await createTempDir('write-escape-outside-')
      const outsideFile = path.join(outsideRoot, 'target.txt')
      await fs.writeFile(outsideFile, 'original')

      await expect(writeTool({ file_path: '../escape.txt', content: 'pwned' }, workspaceRoot)).rejects.toThrow(
        ESCAPE_ERROR
      )
      // No file leaked into the parent of the workspace root.
      await expect(fs.stat(path.join(path.dirname(workspaceRoot), 'escape.txt'))).rejects.toMatchObject({
        code: 'ENOENT'
      })

      // Symlink inside the workspace pointing outside it must be rejected before writing.
      const symlinkPath = path.join(workspaceRoot, 'escape-link')
      await fs.symlink(outsideFile, symlinkPath)
      await expect(writeTool({ file_path: 'escape-link', content: 'pwned' }, workspaceRoot)).rejects.toThrow(
        ESCAPE_ERROR
      )
      await expect(fs.readFile(outsideFile, 'utf-8')).resolves.toBe('original')
    })

    // oxlint-disable-next-line native-platform/explicit-tags -- The fixture creates dangling file symlinks without special permissions.
    it.skipIf(process.platform === 'win32')('write rejects a dangling symlink pointing outside the root', async () => {
      const workspaceRoot = await createTempDir('write-dangling-root-')
      const outsideRoot = await createTempDir('write-dangling-outside-')
      const outsideFile = path.join(outsideRoot, 'missing.txt')
      await fs.symlink(outsideFile, path.join(workspaceRoot, 'dangling-link'))

      await expect(writeTool({ file_path: 'dangling-link', content: 'pwned' }, workspaceRoot)).rejects.toThrow(
        ESCAPE_ERROR
      )
      await expect(fs.stat(outsideFile)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('write still creates a new file below a missing directory inside the root', async () => {
      const workspaceRoot = await createTempDir('write-new-nested-root-')

      await writeTool({ file_path: 'nested/new.txt', content: 'ok' }, workspaceRoot)
      await expect(fs.readFile(path.join(workspaceRoot, 'nested', 'new.txt'), 'utf-8')).resolves.toBe('ok')
    })

    it('write rejects a new file below a dangling directory symlink pointing outside the root', async () => {
      const workspaceRoot = await createTempDir('write-dangling-dir-root-')
      const outsideRoot = await createTempDir('write-dangling-dir-outside-')
      const outsideDir = path.join(outsideRoot, 'missing-dir')
      await fs.symlink(
        outsideDir,
        path.join(workspaceRoot, 'dangling-dir'),
        process.platform === 'win32' ? 'junction' : 'dir'
      )

      await expect(writeTool({ file_path: 'dangling-dir/new.txt', content: 'pwned' }, workspaceRoot)).rejects.toThrow(
        ESCAPE_ERROR
      )
      await expect(fs.stat(outsideDir)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    // oxlint-disable-next-line native-platform/explicit-tags -- The fixture creates dangling file symlinks without special permissions.
    it.skipIf(process.platform === 'win32')(
      'edit rejects creating a file through a dangling symlink pointing outside the root',
      async () => {
        const workspaceRoot = await createTempDir('edit-dangling-root-')
        const outsideRoot = await createTempDir('edit-dangling-outside-')
        const outsideFile = path.join(outsideRoot, 'missing.txt')
        await fs.symlink(outsideFile, path.join(workspaceRoot, 'dangling-link'))

        await expect(
          editTool({ file_path: 'dangling-link', old_string: '', new_string: 'pwned' }, workspaceRoot)
        ).rejects.toThrow(ESCAPE_ERROR)
        await expect(fs.stat(outsideFile)).rejects.toMatchObject({ code: 'ENOENT' })
      }
    )

    it('edit rejects ../escape and a symlink pointing outside the root', async () => {
      const workspaceRoot = await createTempDir('edit-escape-root-')
      const outsideRoot = await createTempDir('edit-escape-outside-')
      const outsideFile = path.join(outsideRoot, 'target.txt')
      await fs.writeFile(outsideFile, 'original')

      await expect(
        editTool({ file_path: '../target.txt', old_string: 'original', new_string: 'pwned' }, workspaceRoot)
      ).rejects.toThrow(ESCAPE_ERROR)
      await expect(fs.readFile(outsideFile, 'utf-8')).resolves.toBe('original')

      const symlinkPath = path.join(workspaceRoot, 'escape-link')
      await fs.symlink(outsideFile, symlinkPath)
      await expect(
        editTool({ file_path: 'escape-link', old_string: 'original', new_string: 'pwned' }, workspaceRoot)
      ).rejects.toThrow(ESCAPE_ERROR)
      await expect(fs.readFile(outsideFile, 'utf-8')).resolves.toBe('original')
    })

    it('delete rejects ../escape and a symlink pointing outside the root', async () => {
      const workspaceRoot = await createTempDir('delete-escape-root-')
      const outsideRoot = await createTempDir('delete-escape-outside-')
      const outsideFile = path.join(outsideRoot, 'target.txt')
      await fs.writeFile(outsideFile, 'keep-me')

      await expect(deleteTool({ path: '../target.txt' }, workspaceRoot)).rejects.toThrow(ESCAPE_ERROR)
      await expect(fs.readFile(outsideFile, 'utf-8')).resolves.toBe('keep-me')

      const symlinkPath = path.join(workspaceRoot, 'escape-link')
      await fs.symlink(outsideFile, symlinkPath)
      await expect(deleteTool({ path: 'escape-link' }, workspaceRoot)).rejects.toThrow(ESCAPE_ERROR)
      // Both the symlink and its target must survive.
      await expect(fs.readFile(outsideFile, 'utf-8')).resolves.toBe('keep-me')
    })

    it('delete removes an in-root directory link itself, not the directory it points to', async () => {
      const workspaceRoot = await createTempDir('delete-dir-link-root-')
      const realDir = path.join(workspaceRoot, 'data')
      await fs.mkdir(realDir)
      await fs.writeFile(path.join(realDir, 'keep.txt'), 'keep-me')
      await fs.symlink(realDir, path.join(workspaceRoot, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')

      await deleteTool({ path: 'alias', recursive: true }, workspaceRoot)

      await expect(fs.lstat(path.join(workspaceRoot, 'alias'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.readFile(path.join(realDir, 'keep.txt'), 'utf-8')).resolves.toBe('keep-me')
    })

    it('delete removes an in-root file link itself, not the file it points to', async () => {
      const workspaceRoot = await createTempDir('delete-file-link-root-')
      const realFile = path.join(workspaceRoot, 'real.txt')
      await fs.writeFile(realFile, 'keep-me')
      await fs.symlink(realFile, path.join(workspaceRoot, 'alias.txt'))

      await deleteTool({ path: 'alias.txt' }, workspaceRoot)

      await expect(fs.lstat(path.join(workspaceRoot, 'alias.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.readFile(realFile, 'utf-8')).resolves.toBe('keep-me')
    })

    it('delete rejects a link whose own entry sits outside the root even if it points inside', async () => {
      const workspaceRoot = await createTempDir('delete-outside-entry-root-')
      const outsideRoot = await createTempDir('delete-outside-entry-outside-')
      const junction = process.platform === 'win32' ? 'junction' : 'dir'
      const realDir = path.join(workspaceRoot, 'data')
      await fs.mkdir(realDir)
      await fs.writeFile(path.join(realDir, 'keep.txt'), 'keep-me')
      await fs.symlink(outsideRoot, path.join(workspaceRoot, 'escape-dir'), junction)
      await fs.symlink(realDir, path.join(outsideRoot, 'back-link'), junction)

      await expect(deleteTool({ path: 'escape-dir/back-link', recursive: true }, workspaceRoot)).rejects.toThrow(
        ESCAPE_ERROR
      )
      await expect(fs.lstat(path.join(outsideRoot, 'back-link'))).resolves.toBeTruthy()
      await expect(fs.readFile(path.join(realDir, 'keep.txt'), 'utf-8')).resolves.toBe('keep-me')
    })

    it('read rejects ../escape and a symlink pointing outside the root', async () => {
      const workspaceRoot = await createTempDir('read-escape-root-')
      const outsideRoot = await createTempDir('read-escape-outside-')
      const outsideFile = path.join(outsideRoot, 'secret.txt')
      await fs.writeFile(outsideFile, 'top-secret')

      await expect(readTool({ file_path: '../secret.txt' }, workspaceRoot)).rejects.toThrow(ESCAPE_ERROR)

      const symlinkPath = path.join(workspaceRoot, 'escape-link')
      await fs.symlink(outsideFile, symlinkPath)
      await expect(readTool({ file_path: 'escape-link' }, workspaceRoot)).rejects.toThrow(ESCAPE_ERROR)
    })
  })

  describe('edit replacement fidelity', () => {
    it.each([false, true])('rejects stale whitespace inside the edit range (replace_all=%s)', async (replaceAll) => {
      const root = await createTempDir('edit-spacing-')
      const target = path.join(root, 'release.py')
      const old = 'report_dir = "Release  Reports"\ndry_run = True'
      const current = old.replace('  ', ' ')
      await fs.writeFile(target, old)
      expect(toolText(await readTool({ file_path: 'release.py' }, root))).toContain('Release  Reports')
      await fs.writeFile(target, current)

      await expect(
        editTool(
          {
            file_path: 'release.py',
            old_string: old,
            new_string: old.replace('True', 'False'),
            replace_all: replaceAll
          },
          root
        )
      ).rejects.toThrow('old_string not found')
      expect(await fs.readFile(target, 'utf8')).toBe(current)
    })

    it('preserves CRLF and changes outside a matching block', async () => {
      const root = await createTempDir('edit-crlf-')
      const target = path.join(root, 'config.ini')
      await fs.writeFile(target, 'owner=Sam\r\n[deploy]\r\nport=3000\r\n')
      await editTool(
        { file_path: 'config.ini', old_string: '[deploy]\nport=3000', new_string: '[deploy]\nport=4000' },
        root
      )
      expect(await fs.readFile(target, 'utf8')).toBe('owner=Sam\r\n[deploy]\r\nport=4000\r\n')
    })

    it('keeps a same-size save made after edit reads the file', async () => {
      const root = await createTempDir('edit-race-')
      const target = path.join(root, 'config.txt')
      await fs.writeFile(target, 'owner=Ann\nport=3000')
      const timestamp = new Date('2026-01-01T00:00:00Z')
      await fs.utimes(target, timestamp, timestamp)
      const replace = types.replaceWithFuzzyMatch
      vi.spyOn(types, 'replaceWithFuzzyMatch').mockImplementationOnce((...args) => {
        writeFileSync(target, 'owner=Sam\nport=3000')
        utimesSync(target, timestamp, timestamp)
        return replace(...args)
      })

      await expect(editTool({ file_path: 'config.txt', old_string: '3000', new_string: '4000' }, root)).rejects.toThrow(
        'changed'
      )
      expect(await fs.readFile(target, 'utf8')).toBe('owner=Sam\nport=3000')
      expect(await fs.readdir(root)).toEqual(['config.txt'])
    })

    it.each([false, true])('keeps newer content between matching lines (replace_all=%s)', async (replaceAll) => {
      const root = await createTempDir('edit-stale-')
      const target = path.join(root, 'release.md')
      const current = '## Plan\n- Build\n- Review\n## Owners\n'
      await fs.writeFile(target, current)

      for (const oldString of ['## Plan\n- Build\n## Owners', '## Plan\n- Build\n- Publish\n## Owners']) {
        await expect(
          editTool(
            {
              file_path: 'release.md',
              old_string: oldString,
              new_string: '## Plan\n- Done\n## Owners',
              replace_all: replaceAll
            },
            root
          )
        ).rejects.toThrow('old_string not found')
        expect(await fs.readFile(target, 'utf8')).toBe(current)
      }
    })

    it.each([
      ['repeated text at different depths', 'api:\n  retries: 3\nworker:\n  sync:\n    retries: 3\n', 'retries: 3'],
      ['different spacing on one line', 'Team  meeting and Team   meeting', 'Team meeting'],
      ['equally similar blocks', 'if (ok) {\n  send(1)\n}\nif (ok) {\n  send(2)\n}', 'if (ok) {\n  send(0)\n}']
    ])('leaves the file intact for ambiguous single edits with %s', async (_case, content, oldString) => {
      const root = await createTempDir('edit-ambiguous-')
      const target = path.join(root, 'f.txt')
      await fs.writeFile(target, content)

      await expect(
        editTool({ file_path: 'f.txt', old_string: oldString, new_string: 'updated' }, root)
      ).rejects.toThrow('multiple matches')
      expect(await fs.readFile(target, 'utf8')).toBe(content)
    })

    it('prefers a unique exact match over a similar line', async () => {
      const root = await createTempDir('edit-exact-')
      const target = path.join(root, 'f.txt')
      await fs.writeFile(target, 'Team  meeting\nTeam meeting')
      await editTool({ file_path: 'f.txt', old_string: 'Team meeting', new_string: 'Team sync' }, root)
      expect(await fs.readFile(target, 'utf8')).toBe('Team  meeting\nTeam sync')
    })

    it.each([
      { name: 'notes.md', bytes: Buffer.from('status=A\ncafé\n', 'latin1'), replaceAll: false },
      { name: 'settings.txt', bytes: Buffer.from('A=A\n', 'utf16le'), replaceAll: true }
    ])(
      'leaves $name byte-for-byte intact when a partial edit cannot round-trip its encoding',
      async ({ name, bytes, replaceAll }) => {
        const root = await createTempDir('edit-encoding-')
        const target = path.join(root, name)
        await fs.writeFile(target, bytes)
        await expect(
          editTool({ file_path: name, old_string: 'A', new_string: 'Done', replace_all: replaceAll }, root)
        ).rejects.toThrow('UTF-8')
        expect(await fs.readFile(target)).toEqual(bytes)
      }
    )

    it('preserves a UTF-8 BOM and literal replacement characters outside the edit', async () => {
      const root = await createTempDir('edit-utf8-')
      const target = path.join(root, 'notes.md')
      await fs.writeFile(target, '\uFEFFstatus=A\n例: \uFFFD\n')
      await editTool({ file_path: 'notes.md', old_string: 'A', new_string: 'Done' }, root)
      expect(await fs.readFile(target)).toEqual(Buffer.from('\uFEFFstatus=Done\n例: \uFFFD\n'))
    })

    it('can explicitly replace the whole contents of a non-UTF-8 file', async () => {
      const root = await createTempDir('edit-overwrite-')
      const target = path.join(root, 'notes.txt')
      await fs.writeFile(target, Buffer.from('café', 'latin1'))
      await editTool({ file_path: 'notes.txt', old_string: '', new_string: 'new café' }, root)
      expect(await fs.readFile(target)).toEqual(Buffer.from('new café'))
    })

    // String.prototype.replaceAll interprets `$`-patterns in its replacement
    // argument, so a literal `$&`, `$'`, `$`` or `$$` in new_string is rewritten
    // to the matched text / surrounding text instead of being written verbatim.
    // Single and replace_all edits must both write the replacement literally.
    const DOLLAR_CASES = [
      ['$& (matched text)', 'job $& done'],
      ["$' (text after the match)", "job $' done"],
      ['$` (text before the match)', 'job $` done'],
      ['$$ (literal dollar)', 'cost $$5'],
      ['$1 (no capture group in play)', 'arg $1 here'],
      ['plain $ in shell', 'echo $HOME']
    ] as const

    it.each(DOLLAR_CASES)('replace_all writes %s verbatim', async (_label, newString) => {
      const workspaceRoot = await createTempDir('edit-dollar-')
      const target = path.join(workspaceRoot, 'script.sh')
      await fs.writeFile(target, 'line TARGET\nline TARGET\n', 'utf-8')

      await editTool(
        { file_path: 'script.sh', old_string: 'TARGET', new_string: newString, replace_all: true },
        workspaceRoot
      )

      await expect(fs.readFile(target, 'utf-8')).resolves.toBe(`line ${newString}\nline ${newString}\n`)
    })

    it('replace_all and single replace agree on the same new_string', async () => {
      const newString = 'job $& $1 $$ done'

      const allRoot = await createTempDir('edit-agree-all-')
      await fs.writeFile(path.join(allRoot, 'f.txt'), 'TARGET\n', 'utf-8')
      await editTool({ file_path: 'f.txt', old_string: 'TARGET', new_string: newString, replace_all: true }, allRoot)
      const viaReplaceAll = await fs.readFile(path.join(allRoot, 'f.txt'), 'utf-8')

      const oneRoot = await createTempDir('edit-agree-one-')
      await fs.writeFile(path.join(oneRoot, 'f.txt'), 'TARGET\n', 'utf-8')
      await editTool({ file_path: 'f.txt', old_string: 'TARGET', new_string: newString }, oneRoot)
      const viaSingle = await fs.readFile(path.join(oneRoot, 'f.txt'), 'utf-8')

      expect(viaReplaceAll).toBe(viaSingle)
      expect(viaReplaceAll).toBe(`${newString}\n`)
    })
  })

  describe('edit empty fuzzy candidates', () => {
    // A whitespace-only old_string survives as an empty fuzzy candidate:
    // TrimmedBoundaryReplacer trims it to '' and content.includes('') is
    // always true, so indexOf('') === 0 "finds" it. replace_all would then
    // write new_string between every character (an empty match is never a real
    // edit); the single-match path only escaped that because
    // indexOf('') !== lastIndexOf('') skipped the candidate. Neither path
    // should ever consume an empty candidate.
    async function editInWorkspace(content: string, oldString: string, replaceAll: boolean) {
      const root = await createTempDir('edit-empty-')
      await fs.writeFile(path.join(root, 'f.txt'), content, 'utf-8')
      await editTool({ file_path: 'f.txt', old_string: oldString, new_string: 'X', replace_all: replaceAll }, root)
      return fs.readFile(path.join(root, 'f.txt'), 'utf-8')
    }

    it('replace_all reports not-found instead of interleaving new_string between characters', async () => {
      await expect(editInWorkspace('line1\nline2\n', '   \n  ', true)).rejects.toThrow(
        'old_string not found in content'
      )
    })

    it('single replace reports not-found for the same whitespace-only old_string', async () => {
      await expect(editInWorkspace('line1\nline2\n', '   ', false)).rejects.toThrow('old_string not found in content')
    })

    it('still replaces a whitespace old_string that literally appears', async () => {
      await expect(editInWorkspace('a\n   \nb\n', '   ', true)).resolves.toBe('a\nX\nb\n')
    })
  })
})

describe('filesystem MCP glob path globs and exclusions', () => {
  const rgPath = tryTestRipgrepPath()

  // Create temp workspaces outside the repo so `.gitignore` does not mask missing `--glob` exclusions.
  async function createExternalTempDir(prefix: string) {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)))
    tempDirs.push(dir)
    return dir
  }

  it.skipIf(!rgPath)('matches path-scoped glob patterns relative to the searched directory', async () => {
    vi.spyOn(binaryResolver, 'getBinaryPath').mockResolvedValue(rgPath!)
    const root = await createExternalTempDir('glob-path-pattern-')
    await Promise.all([
      fs.mkdir(path.join(root, 'src', 'nested'), { recursive: true }),
      fs.mkdir(path.join(root, 'other'), { recursive: true })
    ])
    const srcTop = path.join(root, 'src', 'a.js')
    const srcNested = path.join(root, 'src', 'nested', 'b.js')
    const otherFile = path.join(root, 'other', 'c.js')
    const rootFile = path.join(root, 'root.js')
    await Promise.all([
      fs.writeFile(srcTop, ''),
      fs.writeFile(srcNested, ''),
      fs.writeFile(otherFile, ''),
      fs.writeFile(rootFile, '')
    ])

    const rootMatches = toolText(await globTool({ pattern: 'src/*.js' }, root)).split('\n')
    expect(rootMatches).toEqual([srcTop])

    const subMatches = toolText(await globTool({ pattern: 'nested/*.js', path: path.join(root, 'src') }, root)).split(
      '\n'
    )
    expect(subMatches).toEqual([srcNested])
  })

  it.skipIf(!rgPath)('excludes hidden, ignored and nested dependency files with a broad glob', async () => {
    vi.spyOn(binaryResolver, 'getBinaryPath').mockResolvedValue(rgPath!)
    const root = await createExternalTempDir('glob-default-excludes-')
    await Promise.all([
      fs.mkdir(path.join(root, 'src'), { recursive: true }),
      fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true }),
      fs.mkdir(path.join(root, 'packages', 'a', 'node_modules', 'dep'), { recursive: true }),
      fs.mkdir(path.join(root, '.git'), { recursive: true }),
      fs.mkdir(path.join(root, 'dist'), { recursive: true }),
      fs.mkdir(path.join(root, 'build'), { recursive: true }),
      fs.mkdir(path.join(root, '__pycache__'), { recursive: true })
    ])
    const kept = path.join(root, 'src', 'a.js')
    const excluded = [
      path.join(root, '.hidden.js'),
      path.join(root, 'ignored.js'),
      path.join(root, 'node_modules', 'top.js'),
      path.join(root, 'node_modules', 'pkg', 'deep.js'),
      path.join(root, 'packages', 'a', 'node_modules', 'dep', 'index.js'),
      path.join(root, '.git', 'config.js'),
      path.join(root, 'dist', 'bundle.js'),
      path.join(root, 'build', 'out.js'),
      path.join(root, '__pycache__', 'mod.js')
    ]
    await Promise.all([
      fs.writeFile(path.join(root, '.gitignore'), 'ignored.js\n'),
      fs.writeFile(kept, ''),
      ...excluded.map((filePath) => fs.writeFile(filePath, ''))
    ])

    const matches = toolText(await globTool({ pattern: '*.js' }, root)).split('\n')
    expect(matches).toEqual([kept])
  })

  it('rejects a malformed glob instead of reporting no matches', async () => {
    const root = await createExternalTempDir('glob-invalid-pattern-')

    await expect(globTool({ pattern: '[' }, root)).rejects.toThrow('Invalid glob pattern')
  })

  it('reports when ripgrep cannot start', async () => {
    const root = await createExternalTempDir('glob-unavailable-')
    vi.spyOn(types, 'streamRipgrep').mockResolvedValue({
      lines: (async function* () {})(),
      result: Promise.resolve({ started: false, exitCode: null, stderr: '', timedOut: false })
    })

    await expect(globTool({ pattern: '*.txt' }, root)).rejects.toThrow('glob is unavailable')
  })

  it('reports ripgrep failures instead of reporting no matches', async () => {
    const root = await createExternalTempDir('glob-failed-')
    vi.spyOn(types, 'streamRipgrep').mockResolvedValue({
      lines: (async function* () {})(),
      result: Promise.resolve({ started: true, exitCode: 2, stderr: 'rg: bad path\n', timedOut: false })
    })

    await expect(globTool({ pattern: '*.txt' }, root)).rejects.toThrow('glob failed: rg: bad path')
  })
})
