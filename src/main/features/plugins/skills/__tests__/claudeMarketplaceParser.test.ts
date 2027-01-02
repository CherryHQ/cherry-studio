import { describe, expect, it } from 'vitest'

import {
  deriveGithubBaseRepoFromUrl,
  isClaudeMarketplaceJson,
  parseClaudeMarketplaceJson
} from '../claudeMarketplaceParser'

describe('claudeMarketplaceParser', () => {
  it('distinguishes Claude Code marketplace manifests from JSON Feed 1.0/1.1', () => {
    expect(isClaudeMarketplaceJson({ name: 'Official', plugins: [] })).toBe(true)
    expect(
      isClaudeMarketplaceJson({
        version: 'https://jsonfeed.org/version/1.1',
        title: 'Feed',
        name: 'Feed',
        plugins: [],
        items: []
      })
    ).toBe(false)
    expect(isClaudeMarketplaceJson({ name: '', plugins: [] })).toBe(false)
    expect(isClaudeMarketplaceJson({ name: 'Missing plugins' })).toBe(false)
  })

  it('derives base repo context from raw GitHub and GitHub blob URLs', () => {
    expect(
      deriveGithubBaseRepoFromUrl(
        'https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/.claude-plugin/marketplace.json'
      )
    ).toEqual({
      owner: 'anthropics',
      repo: 'claude-plugins-official',
      ref: 'main'
    })

    expect(
      deriveGithubBaseRepoFromUrl(
        'https://github.com/anthropics/claude-plugins-official/blob/release-1/.claude-plugin/marketplace.json'
      )
    ).toEqual({
      owner: 'anthropics',
      repo: 'claude-plugins-official',
      ref: 'release-1'
    })

    expect(
      deriveGithubBaseRepoFromUrl(
        'https://raw.githubusercontent.com/org/mono/refs/heads/main/catalogs/team/.claude-plugin/marketplace.json'
      )
    ).toEqual({
      owner: 'org',
      repo: 'mono',
      ref: 'main',
      namespace: 'heads',
      subpath: 'catalogs/team'
    })

    expect(deriveGithubBaseRepoFromUrl('https://github.com/org/mono/tree/release%2Fv1/catalogs/team')).toEqual({
      owner: 'org',
      repo: 'mono',
      ref: 'release/v1',
      subpath: 'catalogs/team'
    })
  })

  it('resolves URL string sources case-insensitively, matching url objects', () => {
    const parsed = parseClaudeMarketplaceJson(
      {
        name: 'Claude Official',
        plugins: [
          { name: 'upper-https', source: 'HTTPS://example.com/plugins/pack.zip' },
          { name: 'upper-http', source: 'HTTP://example.com/plugins/pack.zip' }
        ]
      },
      {
        sourceId: 'src-1',
        baseUrl: 'https://github.com/anthropics/claude-plugins-official',
        baseRepo: { owner: 'anthropics', repo: 'claude-plugins-official', ref: 'main', namespace: 'heads' }
      }
    )

    expect(parsed.skipped).toBe(0)
    expect(parsed.items.map((item) => [item.name.en, item.subscription])).toEqual([
      ['upper-https', { sourceId: 'src-1', kind: 'zip', url: 'https://example.com/plugins/pack.zip' }],
      ['upper-http', { sourceId: 'src-1', kind: 'zip', url: 'http://example.com/plugins/pack.zip' }]
    ])
  })

  it('resolves relative paths with metadata.pluginRoot, github objects, and zip URLs while skipping invalid entries', () => {
    const parsed = parseClaudeMarketplaceJson(
      {
        name: 'Claude Official',
        owner: { name: 'Anthropic' },
        metadata: { pluginRoot: './plugins' },
        plugins: [
          {
            name: 'commit-commands',
            source: 'commit-commands',
            description: 'Git commit helpers',
            version: '1.2.0',
            category: 'Development',
            keywords: ['git', 'commit']
          },
          {
            name: 'explicit-formatter',
            source: './tools/formatter'
          },
          {
            name: 'remote-gh',
            source: { source: 'github', repo: 'acme/tools', ref: 'v2', path: 'packages/core' },
            author: { name: 'Acme' }
          },
          {
            name: 'zip-bundle',
            source: { source: 'url', url: 'https://example.com/plugins/pack.zip' }
          },
          {
            name: 'traversal-attempt',
            source: '../../etc/passwd'
          },
          {
            name: 'missing-source'
          }
        ]
      },
      {
        sourceId: 'src-1',
        baseUrl: 'https://github.com/anthropics/claude-plugins-official',
        baseRepo: { owner: 'anthropics', repo: 'claude-plugins-official', ref: 'main', namespace: 'heads' }
      }
    )

    expect(parsed.name).toBe('Claude Official')
    expect(parsed.skipped).toBe(2)
    expect(parsed.items).toHaveLength(4)

    expect(parsed.items[0]).toMatchObject({
      name: { en: 'commit-commands', zh: null },
      description: { en: 'Git commit helpers', zh: null },
      author: 'Anthropic',
      version: '1.2.0',
      domain: 'Development',
      tags: ['git', 'commit', 'Development'],
      isCollection: true,
      membersKnown: true,
      sourceUrl: 'https://github.com/anthropics/claude-plugins-official/tree/main/plugins/commit-commands',
      subscription: {
        sourceId: 'src-1',
        kind: 'github',
        url: 'https://github.com/anthropics/claude-plugins-official/tree/main/plugins/commit-commands'
      }
    })

    // Explicit ./ relative paths ignore metadata.pluginRoot.
    expect(parsed.items[1].subscription).toEqual({
      sourceId: 'src-1',
      kind: 'github',
      preserveGithubRef: true,
      url: 'https://github.com/anthropics/claude-plugins-official/tree/main/tools/formatter'
    })

    expect(parsed.items[2]).toMatchObject({
      name: { en: 'remote-gh', zh: null },
      author: 'Acme',
      subscription: {
        sourceId: 'src-1',
        kind: 'github',
        preserveGithubRef: true,
        url: 'https://github.com/acme/tools/tree/v2/packages/core'
      }
    })

    expect(parsed.items[3]).toMatchObject({
      name: { en: 'zip-bundle', zh: null },
      downloadUrl: 'https://example.com/plugins/pack.zip',
      subscription: {
        sourceId: 'src-1',
        kind: 'zip',
        url: 'https://example.com/plugins/pack.zip'
      }
    })
  })

  it('preserves baseRepo ref/subpath and enforces sha precedence and validation on github and url sources', () => {
    const shaA = '0123456789abcdef0123456789abcdef01234567'
    const shaB = 'fedcba9876543210fedcba9876543210fedcba98'
    const parsed = parseClaudeMarketplaceJson(
      {
        name: 'Monorepo Catalog',
        metadata: { pluginRoot: './plugins' },
        plugins: [
          { name: 'root-plugin', source: '.' },
          { name: 'explicit-rel', source: './tools/lint' },
          { name: 'bare-plugin', source: 'formatter' },
          { name: 'bad-escape', source: '../../escape' },
          { name: 'gh-sha', source: { source: 'github', repo: 'acme/gh', ref: 'v1', sha: shaA.toUpperCase() } },
          {
            name: 'url-bare-sha',
            source: { source: 'url', url: 'https://github.com/acme/urlrepo', ref: 'v1', sha: shaA }
          },
          {
            name: 'url-tree-sha',
            source: { source: 'url', url: 'https://github.com/acme/mono/tree/main/pkg', sha: shaA }
          },
          { name: 'url-ref-only', source: { source: 'url', url: 'https://github.com/acme/reftools', ref: 'v2.0' } },
          { name: 'bad-sha', source: { source: 'url', url: 'https://github.com/acme/x', sha: 'deadbeef' } },
          {
            name: 'conflict-sha',
            source: { source: 'url', url: `https://github.com/acme/x/tree/${shaA}`, sha: shaB }
          },
          { name: 'zip-with-ref', source: { source: 'url', url: 'https://example.com/p.zip', ref: 'v1' } },
          { name: 'bad-ref', source: { source: 'github', repo: 'acme/x', ref: '--upload-pack=evil' } }
        ]
      },
      {
        sourceId: 'mono',
        baseUrl: 'https://github.com/org/mono/tree/release-1/catalogs/team',
        baseRepo: { owner: 'org', repo: 'mono', ref: 'release-1', subpath: 'catalogs/team' }
      }
    )

    expect(parsed.skipped).toBe(5)
    expect(parsed.items.map((item) => [item.name.en, item.subscription?.url])).toEqual([
      ['root-plugin', 'https://github.com/org/mono/tree/release-1/catalogs/team'],
      ['explicit-rel', 'https://github.com/org/mono/tree/release-1/catalogs/team/tools/lint'],
      ['bare-plugin', 'https://github.com/org/mono/tree/release-1/catalogs/team/plugins/formatter'],
      ['gh-sha', `https://github.com/acme/gh/tree/${shaA}`],
      ['url-bare-sha', `https://github.com/acme/urlrepo/tree/${shaA}`],
      ['url-tree-sha', `https://github.com/acme/mono/tree/${shaA}/pkg`],
      ['url-ref-only', 'https://github.com/acme/reftools/tree/v2.0']
    ])

    const rootDot = parseClaudeMarketplaceJson(
      {
        name: 'Single Branch Catalog',
        plugins: [{ name: 'solo', source: '.' }]
      },
      {
        sourceId: 'branch',
        baseUrl: 'https://github.com/org/solo/tree/release%2Fv1',
        baseRepo: { owner: 'org', repo: 'solo', ref: 'release/v1' }
      }
    )
    expect(rootDot.items[0].subscription?.url).toBe('https://github.com/org/solo/tree/release%2Fv1')
  })
})
