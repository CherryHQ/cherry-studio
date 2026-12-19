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
import * as shellEnv from '@main/utils/shellEnv'

import { computeDirectoryDigest } from '../package/containment'
import { parsePluginPackage } from '../package/parser'
import { fetchPluginSource, fetchViaGitClone } from '../package/sourceFetcher'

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

function spyOnGitSpawn() {
  return vi.spyOn(processRunner, 'crossPlatformSpawn').mockImplementation(() => {
    throw new Error('Git spawn sentinel')
  })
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
    const gitSpawn = spyOnGitSpawn()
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
    expect(gitSpawn).not.toHaveBeenCalled()
  })

  const githubArchive = 'https://github.com/anthropics/skills/archive/refs/heads/'
  const directFixture = JSON.stringify({ name: 'archive-plugin', version: '1.0.0' })

  it.each(['main%2Ezip', 'main.zip/', 'main%2ez%69p/?x=1#frag', 'main.zip?x=1', 'main.zip#frag'])(
    'downloads GitHub archive spelling %s directly with the canonical fallback name',
    async (filename) => {
      const gitSpawn = spyOnGitSpawn()
      const downloadSpy = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (_url, destination) => {
        await writeZipArchive(destination, { 'skills-main/plugin.json': directFixture })
      })

      const fetchArchive = async (url: string, stage: string) => {
        downloadSpy.mockClear()
        const fetched = await fetchPluginSource({ kind: 'url', target: `  ${url}  ` }, path.join(tempRoot, stage))
        expect(downloadSpy).toHaveBeenCalledExactlyOnceWith(url, expect.any(String), expect.any(Object))
        expect(fetched.sourceUrl).toBe(url)
        expect(fs.readFileSync(path.join(fetched.packageRoot, 'plugin.json'), 'utf8')).toBe(directFixture)
        expect(gitSpawn).not.toHaveBeenCalled()
        return fetched
      }

      const canonical = await fetchArchive(githubArchive + 'main.zip', 'canonical')
      const variant = await fetchArchive(githubArchive + filename, 'variant')
      expect(variant.fallbackName).toBe(canonical.fallbackName)
    }
  )

  it('downloads a non-GitHub ZIP with a query directly', async () => {
    const gitSpawn = spyOnGitSpawn()
    const url = 'https://example.com/downloads/toolkit.zip?x=1'
    const downloadSpy = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (_url, destination) => {
      await writeZipArchive(destination, { 'plugin.json': directFixture })
    })

    const fetched = await fetchPluginSource({ kind: 'url', target: `  ${url}  ` }, tempRoot)
    expect(downloadSpy).toHaveBeenCalledExactlyOnceWith(url, expect.any(String), expect.any(Object))
    expect(fetched.sourceUrl).toBe(url)
    expect(fetched.fallbackName).toBe('toolkit')
    expect(fs.readFileSync(path.join(fetched.packageRoot, 'plugin.json'), 'utf8')).toBe(directFixture)
    expect(gitSpawn).not.toHaveBeenCalled()
  })

  it.each([
    githubArchive + 'main.zip/child',
    githubArchive + 'main.zip.bak',
    githubArchive + 'main%252Ezip',
    githubArchive + 'main.z%zz',
    'https://github.com/x/y/download?file=main.zip',
    'https://example.com/downloads/toolkit.zip/'
  ])('uses Git without downloading a ZIP for %s', async (url) => {
    const gitSpawn = spyOnGitSpawn()
    const downloadSpy = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (_url, destination) => {
      await writeZipArchive(destination, { 'plugin.json': directFixture })
    })

    await expect.soft(fetchPluginSource({ kind: 'url', target: url }, tempRoot)).rejects.toThrow('Git spawn sentinel')
    expect.soft(downloadSpy).not.toHaveBeenCalled()
    expect(gitSpawn).toHaveBeenCalledOnce()
  })

  const toolkitRepo = 'https://github.com/acme/toolkit'
  const repoZipballUrl = 'https://api.github.com/repos/acme/toolkit/zipball'
  const tagZipUrl = 'https://codeload.github.com/acme/toolkit/zip/v1.0.0'

  it.each([
    [toolkitRepo, repoZipballUrl, 'toolkit', 'repo-root', '1234567'],
    [toolkitRepo + '/tree/v1.0.0', tagZipUrl, 'toolkit', 'repo-root', null],
    [toolkitRepo + '/tree/v1.0.0/plugins/demo', tagZipUrl, 'demo', 'demo-sub', null],
    [toolkitRepo + '/blob/v1.0.0/plugins/demo/plugin.json', tagZipUrl, 'demo', 'demo-sub', null],
    [toolkitRepo + '/blob/v1.0.0/plugins/demo/asset.zip', tagZipUrl, 'demo', 'demo-sub', null],
    ['acme/toolkit', repoZipballUrl, 'toolkit', 'repo-root', '1234567'],
    ['acme/toolkit/plugins/demo', repoZipballUrl, 'demo', 'demo-sub', '1234567']
  ])('resolves %s through its GitHub repository archive', async (target, archiveUrl, fallbackName, id, commitSha) => {
    const gitSpawn = spyOnGitSpawn()
    const downloadSpy = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
      const root = url === repoZipballUrl ? 'acme-toolkit-1234567' : 'acme-toolkit-v1.0.0'
      await writeZipArchive(destination, {
        [root + '/plugin.json']: JSON.stringify({ name: 'repo-root', version: '1.0.0' }),
        [root + '/plugins/demo/plugin.json']: JSON.stringify({ name: 'demo-sub', version: '1.0.0' })
      })
    })

    const fetched = await fetchPluginSource({ kind: 'url', target }, tempRoot)
    expect(downloadSpy).toHaveBeenCalledExactlyOnceWith(archiveUrl, expect.any(String), expect.any(Object))
    expect(fetched.commitSha).toBe(commitSha)
    expect(fetched.fallbackName).toBe(fallbackName)
    expect((await parsePluginPackage(fetched.packageRoot)).id).toBe(id)
    expect(gitSpawn).not.toHaveBeenCalled()
  })

  it('rejects invalid git refs and enforces exact 40-char SHA match in fetchViaGitClone and GitHub zip URLs', async () => {
    const originDir = path.join(tempRoot, 'git-sha-origin')
    fs.mkdirSync(originDir, { recursive: true })
    await git(originDir, ['init'])
    writeFile(originDir, 'plugin.json', JSON.stringify({ id: 'sha-test', name: 'sha-test', version: '1.0.0' }))
    await git(originDir, ['add', '.'])
    await git(originDir, ['commit', '-m', 'first commit'])
    const firstSha = (await git(originDir, ['rev-parse', 'HEAD'])).trim()

    const originUrl = pathToFileURL(originDir).href

    await expect(fetchViaGitClone(originUrl, '--upload-pack=evil', path.join(tempRoot, 'bad-ref-1'))).rejects.toThrow(
      /Invalid git ref/i
    )
    await expect(fetchViaGitClone(originUrl, 'main..dev', path.join(tempRoot, 'bad-ref-2'))).rejects.toThrow(
      /Invalid git ref/i
    )
    await expect(fetchViaGitClone(originUrl, 'f'.repeat(40), path.join(tempRoot, 'missing-sha'))).rejects.toThrow()

    const validClone = path.join(tempRoot, 'pinned-clone')
    const resolvedSha = await fetchViaGitClone(originUrl, firstSha, validClone)
    expect(resolvedSha).toBe(firstSha)
    expect(JSON.parse(fs.readFileSync(path.join(validClone, 'plugin.json'), 'utf8')).version).toBe('1.0.0')

    const validArchiveDir = path.join(tempRoot, 'valid-archive-sha')
    const archiveSpy = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
      if (url === `https://codeload.github.com/acme/toolkit/zip/${firstSha}`) {
        await writeZipArchive(destination, {
          [`acme-toolkit-${firstSha}/plugin.json`]: JSON.stringify({
            id: 'sha-test',
            name: 'sha-test',
            version: '1.0.0'
          })
        })
        return
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    const validFromArchive = await fetchPluginSource(
      { kind: 'url', target: `https://github.com/acme/toolkit/tree/${firstSha}` },
      validArchiveDir
    )
    expect(validFromArchive.commitSha).toBe(firstSha)
    archiveSpy.mockRestore()

    const spoofedSha = 'a'.repeat(40)
    await git(originDir, ['tag', spoofedSha, firstSha])
    vi.spyOn(shellEnv, 'getShellEnv').mockImplementation(async () => {
      const restEnv = { ...process.env }
      delete restEnv.GIT_CONFIG_PARAMETERS
      delete restEnv.GIT_CONFIG_COUNT
      return {
        ...restEnv,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${originUrl}.insteadOf`,
        GIT_CONFIG_VALUE_0: 'https://github.com/acme/toolkit.git'
      }
    })

    const downloadSpy = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
      if (url === `https://codeload.github.com/acme/toolkit/zip/${firstSha}`) {
        // Archive carries a mismatched root SHA & poisoned content so fallback to local git clone must run.
        await writeZipArchive(destination, {
          [`acme-toolkit-${'b'.repeat(40)}/plugin.json`]: JSON.stringify({
            id: 'sha-test',
            name: 'spoofed',
            version: '9.9.9'
          })
        })
        return
      }
      if (url === `https://codeload.github.com/acme/toolkit/zip/${spoofedSha}`) {
        await writeZipArchive(destination, {
          [`acme-toolkit-${'b'.repeat(40)}/plugin.json`]: JSON.stringify({ name: 'spoofed', version: '9.9.9' })
        })
        return
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    // Mismatched archive for valid commit SHA falls back to local git clone and returns authentic repo content.
    const shaFetched = await fetchPluginSource(
      { kind: 'url', target: `https://github.com/acme/toolkit/tree/${firstSha}` },
      path.join(tempRoot, 'staging-pinned-zip')
    )
    expect(downloadSpy).toHaveBeenCalledWith(
      `https://codeload.github.com/acme/toolkit/zip/${firstSha}`,
      expect.any(String),
      expect.any(Object)
    )
    expect(shaFetched.commitSha).toBe(firstSha)
    expect((await parsePluginPackage(shaFetched.packageRoot)).version).toBe('1.0.0')

    // Mismatched archive for unauthentic 40-char SHA falls back to local git fixture and fails SHA verification offline.
    await expect(
      fetchPluginSource(
        { kind: 'url', target: `https://github.com/acme/toolkit/tree/${spoofedSha}` },
        path.join(tempRoot, 'staging-spoofed-zip')
      )
    ).rejects.toThrow(new RegExp(`not our ref ${spoofedSha}|does not match pinned SHA "${spoofedSha}"`, 'i'))
  })
})
