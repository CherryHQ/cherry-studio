import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { AddCustomMcpDialog } from '../AddCustomMcpDialog'

vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/components/LazyCodeEditor', () => ({
  LazyCodeEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <textarea aria-label="server config" value={value} onChange={(event) => onChange(event.target.value)} />
  )
}))

async function submitJson(json: string) {
  const user = userEvent.setup()
  const onCreateServers = vi.fn().mockResolvedValue([])
  render(<AddCustomMcpDialog open initialTab="json" onOpenChange={vi.fn()} onCreateServers={onCreateServers} />)
  await user.click(screen.getByRole('textbox', { name: 'server config' }))
  await user.paste(json)
  await user.click(screen.getByRole('button', { name: 'common.add' }))
  return onCreateServers
}

describe('AddCustomMcpDialog JSON import', () => {
  it('creates the named stdio server from issue #28176', async () => {
    const server = { name: 'MCV Single Server', type: 'stdio', command: '/usr/bin/true', args: [] }
    const create = await submitJson(JSON.stringify(server))
    expect(create).toHaveBeenCalledExactlyOnceWith([expect.objectContaining(server)])
  })

  it.each([{ type: 'streamableHttp', baseUrl: 'https://example.test/events' }, { url: 'https://example.test/mcp' }])(
    'creates an unnamed remote server from %j',
    async (server) => {
      const create = await submitJson(JSON.stringify(server))
      expect(create).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({
          name: 'settings.mcp.newServer',
          type: 'streamableHttp',
          baseUrl: server.baseUrl ?? server.url
        })
      ])
    }
  )

  it('creates one server per mapping key when names are omitted', async () => {
    const create = await submitJson(
      JSON.stringify({ mcpServers: { foo: { command: 'npx' }, bar: { command: 'uvx' } } })
    )
    expect(create).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ name: 'foo', command: 'npx' }),
      expect.objectContaining({ name: 'bar', command: 'uvx' })
    ])
  })

  it.each([
    '{',
    '{}',
    '{"name":"only"}',
    '{"command":"npx","unknownField":1}',
    '{"type":"stdio","url":"https://example.test/mcp"}',
    '{"mcpServers":{"valid":{"command":"npx"},"invalid":{"unknownField":1}}}'
  ])('shows an error and creates no servers for %s', async (json) => {
    const create = await submitJson(json)
    expect(await screen.findByText(/settings\.mcp\.addServer\.importFrom\.invalid/)).toBeVisible()
    expect(create).not.toHaveBeenCalled()
  })
})
