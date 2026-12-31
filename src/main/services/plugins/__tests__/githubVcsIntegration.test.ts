import type * as ChildProcessModule from 'node:child_process'
import type { ExecFileException, ExecFileOptions } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { pluginServerFixture } from '@test-helpers/pluginServer'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import {
  type CallContext,
  invokePluginRpc,
  isDefinedServerPlugin,
  type ServerPluginModule,
  type AnyRouter,
  type ProviderToken,
  type ServerPluginContext
} from '@cherrystudio/plugin-sdk/server'
import { linkPluginEntry, serverHostModules } from '@main/features/plugins/package/official/link'
import { instantiatePluginModule } from '@shared/utils/officialPluginModule'
import type { SurfaceWorkers } from '@shared/utils/pluginSurfaces'

import { pluginPaths } from '../pluginPaths'
import { createServerPluginApi } from '../serverPluginApi'
import { SurfacePublication } from '../SurfacePublication'

interface RecordedGhCall {
  readonly args: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

type GhMockHandler = (args: readonly string[]) => { stdout?: string; stderr?: string } | Error

const mockGhState = vi.hoisted(() => ({
  fakeGhPath: '__test_fake_gh__',
  calls: [] as RecordedGhCall[],
  handler: (() => ({ stdout: '' })) as GhMockHandler
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>()
  const { promisify } = await import('node:util')
  type ExecFileCb = (error: ExecFileException | null, stdout: string, stderr: string) => void

  const runFakeGh = (args: readonly string[], options?: ExecFileOptions) => {
    mockGhState.calls.push({
      args: [...args],
      cwd: typeof options?.cwd === 'string' ? options.cwd : undefined,
      env: options?.env
    })
    return mockGhState.handler(args)
  }

  const wrappedExecFile = (...callArgs: [string, ...unknown[]]) => {
    const [file, second, third, fourth] = callArgs
    if (file === mockGhState.fakeGhPath) {
      const argList = Array.isArray(second) ? (second as readonly string[]) : []
      const options =
        !Array.isArray(second) && typeof second === 'object' && second !== null
          ? (second as ExecFileOptions)
          : typeof third === 'object' && third !== null
            ? (third as ExecFileOptions)
            : undefined
      const callback = (typeof second === 'function' ? second : typeof third === 'function' ? third : fourth) as
        | ExecFileCb
        | undefined
      if (callback) {
        try {
          const result = runFakeGh(argList, options)
          if (result instanceof Error) {
            callback(result, '', '')
          } else {
            callback(null, result.stdout ?? '', result.stderr ?? '')
          }
        } catch (err) {
          callback(err instanceof Error ? err : new Error(String(err)), '', '')
        }
      }
      return {} as ReturnType<typeof actual.execFile>
    }

    return (actual.execFile as (...args: [string, ...unknown[]]) => ReturnType<typeof actual.execFile>)(...callArgs)
  }

  const actualPromisified = (
    actual.execFile as unknown as Record<
      symbol,
      (
        file: string,
        args?: readonly string[] | null,
        options?: ExecFileOptions | null
      ) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>
    >
  )[promisify.custom]

  if (actualPromisified) {
    Object.defineProperty(wrappedExecFile, promisify.custom, {
      value: async (file: string, args?: readonly string[] | null, options?: ExecFileOptions | null) => {
        if (file === mockGhState.fakeGhPath) {
          const result = runFakeGh(args ?? [], options ?? undefined)
          if (result instanceof Error) throw result
          return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
        }
        return actualPromisified(file, args, options)
      }
    })
  }

  return {
    ...actual,
    execFile: wrappedExecFile,
    default: {
      ...actual,
      execFile: wrappedExecFile
    }
  }
})

function getArgValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}

function getGraphqlField(args: readonly string[], key: string): string | undefined {
  const prefix = `${key}=`
  for (let i = 0; i < args.length; i += 1) {
    if ((args[i] === '-f' || args[i] === '-F') && args[i + 1]?.startsWith(prefix)) {
      return args[i + 1].slice(prefix.length)
    }
  }
  return undefined
}

function resolveGitExecutable(): string {
  const lookupCmd = process.platform === 'win32' ? 'where' : 'which'
  const resolved = execFileSync(lookupCmd, ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0]?.trim()
  if (resolved) return resolved
  return process.platform === 'win32' ? 'git.exe' : '/usr/bin/git'
}

describe('Official GitHub + official Git real-Git integration', () => {
  let githubServerPlugin: ServerPluginModule
  let githubWorkers: SurfaceWorkers | undefined
  let gitServerPlugin: ServerPluginModule

  async function loadPackage(directory: string, id: string) {
    const output = await mkdtemp(path.join(os.tmpdir(), 'github-integration-'))
    try {
      execFileSync(process.execPath, ['--run', 'build'], {
        cwd: directory,
        env: { ...process.env, CHERRY_PLUGIN_OUT_DIR: output, NODE_ENV: 'production' }
      })
      const manifest = JSON.parse(await readFile(path.join(output, 'plugin.json'), 'utf8')) as {
        extensions: {
          'com.cherryai.studio': {
            workers?: { protocol: 2; views: Array<{ id: string; entry: string }> }
          }
        }
      }
      const source = await readFile(path.join(output, 'com.cherryai.studio/server/index.mjs'), 'utf8')
      const entry = instantiatePluginModule(
        linkPluginEntry(source),
        new Map(Object.entries(serverHostModules))
      ) as ServerPluginModule
      if (!isDefinedServerPlugin(entry) || entry.id !== id) throw new Error('Wrong server identity')
      const manifestWorkers = manifest.extensions['com.cherryai.studio'].workers
      const workers: SurfaceWorkers | undefined = manifestWorkers
        ? {
            protocol: 2,
            digest: '0'.repeat(128),
            views: await Promise.all(
              manifestWorkers.views.map(async (view) => ({
                id: view.id,
                source: await readFile(path.join(output, view.entry), 'utf8')
              }))
            )
          }
        : undefined
      return { entry, workers }
    } finally {
      await rm(output, { recursive: true, force: true })
    }
  }

  beforeAll(async () => {
    const github = await loadPackage('plugins/github', 'cherry.github')
    githubServerPlugin = github.entry
    githubWorkers = github.workers
    gitServerPlugin = (await loadPackage('plugins/vcs', 'cherry.git')).entry
  }, 60000)

  const tempRoots: string[] = []

  beforeEach(() => {
    mockGhState.calls.length = 0
    mockGhState.handler = () => ({ stdout: '' })
  })

  afterEach(async () => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()
      if (dir) await rm(dir, { recursive: true, force: true })
    }
  })

