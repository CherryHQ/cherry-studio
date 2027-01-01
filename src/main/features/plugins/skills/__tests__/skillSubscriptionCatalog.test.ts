import { describe, expect, it, vi } from 'vitest'

import { fetchRemoteBytesWithUrl } from '@main/utils/remoteFetch'

import * as skillRemoteSource from '../skillRemoteSource'
import { readSkillSubscription } from '../skillSubscriptionCatalog'

vi.mock('@main/utils/remoteFetch', () => ({ fetchRemoteBytesWithUrl: vi.fn() }))

describe('readSkillSubscription', () => {
  it('reads the RSS title in the declared XML encoding even with HTML in the description', async () => {
    const url = 'https://example.com/rss'
    const rss =
      '<?xml version="1.0" encoding="windows-1252"?><rss version="2.0"><channel><title>Café</title>' +
      '<description><![CDATA[<meta charset="gbk">]]></description></channel></rss>'
    vi.mocked(fetchRemoteBytesWithUrl).mockResolvedValue({
      url,
      body: Buffer.from(rss, 'latin1'),
      headers: { 'content-type': 'application/rss+xml' }
    })

    const catalog = await readSkillSubscription(
      { id: 'feed', kind: 'rss', name: '', url, createdAt: 0 },
      new AbortController().signal
    )
    expect(catalog.source.name).toBe('Café')
  })

  it('parses Claude Code marketplace.json served over HTTP while remaining compatible with JSON Feed', async () => {
    const url =
      'https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/.claude-plugin/marketplace.json'
    vi.mocked(fetchRemoteBytesWithUrl).mockResolvedValueOnce({
      url,
      body: Buffer.from(
        JSON.stringify({
          name: 'claude-plugins-official',
          metadata: { pluginRoot: './plugins' },
          plugins: [{ name: 'code-review', source: 'code-review', description: 'Automated PR review' }]
        }),
        'utf8'
      ),
      headers: { 'content-type': 'application/json' }
    })

    const marketplaceCatalog = await readSkillSubscription(
      { id: 'claude-http', kind: 'json', name: '', url, createdAt: 0 },
      new AbortController().signal
    )

    expect(marketplaceCatalog.source.name).toBe('claude-plugins-official')
    expect(marketplaceCatalog.source.kind).toBe('json')
    expect(marketplaceCatalog.items).toHaveLength(1)
    expect(marketplaceCatalog.items[0]).toMatchObject({
      name: { en: 'code-review', zh: null },
      isCollection: true,
      subscription: {
        sourceId: 'claude-http',
        kind: 'github',
        url: 'https://github.com/anthropics/claude-plugins-official/tree/main/plugins/code-review'
      }
    })

    const jsonFeedUrl = 'https://example.com/feed.json'
    vi.mocked(fetchRemoteBytesWithUrl).mockResolvedValueOnce({
      url: jsonFeedUrl,
      body: Buffer.from(
        JSON.stringify({
          version: 'https://jsonfeed.org/version/1.1',
          title: 'Community Feed',
          items: [
            {
              title: 'Zip Pack',
              url: 'https://example.com/pack.zip',
              summary: 'Packed skill'
            }
          ]
        }),
        'utf8'
      ),
      headers: { 'content-type': 'application/json' }
    })

    const feedCatalog = await readSkillSubscription(
      { id: 'json-feed', kind: 'json', name: '', url: jsonFeedUrl, createdAt: 0 },
      new AbortController().signal
    )

    expect(feedCatalog.source.name).toBe('Community Feed')
    expect(feedCatalog.items).toHaveLength(1)
    expect(feedCatalog.items[0]).toMatchObject({
      name: { en: 'Zip Pack', zh: null },
      subscription: { sourceId: 'json-feed', kind: 'zip', url: 'https://example.com/pack.zip' }
    })
  })

  it('reads Claude Code marketplace manifests returned from GitHub repositories', async () => {
    vi.spyOn(skillRemoteSource, 'readGithubSkillCatalog').mockResolvedValueOnce({
      name: 'anthropics/claude-plugins-official',
      items: [],
      skipped: 0,
      marketplace: {
        baseUrl: 'https://github.com/anthropics/claude-plugins-official',
        baseRepo: { owner: 'anthropics', repo: 'claude-plugins-official', ref: 'main', namespace: 'heads' },
        data: {
          name: 'claude-plugins-official',
          plugins: [{ name: 'security-guidance', source: './plugins/security-guidance' }]
        }
      }
    })

    const catalog = await readSkillSubscription(
      {
        id: 'gh-mkt',
        kind: 'github',
        name: '',
        url: 'https://github.com/anthropics/claude-plugins-official',
        createdAt: 0
      },
      new AbortController().signal
    )

    expect(catalog.source.kind).toBe('github')
    expect(catalog.source.name).toBe('claude-plugins-official')
    expect(catalog.items).toHaveLength(1)
    expect(catalog.items[0].subscription).toEqual({
      sourceId: 'gh-mkt',
      kind: 'github',
      preserveGithubRef: true,
      url: 'https://github.com/anthropics/claude-plugins-official/tree/main/plugins/security-guidance'
    })
  })
})
