import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  McpImportTrustWarningContent,
  McpServerConfigPreview,
  ProtocolInstallWarningContent
} from '../McpTrustWarningContent'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

const server = {
  id: 'one',
  name: 'MCV-81a0b8-review',
  command: 'node',
  args: ['server.mjs'],
  cwd: '/tmp/mcv-project-one'
}

describe('MCP trust preview', () => {
  it('distinguishes identical names and commands by working directory', () => {
    const servers = [server, { ...server, id: 'two', cwd: '/tmp/mcv-project-two' }]
    render(<McpImportTrustWarningContent message="Review" servers={servers} />)

    expect(screen.getAllByText(server.name)).toHaveLength(2)
    expect(screen.getAllByText('settings.mcp.workingDirectory')).toHaveLength(2)
    for (const entry of servers) {
      expect(screen.getByText(entry.cwd)).toBeVisible()
    }
  })

  it('shows the working directory once for a single import', () => {
    render(<McpImportTrustWarningContent message="Review" servers={[server]} />)
    expect(screen.getByText(server.cwd)).toBeVisible()
  })

  it('preserves path whitespace and existing launch fields in the protocol warning', () => {
    const config = { ...server, cwd: ' /tmp/my project ', env: { MODE: 'test' }, headers: { Accept: 'text/plain' } }
    render(<ProtocolInstallWarningContent message="Review" server={config} />)

    expect(screen.getByText(config.cwd, { normalizer: (text) => text })).toBeVisible()
    expect(screen.getByText('node server.mjs')).toBeVisible()
    expect(screen.getByText('MODE=test')).toBeVisible()
    expect(screen.getByText('Accept: text/plain')).toBeVisible()
  })

  it.each([undefined, '', '   '])('omits an empty working directory (%j)', (cwd) => {
    render(<McpServerConfigPreview server={{ ...server, cwd }} />)
    expect(screen.getByText('node server.mjs')).toBeVisible()
    expect(screen.queryByText('settings.mcp.workingDirectory')).not.toBeInTheDocument()
  })

  it('shows the destination without URL credentials', () => {
    const baseUrl = 'https://user:password@example.com:8443/mcp?token=hidden&view=list'
    render(<ProtocolInstallWarningContent message="Review" server={{ ...server, baseUrl }} />)
    const preview = screen.getByText(/example.com:8443/)
    expect(preview.textContent).toMatch(/^https:.*example.com:8443\/mcp\?token=.*&view=list$/)
    expect(preview.textContent).not.toMatch(/password|hidden/)
  })

  it('omits a local directory when a remote URL takes precedence', () => {
    const baseUrl = 'https://example.com/mcp'
    render(<McpServerConfigPreview server={{ ...server, baseUrl }} />)
    expect(screen.getByText('settings.mcp.url')).toBeVisible()
    expect(screen.getByText(baseUrl)).toBeVisible()
    expect(screen.queryByText('settings.mcp.workingDirectory')).not.toBeInTheDocument()
    expect(screen.queryByText(server.cwd)).not.toBeInTheDocument()
  })
})
