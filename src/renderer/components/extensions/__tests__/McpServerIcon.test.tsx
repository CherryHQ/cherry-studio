import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { getMcpServerRepoAvatarUrl, McpServerIcon } from '../McpServerIcon'

describe('getMcpServerRepoAvatarUrl', () => {
  it('uses the owner of the first GitHub link and skips other hosts', () => {
    expect(
      getMcpServerRepoAvatarUrl({
        name: 'server-github',
        reference: 'https://www.npmjs.com/package/@modelcontextprotocol/server-github',
        providerUrl: 'https://github.com/modelcontextprotocol/servers/tree/main/src/github'
      })
    ).toBe('https://github.com/modelcontextprotocol.png?size=96')
  })

  it('returns null without a GitHub link', () => {
    expect(
      getMcpServerRepoAvatarUrl({ name: 'remote', baseUrl: 'https://mcp.example.com/sse', reference: 'docs' })
    ).toBe(null)
  })
})

describe('McpServerIcon', () => {
  it('shows the Discover icon for a built-in server and a scope-free monogram otherwise', () => {
    const { container, rerender } = render(<McpServerIcon server={{ name: '@cherry/fetch' }} />)
    expect(container.querySelector('svg.lucide-globe')).not.toBeNull()

    rerender(<McpServerIcon server={{ name: '@acme/weather' }} />)
    expect(container).toHaveTextContent('W')
  })
})
