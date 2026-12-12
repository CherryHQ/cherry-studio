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
            source: './commit-commands',
            description: 'Git commit helpers',
            version: '1.2.0',
            category: 'Development',
            keywords: ['git', 'commit']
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
    expect(parsed.items).toHaveLength(3)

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

    expect(parsed.items[1]).toMatchObject({
      name: { en: 'remote-gh', zh: null },
      author: 'Acme',
      subscription: {
        sourceId: 'src-1',
        kind: 'github',
        url: 'https://github.com/acme/tools/tree/v2/packages/core'
      }
    })

    expect(parsed.items[2]).toMatchObject({
      name: { en: 'zip-bundle', zh: null },
      downloadUrl: 'https://example.com/plugins/pack.zip',
      subscription: {
        sourceId: 'src-1',
        kind: 'zip',
        url: 'https://example.com/plugins/pack.zip'
      }
    })
  })
})
