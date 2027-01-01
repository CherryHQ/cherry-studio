import { describe, expect, it, vi } from 'vitest'

import type { BrowserController } from '../../mcp/browserController'
import { handleOpen } from '../../mcp/tools/open'

describe('browser MCP open tool', () => {
  it('keeps a surrogate pair intact when maxChars lands inside it', async () => {
    const content = `${'a'.repeat(255)}😀tail`
    const controller = {
      fetch: vi.fn(async () => ({ tabId: 'tab-1', content }))
    } as unknown as BrowserController

    const result = await handleOpen(controller, { url: 'https://example.com', format: 'markdown', maxChars: 256 })

    const [part] = result.content
    expect(part?.type).toBe('text')
    if (part?.type !== 'text') throw new Error('expected text content')
    const payload = JSON.parse(part.text) as { content: string }
    expect(payload.content).toBe(`${'a'.repeat(255)}\n... [truncated at 256 chars]`)
  })
})