  async function makeGitEnv(baseTmp: string): Promise<NodeJS.ProcessEnv> {
    const emptyConfig = path.join(baseTmp, 'empty-gitconfig')
    await writeFile(emptyConfig, '')
    return {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  }

  function sh(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  }

  function shAllowFail(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
    try {
      return sh(cwd, env, ...args)
    } catch {
      return ''
    }
  }

  async function setupPlugins(env: NodeJS.ProcessEnv) {
    const gitExecutable = resolveGitExecutable()
    const envStrings = Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    )
    const providers = new Map<string, unknown[]>()
    const routers = new Map<string, AnyRouter>()
    let surfaces!: SurfacePublication
    const noopDispose = { dispose: () => {}, [Symbol.dispose]: () => {} }

    const makeCtx = (pluginId: string): ServerPluginContext => {
      return {
        pluginId,
        api: createServerPluginApi({ pluginId, generation: 1, lifetime: new AbortController().signal }),
        version: '0.0.1',
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        ...pluginServerFixture(),
        model: { generateText: vi.fn(), generateImage: vi.fn() },
        storage: {
          kv: {
            get: async () => undefined,
            set: async () => ({ revision: 1 }),
            delete: async () => {},
            list: async () => []
          },
          entity: {
            get: async () => undefined,
            set: async () => ({ revision: 1 }),
            delete: async () => {},
            listByEntity: async () => [],
            listByEntities: async () => ({})
          },
          batch: async () => {}
        },
        secrets: {
          get: async () => undefined,
          set: async () => {},
          delete: async () => {},
          has: async () => false,
          listKeys: async () => []
        },
        paths: pluginPaths(pluginId),
        system: {
          shellEnv: async () => envStrings,
          findExecutable: async (name) => {
            if (name === 'git') return gitExecutable
            if (name === 'gh') return mockGhState.fakeGhPath
            return null
          }
        },
        events: { emit: () => {} },
        hooks: { tap: () => noopDispose },
        registerSurfaces(provider) {
          if (pluginId === 'cherry.github') surfaces = new SurfacePublication(provider, '<html></html>', githubWorkers)
        },
        registerMcpServer: () => noopDispose,
        registerRpcRouter: (router) => {
          routers.set(pluginId, router)
          return noopDispose
        },
        registerProvider: <TProvider>(token: ProviderToken<TProvider>, instance: TProvider) => {
          const list = providers.get(token.id) ?? []
          list.push(instance)
          providers.set(token.id, list)
          return noopDispose
        },
        getProviders: <TProvider>(token: ProviderToken<TProvider>) =>
          (providers.get(token.id) ?? []) as readonly TProvider[],
        onDispose: () => noopDispose
      }
    }

    for (const mod of [githubServerPlugin, gitServerPlugin]) {
      await mod.setup?.(makeCtx(mod.id))
    }

    return {
      surfaces,
      callRpc(pluginId: string, methodPath: readonly string[], input: unknown) {
        const context: CallContext = {
          pluginId,
          generation: 1,
          signal: new AbortController().signal
        }
        const router = routers.get(pluginId)
        if (!router) throw new Error(`Missing RPC router for ${pluginId}`)
        return invokePluginRpc(router, methodPath, input, context)
      }
    }
  }

