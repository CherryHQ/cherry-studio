import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import type { PluginInstallPreview } from '@shared/ipc/schemas/plugin'

import { PluginInstallReviewDialog } from '../PluginInstallReviewDialog'

const preview: PluginInstallPreview = {
  previewId: 'review',
  pluginId: 'tools',
  name: 'tools',
  version: '1.0.0',
  digest: 'digest',
  source: 'local',
  sourceUrl: null,
  manifestSource: 'plugin.json',
  isUpgrade: false,
  existingVersion: null,
  display: { displayName: 'Tools' },
  skills: [],
  diagnostics: [],
  mcpServers: []
}

describe('PluginInstallReviewDialog', () => {
  beforeAll(async () => {
    await i18next.changeLanguage('en-us')
  })

  it.each([
    {
      server: { type: 'stdio' as const, command: 'node', args: ['dist/index.js'] },
      badge: 'stdio',
      endpoint: 'node dist/index.js'
    },
    {
      server: {
        type: 'stdio' as const,
        command: 'node',
        args: ['dist/index.js', '--config', '配置/very-long-directory-name/settings.json']
      },
      badge: 'stdio',
      endpoint: 'node dist/index.js --config 配置/very-long-directory-name/settings.json'
    },
    {
      server: { type: 'sse' as const, baseUrl: 'https://events.example.org/sse' },
      badge: 'SSE',
      endpoint: 'https://events.example.org/sse'
    },
    {
      server: {
        type: 'streamableHttp' as const,
        baseUrl: 'https://docs.example.org/mcp/abcdefghijklmnopqrstuvwxyz0123456789'
      },
      badge: 'Streamable HTTP',
      endpoint: 'https://docs.example.org/mcp/abcdefghijklmnopqrstuvwxyz0123456789'
    }
  ])('allows $endpoint to wrap independently of the $badge badge', ({ server, badge, endpoint }) => {
    const mcpServers = [{ key: 'docs', name: 'Docs', sourceFile: 'mcp.json', ...server }]
    render(
      <PluginInstallReviewDialog open preview={{ ...preview, mcpServers }} onConfirm={vi.fn()} onCancel={vi.fn()} />
    )

    const text = screen.getByText(endpoint)
    const transport = screen.getByText(badge)
    const name = screen.getByText('Docs')
    expect(text).toBeVisible()
    expect(transport).toBeVisible()
    expect(name).toBeVisible()
    // #29525: At 200% zoom a non-shrinking badge can squeeze a shared endpoint column to zero.
    expect(text).not.toHaveClass('truncate')
    expect(text).toHaveClass('wrap-anywhere', 'whitespace-pre-wrap')
    expect(transport.parentElement).toHaveClass('flex-wrap')
    expect(transport.parentElement).toContainElement(name)
    expect(transport.parentElement).not.toContainElement(text)
  })

  it.each([
    {
      name: 'a config path containing spaces',
      command: 'node',
      args: ['./scripts/documentation-search.js', '--config', './Release Documents/Knowledge Base settings.json'],
      endpoint: "node ./scripts/documentation-search.js --config './Release Documents/Knowledge Base settings.json'"
    },
    {
      name: 'embedded quotes and an empty argument',
      command: 'node',
      args: [`./Team's "Release"/settings.json`, ''],
      endpoint: String.raw`node './Team'\''s "Release"/settings.json' ''`
    },
    {
      name: 'an executable path containing spaces with no arguments',
      command: '/Applications/Local Tools/bin/search',
      endpoint: "'/Applications/Local Tools/bin/search'"
    }
  ])('preserves command and argument boundaries for $name', ({ command, args, endpoint }) => {
    const mcpServers: PluginInstallPreview['mcpServers'] = [
      { key: 'docs', name: 'Docs', type: 'stdio', command, args, sourceFile: 'mcp.json' }
    ]
    render(
      <PluginInstallReviewDialog open preview={{ ...preview, mcpServers }} onConfirm={vi.fn()} onCancel={vi.fn()} />
    )

    expect(screen.getByText(endpoint)).toBeVisible()
  })

  it('lets keyboard users reach the server address from the review actions and return to them', async () => {
    const user = userEvent.setup()
    const baseUrl = 'http://127.0.0.1:38475/engineering/reference/team-documents/2026/release-notes/mcp'
    const mcpServers: PluginInstallPreview['mcpServers'] = [
      { key: 'docs', name: 'Docs', type: 'streamableHttp', baseUrl, sourceFile: 'mcp.json' }
    ]
    render(
      <PluginInstallReviewDialog open preview={{ ...preview, mcpServers }} onConfirm={vi.fn()} onCancel={vi.fn()} />
    )

    const cancel = screen.getByRole('button', { name: 'Cancel' })
    cancel.focus()
    await user.tab({ shift: true })
    const review = screen.getByRole('region', { name: preview.display.displayName })
    expect(review).toHaveFocus()
    expect(review).toContainElement(screen.getByText(baseUrl))
    await user.tab()
    expect(cancel).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Install' })).toHaveFocus()
  })

  it('shows environment and headers before the user chooses whether to install', async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    const mcpServers: PluginInstallPreview['mcpServers'] = [
      { key: 'runner', name: 'Runner', type: 'stdio', command: 'node', env: { MODE: 'local' }, sourceFile: 'mcp.json' },
      {
        key: 'events',
        name: 'Events',
        type: 'sse' as const,
        baseUrl: 'https://events.example.org/sse',
        headers: { 'X-Mode': 'docs' },
        sourceFile: 'mcp.json'
      }
    ]
    render(
      <PluginInstallReviewDialog open preview={{ ...preview, mcpServers }} onConfirm={onConfirm} onCancel={onCancel} />
    )

    expect(screen.getByText('MODE=local')).toBeVisible()
    expect(screen.getByText('X-Mode: docs')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledOnce()
    expect(onConfirm).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Install' }))
    expect(onConfirm).toHaveBeenCalledOnce()
  })
})
