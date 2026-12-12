import { execFile, execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { copyDirectoryRecursive } from '@main/utils/fileOperations'
import * as processRunner from '@main/utils/processRunner'
import * as remoteFetch from '@main/utils/remoteFetch'

import { computeDirectoryDigest } from '../package/containment'
import { parsePluginPackage } from '../package/parser'
import { fetchPluginSource, fetchViaGitClone } from '../package/sourceFetcher'
import { resolveGithubCommit } from '../skills/skillRemoteSource'

// Ref resolution lists the remote's refs over the network; unresolved calls keep the first-segment ref.
vi.mock('../skills/skillRemoteSource', () => ({
  resolveGithubCommit: vi.fn(async () => {
    throw new Error('ls-remote unavailable in tests')
  })
}))

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0'
      }
    }
  )
  return stdout
}

function writeFile(baseDir: string, relPath: string, content: string | Buffer): void {
  const fullPath = path.join(baseDir, relPath)
  fs.mkdirSync(path.dirname(fullPath), { recursive: true })
  fs.writeFileSync(fullPath, content)
}

async function writeZipArchive(destPath: string, files: Record<string, string>): Promise<void> {
  const zip = new JSZip()
  for (const [name, content] of Object.entries(files)) {
    zip.file(name, content)
  }
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true })
  await fs.promises.writeFile(destPath, await zip.generateAsync({ type: 'nodebuffer' }))
}

