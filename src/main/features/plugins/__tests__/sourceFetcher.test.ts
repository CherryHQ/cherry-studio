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
const skillCollection = {
  'skills/alpha/SKILL.md': '---\nname: alpha\ndescription: First skill\n---\n# Alpha\n',
  'skills/beta/SKILL.md': '---\nname: beta\ndescription: Second skill\n---\n# Beta\n'
}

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
    vi.spyOn(processRunner, 'executeCommand').mockRejectedValue(new Error('ls-remote unavailable in tests'))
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
    const archiveParsed = await parsePluginPackage(archiveFetched.packageRoot, {
      fallbackName: archiveFetched.fallbackName
    })
    expect(archiveParsed.id).toBe('acme-tag')
    expect(archiveParsed.version).toBe('1.2.3')
  })

  it('uses the GitHub archive repository as the fallback identity across refs', async () => {
    const urls = [
      'https://github.com/acme/skills/archive/refs/heads/master.zip',
      'https://github.com/other/skills/archive/refs/heads/master.zip',
      'https://github.com/ACME/Skills.git/archive/refs/tags/v1.2.3.ZIP?download=1#skills'
    ]
    const downloadSpy = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
      await writeZipArchive(destination, { ...skillCollection, 'README.md': `Skills from ${url}` })
    })

    const ids: string[] = []
    for (const [index, url] of urls.entries()) {
      const fetched = await fetchPluginSource({ kind: 'url', target: url }, path.join(tempRoot, `archive-${index}`))
      expect(fetched.sourceUrl).toBe(url)
      const parsed = await parsePluginPackage(fetched.packageRoot, { fallbackName: fetched.fallbackName })
      ids.push(parsed.id)
    }

    expect(ids[0]).not.toBe(ids[1])
    expect(ids[2]).toBe(ids[0])
    expect(downloadSpy.mock.calls.map(([url]) => url)).toEqual(urls)
  })

  it('derives the same repository identity for percent-encoded equivalent GitHub archive paths', async () => {
    const urls = [
      'https://github.com/vercel-labs/agent-skills/archive/refs/heads/main.zip',
      'https://github.com/vercel-labs/agent%2Dskills/archive/refs/heads/main.zip',
      'https://github.com/vercel-labs/agent-skills/%61rchive/refs/heads/main.zip',
      'https://github.com/vercel%2Dlabs/agent%2Dskills%2Egit/%61rchive/refs/tags/v1.0.0.zip'
    ]
    const downloadSpy = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (url, destination) => {
      await writeZipArchive(destination, { ...skillCollection, 'README.md': `Skills from ${url}` })
    })

    const ids: string[] = []
    for (const [index, url] of urls.entries()) {
      const fetched = await fetchPluginSource(
        { kind: 'url', target: url },
        path.join(tempRoot, `archive-encoded-${index}`)
      )
      expect(fetched.sourceUrl).toBe(url)
      const parsed = await parsePluginPackage(fetched.packageRoot, { fallbackName: fetched.fallbackName })
      ids.push(parsed.id)
    }

    expect(ids[0]).not.toBe('main')
    expect(ids).toEqual([ids[0], ids[0], ids[0], ids[0]])
    expect(downloadSpy.mock.calls.map(([url]) => url)).toEqual(urls)
  })

  it('does not decode reserved escapes or double-decode percent-encoded GitHub archive paths', async () => {
    vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (_url, destination) => {
      await writeZipArchive(destination, skillCollection)
    })

    const resolveId = async (url: string, label: string): Promise<string> => {
      const fetched = await fetchPluginSource({ kind: 'url', target: url }, path.join(tempRoot, label))
      return (await parsePluginPackage(fetched.packageRoot, { fallbackName: fetched.fallbackName })).id
    }

    const baseId = await resolveId('https://github.com/vercel-labs/agent-skills/archive/refs/heads/main.zip', 'base')
    const slashInRepoId = await resolveId(
      'https://github.com/vercel-labs/agent%2Fskills/archive/refs/heads/main.zip',
      'slash-repo'
    )
    const slashInOwnerId = await resolveId(
      'https://github.com/vercel-labs%2Fagent-skills/archive/refs/heads/main.zip',
      'slash-owner'
    )
    const doubleEncodedId = await resolveId(
      'https://github.com/vercel-labs/agent%252Dskills/archive/refs/heads/main.zip',
      'double-encoded'
    )
    const attachmentDoubleEncodedId = await resolveId(
      'https://github.com/user-attachments/files/12345678/skillforge%252Dskills.zip',
      'attachment-double-encoded'
    )
    const attachmentMalformedEscapeId = await resolveId(
      'https://github.com/user-attachments/files/12345678/skillforge%ZZskills.zip',
      'attachment-malformed'
    )

    expect(slashInRepoId).not.toBe(baseId)
    expect(slashInOwnerId).toBe('main')
    expect(doubleEncodedId).not.toBe(baseId)
    expect(attachmentDoubleEncodedId).not.toBe('skillforge-skills')
    expect(attachmentMalformedEscapeId).not.toBe('skillforge-skills')
  })

  it.each([
    ['https://example.com/tools.zip', 'tools'],
    ['https://github.com/acme/toolkit/releases/download/v1.2.3/acme-toolkit.zip', 'acme-toolkit']
  ])('keeps the filename as the fallback identity for %s', async (url, expectedId) => {
    vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (_url, destination) => {
      await writeZipArchive(destination, skillCollection)
    })

    const fetched = await fetchPluginSource({ kind: 'url', target: url }, path.join(tempRoot, 'staging'))
    expect((await parsePluginPackage(fetched.packageRoot, { fallbackName: fetched.fallbackName })).id).toBe(expectedId)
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

  it.each(['v2', 'a'.repeat(40)])('keeps the selected revision %s separate from the plugin directory', async (ref) => {
    const target = `https://github.com/acme/tools/tree/${ref}/packages/core`
    vi.mocked(processRunner.executeCommand).mockResolvedValueOnce(`${'b'.repeat(40)}\trefs/heads/${ref}/packages/core`)
    const download = vi.spyOn(remoteFetch, 'fetchRemoteFile').mockImplementation(async (_, destination) => {
      await writeZipArchive(destination, {
        [`tools-${'a'.repeat(40)}/packages/core/plugin.json`]: JSON.stringify({ name: 'demo', version: '1.0.0' })
      })
    })
    const fetched = await fetchPluginSource(
      { kind: 'url', target, preserveGithubRef: ref === 'v2' },
      path.join(tempRoot, 'staging-pinned')
    )
    expect(processRunner.executeCommand).not.toHaveBeenCalled()
    expect(download.mock.calls[0][0]).toBe(`https://codeload.github.com/acme/tools/zip/${ref}`)
    expect((await parsePluginPackage(fetched.packageRoot)).id).toBe('demo')
  })

  it.each(['tree/release/1.0/plugins/demo', 'blob/release/1.0/plugins/demo/plugin.json'])(
    'downloads the longest matching GitHub ref for %s',
    async (suffix) => {
      vi.mocked(processRunner.executeCommand).mockResolvedValueOnce(
        `${'b'.repeat(40)}\trefs/tags/release\n${'a'.repeat(40)}\trefs/heads/release/1.0`
      )
      const branchZipUrl = 'https://codeload.github.com/acme/toolkit/zip/release/1.0'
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
        { kind: 'url', target: `https://github.com/acme/toolkit/${suffix}` },
        path.join(tempRoot, 'staging-slash-branch'),
        controller.signal
      )
      expect(processRunner.executeCommand).toHaveBeenCalledWith(
        expect.any(String),
        ['ls-remote', '--heads', '--tags', '--', 'https://github.com/acme/toolkit.git'],
        expect.any(Object)
      )
      expect(fetched.fallbackName).toBe('demo')
      expect((await parsePluginPackage(fetched.packageRoot)).id).toBe('demo-branch')
    }
  )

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
