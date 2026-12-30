import path from 'node:path'

import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() })
  }
}))

vi.mock('node:fs/promises', () => ({
  lstat: vi.fn(),
  open: vi.fn(),
  readdir: vi.fn(),
  realpath: vi.fn()
}))

import { lstat, open, readdir, realpath } from 'node:fs/promises'

import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'

import { PromptBuilder } from './promptContext'

const mockedLstat = vi.mocked(lstat)
const mockedOpen = vi.mocked(open)
const mockedReaddir = vi.mocked(readdir)
const mockedRealpath = vi.mocked(realpath)

// Fixtures and expectations below are written with POSIX separators for
// readability, but PromptBuilder joins paths with node:path. Normalize to the
// platform separator so mock filesystem keys and expected strings match the
// joined paths on Windows too (identity on POSIX).
const posix = (posixPath: string): string => posixPath.split('/').join(path.sep)
function setupFiles(files: Record<string, string>) {
  // Build directory listing from file paths
  const dirs = new Map<string, string[]>()
  for (const filePath of Object.keys(files)) {
    const dir = path.dirname(filePath)
    const name = path.basename(filePath)
    if (!dirs.has(dir)) dirs.set(dir, [])
    dirs.get(dir)!.push(name)

    let current = dir
    while (current !== path.dirname(current)) {
      const parent = path.dirname(current)
      if (!dirs.has(parent)) dirs.set(parent, [])
      const childName = path.basename(current)
      if (!dirs.get(parent)!.includes(childName)) dirs.get(parent)!.push(childName)
      current = parent
    }
  }

  mockedLstat.mockImplementation(async (filePath) => {
    const p = typeof filePath === 'string' ? filePath : filePath.toString()
    if (files[p] !== undefined) {
      return {
        mtimeMs: 1000,
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false
      } as any
    }
    if (dirs.has(p)) {
      return {
        mtimeMs: 1000,
        isFile: () => false,
        isDirectory: () => true,
        isSymbolicLink: () => false
      } as any
    }
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  })
  mockedOpen.mockImplementation(async (filePath) => {
    const p = typeof filePath === 'string' ? filePath : filePath.toString()
    if (files[p] !== undefined) {
      return {
        stat: async () => ({
          mtimeMs: 1000,
          isFile: () => true
        }),
        readFile: async () => files[p],
        close: async () => undefined
      } as any
    }
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  })
  mockedReaddir.mockImplementation(async (dirPath) => {
    const p = typeof dirPath === 'string' ? dirPath : dirPath.toString()
    return (dirs.get(p) ?? []) as any
  })
  mockedRealpath.mockImplementation(async (targetPath) => {
    const p = typeof targetPath === 'string' ? targetPath : targetPath.toString()
    if (files[p] !== undefined || dirs.has(p)) return p
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  })
}