describe('sourceFetcher hardening', () => {
  let tempRoot: string

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-source-fetcher-test-'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('rejects local_dir when source and staging directories overlap before copying', async () => {
    const sourceRoot = path.join(tempRoot, 'overlap-pkg')
    writeFile(sourceRoot, 'plugin.json', JSON.stringify({ id: 'overlap', name: 'Overlap', version: '1.0.0' }))

    // Case 1: staging inside source
    const nestedStaging = path.join(sourceRoot, 'nested-staging')
    await expect(fetchPluginSource({ kind: 'local_dir', target: sourceRoot }, nestedStaging)).rejects.toThrow(
      /overlap/i
    )
    expect(fs.existsSync(nestedStaging)).toBe(false)

    // Case 2: source inside staging
    const outerStaging = path.join(tempRoot, 'outer-staging')
    const innerSource = path.join(outerStaging, 'package')
    writeFile(innerSource, 'plugin.json', JSON.stringify({ id: 'inner', name: 'Inner', version: '1.0.0' }))
    await expect(fetchPluginSource({ kind: 'local_dir', target: innerSource }, outerStaging)).rejects.toThrow(
      /overlap/i
    )

    // Case 3: identical directories
    await expect(fetchPluginSource({ kind: 'local_dir', target: sourceRoot }, sourceRoot)).rejects.toThrow(/overlap/i)
  })

  it('enforces maxBytes and maxFiles during local_dir copy before exceeding budget', async () => {
    const heavyDir = path.join(tempRoot, 'heavy-local')
    writeFile(heavyDir, 'plugin.json', JSON.stringify({ id: 'heavy', name: 'Heavy', version: '1.0.0' }))
    writeFile(heavyDir, 'blob.bin', Buffer.alloc(2048, 0x61))

    const stagingBytes = path.join(tempRoot, 'staging-bytes')
    await expect(
      fetchPluginSource({ kind: 'local_dir', target: heavyDir }, stagingBytes, undefined, {
        maxBytes: 1024,
        maxFiles: 50
      })
    ).rejects.toThrow(/byte limit|size limit|bytes/i)
    expect(fs.existsSync(path.join(stagingBytes, 'blob.bin'))).toBe(false)

    const manyFilesDir = path.join(tempRoot, 'many-local')
    for (let i = 0; i < 6; i++) {
      writeFile(manyFilesDir, `file-${i}.txt`, `entry-${i}`)
    }
    const stagingFiles = path.join(tempRoot, 'staging-files')
    await expect(
      fetchPluginSource({ kind: 'local_dir', target: manyFilesDir }, stagingFiles, undefined, {
        maxBytes: 100_000,
        maxFiles: 3
      })
    ).rejects.toThrow(/file limit|file count|too many files/i)
    const remainingFiles = fs.existsSync(stagingFiles) ? fs.readdirSync(stagingFiles) : []
    expect(remainingFiles.length).toBeLessThanOrEqual(3)
  })

  it.each([true, false])(
    'rejects git clone exceeding maxBytes or maxFiles before checkout (uploadpack.allowFilter=%s)',
    async (allowFilter) => {
      const originDir = path.join(tempRoot, `git-limit-origin-${String(allowFilter)}`)
      fs.mkdirSync(originDir, { recursive: true })
      await git(originDir, ['init'])
      await git(originDir, ['config', 'uploadpack.allowFilter', String(allowFilter)])

      writeFile(originDir, 'plugin.json', JSON.stringify({ id: 'git-heavy', name: 'Git Heavy', version: '1.0.0' }))
      writeFile(originDir, 'large.bin', Buffer.alloc(8192, 0x78))
      await git(originDir, ['add', '.'])
      await git(originDir, ['commit', '-m', 'initial heavy commit'])

      const originUrl = pathToFileURL(originDir).href

      const cloneBytesDir = path.join(tempRoot, `clone-bytes-${String(allowFilter)}`)
      await expect(
        fetchViaGitClone(originUrl, undefined, cloneBytesDir, undefined, {
          limits: { maxBytes: 1024, maxFiles: 100 }
        })
      ).rejects.toThrow(/size|byte|limit/i)
      expect(fs.existsSync(path.join(cloneBytesDir, 'large.bin'))).toBe(false)

      const cloneFilesDir = path.join(tempRoot, `clone-files-${String(allowFilter)}`)
      await expect(
        fetchViaGitClone(originUrl, undefined, cloneFilesDir, undefined, {
          limits: { maxBytes: 10_000_000, maxFiles: 1 }
        })
      ).rejects.toThrow(/file count|limit|too many/i)
      expect(fs.existsSync(path.join(cloneFilesDir, 'large.bin'))).toBe(false)
    }
  )

  it('strips symlinks during git staging so staged preview and copied final package parse and digest identically', async () => {
    const originDir = path.join(tempRoot, 'git-symlink-origin')
    fs.mkdirSync(originDir, { recursive: true })
    await git(originDir, ['init'])

    writeFile(
      originDir,
      'plugin.json',
      JSON.stringify(
        {
          id: 'symlink-pkg',
          name: 'symlink-pkg',
          version: '1.0.0',
          mcpServers: {
            helper: {
              type: 'stdio',
              command: 'node',
              args: ['-e', '0'],
              cwd: '${PLUGIN_DATA}'
            }
          }
        },
        null,
        2
      )
    )
    writeFile(
      originDir,
      'skills/alpha/SKILL.md',
      '---\nname: Alpha Skill\ndescription: Clean skill\n---\nhello alpha\n'
    )

    await git(originDir, ['add', '.'])
    const fileLinkOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: originDir,
      input: 'SKILL.md',
      encoding: 'utf8'
    }).trim()
    await git(originDir, ['update-index', '--add', '--cacheinfo', `120000,${fileLinkOid},skills/alpha/LINK.md`])
    const dirLinkOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: originDir,
      input: 'skills/alpha',
      encoding: 'utf8'
    }).trim()
    await git(originDir, ['update-index', '--add', '--cacheinfo', `120000,${dirLinkOid},skills/alias-dir`])
    await git(originDir, ['commit', '-m', 'add plugin with internal symlinks'])

    const stagedDir = path.join(tempRoot, 'staged-git')
    await fetchViaGitClone(pathToFileURL(originDir).href, undefined, stagedDir)

    expect(fs.existsSync(path.join(stagedDir, '.git'))).toBe(false)
    expect(fs.lstatSync(stagedDir).isDirectory()).toBe(true)
    expect(fs.existsSync(path.join(stagedDir, 'skills', 'alpha', 'LINK.md'))).toBe(false)
    expect(fs.existsSync(path.join(stagedDir, 'skills', 'alias-dir'))).toBe(false)

    const finalDir = path.join(tempRoot, 'final-git')
    await copyDirectoryRecursive(stagedDir, finalDir)

    const stagedDigest = await computeDirectoryDigest(stagedDir)
    const finalDigest = await computeDirectoryDigest(finalDir)
    expect(finalDigest).toBe(stagedDigest)

    const parsedStaged = await parsePluginPackage(stagedDir)
    const parsedFinal = await parsePluginPackage(finalDir)
    expect(parsedFinal.manifestSource).toBe(parsedStaged.manifestSource)
    expect(parsedFinal.skills.map((s) => ({ id: s.id, name: s.name }))).toEqual(
      parsedStaged.skills.map((s) => ({ id: s.id, name: s.name }))
    )
    const realStagedDir = fs.realpathSync(stagedDir)
    const realFinalDir = fs.realpathSync(finalDir)
    const normalizeServer = (s: (typeof parsedStaged.mcpServers)[number], rootDir: string) => ({
      ...s,
      cwd: s.cwd?.replace(rootDir, '<ROOT>'),
      env: s.env
        ? Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, v.replace(rootDir, '<ROOT>')]))
        : undefined
    })
    expect(parsedFinal.mcpServers.map((s) => normalizeServer(s, realFinalDir))).toEqual(
      parsedStaged.mcpServers.map((s) => normalizeServer(s, realStagedDir))
    )
  })

  it('prevents .gitattributes CRLF conversion from inflating near-limit git checkouts past maxBytes', async () => {
    const originDir = path.join(tempRoot, 'git-crlf-limit-origin')
    fs.mkdirSync(originDir, { recursive: true })
    await git(originDir, ['init'])

    const gitAttributes = '* text eol=crlf\n'
    const pluginJson = JSON.stringify({ id: 'crlf-pkg', name: 'crlf-pkg', version: '1.0.0' }) + '\n'
    const payloadLf = 'line\n'.repeat(200) // 200 LF newlines would inflate by +200 bytes if converted to CRLF

    writeFile(originDir, '.gitattributes', Buffer.from(gitAttributes, 'utf8'))
    writeFile(originDir, 'plugin.json', Buffer.from(pluginJson, 'utf8'))
    writeFile(originDir, 'payload.txt', Buffer.from(payloadLf, 'utf8'))
    // Bypass safecrlf/autocrlf during fixture creation so raw LF blobs sit in the tree alongside * text eol=crlf
    await git(originDir, ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', 'add', '.'])
    await git(originDir, ['commit', '-m', 'near-limit crlf package'])

    const totalRawBytes =
      Buffer.byteLength(gitAttributes, 'utf8') +
      Buffer.byteLength(pluginJson, 'utf8') +
      Buffer.byteLength(payloadLf, 'utf8')
    const originUrl = pathToFileURL(originDir).href

    const exactDir = path.join(tempRoot, 'clone-crlf-exact')
    await fetchViaGitClone(originUrl, undefined, exactDir, undefined, {
      limits: { maxBytes: totalRawBytes, maxFiles: 10 }
    })
    const checkedOutPayload = fs.readFileSync(path.join(exactDir, 'payload.txt'), 'utf8')
    expect(checkedOutPayload).not.toContain('\r\n')
    expect(Buffer.byteLength(checkedOutPayload, 'utf8')).toBe(Buffer.byteLength(payloadLf, 'utf8'))

    const underDir = path.join(tempRoot, 'clone-crlf-under')
    await expect(
      fetchViaGitClone(originUrl, undefined, underDir, undefined, {
        limits: { maxBytes: totalRawBytes - 1, maxFiles: 10 }
      })
    ).rejects.toThrow(/size|byte|limit/i)
    expect(fs.existsSync(path.join(underDir, 'payload.txt'))).toBe(false)
  })

  it('downloads GitHub release and archive zip URLs directly instead of the repo default branch zipball', async () => {
    const releaseUrl = 'https://github.com/acme/toolkit/releases/download/v1.2.3/acme-toolkit.zip'
    const archiveZipUrl = 'https://github.com/acme/toolkit/archive/refs/tags/v1.2.3.ZIP?download=1'
    const repoZipballUrl = 'https://api.github.com/repos/acme/toolkit/zipball'

    const downloadSpy = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
      if (url === releaseUrl) {
        await writeZipArchive(destination, {
          'plugin.json': JSON.stringify({ name: 'acme-release', version: '1.2.3' })
        })
        return
      }
      if (url === archiveZipUrl) {
        await writeZipArchive(destination, {
          'acme-toolkit-1.2.3/plugin.json': JSON.stringify({ name: 'acme-tag', version: '1.2.3' })
        })
        return
      }
      if (url === repoZipballUrl) {
        await writeZipArchive(destination, {
          'acme-toolkit-deadbee/plugin.json': JSON.stringify({ name: 'repo-head', version: '0.0.1' })
        })
        return
      }
      throw new Error(`Unexpected fetchRemoteFile URL: ${url}`)
    })

    const releaseFetched = await fetchPluginSource(
      { kind: 'url', target: releaseUrl },
      path.join(tempRoot, 'staging-release')
    )
    expect(downloadSpy).toHaveBeenCalledWith(releaseUrl, expect.any(String), expect.any(Object))
    expect(releaseFetched.sourceKind).toBe('remote')
    expect(releaseFetched.sourceUrl).toBe(releaseUrl)
    expect(releaseFetched.commitSha).toBeNull()
    expect(releaseFetched.fallbackName).toBe('acme-toolkit')
    const releaseParsed = await parsePluginPackage(releaseFetched.packageRoot, {
      fallbackName: releaseFetched.fallbackName
    })
    expect(releaseParsed.id).toBe('acme-release')
    expect(releaseParsed.version).toBe('1.2.3')

    const archiveFetched = await fetchPluginSource(
      { kind: 'url', target: archiveZipUrl },
      path.join(tempRoot, 'staging-archive')
    )
    expect(downloadSpy).toHaveBeenCalledWith(archiveZipUrl, expect.any(String), expect.any(Object))
    expect(archiveFetched.sourceKind).toBe('remote')
    expect(archiveFetched.sourceUrl).toBe(archiveZipUrl)
    expect(archiveFetched.commitSha).toBeNull()
    expect(archiveFetched.fallbackName).toBe('v1.2.3')
    const archiveParsed = await parsePluginPackage(archiveFetched.packageRoot, {
      fallbackName: archiveFetched.fallbackName
    })
    expect(archiveParsed.id).toBe('acme-tag')
    expect(archiveParsed.version).toBe('1.2.3')
  })

  describe('GitHub archive actions', () => {
    const repoUrl = 'https://github.com/acme/toolkit'
    const defaultArchiveUrl = 'https://api.github.com/repos/acme/toolkit/zipball'
    const spawn = processRunner.crossPlatformSpawn

    beforeEach(() => {
      vi.spyOn(processRunner, 'crossPlatformSpawn').mockImplementation(() => {
        throw new Error('Unexpected git command for a GitHub archive URL')
      })
    })

    it.each([
      { ref: 'main', name: 'toolkit-main', version: '2.0.0' },
      { ref: 'refs/tags/v1.0.0', name: 'toolkit-tag', version: '1.0.0' }
    ])('installs zipball $ref without sending it to git or substituting HEAD', async ({ ref, name, version }) => {
      const target = `${repoUrl}/zipball/${ref}`
      const download = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
        if (url === defaultArchiveUrl) {
          await writeZipArchive(destination, {
            'toolkit-head/plugin.json': JSON.stringify({ name: 'toolkit-main', version: '2.0.0' })
          })
          return
        }
        expect(url).toBe(target)
        await writeZipArchive(destination, { 'toolkit-ref/plugin.json': JSON.stringify({ name, version }) })
      })

      const maxBytes = 10_000
      const fetched = await fetchPluginSource(
        { kind: 'url', target: ` ${target} ` },
        path.join(tempRoot, 'staging'),
        undefined,
        {
          maxBytes
        }
      )

      expect(await parsePluginPackage(fetched.packageRoot)).toMatchObject({ id: name, version })
      expect(fetched.sourceUrl).toBe(target)
      expect(download).toHaveBeenCalledExactlyOnceWith(
        target,
        expect.any(String),
        expect.objectContaining({ maxBytes, maxRedirects: 5 })
      )
      expect(processRunner.crossPlatformSpawn).not.toHaveBeenCalled()
    })

    it.each(['release/1.0', 'release%2F1.0.zip', 'release//1.0'])(
      'downloads ZIP bytes for tarball %s without truncating or re-encoding the ref',
      async (ref) => {
        const target = `${repoUrl}/tarball/${ref}`
        const zipUrl = `${repoUrl}/zipball/${ref}`
        const download = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
          expect(url).toBe(zipUrl)
          await writeZipArchive(destination, {
            'toolkit-release/plugin.json': JSON.stringify({ name: 'toolkit-release', version: '1.0.0' })
          })
        })

        const fetched = await fetchPluginSource({ kind: 'url', target }, path.join(tempRoot, 'staging'))

        expect(await parsePluginPackage(fetched.packageRoot)).toMatchObject({ id: 'toolkit-release', version: '1.0.0' })
        expect(fetched.sourceUrl).toBe(target)
        expect(download).toHaveBeenCalledExactlyOnceWith(zipUrl, expect.any(String), expect.any(Object))
        expect(processRunner.crossPlatformSpawn).not.toHaveBeenCalled()
      }
    )

    it('keeps collection package IDs stable across GitHub repository and archive URLs', async () => {
      vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (_url, destination) => {
        await writeZipArchive(destination, {
          'collection-deadbee/skills/alpha/SKILL.md': '---\nname: Alpha\n---\nAlpha skill\n',
          'collection-deadbee/skills/beta/SKILL.md': '---\nname: Beta\n---\nBeta skill\n'
        })
      })

      const targets = [
        repoUrl,
        `${repoUrl}/zipball/main`,
        `${repoUrl}/tarball/main`,
        'https://github.com/acme/tools/zipball/main'
      ]
      const ids = await Promise.all(
        targets.map(async (target, index) => {
          const fetched = await fetchPluginSource({ kind: 'url', target }, path.join(tempRoot, `staging-${index}`))
          const parsed = await parsePluginPackage(fetched.packageRoot, { fallbackName: fetched.fallbackName })
          return parsed.id
        })
      )

      expect(ids).toEqual(['toolkit', 'toolkit', 'toolkit', 'tools'])
    })

    it.each(['zipball', 'zipball/', 'tarball', 'tarball/'])(
      'reports a missing ref for /%s before HTTP or git access',
      async (action) => {
        const target = `${repoUrl}/${action}`
        const download = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockRejectedValue(new Error('Unexpected HTTP access'))

        const fetched = fetchPluginSource({ kind: 'url', target }, path.join(tempRoot, 'staging'))

        await expect(fetched).rejects.toThrow(target)
        await expect(fetched).rejects.toThrow(/archive ref is missing/i)
        expect(download).not.toHaveBeenCalled()
        expect(processRunner.crossPlatformSpawn).not.toHaveBeenCalled()
      }
    )

    it('reports a 404 for an unavailable ref with the pasted tarball URL and skips git', async () => {
      const target = `${repoUrl}/tarball/missing`
      const download = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockRejectedValue(new Error('HTTP error: 404'))

      const fetched = fetchPluginSource({ kind: 'url', target }, path.join(tempRoot, 'staging'))

      await expect(fetched).rejects.toThrow(target)
      await expect(fetched).rejects.toThrow('HTTP error: 404')
      expect(download).toHaveBeenCalledExactlyOnceWith(
        `${repoUrl}/zipball/missing`,
        expect.any(String),
        expect.any(Object)
      )
      expect(processRunner.crossPlatformSpawn).not.toHaveBeenCalled()
    })

    it.each([
      { regression: 'colliding ZIP paths', file: 'Plugin.json', maxFiles: 10, reason: /paths that collide/i },
      { regression: 'ZIPs over the file-count limit', file: 'extra.txt', maxFiles: 1, reason: /file limit|file count/i }
    ])('rejects $regression with the pasted archive URL and validation reason', async ({ file, maxFiles, reason }) => {
      const target = `${repoUrl}/zipball/main`
      const download = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
        expect(url).toBe(target)
        await writeZipArchive(destination, {
          'toolkit-main/plugin.json': JSON.stringify({ name: 'toolkit-main', version: '2.0.0' }),
          [`toolkit-main/${file}`]: 'extra entry'
        })
      })

      const fetched = fetchPluginSource({ kind: 'url', target }, path.join(tempRoot, 'staging'), undefined, {
        maxFiles
      })

      await expect(fetched).rejects.toThrow(target)
      await expect(fetched).rejects.toThrow(reason)
      expect(download).toHaveBeenCalledTimes(1)
      expect(processRunner.crossPlatformSpawn).not.toHaveBeenCalled()
    })

    it('sends /issues to bounded git with the original URL instead of installing the available default branch', async () => {
      const target = `${repoUrl}/issues`
      const download = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
        expect(url).toBe(defaultArchiveUrl)
        await writeZipArchive(destination, {
          'toolkit-head/plugin.json': JSON.stringify({ name: 'toolkit-main', version: '2.0.0' })
        })
      })
      const gitSpawn = vi.mocked(processRunner.crossPlatformSpawn).mockImplementation((command, args, options) => {
        if (args[0] === 'init') return spawn(command, args, options)
        throw new Error(`Git repository unavailable: ${args[args.indexOf('--') + 1]}`)
      })

      await expect(fetchPluginSource({ kind: 'url', target }, path.join(tempRoot, 'staging'))).rejects.toThrow(
        `Git repository unavailable: ${target}`
      )
      expect(gitSpawn).toHaveBeenCalledWith(
        'git',
        expect.arrayContaining(['fetch', '--', target, 'HEAD']),
        expect.any(Object)
      )
      expect(download).not.toHaveBeenCalled()
    })
  })

  it('preserves GitHub repository root, tree, and blob URL resolution', async () => {
    const repoZipballUrl = 'https://api.github.com/repos/acme/toolkit/zipball'
    const tagZipUrl = 'https://codeload.github.com/acme/toolkit/zip/v1.0.0'

    const downloadSpy = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
      if (url === repoZipballUrl) {
        await writeZipArchive(destination, {
          'acme-toolkit-1234567/plugin.json': JSON.stringify({ name: 'repo-root', version: '1.0.0' })
        })
        return
      }
      if (url === tagZipUrl) {
        await writeZipArchive(destination, {
          'acme-toolkit-v1.0.0/plugins/demo/plugin.json': JSON.stringify({ name: 'demo-sub', version: '1.0.0' })
        })
        return
      }
      throw new Error(`Unexpected fetchRemoteFile URL: ${url}`)
    })

    const rootFetched = await fetchPluginSource(
      { kind: 'url', target: 'https://github.com/acme/toolkit' },
      path.join(tempRoot, 'staging-root')
    )
    expect(downloadSpy).toHaveBeenCalledWith(repoZipballUrl, expect.any(String), expect.any(Object))
    expect(rootFetched.commitSha).toBe('1234567')
    expect(rootFetched.fallbackName).toBe('toolkit')
    expect((await parsePluginPackage(rootFetched.packageRoot)).id).toBe('repo-root')

    const treeFetched = await fetchPluginSource(
      { kind: 'url', target: 'https://github.com/acme/toolkit/tree/v1.0.0/plugins/demo' },
      path.join(tempRoot, 'staging-tree')
    )
    expect(downloadSpy).toHaveBeenCalledWith(tagZipUrl, expect.any(String), expect.any(Object))
    expect(treeFetched.fallbackName).toBe('demo')
    expect((await parsePluginPackage(treeFetched.packageRoot)).id).toBe('demo-sub')

    const blobFetched = await fetchPluginSource(
      { kind: 'url', target: 'https://github.com/acme/toolkit/blob/v1.0.0/plugins/demo/plugin.json' },
      path.join(tempRoot, 'staging-blob')
    )
    expect(blobFetched.fallbackName).toBe('demo')
    expect((await parsePluginPackage(blobFetched.packageRoot)).id).toBe('demo-sub')
  })

  it('downloads a GitHub tree URL whose branch name contains a slash', async () => {
    vi.mocked(resolveGithubCommit).mockResolvedValueOnce({
      ref: 'release/1.0',
      namespace: 'heads',
      oid: 'a'.repeat(40),
      target: { kind: 'directory', path: 'plugins/demo' }
    })
    const branchZipUrl = 'https://codeload.github.com/acme/toolkit/zip/release%2F1.0'
    // Abort on any other URL so a wrong ref cannot reach the network through the git fallback.
    const controller = new AbortController()
    vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
      if (url !== branchZipUrl) {
        controller.abort()
        throw new Error(`Unexpected fetchRemoteFile URL: ${url}`)
      }
      await writeZipArchive(destination, {
        'acme-toolkit-1234567/plugins/demo/plugin.json': JSON.stringify({ name: 'demo-branch', version: '1.0.0' })
      })
    })

    const fetched = await fetchPluginSource(
      { kind: 'url', target: 'https://github.com/acme/toolkit/tree/release/1.0/plugins/demo' },
      path.join(tempRoot, 'staging-slash-branch'),
      controller.signal
    )
    expect(resolveGithubCommit).toHaveBeenCalledWith(
      'https://github.com/acme/toolkit.git',
      ['release', '1.0', 'plugins', 'demo'],
      null
    )
    expect(fetched.fallbackName).toBe('demo')
    expect((await parsePluginPackage(fetched.packageRoot)).id).toBe('demo-branch')
  })
})