  it('keeps Git and session-link events scoped without waking a second time for remote writes', async () => {
    const { surfaces } = await setupPlugins(process.env)
    const scope = { sessionId: 's', workspacePath: '/repo', environmentId: null, workspaceId: 'work', locale: 'en-us' }
    const target = { host: 'github.com', owner: 'Trial', repo: 'Widgets', number: 42 }
    const attach = (route: string, item = target) => {
      const notify = vi.fn()
      surfaces.trackPage(new AbortController().signal, notify, {
        route,
        locale: 'en-us',
        target:
          route === 'detail' ? item : route === 'create' ? { host: item.host, owner: item.owner, repo: item.repo } : {},
        scope: ['detail', 'create'].includes(route) ? scope : undefined
      })
      return notify
    }
    const review = attach('detail')
    const other = attach('detail', { ...target, number: 43 })
    const enterprise = attach('detail', { ...target, host: 'enterprise.example' })
    const inbox = attach('inbox')
    const issues = attach('issues')
    const create = attach('create')
    const updated = (event: string) =>
      surfaces.onEvent(
        {
          pluginId: 'cherry.github',
          visibility: 'private',
          source: 'mutation',
          event,
          payload: { ...target, owner: 'trial', repo: 'widgets', workspacePath: '/clone' }
        },
        true,
        vi.fn()
      )
    updated('github.pr.updated')
    updated('github.issue.updated')
    for (const notify of [review, other, enterprise, inbox, issues, create]) expect(notify).not.toHaveBeenCalled()
    const branch = { sessionId: 's', workspacePath: '/repo' }
    surfaces.onEvent(
      {
        pluginId: 'cherry.git',
        visibility: 'public',
        event: 'vcs.targetBranch.changed',
        payload: branch,
        scope: branch
      },
      false,
      vi.fn()
    )
    expect(create).toHaveBeenCalledOnce()
    expect(inbox).not.toHaveBeenCalled()
    updated('github.pr.sessions.changed')
    expect(inbox).toHaveBeenCalledOnce()
    for (const notify of [review, other, enterprise, issues]) expect(notify).not.toHaveBeenCalled()
    expect(create).toHaveBeenCalledOnce()
    surfaces.dispose()
  })