describe('PromptBuilder', () => {
  let builder: PromptBuilder

  beforeEach(() => {
    MockMainCacheServiceUtils.resetMocks()
    builder = new PromptBuilder()
    vi.clearAllMocks()
  })

  it('keeps an explicit system.md separate as the custom base', async () => {
    setupFiles({
      [posix('/workspace/system.md')]: 'You are CustomBot, a specialized assistant.'
    })

    const { base, context: result } = await builder.buildPromptParts(posix('/workspace'))

    expect(base).toEqual({ kind: 'custom', content: 'You are CustomBot, a specialized assistant.' })
    expect(result).not.toContain('You are CustomBot')
  })

  it('treats an empty system.md as an explicit custom base while retaining Cherry context', async () => {
    setupFiles({ [posix('/workspace/system.md')]: '' })

    const { base } = await builder.buildPromptParts(posix('/workspace'))

    expect(base).toEqual({ kind: 'custom', content: '' })
  })

  it('fails prompt construction when an explicit system.md cannot be opened', async () => {
    setupFiles({ [posix('/workspace/system.md')]: 'Custom base' })
    mockedOpen.mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }))

    await expect(builder.buildPromptParts(posix('/workspace'))).rejects.toThrow(
      posix('Failed to read required agent prompt file: /workspace/system.md')
    )
  })

  it('fails prompt construction when an explicit system.md cannot be read', async () => {
    setupFiles({ [posix('/workspace/system.md')]: 'Custom base' })
    mockedOpen.mockResolvedValueOnce({
      stat: async () => ({ mtimeMs: 1000, isFile: () => true }),
      readFile: async () => {
        throw Object.assign(new Error('EIO'), { code: 'EIO' })
      },
      close: async () => undefined
    } as any)

    await expect(builder.buildPromptParts(posix('/workspace'))).rejects.toThrow(
      posix('Failed to read required agent prompt file: /workspace/system.md')
    )
  })

  it('includes soul.md in memories section', async () => {
    setupFiles({
      [posix('/workspace/soul.md')]: 'Warm but direct. Lead with answers.'
    })

    const { context } = await builder.buildPromptParts(posix('/workspace'))
    const result = context + '\n' + (await builder.buildMemoriesSection(posix('/workspace')))

    expect(result).toContain('Warm but direct. Lead with answers.')
  })

  it('preserves legacy SOUL.md content verbatim', async () => {
    const legacySoul = `# Role
Legacy research assistant

## Goals
Complete every research task thoroughly.

## Principles
Always cite primary sources.`
    setupFiles({ [posix('/workspace/SOUL.md')]: legacySoul })

    const context = await builder.buildMemoriesSection(posix('/workspace'))

    expect(context).toContain(legacySoul)
  })

  it('includes user.md in memories section', async () => {
    setupFiles({
      [posix('/workspace/user.md')]: 'Name: V\nTimezone: UTC+8'
    })

    const { context } = await builder.buildPromptParts(posix('/workspace'))
    const result = context + '\n' + (await builder.buildMemoriesSection(posix('/workspace')))

    expect(result).toContain('Name: V')
  })

  it('withdraws facts from a reused identity snapshot and restores them without losing personal context', async () => {
    const root = posix('/workspace')
    setupFiles({
      [posix('/workspace/SOUL.md')]: 'My persona',
      [posix('/workspace/USER.md')]: 'My profile',
      [posix('/workspace/memory/FACT.md')]: 'Saved decision'
    })
    expect(await builder.buildMemoriesSection(root)).toContain('Saved decision')
    mockBuiltinPlugins([], { 'builtin.workspace': { tools: { mcp: { memory: { enabled: false } } } } })
    try {
      const { text, resources } = await builder.buildMemoriesContext(root)
      expect(text).toContain('My persona')
      expect(text).toContain('My profile')
      expect(text).not.toContain('Saved decision')
      expect(resources.map((r) => r.name)).not.toContain('FACT.md')
      expect(await builder.buildFactsSection(root)).toBeUndefined()
      expect((await builder.buildPromptParts(root)).context).not.toContain('FACT.md')
    } finally {
      mockBuiltinPlugins([])
    }
    expect(await builder.buildMemoriesSection(root)).toContain('Saved decision')
  })

  it('includes memory/FACT.md in memories section', async () => {
    setupFiles({
      [posix('/workspace/memory/FACT.md')]: '# Active Projects\n\n- Cherry Studio'
    })

    const { context } = await builder.buildPromptParts(posix('/workspace'))
    const result = context + '\n' + (await builder.buildMemoriesSection(posix('/workspace')))

    expect(result).toContain('Cherry Studio')
  })

  it('builds the memories section without the base agent prompt', async () => {
    setupFiles({
      [posix('/workspace/SOUL.md')]: 'Be concise.',
      [posix('/workspace/USER.md')]: 'Name: V',
      [posix('/workspace/memory/FACT.md')]: 'Project: Cherry Studio'
    })

    const result = await builder.buildMemoriesSection(posix('/workspace'))

    expect(result).toContain('Be concise.')
    expect(result).toContain('Name: V')
    expect(result).toContain('Project: Cherry Studio')
  })

  it('reports only the identity file fragments included in the rendered snapshot', async () => {
    setupFiles({ [posix('/workspace/USER.md')]: 'Name: V' })
    const snapshot = await builder.buildMemoriesContext(posix('/workspace'))
    expect(snapshot.resources).toEqual([
      { id: posix('/workspace/USER.md'), name: 'USER.md', source: posix('/workspace/USER.md'), characters: 22 }
    ])
    expect(snapshot.text).toContain('<user>\nName: V\n</user>')
    expect(snapshot.text).toContain('<soul>\n\n</soul>')
  })

  it('keeps system.md as the base while building memories as Cherry context', async () => {
    setupFiles({
      [posix('/workspace/system.md')]: 'You are CustomBot.',
      [posix('/workspace/soul.md')]: 'Sharp and efficient.'
    })

    const { base, context } = await builder.buildPromptParts(posix('/workspace'))
    const result = context + '\n' + (await builder.buildMemoriesSection(posix('/workspace')))

    expect(base).toEqual({ kind: 'custom', content: 'You are CustomBot.' })
    expect(result).not.toContain('You are CustomBot.')

    expect(result).toContain('Sharp and efficient.')
  })

  it('loads workspace system.md but identity and memory from the agent data directory', async () => {
    setupFiles({
      [posix('/workspace/system.md')]: 'Workspace-local system prompt.',
      [posix('/agent-data/SOUL.md')]: 'Persistent agent identity.',
      [posix('/agent-data/memory/FACT.md')]: 'Persistent agent fact.'
    })

    const { base, context } = await builder.buildPromptParts(
      posix('/workspace'),
      undefined,
      false,
      posix('/agent-data')
    )

    const result = context + '\n' + (await builder.buildMemoriesSection(posix('/agent-data')))

    expect(base).toEqual({ kind: 'custom', content: 'Workspace-local system prompt.' })
    expect(result).not.toContain('Workspace-local system prompt.')
    expect(result).toContain('Persistent agent identity.')
    expect(result).toContain('Persistent agent fact.')
  })

  it('ignores symbolic-link persona files', async () => {
    setupFiles({ [posix('/workspace/SOUL.md')]: 'must not be read' })
    mockedLstat.mockImplementation(async (filePath) => {
      const p = typeof filePath === 'string' ? filePath : filePath.toString()
      if (p === posix('/workspace/SOUL.md')) {
        return {
          mtimeMs: 1000,
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => true
        } as any
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    })

    const { context } = await builder.buildPromptParts(posix('/workspace'))
    const result = context + '\n' + (await builder.buildMemoriesSection(posix('/workspace')))

    expect(result).not.toContain('must not be read')
  })

  it('resolves filenames case-insensitively', async () => {
    // Files exist with different casing than the canonical names
    setupFiles({
      [posix('/workspace/SOUL.md')]: 'Uppercase soul',
      [posix('/workspace/User.md')]: 'Mixed case user',
      [posix('/workspace/memory/fact.md')]: 'Lowercase facts'
    })

    const { context } = await builder.buildPromptParts(posix('/workspace'))
    const result = context + '\n' + (await builder.buildMemoriesSection(posix('/workspace')))

    expect(result).toContain('Uppercase soul')

    expect(result).toContain('Mixed case user')

    expect(result).toContain('Lowercase facts')
  })

  it('retains identity content on repeated reads', async () => {
    setupFiles({ [posix('/workspace/soul.md')]: 'Cached soul' })

    expect(await builder.buildMemoriesSection(posix('/workspace'))).toContain('Cached soul')
    expect(await builder.buildMemoriesSection(posix('/workspace'))).toContain('Cached soul')
  })

  describe('inherited user profile bootstrap', () => {
    const substantiveUser =
      'Name: Vincent\nPreferred address: Vincent\nTimezone: UTC+8\nLanguage: English\nUses agents for coding and research.'

    it('confirms an inherited profile and names the write-back source', async () => {
      setupFiles({
        [posix('/agent-data/USER.md')]: substantiveUser,
        [posix('/source-agent/USER.md')]: substantiveUser
      })

      const { context } = await builder.buildPromptParts(
        posix('/workspace'),
        { shared_user_profile_source_agent_id: 'source-agent' },
        false,
        posix('/agent-data'),
        undefined,
        undefined,
        true,
        true,
        () => true
      )

      expect(context).toContain('**Confirm the inherited user profile**')
      expect(context).toContain(posix('/source-agent/USER.md'))
      expect(context).not.toContain('**Learn about the user**')
      // Presentation discovery still runs: an inherited USER.md does not skip bootstrap.
      expect(context).toContain('complete_bootstrap')
    })

    it('confirms an own profile without naming a write-back source that is no longer eligible', async () => {
      setupFiles({
        [posix('/agent-data/USER.md')]: substantiveUser,
        [posix('/source-agent/USER.md')]: substantiveUser
      })

      const { context } = await builder.buildPromptParts(
        posix('/workspace'),
        { shared_user_profile_source_agent_id: 'source-agent' },
        false,
        posix('/agent-data'),
        undefined,
        undefined,
        true,
        true,
        () => false
      )

      // The Agent's own profile still confirms, but a source trashed or
      // channel-linked since creation is not named as a write-back target.
      expect(context).toContain('**Confirm the inherited user profile**')
      expect(context).not.toContain(posix('/source-agent/USER.md'))
      expect(context).not.toContain('apply the same user-profile corrections')
    })

    it('confirms a legacy substantive profile without a write-back source', async () => {
      setupFiles({ [posix('/agent-data/USER.md')]: substantiveUser })

      const { context } = await builder.buildPromptParts(posix('/workspace'), {}, false, posix('/agent-data'))

      expect(context).toContain('**Confirm the inherited user profile**')
      expect(context).not.toContain('apply the same user-profile corrections')
    })

    it('presents a deferred source profile in desktop bootstrap without copying it into own files', async () => {
      // Creation recorded only the source id: this Agent's own USER.md is
      // still empty, so the identity snapshot (and any channel session
      // bound later) cannot reach the copied profile — only the desktop
      // bootstrap block carries it, for confirmation.
      setupFiles({
        [posix('/agent-data/USER.md')]: '',
        [posix('/source-agent/USER.md')]: substantiveUser
      })

      const { context } = await builder.buildPromptParts(
        posix('/workspace'),
        { shared_user_profile_source_agent_id: 'source-agent' },
        false,
        posix('/agent-data'),
        undefined,
        undefined,
        true,
        true,
        () => true
      )

      expect(context).toContain('**Confirm the inherited user profile**')
      expect(context).toContain('<inherited_user_profile>')
      expect(context).toContain('Timezone: UTC+8')
      expect(context).toContain(posix('/source-agent/USER.md'))
      expect(context).not.toContain('**Learn about the user**')

      const snapshot = await builder.buildMemoriesSection(posix('/agent-data'))
      expect(snapshot).not.toContain('Vincent')
      expect(snapshot).toContain('<user>\n\n</user>')
    })

    it('keeps the full Q&A when the deferred source is no longer eligible at first bootstrap', async () => {
      // The source was eligible at creation but has since been trashed,
      // deleted, or channel-linked: its profile must not be presented.
      setupFiles({
        [posix('/agent-data/USER.md')]: '',
        [posix('/source-agent/USER.md')]: substantiveUser
      })

      const { context } = await builder.buildPromptParts(
        posix('/workspace'),
        { shared_user_profile_source_agent_id: 'source-agent' },
        false,
        posix('/agent-data'),
        undefined,
        undefined,
        true,
        true,
        () => false
      )

      expect(context).toContain('**Learn about the user**')
      expect(context).not.toContain('**Confirm the inherited user profile**')
      expect(context).not.toContain('Vincent')
      expect(context).not.toContain(posix('/source-agent/USER.md'))
    })

    it('keeps the full Q&A for a deferred source without an eligibility check', async () => {
      // Fail closed: PromptBuilder presents no deferred profile unless the
      // production caller supplies database-backed eligibility revalidation.
      setupFiles({
        [posix('/agent-data/USER.md')]: '',
        [posix('/source-agent/USER.md')]: substantiveUser
      })

      const { context } = await builder.buildPromptParts(
        posix('/workspace'),
        { shared_user_profile_source_agent_id: 'source-agent' },
        false,
        posix('/agent-data')
      )

      expect(context).toContain('**Learn about the user**')
      expect(context).not.toContain('Vincent')
      expect(context).not.toContain(posix('/source-agent/USER.md'))
    })

    it('keeps the full Q&A for channel sessions even when a deferred source exists', async () => {
      setupFiles({
        [posix('/agent-data/USER.md')]: '',
        [posix('/source-agent/USER.md')]: substantiveUser
      })

      const { context } = await builder.buildPromptParts(
        posix('/workspace'),
        { shared_user_profile_source_agent_id: 'source-agent' },
        false,
        posix('/agent-data'),
        undefined,
        undefined,
        true,
        false
      )

      expect(context).toContain('**Learn about the user**')
      expect(context).not.toContain('**Confirm the inherited user profile**')
      expect(context).not.toContain('Vincent')
      expect(context).not.toContain(posix('/source-agent/USER.md'))
    })

    it('withholds USER.md from the identity snapshot when includeUserProfile is false', async () => {
      // Channel-linked delivery for an Agent whose inherited profile is not
      // desktop-confirmed yet: even a legacy seeded file on disk must not
      // enter the snapshot that Claude hooks / Pi durable sections deliver.
      setupFiles({
        [posix('/agent-data/SOUL.md')]: 'Warm but direct. Lead with answers.',
        [posix('/agent-data/USER.md')]: substantiveUser
      })

      const snapshot = await builder.buildMemoriesSection(posix('/agent-data'), { includeUserProfile: false })

      expect(snapshot).toContain('Warm but direct')
      expect(snapshot).not.toContain('Vincent')
      expect(snapshot).toContain('<user>\n\n</user>')

      const context = await builder.buildMemoriesContext(posix('/agent-data'), { includeUserProfile: false })
      expect(context.resources.map((resource) => resource.name)).not.toContain('USER.md')
    })

    it('never confirms an inherited profile for channel-linked sessions', async () => {
      setupFiles({
        [posix('/agent-data/USER.md')]: substantiveUser,
        [posix('/source-agent/USER.md')]: substantiveUser
      })

      const { context } = await builder.buildPromptParts(
        posix('/workspace'),
        { shared_user_profile_source_agent_id: 'source-agent' },
        false,
        posix('/agent-data'),
        undefined,
        undefined,
        true,
        false
      )

      // Channel replies are delivered externally: the inherited-profile
      // confirmation (which would summarize the copied profile) and any
      // write-back source are both suppressed; the standard Q&A wording runs.
      expect(context).not.toContain('**Confirm the inherited user profile**')
      expect(context).toContain('**Learn about the user**')
      expect(context).not.toContain(posix('/source-agent/USER.md'))
      expect(context).not.toContain('apply the same user-profile corrections')
    })

    it('injects no bootstrap and withholds nothing when bootstrap is opted out', async () => {
      setupFiles({ [posix('/agent-data/USER.md')]: substantiveUser })

      const { context, bootstrap } = await builder.buildPromptParts(
        posix('/workspace'),
        { shared_user_profile_source_agent_id: 'source-agent', bootstrap_disabled: true },
        false,
        posix('/agent-data'),
        undefined,
        undefined,
        true,
        false
      )

      // The opt-out suppresses the confirmation block entirely, and the
      // Agent is settled like a completed one: channel sessions supply its
      // own USER.md normally instead of withholding it forever.
      expect(bootstrap).toBeUndefined()
      expect(context).not.toContain('## Bootstrap Mode')
      expect(context).not.toContain('deliberately not supplied')
    })

    it('keeps the full Q&A when USER.md is only a template', async () => {
      setupFiles({
        [posix('/agent-data/USER.md')]: '# User\n\n## Name\n\nTodo: fill this in.'
      })

      const { context } = await builder.buildPromptParts(
        posix('/workspace'),
        { shared_user_profile_source_agent_id: 'source-agent' },
        false,
        posix('/agent-data')
      )

      expect(context).toContain('**Learn about the user**')
      expect(context).not.toContain('**Confirm the inherited user profile**')
    })

    it('omits the write-back source when the recorded source profile is gone', async () => {
      setupFiles({ [posix('/agent-data/USER.md')]: substantiveUser })

      const { context } = await builder.buildPromptParts(
        posix('/workspace'),
        { shared_user_profile_source_agent_id: 'deleted-agent' },
        false,
        posix('/agent-data')
      )

      expect(context).toContain('**Confirm the inherited user profile**')
      expect(context).not.toContain('deleted-agent')
      expect(context).not.toContain('apply the same user-profile corrections')
    })

    it('injects no bootstrap at all when bootstrap is already complete', async () => {
      setupFiles({ [posix('/agent-data/USER.md')]: substantiveUser })

      const { bootstrap } = await builder.buildPromptParts(
        posix('/workspace'),
        { bootstrap_completed: true, shared_user_profile_source_agent_id: 'source-agent' },
        false,
        posix('/agent-data')
      )

      expect(bootstrap).toBeUndefined()
    })
  })

  describe('bootstrap mode', () => {
    it('honors explicit opt-out even after bootstrap is reset', async () => {
      setupFiles({})
      const { context } = await builder.buildPromptParts(posix('/workspace'), {
        bootstrap_disabled: true,
        bootstrap_completed: false
      })
      expect(context).not.toContain('## Bootstrap Mode')
    })

    it.each(['missing', 'empty'] as const)(
      'honors explicit opt-out with no completion flag and %s SOUL.md',
      async (soul) => {
        setupFiles(soul === 'empty' ? { [posix('/workspace/SOUL.md')]: '' } : {})
        const { context } = await builder.buildPromptParts(posix('/workspace'), {
          bootstrap_disabled: true
        })
        expect(context).not.toContain('## Bootstrap Mode')
      }
    )

    it('does not restart completed setup when the opt-out is turned off', async () => {
      setupFiles({})
      const { context } = await builder.buildPromptParts(posix('/workspace'), {
        bootstrap_disabled: false,
        bootstrap_completed: true
      })
      expect(context).not.toContain('## Bootstrap Mode')
    })

    it('honors an explicit reset over substantial SOUL.md when opt-out is off', async () => {
      setupFiles({
        [posix('/workspace/SOUL.md')]:
          'I am a warm, direct assistant who gives concise answers and adapts to the user’s communication style.'
      })
      const { context } = await builder.buildPromptParts(posix('/workspace'), {
        bootstrap_disabled: false,
        bootstrap_completed: false
      })
      expect(context).toContain('## Bootstrap Mode')
    })

    it.each([
      { soul: '', bootstrap: true },
      { soul: '# Soul\n> Template only\n## Personality', bootstrap: true },
      {
        soul: 'I am a warm, direct assistant who gives concise answers and adapts to the user’s communication style.',
        bootstrap: false
      }
    ])('preserves the SOUL fallback when opt-out is absent: $bootstrap', async ({ soul, bootstrap }) => {
      setupFiles({ [posix('/workspace/SOUL.md')]: soul })
      const { context } = await builder.buildPromptParts(posix('/workspace'))
      if (bootstrap) expect(context).toContain('## Bootstrap Mode')
      else expect(context).not.toContain('## Bootstrap Mode')
    })
  })

  describe('buildFactsSection', () => {
    it('returns undefined when no FACT.md exists', async () => {
      setupFiles({})

      const result = await builder.buildFactsSection(posix('/workspace'))

      expect(result).toBeUndefined()
    })

    it('wraps memory/FACT.md content in an Agent Knowledge block', async () => {
      setupFiles({
        [posix('/workspace/memory/FACT.md')]: '- Project: cherry-studio\n- Build tool: pnpm + electron-vite'
      })

      const result = await builder.buildFactsSection(posix('/workspace'))

      expect(result).toContain('Project: cherry-studio')
      expect(result).toContain('Build tool: pnpm + electron-vite')
    })

    it('resolves FACT.md case-insensitively', async () => {
      setupFiles({
        [posix('/workspace/memory/fact.md')]: '- lowercase filename'
      })

      const result = await builder.buildFactsSection(posix('/workspace'))

      expect(result).toBeDefined()
      expect(result).toContain('lowercase filename')
    })

    it('returns undefined when FACT.md exists but is empty', async () => {
      setupFiles({
        [posix('/workspace/memory/FACT.md')]: ''
      })

      const result = await builder.buildFactsSection(posix('/workspace'))

      expect(result).toBeUndefined()
    })

    it('does not include SOUL.md or USER.md content (those are persona files)', async () => {
      setupFiles({
        [posix('/workspace/SOUL.md')]: 'Warm but direct.',
        [posix('/workspace/user.md')]: 'Name: V',
        [posix('/workspace/memory/FACT.md')]: 'Build tool: pnpm'
      })

      const result = await builder.buildFactsSection(posix('/workspace'))

      expect(result).toBeDefined()
      expect(result).toContain('Build tool: pnpm')
      expect(result).not.toContain('Warm but direct')
      expect(result).not.toContain('Name: V')
    })
  })
})
