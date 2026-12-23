import { expect, it, vi } from 'vitest'

import { fetchRemoteBytesWithUrl } from '@main/utils/remoteFetch'

import { readSkillSubscription } from '../skillSubscriptionCatalog'

vi.mock('@main/utils/remoteFetch', () => ({ fetchRemoteBytesWithUrl: vi.fn() }))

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