  it('keeps standalone commit_push targeting GitLab origin while blocking ambiguous GitHub mirror PR actions pre-mutation', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'gh-vcs-gitlab-origin-'))
    tempRoots.push(tmp)
    const env = await makeGitEnv(tmp)

    const gitlabBare = path.join(tmp, 'gitlab-origin.git')
    const githubBare = path.join(tmp, 'github-mirror.git')
    const work = path.join(tmp, 'work')
    await Promise.all([mkdir(gitlabBare), mkdir(githubBare), mkdir(work)])
    sh(gitlabBare, env, 'init', '--bare', '-b', 'main')
    sh(githubBare, env, 'init', '--bare', '-b', 'main')

    sh(work, env, 'init', '-b', 'main')
    await writeFile(path.join(work, 'README.md'), 'init\n')
    sh(work, env, 'add', 'README.md')
    sh(work, env, 'commit', '-m', 'chore: init')
    sh(work, env, 'remote', 'add', 'origin', 'https://gitlab.example.com/private/repo.git')
    sh(work, env, 'remote', 'set-url', '--push', 'origin', gitlabBare)
    sh(work, env, 'remote', 'add', 'mirror', 'https://github.com/CherryHQ/mirror-repo.git')
    sh(work, env, 'remote', 'set-url', '--push', 'mirror', githubBare)
    sh(work, env, 'push', 'origin', 'main')

    sh(work, env, 'checkout', '-b', 'feat/gitlab-work')
    await writeFile(path.join(work, 'feature.txt'), 'private change\n')

    const { callRpc } = await setupPlugins(env)

    const pushOutcome = await callRpc('cherry.github', ['action', 'runStacked'], {
      workspacePath: work,
      action: 'commit_push',
      commitMessage: 'feat: private push'
    })
    expect(pushOutcome).toEqual({
      ok: true,
      data: expect.objectContaining({
        ok: true,
        branch: 'feat/gitlab-work',
        committed: true,
        pushed: true
      })
    })
    expect(sh(gitlabBare, env, 'rev-parse', '--verify', 'refs/heads/feat/gitlab-work')).toMatch(/^[0-9a-f]{40}$/)
    expect(shAllowFail(githubBare, env, 'rev-parse', '--verify', 'refs/heads/feat/gitlab-work')).toBe('')
    expect(mockGhState.calls).toHaveLength(0)

    sh(work, env, 'checkout', '-b', 'feat/ambiguous-pr')
    await writeFile(path.join(work, 'pr-only.txt'), 'must not commit\n')
    const prOutcome = await callRpc('cherry.github', ['action', 'runStacked'], {
      workspacePath: work,
      action: 'commit_push_pr',
      commitMessage: 'feat: should reject pre-mutation',
      prTitle: 'Should reject'
    })
    expect(prOutcome).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'GIT_AMBIGUOUS_REMOTE' })
    })

    expect(sh(work, env, 'status', '--porcelain').split('\n').filter(Boolean)).toHaveLength(1)
    expect(shAllowFail(gitlabBare, env, 'rev-parse', '--verify', 'refs/heads/feat/ambiguous-pr')).toBe('')
    expect(shAllowFail(githubBare, env, 'rev-parse', '--verify', 'refs/heads/feat/ambiguous-pr')).toBe('')
  })

  it('rejects standalone commit_push on multiple non-origin remotes without pushDefault before committing', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'gh-vcs-multi-remote-'))
    tempRoots.push(tmp)
    const env = await makeGitEnv(tmp)

    const gitlabBare = path.join(tmp, 'gitlab.git')
    const githubBare = path.join(tmp, 'github.git')
    const work = path.join(tmp, 'work')
    await Promise.all([mkdir(gitlabBare), mkdir(githubBare), mkdir(work)])
    sh(gitlabBare, env, 'init', '--bare', '-b', 'main')
    sh(githubBare, env, 'init', '--bare', '-b', 'main')

    sh(work, env, 'init', '-b', 'main')
    await writeFile(path.join(work, 'base.txt'), 'init\n')
    sh(work, env, 'add', 'base.txt')
    sh(work, env, 'commit', '-m', 'chore: init')
    sh(work, env, 'remote', 'add', 'gitlab', 'https://gitlab.example.com/team/app.git')
    sh(work, env, 'remote', 'set-url', '--push', 'gitlab', gitlabBare)
    sh(work, env, 'remote', 'add', 'github', 'https://github.com/CherryHQ/app.git')
    sh(work, env, 'remote', 'set-url', '--push', 'github', githubBare)
    sh(work, env, 'checkout', '-b', 'feat/no-default')
    await writeFile(path.join(work, 'dirty.txt'), 'uncommitted\n')

    const { callRpc } = await setupPlugins(env)

    const outcome = await callRpc('cherry.github', ['action', 'runStacked'], {
      workspacePath: work,
      action: 'commit_push',
      commitMessage: 'feat: should reject before commit'
    })
    expect(outcome).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'GIT_AMBIGUOUS_REMOTE' })
    })

    expect(sh(work, env, 'status', '--porcelain').split('\n').filter(Boolean)).toHaveLength(1)
    expect(shAllowFail(githubBare, env, 'rev-parse', '--verify', 'refs/heads/feat/no-default')).toBe('')
  })

  it('pushes to fork bare remote in triangular workflows without overwriting origin upstream and opens PR with forkOwner:branch', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'gh-vcs-triangular-'))
    tempRoots.push(tmp)
    const env = await makeGitEnv(tmp)

    const upstreamBare = path.join(tmp, 'upstream.git')
    const forkBare = path.join(tmp, 'fork.git')
    const work = path.join(tmp, 'work')
    await Promise.all([mkdir(upstreamBare), mkdir(forkBare), mkdir(work)])
    sh(upstreamBare, env, 'init', '--bare', '-b', 'main')
    sh(forkBare, env, 'init', '--bare', '-b', 'main')

    sh(work, env, 'init', '-b', 'main')
    await writeFile(path.join(work, 'app.ts'), 'export const v = 1\n')
    sh(work, env, 'add', 'app.ts')
    sh(work, env, 'commit', '-m', 'chore: init')
    sh(work, env, 'remote', 'add', 'origin', 'https://github.com/CherryHQ/cherry-studio.git')
    sh(work, env, 'remote', 'set-url', '--push', 'origin', upstreamBare)
    sh(work, env, 'remote', 'add', 'fork', 'https://github.com/contributor/cherry-studio.git')
    sh(work, env, 'remote', 'set-url', '--push', 'fork', forkBare)
    sh(work, env, 'push', 'origin', 'main')

    const baseSha = sh(work, env, 'rev-parse', 'HEAD')
    sh(work, env, 'update-ref', 'refs/remotes/origin/main', baseSha)
    sh(work, env, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
    sh(work, env, 'checkout', '-b', 'topic', '--track', 'origin/main')
    sh(work, env, 'config', 'branch.topic.pushRemote', 'fork')
    await writeFile(path.join(work, 'app.ts'), 'export const v = 2\n')

    mockGhState.handler = (args) => {
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }
          })
        }
      }
      if (args[0] === 'pr' && args[1] === 'create') {
        return { stdout: 'https://github.com/CherryHQ/cherry-studio/pull/888\n' }
      }
      return { stdout: '' }
    }

    const { callRpc } = await setupPlugins(env)

    const prOutcome = await callRpc('cherry.github', ['action', 'runStacked'], {
      workspacePath: work,
      action: 'commit_push_pr',
      commitMessage: 'feat: triangular fork PR',
      prTitle: 'Triangular fork PR'
    })
    expect(prOutcome).toEqual({
      ok: true,
      data: expect.objectContaining({
        ok: true,
        branch: 'topic',
        committed: true,
        pushed: true,
        prUrl: 'https://github.com/CherryHQ/cherry-studio/pull/888',
        prNumber: 888
      })
    })
    expect(sh(forkBare, env, 'rev-parse', '--verify', 'refs/heads/topic')).toMatch(/^[0-9a-f]{40}$/)
    expect(shAllowFail(upstreamBare, env, 'rev-parse', '--verify', 'refs/heads/topic')).toBe('')

    expect(sh(work, env, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/main')
    expect(sh(work, env, 'config', '--get', 'branch.topic.pushRemote')).toBe('fork')
    expect(sh(work, env, 'config', '--get', 'branch.topic.remote')).toBe('origin')

    const headQuery = mockGhState.calls.find((call) => call.args[0] === 'api' && call.args.includes('graphql'))
    expect(headQuery).toBeDefined()
    expect(getGraphqlField(headQuery!.args, 'headRefName')).toBe('topic')
    const createCall = mockGhState.calls.find((call) => call.args[0] === 'pr' && call.args[1] === 'create')
    expect(createCall).toBeDefined()
    expect(getArgValue(createCall!.args, '-R')).toBe('github.com/CherryHQ/cherry-studio')
    expect(getArgValue(createCall!.args, '--head')).toBe('contributor:topic')
  })

  it('clones into the managed repos root via cherry.git and surfaces local clone status in cherry.github repos.list', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'gh-vcs-clone-'))
    tempRoots.push(tmp)

    const baseEnv = await makeGitEnv(tmp)
    const bare = path.join(tmp, 'remote-demo.git')
    const seed = path.join(tmp, 'seed-demo')
    await mkdir(bare, { recursive: true })
    await mkdir(seed, { recursive: true })

    sh(bare, baseEnv, 'init', '--bare', '-b', 'main')
    sh(seed, baseEnv, 'init', '-b', 'main')
    await writeFile(path.join(seed, 'README.md'), '# demo\n')
    sh(seed, baseEnv, 'add', 'README.md')
    sh(seed, baseEnv, 'commit', '-m', 'init demo')
    sh(seed, baseEnv, 'remote', 'add', 'origin', bare)
    sh(seed, baseEnv, 'push', 'origin', 'main')

    const cloneEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/acme/demo.git'
    }

    const getPathSpy = vi
      .spyOn(application, 'getPath')
      .mockImplementation((key) =>
        path.join(
          tmp,
          key === 'feature.plugins.user_assets.repos'
            ? 'repos'
            : key === 'feature.plugins.user_assets.worktrees'
              ? 'worktrees'
              : key
        )
      )

    try {
      const { callRpc } = await setupPlugins(cloneEnv)

      const rootRes = (await callRpc('cherry.git', ['repo', 'preview'], {
        url: 'https://github.com/acme/demo.git'
      })) as {
        ok: boolean
        data: { root: string }
      }
      expect(rootRes.ok).toBe(true)
      const { root: reposRoot } = rootRes.data

      const cloneRes = await callRpc('cherry.git', ['repo', 'clone'], {
        url: 'https://github.com/acme/demo.git'
      })
      const expectedClonePath = path.join(reposRoot, 'acme', 'demo')
      expect(cloneRes).toEqual({
        ok: true,
        data: {
          path: expectedClonePath,
          reused: false,
          defaultName: 'demo'
        }
      })
      expect(sh(expectedClonePath, cloneEnv, 'rev-parse', '--is-inside-work-tree')).toBe('true')

      mockGhState.handler = (args) => {
        if (args[0] === '--version') return { stdout: 'gh version 2.80.0' }
        if (args[0] === 'auth' && args[1] === 'status')
          return {
            stdout: 'github.com\n  ✓ Logged in to github.com account octocat (keyring)\n  - Active account: true'
          }
        if (args[0] === 'api' && args.includes('graphql')) {
          return {
            stdout: JSON.stringify({
              data: {
                viewer: {
                  login: 'octocat',
                  repositories: {
                    nodes: [
                      {
                        name: 'demo',
                        nameWithOwner: 'acme/demo',
                        description: 'Demo repository',
                        isPrivate: false,
                        isArchived: false,
                        pushedAt: '2026-12-10T00:00:00Z',
                        url: 'https://github.com/acme/demo',
                        owner: { login: 'acme' },
                        defaultBranchRef: { name: 'main' }
                      },
                      {
                        name: 'other',
                        nameWithOwner: 'acme/other',
                        description: 'Remote only',
                        isPrivate: true,
                        isArchived: false,
                        pushedAt: '2026-12-09T00:00:00Z',
                        url: 'https://github.com/acme/other',
                        owner: { login: 'acme' },
                        defaultBranchRef: { name: 'main' }
                      }
                    ]
                  }
                }
              }
            })
          }
        }
        return { stdout: '' }
      }

      const listRes = await callRpc('cherry.github', ['repos', 'list'], { limit: 10, force: true })
      expect(listRes).toEqual({
        ok: true,
        data: {
          viewerLogin: 'octocat',
          host: 'github.com',
          reposRoot,
          items: [
            expect.objectContaining({
              owner: 'acme',
              repo: 'demo',
              nameWithOwner: 'acme/demo',
              localPath: expectedClonePath,
              isCloned: true
            }),
            expect.objectContaining({
              owner: 'acme',
              repo: 'other',
              nameWithOwner: 'acme/other',
              localPath: path.join(reposRoot, 'acme', 'other'),
              isCloned: false
            })
          ]
        }
      })

      const vcsReusedClone = await callRpc('cherry.git', ['repo', 'clone'], {
        url: 'https://github.com/acme/demo.git'
      })
      expect(vcsReusedClone).toEqual({
        ok: true,
        data: {
          path: expectedClonePath,
          reused: true,
          defaultName: 'demo'
        }
      })

      const cleanPlugins = await setupPlugins(baseEnv)
      const ghCallsBeforeClone = mockGhState.calls.length
      const reusedClone = await cleanPlugins.callRpc('cherry.github', ['repos', 'clone'], {
        owner: 'acme',
        repo: 'demo'
      })
      expect(reusedClone).toEqual({
        ok: true,
        data: {
          path: expectedClonePath,
          reused: true
        }
      })
      expect(mockGhState.calls).toHaveLength(ghCallsBeforeClone)
    } finally {
      getPathSpy.mockRestore()
    }
  })
})
